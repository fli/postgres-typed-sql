import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { createDatabase, nodePostgres, type NodePostgresTypedSqlQueryConfig } from '../src/adapters/node-postgres.js'
import { input, insert } from './operation-test-support.js'

const profile = [
  ['transaction_timeout', '0'],
  ['statement_timeout', '250'],
  ['lock_timeout', '50'],
]
const scope = () => ({ deadlineAt: performance.now() + 5000 })

test('scoped pg leases fail closed on an unavailable profile or an incomplete setup', async () => {
  for (const failure of ['missing', 'malformed', 'wrongTag', 'incomplete', 'wrongStatus']) {
    let status = 'I'
    const queries: string[] = []
    const releases: unknown[] = []
    const adapter = nodePostgres({
      pool: {
        async connect() {
          return {
            getTransactionStatus: () => status,
            async query({ text }: NodePostgresTypedSqlQueryConfig) {
              queries.push(text)
              if (queries.length === 1) {
                const rows =
                  failure === 'missing'
                    ? profile.slice(1)
                    : failure === 'malformed'
                      ? [...profile.slice(1), ['transaction_timeout', '100ms']]
                      : profile
                return { command: 'SELECT', rows, fields: [], rowCount: rows.length }
              }
              status = failure === 'wrongStatus' ? 'I' : 'T'
              const replies = ['BEGIN', 'SET', 'SET', 'SET', 'SET']
              if (failure === 'wrongTag') replies[2] = 'ROLLBACK'
              if (failure === 'incomplete') replies.pop()
              // pg returns an array for a multi-statement simple query.
              return Object.assign(
                replies.map((command) => ({ command })),
                { rows: [], fields: [], rowCount: null }
              )
            },
            release(discard?: boolean | Error) {
              releases.push(discard)
            },
          }
        },
      },
    })
    const outcome = await createDatabase(adapter, scope()).execute(insert, input)
    assert.equal(outcome.kind, 'notCommitted')
    const failedCheckout = failure === 'missing' || failure === 'malformed'
    assert.equal(outcome.error.phase, failedCheckout ? 'acquire' : 'begin')
    assert.equal(queries.length, failedCheckout ? 1 : 2)
    if (!failedCheckout)
      assert.match(queries[1] ?? '', /^BEGIN; .*statement_timeout = 250; SET LOCAL lock_timeout = 50$/u)
    assert.deepEqual(releases, [true])
  }
})

test('pg releases a late checkout without querying it and discards a cancelled settings query', async () => {
  for (const stage of ['checkout', 'profile']) {
    const controller = new AbortController()
    let requests = 0
    const releases: unknown[] = []
    const adapter = nodePostgres({
      pool: {
        async connect() {
          if (stage === 'checkout') controller.abort()
          return {
            getTransactionStatus: () => 'I',
            query(): Promise<never> {
              requests++
              controller.abort()
              return new Promise(() => {})
            },
            release(discard?: boolean | Error) {
              releases.push(discard)
            },
          }
        },
      },
    })
    const outcome = await createDatabase(adapter, { ...scope(), signal: controller.signal }).execute(insert, input)
    await setImmediate()
    assert.equal(outcome.kind, 'notCommitted')
    assert.equal(outcome.error.phase, 'acquire')
    assert.equal(requests, stage === 'checkout' ? 0 : 1)
    assert.deepEqual(releases, [stage === 'profile'])
    assert.deepEqual(getEventListeners(controller.signal, 'abort'), [])
  }
})
