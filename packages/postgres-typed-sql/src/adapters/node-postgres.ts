import { isolationLevels } from '../database-execution.js'
import { interruption, watchScope } from '../database-scope.js'
import {
  localTimeouts,
  needsSetup,
  profileQuery,
  readTimeouts,
  setupConfirmed,
  type Timeouts,
} from './node-postgres-timeouts.js'
import {
  createPostgresExecutor,
  PgExecutionError,
  type DatabaseAdapter,
  type DatabaseConnection,
  type DatabaseScope,
  type ScopedDatabaseAdapter,
  type PostgresRejection,
  type PostgresExecutionRequest,
  type PostgresExecutionResponse,
  type PostgresExecutor,
} from '../runtime.js'

export * from '../runtime.js'

export interface NodePostgresTypedSqlQueryConfig {
  readonly name?: string
  readonly text: string
  readonly values: (string | null)[]
  readonly rowMode: 'array'
  readonly queryMode?: 'extended'
  readonly binary: false
  readonly types: { getTypeParser(oid: number, format?: string): (value: string) => string }
}

export interface NodePostgresTypedSqlQueryResult {
  readonly command?: string
  readonly rows: readonly unknown[]
  readonly fields: readonly { readonly name: string; readonly format: string }[]
  readonly rowCount: number | null
}

export interface NodePostgresTypedSqlClient {
  getTransactionStatus?(): string | null
  on?(event: 'error', listener: (error: Error) => void): unknown
  removeListener?(event: 'error', listener: (error: Error) => void): unknown
  query(config: NodePostgresTypedSqlQueryConfig): Promise<NodePostgresTypedSqlQueryResult>
}
export interface NodePostgresTypedSqlPool {
  connect(): Promise<NodePostgresTypedSqlClient & { release(error?: Error | boolean): void }>
}

const rawTypes = Object.freeze({
  getTypeParser: (_oid: number, format?: string) => {
    if (format !== undefined && format !== 'text') throw new Error('Binary result parsing is unsupported.')
    return (value: string) => value
  },
})

function queryConfig(text: string, values: readonly (string | null)[], name?: string): NodePostgresTypedSqlQueryConfig {
  return {
    text,
    values: [...values],
    rowMode: 'array',
    binary: false,
    types: rawTypes,
    ...(name === undefined ? {} : { name }),
  }
}

function rawRows(result: NodePostgresTypedSqlQueryResult): readonly (readonly (string | null)[])[] {
  if (!result || !Array.isArray(result.rows) || !Array.isArray(result.fields)) {
    throw new Error('Expected a single node-postgres text query result.')
  }
  if (
    !result.rows.every(
      (row): row is readonly (string | null)[] =>
        Array.isArray(row) && row.every((value: unknown) => value === null || typeof value === 'string')
    )
  )
    throw new Error('Expected positional rows containing only raw text and SQL NULL.')
  return result.rows
}

function response(
  result: NodePostgresTypedSqlQueryResult,
  request: PostgresExecutionRequest
): PostgresExecutionResponse {
  const rows = rawRows(result)
  if (
    result.fields.length !== request.columnNames.length ||
    result.fields.some((field, index) => field.format !== 'text' || field.name !== request.columnNames[index])
  )
    throw new Error('PostgreSQL result field metadata does not match the text contract.')
  return { rows, rowCount: result.rowCount }
}

const activeClients = new WeakSet<object>()

async function executeOnClient(
  client: NodePostgresTypedSqlClient,
  request: PostgresExecutionRequest
): Promise<PostgresExecutionResponse> {
  if (activeClients.has(client))
    throw new PgExecutionError('The node-postgres client is already in use by this adapter.', 'contract', 'notExecuted')
  activeClients.add(client)
  try {
    let result: NodePostgresTypedSqlQueryResult
    try {
      result = await client.query(queryConfig(request.text, request.values, request.name))
    } catch (error) {
      throw new PgExecutionError('PostgreSQL query failed.', 'transport', 'mayHaveExecuted', error)
    }
    try {
      return response(result, request)
    } catch (error) {
      throw new PgExecutionError(
        'PostgreSQL result violated the transport contract.',
        'contract',
        'mayHaveExecuted',
        error
      )
    }
  } finally {
    activeClients.delete(client)
  }
}

