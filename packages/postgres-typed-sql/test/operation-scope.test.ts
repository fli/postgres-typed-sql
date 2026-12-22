import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import {
  createDatabase,
  type Database,
  type DatabaseAdapter,
  type DatabaseConnection,
  type DatabaseScope,
  type OperationResponse,
  type ScopedDatabaseAdapter,
  type WriteResult,
} from '../src/runtime.js'
import {
  checked,
  input,
  insert,
  invalid,
  isolated,
  read,
  rejection,
  success,
  type Row,
} from './operation-test-support.js'

function typedScope(legacy: DatabaseAdapter, scoped: ScopedDatabaseAdapter, signal: AbortSignal) {
  const db: Database = createDatabase(scoped, { deadlineAt: performance.now() + 200, signal })
  const write: Promise<WriteResult<Row, true>> = db.execute(checked, input)
  // @ts-expect-error A zero-argument acquire() cannot silently ignore deadlines.
  createDatabase(legacy, { deadlineAt: 10 })
  // @ts-expect-error A scoped-only adapter requires a scope.
  createDatabase(scoped)
  // @ts-expect-error A signal does not supply a deadline.
  createDatabase(scoped, { signal })
  // @ts-expect-error The caller cannot change the budget of a bound database.
  db.execute(checked, input, { deadlineAt: 100 })
  return write
}
void typedScope

function scope(controller = new AbortController()): DatabaseScope {
  return { deadlineAt: performance.now() + 5000, signal: controller.signal }
}
function pending<T>() {
  return new Promise<T>(() => {})
}

test('scope binding checks capabilities and snapshots a finite deadline without checking out a connection', async () => {
  const config = { deadlineAt: performance.now() + 5000 }
  const initial = config.deadlineAt
  const calls: boolean[] = []
  const adapter: ScopedDatabaseAdapter = {
    async acquireFor(bound, plan) {
      assert.ok(Object.isFrozen(bound))
      assert.equal(bound.deadlineAt, initial)
      assert.equal(plan, insert.operation)
      return {
        async execute() {
          return success
        },
        release(discard) {
          calls.push(discard)
        },
      }
    },
  }
  for (const deadlineAt of [Infinity, -Infinity, NaN])
    assert.throws(() => createDatabase(adapter, { deadlineAt }), /finite/u)
  // @ts-expect-error The runtime rejects malformed signals from JavaScript.
  assert.throws(() => createDatabase(adapter, { ...config, signal: {} }), /AbortSignal/u)
  // @ts-expect-error Runtime check for a legacy adapter.
  assert.throws(() => createDatabase({ acquire() {} }, config), /acquireFor/u)
  const db = createDatabase(adapter, config)
  config.deadlineAt = 0
  assert.deepEqual(calls, [])
  assert.deepEqual(await db.execute(insert, input), { kind: 'completed', value: input })
  assert.deepEqual(calls, [false])
})

test('expiry or cancellation before and during encoding prevents checkout', async () => {
  const controller = new AbortController()
  let encoded = 0
  let acquired = 0
  const adapter = {
    async acquireFor(): Promise<never> {
      acquired++
      throw Error('unexpected checkout')
    },
  }
  const params = {
    get id() {
      encoded++
      controller.abort()
      return input.id
    },
  }
  const expired = createDatabase(adapter, { deadlineAt: performance.now() })
  const result = await expired.execute(insert, params)
  assert.equal(result.kind, 'notCommitted')
  assert.equal(result.error.phase, 'acquire')
  assert.ok(result.error.cause instanceof DOMException && result.error.cause.name === 'TimeoutError')
  assert.equal(encoded, 0)
  const db = createDatabase(adapter, scope(controller))
  const cancelled = await db.execute(insert, params)
  assert.equal(cancelled.kind, 'notCommitted')
  assert.equal(cancelled.error.cause, controller.signal.reason)
  assert.equal((await db.execute(read)).kind, 'failed')
  assert.equal((await db.execute(insert, params)).kind, 'notCommitted')
  assert.equal(encoded, 1)
  assert.equal(acquired, 0)
  assert.deepEqual(getEventListeners(controller.signal, 'abort'), [])
})

