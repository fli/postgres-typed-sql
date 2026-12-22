import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Client, Pool } from 'pg'
import { createDatabase, nodePostgres } from '../src/adapters/node-postgres.js'
import { pinTransaction } from '../src/adapters/node-postgres-pin.js'
import { checked, input, insert, isolated, read } from './operation-test-support.js'

const scope = () => ({ deadlineAt: performance.now() + 5000 })
const connectionString = process.env.POSTGRES_TYPED_SQL_TEST_URL

test('transaction affinity requires a pool with status and Submittable support', async () => {
  const client = new Client()
  const pool = new Pool()
  try {
    // @ts-expect-error A caller-owned client does not grant a transaction lease.
    assert.throws(() => nodePostgres({ client, affinity: 'transaction' }), /affinity/u)
    // @ts-expect-error A typo must never opt a pooled deployment into session caching.
    assert.throws(() => nodePostgres({ pool, affinity: 'transactions' }), /affinity/u)
    let discarded = false
    const wrapper = {
      async connect() {
        return {
          getTransactionStatus: () => 'I',
          async query() {
            throw new Error('unexpected query')
          },
          release(discard?: boolean | Error) {
            discarded = Boolean(discard)
          },
        }
      },
    }
    // @ts-expect-error A config-only wrapper cannot transmit a group with a single Sync.
    const adapter = nodePostgres({ pool: wrapper, affinity: 'transaction' })
    const result = await createDatabase(adapter, scope()).execute(insert, input)
    assert.equal(result.kind, 'notCommitted')
    assert.equal(result.error.phase, 'acquire')
    assert.match(String(result.error.cause), /pg.Query/u)
    assert.ok(discarded)
  } finally {
    await pool.end()
  }
})

test('pinning verifies the settings, units and actual isolation before work', async () => {
  const show = (name: string, value: string) => ({
    command: 'SHOW',
    fields: [{ name, format: 'text' }],
    rows: [[value]],
  })
  const begin = { command: 'BEGIN' }
  const tx = show('transaction_timeout', '1min')
  const st = show('statement_timeout', '1h')
  const lk = show('lock_timeout', '1d')
  const isolation = show('transaction_isolation', 'read committed')
  const pin = (replies: unknown) => pinTransaction(scope(), 'BEGIN', 'read committed', async () => replies)
  for (const replies of [
    [begin, tx, st, lk],
    [{ command: 'COMMIT' }, tx, st, lk, isolation],
    [begin, tx, lk, st, isolation],
    [begin, { ...tx, rows: [['1s'], ['2s']] }, st, lk, isolation],
    [begin, { ...tx, fields: [{ name: 'transaction_timeout', format: 'binary' }] }, st, lk, isolation],
    [begin, tx, st, lk, show('transaction_isolation', 'serializable')],
    ...['', '-1', '1', '1.5s', '0ms', '2us', '2147483648ms', '25d'].map((text) => [
      begin,
      show('transaction_timeout', text),
      st,
      lk,
      isolation,
    ]),
  ])
    await assert.rejects(pin(replies))
  assert.ok((await pin([begin, tx, st, lk, isolation])).budget)
  assert.deepEqual(await pin([begin, show('transaction_timeout', '2s'), st, lk, isolation]), {})
})