type PooledClient = Awaited<ReturnType<NodePostgresTypedSqlPool['connect']>>

// pg reports backend ErrorResponse packets as DatabaseError. Network and local
// errors also carry codes. Only a definitive backend ERROR establishes rejection.
function serverRejection(cause: unknown): PostgresRejection {
  if (
    cause instanceof Error &&
    cause.name === 'error' &&
    'severity' in cause &&
    cause.severity === 'ERROR' &&
    'length' in cause &&
    typeof cause.length === 'number' &&
    'code' in cause &&
    typeof cause.code === 'string' &&
    /^[0-9A-Z]{5}$/u.test(cause.code) &&
    !cause.code.startsWith('08') &&
    cause.code !== '40003'
  )
    return { kind: 'rejected', sqlState: cause.code, cause }
  throw cause
}

async function sessionTimeouts(client: PooledClient, scope: DatabaseScope) {
  // Bound this first-use query even if the caller stops waiting for checkout.
  const watch = watchScope(scope)
  try {
    const stopped = watch.interruption()
    if (stopped !== undefined) throw stopped
    const result = await watch.wait(client.query(queryConfig(profileQuery, [])))
    if (result.command !== 'SELECT') throw new Error('PostgreSQL did not confirm the timeout settings.')
    return readTimeouts(rawRows(result))
  } finally {
    watch.close()
  }
}

async function acquire(
  pool: NodePostgresTypedSqlPool,
  profiles: WeakMap<PooledClient, Timeouts>,
  scope?: DatabaseScope
): Promise<DatabaseConnection & { readonly requiresSetup: boolean }> {
  const client = await pool.connect()
  if (activeClients.has(client)) throw new Error('The node-postgres client is already in use by this adapter.')
  activeClients.add(client)
  let connectionError: Error | undefined
  const onError = (error: Error) => {
    connectionError ??= error
  }
  function requireStatus(expected: 'I' | 'T', finalReply = false) {
    const status = client.getTransactionStatus?.()
    if (connectionError && (!finalReply || status !== expected)) throw connectionError
    if (status !== expected) throw new Error(`Expected node-postgres getTransactionStatus() to report ${expected}.`)
  }
  function release(discard: boolean) {
    try {
      if (!discard) requireStatus('I')
    } catch (cause) {
      try {
        client.release(true)
      } catch (cleanup) {
        throw new AggregateError([cause, cleanup], 'Failed to discard an unhealthy PostgreSQL client.', { cause })
      }
      throw cause
    } finally {
      activeClients.delete(client)
      client.removeListener?.('error', onError)
    }
    client.release(discard)
  }
  function failAcquisition(cause: unknown, discard: boolean): never {
    try {
      release(discard)
    } catch (cleanup) {
      throw new AggregateError([cause, cleanup], 'Failed to release a PostgreSQL client during acquisition.', { cause })
    }
    throw cause
  }
  try {
    client.on?.('error', onError)
    requireStatus('I')
  } catch (cause) {
    failAcquisition(cause, true)
  }

  let profile: Timeouts | undefined
  if (scope) {
    const stopped = interruption(scope)
    if (stopped !== undefined) failAcquisition(stopped, false)
    profile = profiles.get(client)
    if (!profile) {
      // A dedicated pool pins a physical PostgreSQL session per client.
      try {
        profile = await sessionTimeouts(client, scope)
        requireStatus('I')
        profiles.set(client, profile)
      } catch (cause) {
        failAcquisition(cause, true)
      }
    }
  } else {
    profiles.delete(client)
  }

  let expected: 'I' | 'T' = 'I'
  return {
    get requiresSetup() {
      return Boolean(scope && profile && needsSetup(scope, profile))
    },
    async execute(request) {
      let result: NodePostgresTypedSqlQueryResult
      try {
        result = await client.query({ ...queryConfig(request.text, request.values), queryMode: 'extended' })
      } catch (cause) {
        return serverRejection(cause)
      }
      // A fulfilled pg query with the expected tag and ReadyForQuery(I) confirms
      // implicit commit. Any subsequent connection error belongs to cleanup.
      requireStatus(expected, expected === 'I')
      if (result.command !== request.command.toUpperCase())
        throw new Error('PostgreSQL did not confirm the expected command.')
      try {
        return { kind: 'executed', result: response(result, request) }
      } catch (cause) {
        return { kind: 'invalidResult', cause }
      }
    },
    transaction: {
      async begin(isolation, access) {
        const level = isolation === 'default' ? '' : ` ISOLATION LEVEL ${isolationLevels[isolation]}`
        const mode = access === 'read' ? ' READ ONLY' : ''
        const settings = scope && profile && needsSetup(scope, profile) ? localTimeouts(scope, profile) : ''
        const result = await client.query(queryConfig(`BEGIN${level}${mode}${settings}`, []))
        if (settings ? !setupConfirmed(result) : result.command !== 'BEGIN')
          throw new Error('PostgreSQL did not confirm transaction setup.')
        requireStatus('T')
        expected = 'T'
      },
      async commit() {
        let result: NodePostgresTypedSqlQueryResult
        try {
          result = await client.query(queryConfig('COMMIT', []))
        } catch (cause) {
          return serverRejection(cause)
        }
        if (result.command === 'ROLLBACK')
          return { kind: 'rejected', cause: new Error('PostgreSQL answered COMMIT with ROLLBACK.') }
        if (result.command !== 'COMMIT') throw new Error('PostgreSQL did not confirm COMMIT.')
        // A later failure to return to idle is a cleanup failure. The commit already succeeded.
        return { kind: 'committed' }
      },
      async rollback() {
        const result = await client.query(queryConfig('ROLLBACK', []))
        if (result.command !== 'ROLLBACK') throw new Error('PostgreSQL did not confirm ROLLBACK.')
        requireStatus('I')
      },
    },
    release,
  }
}