test('a late checkout is returned unused exactly once, including when its cleanup fails', async () => {
  let grant: (lease: DatabaseConnection) => void = () => assert.fail('missing checkout')
  const controller = new AbortController()
  const calls: string[] = []
  const db = createDatabase(
    {
      acquireFor: () =>
        new Promise((resolve) => {
          grant = resolve
        }),
    },
    scope(controller)
  )
  const attempt = db.execute(insert, input)
  controller.abort()
  const outcome = await attempt
  assert.equal(outcome.kind, 'notCommitted')
  assert.equal(outcome.error.phase, 'acquire')
  assert.deepEqual(getEventListeners(controller.signal, 'abort'), [])
  grant({
    async execute() {
      calls.push('unsafe')
      return success
    },
    async release(discard) {
      calls.push(discard ? 'discard' : 'reuse')
      throw Error('late cleanup')
    },
  })
  await setImmediate()
  assert.deepEqual(calls, ['reuse'])
})

test('deadline covers the pool queue even without a request signal', async () => {
  const db = createDatabase({ acquireFor: () => pending() }, { deadlineAt: performance.now() + 30 })
  const outcome = await db.execute(insert, input)
  assert.equal(outcome.kind, 'notCommitted')
  assert.equal(outcome.error.phase, 'acquire')
  assert.ok(outcome.error.cause instanceof DOMException && outcome.error.cause.name === 'TimeoutError')
})

test('cancellation during a driver call follows the last possible decision and retires the lease', async () => {
  for (const [op, phase, expected, trace] of [
    [insert, 'execute', 'commitUnknown', ['execute', 'discard']],
    [checked, 'begin', 'notCommitted', ['begin', 'discard']],
    [checked, 'execute', 'notCommitted', ['begin', 'execute', 'discard']],
    [isolated, 'commit', 'commitUnknown', ['begin', 'execute', 'commit', 'discard']],
    [checked, 'commit', 'commitUnknown', ['begin', 'execute', 'commit', 'discard']],
  ] as const) {
    const calls: string[] = []
    const controller = new AbortController()
    const reason = Error('request cancelled')
    function step<T>(name: string, reply: T) {
      calls.push(name)
      if (phase !== name) return Promise.resolve(reply)
      controller.abort(reason)
      return pending<T>()
    }
    const db = createDatabase(
      {
        async acquireFor() {
          return {
            execute: () => step('execute', success),
            transaction: {
              begin: () => step('begin', undefined),
              commit: () => step('commit', { kind: 'committed' } as const),
              rollback: () => step('rollback', undefined),
            },
            release(discard) {
              calls.push(discard ? 'discard' : 'reuse')
            },
          }
        },
      },
      scope(controller)
    )
    const outcome = await db.execute(op, input)
    assert.equal(outcome.kind, expected)
    assert.equal(outcome.error.phase, phase)
    assert.equal(outcome.error.cause, reason)
    assert.deepEqual(calls, trace)
    assert.deepEqual(getEventListeners(controller.signal, 'abort'), [])
  }
})

test('an adapter may require setup but cannot alter validation or silently downgrade a plan', async () => {
  for (const op of [insert, checked]) {
    const calls: string[] = []
    const db = createDatabase(
      {
        async acquireFor() {
          return {
            requiresSetup: true,
            async execute() {
              calls.push('execute')
              return invalid
            },
            transaction: {
              async begin(isolation) {
                calls.push(isolation)
              },
              async commit() {
                calls.push('commit')
                return { kind: 'committed' }
              },
              async rollback() {
                calls.push('rollback')
              },
            },
            release(discard) {
              calls.push(discard ? 'discard' : 'reuse')
            },
          }
        },
      },
      scope()
    )
    const outcome = await db.execute(op, input)
    assert.equal(outcome.kind, op === insert ? 'committedWithoutResult' : 'notCommitted')
    assert.deepEqual(calls, [op.operation.isolation, 'execute', op === insert ? 'commit' : 'rollback', 'reuse'])
  }
  const calls: boolean[] = []
  const insufficient = createDatabase(
    {
      async acquireFor() {
        return {
          requiresSetup: true,
          async execute() {
            return success
          },
          release(discard) {
            calls.push(discard)
          },
        }
      },
    },
    scope()
  )
  const outcome = await insufficient.execute(insert, input)
  assert.equal(outcome.kind, 'notCommitted')
  assert.equal(outcome.error.phase, 'contract')
  assert.deepEqual(calls, [false])
})

