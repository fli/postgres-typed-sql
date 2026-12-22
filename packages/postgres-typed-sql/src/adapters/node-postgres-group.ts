import type { Query } from 'pg'
import type { OperationRequest, PostgresRejection } from '../database-execution.js'
import type {
  NodePostgresTypedSqlClient,
  NodePostgresTypedSqlQueryConfig,
  NodePostgresTypedSqlQueryResult,
} from './node-postgres.js'
import { applyBudget, bindBudget } from './node-postgres-pin.js'
import { confirmedTags } from './node-postgres-timeouts.js'

export interface GroupClient {
  query<T extends { submit(connection: unknown): void }>(query: T): T
}

interface Step {
  readonly text: string
  readonly tag: string
  readonly values?: (string | null)[]
}

export function rollbackReply(): PostgresRejection {
  return { kind: 'rejected', cause: new Error('PostgreSQL answered COMMIT with ROLLBACK.') }
}

// pg reports backend ErrorResponse packets as DatabaseError. Network and local
// errors also carry codes. Only a definitive backend ERROR establishes rejection.
export function serverRejection(cause: unknown): PostgresRejection {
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

export function groupExecutor(client: NodePostgresTypedSqlClient, config: NodePostgresTypedSqlQueryConfig) {
  // Use the checked-out driver's own Query class, including when pg is installed
  // more than once. Keep the optional driver out of the runtime import graph.
  const driver = client.constructor
  if (!driver || !('Query' in driver) || typeof driver.Query !== 'function')
    throw new TypeError('Transaction affinity requires a pg client with pg.Query support.')
  const DriverQuery = driver.Query as typeof Query

  return async function execute(
    request: OperationRequest,
    budget: number | undefined,
    commit: boolean
  ): Promise<NodePostgresTypedSqlQueryResult | PostgresRejection> {
    const steps: Step[] = []
    if (commit && request.access === 'read') steps.push({ text: 'SET TRANSACTION READ ONLY', tag: 'SET' })
    if (budget !== undefined) {
      steps.push({ text: bindBudget, values: [String(budget)], tag: 'SELECT' }, { text: applyBudget, tag: 'DO' })
    }
    const operation = steps.length
    steps.push({ text: request.text, values: [...request.values], tag: request.command.toUpperCase() })
    if (commit) steps.push({ text: 'COMMIT', tag: 'COMMIT' })

    // The public pg Submittable hook lets these unnamed portals share one Sync.
    // Independent query() calls would let a later command run after setup failed.
    let completed = 0
    function advance() {
      completed++
    }
    let detach: (() => void) | undefined
    let replies: unknown
    try {
      replies = await new Promise<unknown>((resolve, reject) => {
        const query = new DriverQuery(config, (error, results: unknown) => {
          if (error) reject(error)
          else resolve(Array.isArray(results) ? results : [results])
        })
        query.submit = (connection) => {
          connection.on('commandComplete', advance)
          detach = () => connection.removeListener('commandComplete', advance)
          const { stream } = connection
          stream.cork()
          try {
            for (const { text, values = [] } of steps) {
              connection.parse({ name: '', text, types: [] }, true)
              connection.bind({ values }, true)
              connection.describe({ type: 'P', name: '' }, true)
              connection.execute({}, true)
            }
            connection.sync()
          } catch (cause) {
            // Never append Sync or another query after a partial submission.
            stream.destroy()
            reject(cause)
          } finally {
            stream.uncork()
          }
        }
        const submitted = (client as NodePostgresTypedSqlClient & GroupClient).query(query)
        if (submitted !== query)
          void Promise.resolve(submitted).then((value) => {
            if (value !== query) reject(new TypeError('The pg client must forward Submittable queries.'))
          }, reject)
      })
    } catch (cause) {
      const rejection = serverRejection(cause)
      // Application code can raise the same SQLSTATE. Only the budget block
      // establishes an admission timeout.
      if (steps[completed]?.tag === 'DO' && rejection.sqlState === 'PZ001')
        return { ...rejection, cause: new DOMException('Insufficient PostgreSQL execution time.', 'TimeoutError') }
      return rejection
    } finally {
      detach?.()
    }
    if (!Array.isArray(replies) || replies.length !== steps.length)
      throw new Error('Incomplete PostgreSQL transaction reply.')
    if (commit && replies[operation + 1]?.command === 'ROLLBACK') return rollbackReply()
    if (
      !confirmedTags(
        replies,
        steps.map((step) => step.tag)
      )
    )
      throw new Error('PostgreSQL did not confirm the expected transaction commands.')
    return replies[operation]
  }
}
