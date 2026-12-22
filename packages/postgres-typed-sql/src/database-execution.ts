import { watchScope, type DatabaseScope } from './database-scope.js'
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

declare const checkedResult: unique symbol
type Cleanup = {
  /** Type-only identity for check-results. */
  readonly [checkedResult]?: never
  readonly cleanupErrors?: readonly CleanupError[]
}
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
  /** Immediately prevent reuse on discard, even if shutdown is asynchronous. */
  release(discard: boolean): void | Promise<void>
}

/** Supply a clean primary session with the application’s default isolation. */
export interface DatabaseAdapter {
  acquire(): Promise<DatabaseConnection>
}

type ScopedConnection = DatabaseConnection & { readonly requiresSetup?: boolean }

/** Enforce a server deadline. Set requiresSetup if begin() must install tighter limits. */
export interface ScopedDatabaseAdapter {
  acquireFor(scope: DatabaseScope, plan: OperationPlan): Promise<ScopedConnection>
}

export interface DatabaseSource {
  readonly scope?: DatabaseScope
  acquire(plan: OperationPlan): Promise<ScopedConnection>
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

type Watch = ReturnType<typeof watchScope> | undefined

function finish<T>(watch: Watch, result: Result<T>): Result<T> {
  try {
    watch?.close()
    return result
  } catch (cause) {
    return { ...result, cleanupErrors: [...(result.cleanupErrors ?? []), { phase: 'release', cause }] }
  }
}

export async function runOperation<T>(
  source: DatabaseSource,
  plan: OperationPlan,
  request: OperationRequest,
  decode: (result: PostgresExecutionResponse) => T
): Promise<Result<T>> {
  const { scope } = source
  let watch: Watch
  let checkout: Promise<ScopedConnection> | undefined
  let connection: ScopedConnection
  try {
    watch = scope && watchScope(scope)
    const stopped = watch?.interruption()
    if (stopped !== undefined) throw stopped
    checkout = Promise.resolve(source.acquire(plan))
    connection = await (watch ? watch.wait(checkout) : checkout)
  } catch (cause) {
    // A pool may still grant an unused lease after the caller has left.
    // Nothing can dispatch work on it. Observe late cleanup failures too.
    if (watch && checkout) void checkout.then((late) => late.release(false)).catch(() => {})
    return finish(watch, operationFailure(request.access, { phase: 'acquire', cause }))
  }
  if (!connection || typeof connection.release !== 'function') {
    return finish(
      watch,
      operationFailure(request.access, {
        phase: 'contract',
        cause: new TypeError('A database lease requires release.'),
      })
    )
  }
  return finish(watch, await runOnLease(connection, plan, request, decode, watch))
}

async function runOnLease<T>(
  connection: ScopedConnection,
  plan: OperationPlan,
  request: OperationRequest,
  decode: (result: PostgresExecutionResponse) => T,
  watch: Watch
): Promise<Result<T>> {
  const { access } = request
  function wait<U>(pending: Promise<U>) {
    return watch ? watch.wait(pending) : pending
  }

  // A lease is unsafe until a terminal reply or successful rollback establishes otherwise.
  let discard = true
  const cleanupErrors: CleanupError[] = []
  async function rollback(transaction: NonNullable<DatabaseConnection['transaction']>) {
    try {
      const stopped = watch?.interruption()
      if (stopped !== undefined) throw stopped
      await wait(transaction.rollback())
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
    const managed = requiresTransaction(plan) || (watch && connection.requiresSetup === true)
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
      const stopped = watch?.interruption()
      if (stopped !== undefined) {
        discard = false
        return operationFailure(access, { phase: 'begin', cause: stopped })
      }
      try {
        await wait(transaction.begin(plan.isolation, access))
      } catch (cause) {
        return operationFailure(access, { phase: 'begin', cause })
      }
    }

    let response: OperationResponse
    const stopped = watch?.interruption()
    if (stopped !== undefined) {
      discard = Boolean(transaction)
      return operationFailure(access, { phase: 'execute', cause: stopped })
    }
    try {
      response = await wait(connection.execute(request))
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
      const stopped = watch?.interruption()
      if (stopped !== undefined) return operationFailure(access, { phase: 'commit', cause: stopped })
      try {
        const decision = await wait(transaction.commit())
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
    // Both possible commit points classify uncertain dispatches in their own
    // try blocks. A failing capability check has not authorized a write.
    result = operationFailure(access, { phase: 'contract', cause })
  } finally {
    try {
      const cleanup = connection.release(discard)
      if (cleanup) await wait(cleanup)
    } catch (cause) {
      cleanupErrors.push({ phase: 'release', cause })
    }
  }
  return cleanupErrors.length ? { ...result, cleanupErrors } : result
}