test('recheck the clock after synchronous work, withhold COMMIT and preserve a confirmed decision', async (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  for (const [op, phase, expected, discard] of [
    [insert, 'acquire', 'notCommitted', false],
    [insert, 'execute', 'completed', false],
    [checked, 'begin', 'notCommitted', true],
    [checked, 'execute', 'notCommitted', true],
    [checked, 'commit', 'completed', false],
  ] as const) {
    now = 0
    const calls: string[] = []
    function step(name: string) {
      calls.push(name)
      if (name === phase) now = 1000
    }
    const db = createDatabase(
      {
        async acquireFor() {
          step('acquire')
          return {
            async execute() {
              step('execute')
              return success
            },
            transaction: {
              async begin() {
                step('begin')
              },
              async commit() {
                step('commit')
                return { kind: 'committed' }
              },
              async rollback() {
                step('rollback')
              },
            },
            release(retire) {
              assert.equal(retire, discard)
              step('release')
            },
          }
        },
      },
      { deadlineAt: 500 }
    )
    const outcome = await db.execute(op, input)
    assert.equal(outcome.kind, expected)
    assert.equal(calls.at(-2), phase)
    assert.equal(calls.at(-1), 'release')
  }
})

test('an interrupted rollback or asynchronous release remains secondary to the decision', async () => {
  for (const response of [success, rejection] satisfies OperationResponse[]) {
    const controller = new AbortController()
    const released: boolean[] = []
    const db = createDatabase(
      {
        async acquireFor() {
          return {
            async execute() {
              return response
            },
            transaction: {
              async begin() {},
              async commit() {
                return { kind: 'committed' }
              },
              rollback() {
                controller.abort()
                return pending()
              },
            },
            release(discard) {
              released.push(discard)
              if (!discard) {
                controller.abort()
                return pending<void>()
              }
            },
          }
        },
      },
      scope(controller)
    )
    const outcome = await db.execute(checked, input)
    assert.equal(outcome.kind, response === success ? 'completed' : 'notCommitted')
    assert.deepEqual(released, [response === rejection])
    assert.equal(outcome.cleanupErrors?.[0]?.phase, response === success ? 'release' : 'rollback')
    assert.deepEqual(getEventListeners(controller.signal, 'abort'), [])
  }
})

test('registration fails before checkout and listener cleanup cannot overwrite success', async () => {
  for (const failure of ['subscribe', 'unsubscribe']) {
    const calls: string[] = []
    const cause = Error(failure)
    const db = createDatabase(
      {
        async acquireFor() {
          calls.push('checkout')
          return {
            async execute() {
              calls.push('execute')
              return success
            },
            release() {
              calls.push('release')
            },
          }
        },
      },
      {
        deadlineAt: performance.now() + 5000,
        signal: {
          aborted: false,
          addEventListener() {
            if (failure === 'subscribe') throw cause
          },
          removeEventListener() {
            if (failure === 'unsubscribe') throw cause
          },
        },
      }
    )
    const result = await db.execute(insert, input)
    if (failure === 'subscribe') {
      assert.equal(result.kind, 'notCommitted')
      assert.equal(result.error.cause, cause)
      assert.deepEqual(calls, [])
    } else {
      assert.deepEqual(result, { kind: 'completed', value: input, cleanupErrors: [{ phase: 'release', cause }] })
      assert.deepEqual(calls, ['checkout', 'execute', 'release'])
    }
  }
})

test('a caller can cancel with a null reason', async () => {
  const controller = new AbortController()
  const db = createDatabase({ acquireFor: () => pending() }, scope(controller))
  const attempt = db.execute(read)
  controller.abort(null)
  const outcome = await attempt
  assert.equal(outcome.kind, 'failed')
  assert.equal(outcome.error.cause, null)
})
