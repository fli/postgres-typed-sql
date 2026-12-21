import type {
  PostgresExecutionRequest,
  PostgresExecutionResponse,
  TypedSqlAccessKind,
  TypedSqlCommandKind,
} from './runtime.js'

export const isolationLevels = {
  'read committed': 'READ COMMITTED',
  'repeatable read': 'REPEATABLE READ',
  serializable: 'SERIALIZABLE',
} as const
export type TransactionIsolation = keyof typeof isolationLevels

export function isTransactionIsolation(value: unknown): value is TransactionIsolation {
  return typeof value === 'string' && Object.hasOwn(isolationLevels, value)
}

export interface OperationPlan<Validate extends boolean = boolean> {
  /** A default plan inherits the connection profile. An explicit level must be pinned before the statement. */
  readonly isolation: TransactionIsolation | 'default'
  readonly validateBeforeCommit: Validate
}

export interface DatabaseError {
  readonly phase: 'contract' | 'encode' | 'acquire' | 'begin' | 'execute' | 'decode' | 'commit'
  readonly cause: unknown
  /** Present only for a PostgreSQL error identified by the adapter. */
  readonly sqlState?: string
}

export interface CleanupError {
  readonly phase: 'rollback' | 'release'
  readonly cause: unknown
}

type Cleanup = { readonly cleanupErrors?: readonly CleanupError[] }
type Completed<T> = { readonly kind: 'completed'; readonly value: T }
type Phase = DatabaseError['phase']
type Failure<Kind extends string, At extends Phase = Phase> = {
  readonly kind: Kind
  readonly error: DatabaseError & { readonly phase: At }
}

type WriteFailure<Validate extends boolean> =
  | Failure<'notCommitted', Validate extends true ? Phase : Exclude<Phase, 'decode'>>
  | Failure<'commitUnknown', 'contract' | 'commit' | (Validate extends true ? never : 'execute')>
  | (Validate extends true ? never : Failure<'committedWithoutResult', 'decode'>)

export type ReadResult<T> = Cleanup & (Completed<T> | Failure<'failed'>)
export type WriteResult<T, Validate extends boolean = boolean> = Cleanup & (Completed<T> | WriteFailure<Validate>)

/** Return this only when the server has definitively rejected the request. */
export interface PostgresRejection {
  readonly kind: 'rejected'
  readonly cause: unknown
  readonly sqlState?: string
}

export type OperationRequest = PostgresExecutionRequest & {
  readonly command: TypedSqlCommandKind
  readonly access: TypedSqlAccessKind
}

/** Both non-rejections require successful completion, including implicit commit when outside a transaction. */
export type OperationResponse =
  | { readonly kind: 'executed'; readonly result: PostgresExecutionResponse }
  | { readonly kind: 'invalidResult'; readonly cause: unknown }
  | PostgresRejection

/** A lease must be exclusive from acquisition through release. Throw on any uncertain outcome. */
export interface DatabaseConnection {
  execute(request: OperationRequest): Promise<OperationResponse>
  readonly transaction?: {
    begin(isolation: OperationPlan['isolation'], access: TypedSqlAccessKind): Promise<void>
    commit(): Promise<{ readonly kind: 'committed' } | PostgresRejection>
    rollback(): Promise<void>
  }
  /** Discard must prevent future reuse even if a request is still outstanding. */
  release(discard: boolean): void | Promise<void>
}

/** Supply a clean primary session with the application’s default isolation. */
export interface DatabaseAdapter {
  acquire(): Promise<DatabaseConnection>
}

export function requiresTransaction(plan: OperationPlan): boolean {
  return plan.isolation !== 'default' || plan.validateBeforeCommit
}

type Result<T> = ReadResult<T> | WriteResult<T>

function failure(access: TypedSqlAccessKind, outcome: WriteFailure<boolean>): Result<never> {
  return access === 'read' ? { kind: 'failed', error: outcome.error } : outcome
}

export function operationFailure(access: TypedSqlAccessKind, error: DatabaseError): Result<never> {
  return failure(access, { kind: 'notCommitted', error })
}

function rejection(phase: 'execute' | 'commit', reply: PostgresRejection): DatabaseError {
  return { phase, cause: reply.cause, ...(reply.sqlState ? { sqlState: reply.sqlState } : {}) }
}