test(
  'transaction pooling on PostgreSQL verifies each backend and groups only authorized commands',
  {
    skip: !connectionString,
  },
  async (t) => {
    const schema = `pooled_${randomUUID().replaceAll('-', '')}`
    const observer = new Client({ connectionString })
    await observer.connect()
    const pool = new Pool({
      connectionString,
      max: 1,
      async onConnect(client) {
        await client.query(`SET search_path=${schema}; SET transaction_timeout='15s'`)
      },
    })
    t.after(async () => {
      try {
        await pool.end()
        await observer.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      } finally {
        await observer.end()
      }
    })
    await observer.query(`
    CREATE SCHEMA ${schema};
    CREATE SEQUENCE ${schema}.attempts;
    CREATE TABLE ${schema}.item(
      id integer primary key, tx text default current_setting('transaction_timeout'),
      st text default current_setting('statement_timeout'), lk text default current_setting('lock_timeout'),
      isolation text default current_setting('transaction_isolation')
    );
    CREATE FUNCTION ${schema}.observe() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM nextval('${schema}.attempts');
      IF new.id = -1 THEN RETURN NULL; END IF;
      IF new.id = -2 THEN RAISE EXCEPTION 'application error' USING errcode = 'PZ001'; END IF;
      RETURN new;
    END $$;
    CREATE TRIGGER observe BEFORE INSERT ON ${schema}.item FOR EACH ROW EXECUTE FUNCTION ${schema}.observe();
  `)
    const saved = async (id: number) => (await observer.query(`SELECT * FROM ${schema}.item WHERE id=$1`, [id])).rows[0]
    const attempts = async () => (await observer.query(`SELECT last_value FROM ${schema}.attempts`)).rows[0].last_value
    const tags: string[] = []
    const states: string[] = []
    const release: boolean[] = []
    pool.on('connect', (client) => {
      client.connection.on('readyForQuery', ({ status }) => states.push(status))
      client.connection.on('commandComplete', ({ text }) => tags.push(text.split(' ')[0]))
    })
    pool.on('release', (error) => release.push(Boolean(error)))
    const adapter = nodePostgres({ pool, affinity: 'transaction' })
    function db() {
      tags.length = states.length = release.length = 0
      return createDatabase(adapter, scope())
    }
    const start = ['BEGIN', 'SHOW', 'SHOW', 'SHOW', 'SHOW']
    const budget = ['SELECT', 'DO']
    await t.test('default writes and reads take two exchanges even when the timeout needs tightening', async () => {
      await pool.query("SET statement_timeout='1s'; SET lock_timeout='150ms'")
      assert.deepEqual(await db().execute(insert, input), { kind: 'completed', value: input })
      assert.deepEqual(tags, [...start, ...budget, 'INSERT', 'COMMIT'])
      assert.deepEqual(states, ['T', 'I'])
      assert.deepEqual(release, [false])
      const row = await saved(3)
      assert.ok(Number.parseInt(row.tx) > 0 && Number.parseInt(row.tx) <= 4500)
      assert.equal(row.st, '1s')
      assert.equal(row.lk, '150ms')
      assert.equal((await pool.query('SHOW transaction_timeout')).rows[0].transaction_timeout, '15s')
      assert.deepEqual(await db().execute(read), { kind: 'completed', value: input })
      assert.deepEqual(tags, [...start, 'SET', ...budget, 'SELECT', 'COMMIT'])
      assert.deepEqual(states, ['T', 'I'])
      await pool.query("SET transaction_timeout='2s'")
      assert.equal((await db().execute(insert, { id: 4 })).kind, 'completed')
      assert.deepEqual(tags, [...start, 'INSERT', 'COMMIT'])
      assert.equal((await saved(4)).tx, '2s')
      await pool.query('SET transaction_timeout=0')
      assert.equal((await db().execute(insert, { id: 5 })).kind, 'completed')
      assert.deepEqual(tags, [...start, ...budget, 'INSERT', 'COMMIT'])
      assert.notEqual((await saved(5)).tx, '0')
    })

    await t.test(
      'client validation gets a separate decision and stronger isolation takes no early snapshot',
      async () => {
        assert.equal((await db().execute(checked, { id: 6 })).kind, 'completed')
        assert.deepEqual(tags, [...start, ...budget, 'INSERT', 'COMMIT'])
        assert.deepEqual(states, ['T', 'T', 'I'])
        const invalid = await db().execute(checked, { id: -1 })
        assert.equal(invalid.kind, 'notCommitted')
        assert.equal(invalid.error.phase, 'decode')
        assert.deepEqual(tags, [...start, ...budget, 'INSERT', 'ROLLBACK'])
        assert.deepEqual(states, ['T', 'T', 'I'])
        const durable = await db().execute(insert, { id: -1 })
        assert.equal(durable.kind, 'committedWithoutResult')
        assert.deepEqual(tags, [...start, ...budget, 'INSERT', 'COMMIT'])
        assert.equal((await db().execute(isolated, { id: 7 })).kind, 'completed')
        assert.deepEqual(tags, [...start, 'SET', 'SET', 'SET', 'SET', 'INSERT', 'COMMIT'])
        assert.deepEqual(states, ['T', 'T', 'T', 'I'])
        assert.equal((await saved(7)).isolation, 'serializable')
        await pool.query("SET default_transaction_isolation='repeatable read'")
        assert.equal((await db().execute(insert, { id: 8 })).kind, 'completed')
        assert.deepEqual(tags, [...start, 'SET', 'SET', 'SET', 'SET', 'INSERT', 'COMMIT'])
        assert.deepEqual(states, ['T', 'T', 'I'])
        assert.equal((await saved(8)).isolation, 'repeatable read')
        await pool.query('RESET default_transaction_isolation')
      }
    )

    await t.test('a server refusal skips the mutation and a matching application SQLSTATE stays distinct', async () => {
      const before = await attempts()
      const client = await pool.connect()
      const { connection } = client
      const bind = connection.bind.bind(connection)
      // Force an exhausted budget on the server, independent of CI scheduling.
      t.mock.method(
        connection,
        'bind',
        (config: Parameters<typeof bind>[0], more: boolean) => {
          bind({ ...config, values: ['1'] }, more)
        },
        { times: 1 }
      )
      client.release()
      const refused = await db().execute(insert, { id: 9 })
      assert.equal(refused.kind, 'notCommitted')
      assert.equal(refused.error.sqlState, 'PZ001')
      assert.equal((refused.error.cause as Error).name, 'TimeoutError')
      assert.deepEqual(tags, [...start, 'SELECT'])
      assert.deepEqual(release, [true])
      assert.equal(await attempts(), before)
      assert.equal(await saved(9), undefined)
      const application = await db().execute(insert, { id: -2 })
      assert.equal(application.kind, 'notCommitted')
      assert.equal(application.error.sqlState, 'PZ001')
      assert.match(String(application.error.cause), /application error/u)
      assert.equal(Number(await attempts()), Number(before) + 1)
      assert.deepEqual(release, [true])
    })

    await t.test('cancelling the pin discards the transaction without submitting the write', async () => {
      const before = await attempts()
      const client = await pool.connect()
      const controller = new AbortController()
      client.connection.once('readyForQuery', () => controller.abort())
      client.release()
      tags.length = release.length = 0
      const result = await createDatabase(adapter, { ...scope(), signal: controller.signal }).execute(insert, {
        id: 10,
      })
      assert.equal(result.kind, 'notCommitted')
      assert.equal(result.error.phase, 'acquire')
      assert.deepEqual(tags, start)
      assert.equal(await attempts(), before)
      assert.deepEqual(release, [true])
      assert.equal((await db().execute(insert, { id: 10 })).kind, 'completed')
    })

    await t.test('a non-idle lease after a confirmed grouped commit affects cleanup only', async () => {
      const client = await pool.connect()
      client.connection.once('readyForQuery', () => {
        client.connection.once('readyForQuery', () => {
          t.mock.method(client, 'getTransactionStatus', () => 'T')
        })
      })
      client.release()
      const result = await db().execute(insert, { id: 12 })
      assert.equal(result.kind, 'completed')
      assert.equal(result.cleanupErrors?.[0]?.phase, 'release')
      assert.deepEqual(release, [true])
      assert.ok(await saved(12))
    })

    await t.test('a confirmed grouped commit survives release failure', async () => {
      const faulty = {
        async connect() {
          const client = await pool.connect()
          const release = client.release.bind(client)
          client.release = (error) => {
            release(error)
            throw new Error('cleanup failed')
          }
          return client
        },
      }
      const database = createDatabase(nodePostgres({ pool: faulty, affinity: 'transaction' }), scope())
      const result = await database.execute(insert, { id: 11 })
      assert.equal(result.kind, 'completed')
      assert.match(String(result.cleanupErrors?.[0]?.cause), /cleanup failed/u)
      assert.ok(await saved(11))
    })
  }
)