type Connection =
  | { readonly client: NodePostgresTypedSqlClient; readonly pool?: never }
  | { readonly pool: NodePostgresTypedSqlPool; readonly client?: never }

interface CheckedPool {
  connect(): Promise<PooledClient & { getTransactionStatus(): string | null }>
}

/** A pool grants exclusive ownership of a checked operation's lease. */
export function nodePostgres(connection: {
  readonly pool: CheckedPool
  readonly client?: never
}): PostgresExecutor & DatabaseAdapter & ScopedDatabaseAdapter
/** The caller owns transactions, deadlines, connection lifetime, and exclusive access to a supplied client. */
export function nodePostgres(connection: Connection): PostgresExecutor
export function nodePostgres(connection: Connection): PostgresExecutor {
  if (connection.client && connection.pool) throw new TypeError('Supply either a client or a pool.')
  if (connection.client) return createPostgresExecutor((request) => executeOnClient(connection.client, request))
  const profiles = new WeakMap<PooledClient, Timeouts>()
  return createPostgresExecutor(
    async (request) => {
      let client: PooledClient
      try {
        client = await connection.pool.connect()
      } catch (error) {
        throw new PgExecutionError('Could not acquire a PostgreSQL pool client.', 'transport', 'notExecuted', error)
      }
      let discard = true
      try {
        profiles.delete(client)
        const value = await executeOnClient(client, request)
        discard = Boolean(client.getTransactionStatus && client.getTransactionStatus() !== 'I')
        return value
      } finally {
        client.release(discard)
      }
    },
    {
      acquire: () => acquire(connection.pool, profiles),
      acquireFor: (scope) => acquire(connection.pool, profiles, scope),
    }
  )
}