function decodeResult<T>(
  response: Exclude<OperationResponse, PostgresRejection>,
  decode: (result: PostgresExecutionResponse) => T
): Completed<T> | Failure<'invalid', 'decode'> {
  try {
    if (response.kind === 'invalidResult') throw response.cause
    return { kind: 'completed', value: decode(response.result) }
  } catch (cause) {
    return { kind: 'invalid', error: { phase: 'decode', cause } }
  }
}

export async function runOperation<T>(
  adapter: DatabaseAdapter,
  plan: OperationPlan,
  request: OperationRequest,
  decode: (result: PostgresExecutionResponse) => T
): Promise<Result<T>> {
  const { access } = request
  let connection: DatabaseConnection
  try {
    connection = await adapter.acquire()
    if (!connection || typeof connection.release !== 'function') {
      return operationFailure(access, { phase: 'contract', cause: new TypeError('A database lease requires release.') })
    }
  } catch (cause) {
    return operationFailure(access, { phase: 'acquire', cause })
  }

  // A lease is unsafe until a terminal reply or successful rollback establishes otherwise.
  let discard = true
  const cleanupErrors: CleanupError[] = []
  async function rollback(transaction: NonNullable<DatabaseConnection['transaction']>) {
    try {
      await transaction.rollback()
      discard = false
    } catch (cause) {
      cleanupErrors.push({ phase: 'rollback', cause })
    }
  }

  async function execute(): Promise<Result<T>> {
    if (typeof connection.execute !== 'function') {
      return operationFailure(access, {
        phase: 'contract',
        cause: new TypeError('A database lease requires execute.'),
      })
    }
    const managed = requiresTransaction(plan)
    const transaction = managed ? connection.transaction : undefined
    if (
      managed &&
      (!transaction ||
        typeof transaction.begin !== 'function' ||
        typeof transaction.commit !== 'function' ||
        typeof transaction.rollback !== 'function')
    ) {
      discard = false
      return operationFailure(access, {
        phase: 'contract',
        cause: new Error('This operation requires a transaction-capable adapter.'),
      })
    }
    if (transaction) {
      try {
        await transaction.begin(plan.isolation, access)
      } catch (cause) {
        return operationFailure(access, { phase: 'begin', cause })
      }
    }

    let response: OperationResponse
    try {
      response = await connection.execute(request)
      if (response.kind === 'rejected') {
        if (transaction) await rollback(transaction)
        return operationFailure(access, rejection('execute', response))
      }
      if (response.kind !== 'executed' && response.kind !== 'invalidResult')
        throw new Error('The adapter did not confirm statement completion.')
    } catch (cause) {
      // A transport failure can leave work in flight. Do not queue commands behind it.
      return failure(access, {
        kind: transaction ? 'notCommitted' : 'commitUnknown',
        error: { phase: 'execute', cause },
      })
    }

    let checked: Completed<T> | undefined
    if (transaction) {
      if (plan.validateBeforeCommit) {
        const decoded = decodeResult(response, decode)
        if (decoded.kind === 'invalid') {
          await rollback(transaction)
          return operationFailure(access, decoded.error)
        }
        checked = decoded
      }
      try {
        const decision = await transaction.commit()
        if (decision.kind === 'rejected') return operationFailure(access, rejection('commit', decision))
        if (decision.kind !== 'committed') throw new Error('The adapter did not confirm commit.')
      } catch (cause) {
        return failure(access, { kind: 'commitUnknown', error: { phase: 'commit', cause } })
      }
    }

    discard = false
    const result = checked ?? decodeResult(response, decode)
    return result.kind === 'completed'
      ? result
      : failure(access, { kind: 'committedWithoutResult', error: result.error })
  }

  let result: Result<T>
  try {
    result = await execute()
  } catch (cause) {
    result = failure(access, { kind: 'commitUnknown', error: { phase: 'contract', cause } })
  } finally {
    try {
      await connection.release(discard)
    } catch (cause) {
      cleanupErrors.push({ phase: 'release', cause })
    }
  }
  return cleanupErrors.length ? { ...result, cleanupErrors } : result
}
