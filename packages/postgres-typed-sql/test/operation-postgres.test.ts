import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { Client, Pool } from 'pg'
import ts from 'typescript'

import {
  createDatabase,
  nodePostgres,
  type NodePostgresTypedSqlQueryConfig,
  type TypedSqlOperation,
} from '../src/adapters/node-postgres.js'
import type { PgJson } from '../src/values.js'
import { createMinimalFixture, generateFixture } from './generator-test-support.js'

const connectionString = process.env.POSTGRES_TYPED_SQL_TEST_URL

type Save = TypedSqlOperation<{ id: number }, { reply: PgJson<{ accepted: boolean }> }, 'write', 'one'>
type Snapshot = TypedSqlOperation<Record<string, never>, { level: string; read_only: string }, 'read', 'one'>

test('generated operations own the decision and the lease on PostgreSQL', { skip: !connectionString }, async (t) => {
  const schema = `operation_${randomUUID().replaceAll('-', '')}`
  const setup = `create schema ${schema};
    create table ${schema}.parent(id int primary key);
    create table ${schema}.attempt(
      id int primary key,
      parent int references ${schema}.parent(id) deferrable initially deferred
    );
    create function ${schema}.save(k integer) returns jsonb language plpgsql as $$
    begin
      insert into ${schema}.attempt values (k, case when k in (5, 6) then k end);
      if k = 41 then perform pg_sleep(2); end if;
      if k < 0 then return '{"accepted":"bad"}'; end if;
      if k = 0 then raise exception 'stale input' using errcode = '40001'; end if;
      return jsonb_build_object('accepted', k <> 1);
    end
    $$;
    create function ${schema}.delay_decision() returns trigger language plpgsql as $$
    begin
      perform pg_sleep(3);
      return new;
    end
    $$;
    create constraint trigger delayed after insert on ${schema}.attempt
      deferrable initially deferred for each row when (new.id = 42)
      execute function ${schema}.delay_decision();
    create function ${schema}.wrapped_save(k integer) returns jsonb language sql stable
      as $$ select ${schema}.save(k) $$;`
  const sql = `select ${schema}.save(:id::int) as reply`
  const root = await createMinimalFixture(setup, sql)
  t.after(() => rm(root, { recursive: true, force: true }))
  const snapshotSql = `-- @isolation repeatable read
    select current_setting('transaction_isolation') as level, current_setting('transaction_read_only') as read_only`
  await writeFile(join(root, 'queries/checked.typed.sql'), `-- @validateBeforeCommit\n${sql}`)
  await writeFile(join(root, 'queries/snapshot.typed.sql'), snapshotSql)
  await writeFile(join(root, 'queries/pinned.typed.sql'), snapshotSql.replace('repeatable read', 'read committed'))
  await writeFile(join(root, 'queries/wrapped.typed.sql'), `select ${schema}.wrapped_save(:id::int) as reply`)
  await generateFixture(root, {
    operations: ['queries'],
    imports: { runtime: new URL('../src/runtime.js', import.meta.url).href },
    jsonbFunctionContracts: [
      { schema, name: 'save', argumentTypes: ['int4'], returns: { object: { accepted: 'boolean' } } },
    ],
  })
  async function load(name: string) {
    const source = await readFile(join(root, `queries/${name}.typed-sql.ts`), 'utf8')
    const file = join(root, name + '.mjs')
    await writeFile(file, ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText)
    const generated = await import(pathToFileURL(file).href)
    assert.deepEqual(Object.keys(generated), [name])
    return generated[name] as unknown
  }
  const save = (await load('query')) as Save
  const checked = (await load('checked')) as Save
  const snapshot = (await load('snapshot')) as Snapshot
  assert.equal(save.access, 'write')
  assert.equal(snapshot.access, 'read')
  const observer = new Client({ connectionString })
  await observer.connect()
  t.after(async () => {
    try {
      await observer.query(`drop schema if exists ${schema} cascade`)
    } finally {
      await observer.end()
    }
  })
  await observer.query(setup)
  const pool = new Pool({ connectionString, max: 1 })
  t.after(() => pool.end())
  const db = createDatabase(nodePostgres({ pool }))
  async function persisted(id: number) {
    return (await observer.query(`select from ${schema}.attempt where id=$1`, [id])).rowCount === 1
  }

  await t.test(
    'the adapter reads session limits once and tightens them locally without weakening the operation',
    async () => {
      const queries: string[] = []
      const bounded = new Pool({ connectionString, max: 1 })
      const client = await bounded.connect()
      const transport = {
        getTransactionStatus: () => client.getTransactionStatus(),
        async query(config: NodePostgresTypedSqlQueryConfig) {
          queries.push(config.text)
          return client.query(config)
        },
        release(discard?: boolean | Error) {
          assert.equal(discard, false)
        },
      }
      try {
        await client.query("set transaction_timeout='15s'; set statement_timeout='8s'; set lock_timeout='1s'")
        const adapter = nodePostgres({
          pool: {
            async connect() {
              return transport
            },
          },
        })
        const scoped = (ms: number) => createDatabase(adapter, { deadlineAt: performance.now() + ms })
        assert.equal((await scoped(30_000).execute(save, { id: 31 })).kind, 'completed')
        assert.match(queries[0] ?? '', /pg_catalog.pg_settings/u)
        assert.equal(queries.length, 2)
        queries.length = 0
        assert.equal((await scoped(30_000).execute(save, { id: 32 })).kind, 'completed')
        assert.equal(queries.length, 1)
        queries.length = 0
        assert.equal((await scoped(5_000).execute(save, { id: 33 })).kind, 'completed')
        assert.equal(queries.length, 3)
        assert.match(
          queries[0] ?? '',
          /^BEGIN; SET LOCAL transaction_timeout = 0; SET LOCAL transaction_timeout = \d+; .*lock_timeout = 1000$/u
        )
        assert.equal(queries[2], 'COMMIT')
        assert.equal(await persisted(33), true)
        assert.deepEqual((await client.query('show transaction_timeout')).rows, [{ transaction_timeout: '15s' }])
        queries.length = 0
        const bad = await scoped(5_000).execute(checked, { id: -3 })
        assert.equal(bad.kind, 'notCommitted')
        assert.equal(bad.error.phase, 'decode')
        assert.equal(await persisted(-3), false)
        assert.equal(queries.length, 3)
        assert.equal(queries[2], 'ROLLBACK')
        queries.length = 0
        assert.deepEqual(await scoped(5_000).execute(snapshot), {
          kind: 'completed',
          value: { level: 'repeatable read', read_only: 'on' },
        })
        assert.match(queries[0] ?? '', /^BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL/u)
      } finally {
        client.release(true)
        await bounded.end()
      }
    }
  )

  await t.test('pooled generated operations keep the validation veto and deferred commit evidence', async () => {
    const adapter = nodePostgres({ pool, affinity: 'transaction' })
    const scoped = () => createDatabase(adapter, { deadlineAt: performance.now() + 5000 })
    assert.deepEqual(await scoped().execute(snapshot), {
      kind: 'completed',
      value: { level: 'repeatable read', read_only: 'on' },
    })
    const durable = await scoped().execute(save, { id: -4 })
    assert.equal(durable.kind, 'committedWithoutResult')
    assert.equal(await persisted(-4), true)
    const vetoed = await scoped().execute(checked, { id: -5 })
    assert.equal(vetoed.kind, 'notCommitted')
    assert.equal(vetoed.error.phase, 'decode')
    assert.equal(await persisted(-5), false)
    for (const [operation, id, phase] of [
      [save, 5, 'execute'],
      [checked, 6, 'commit'],
    ] as const) {
      const failure = await scoped().execute(operation, { id })
      assert.equal(failure.kind, 'notCommitted')
      assert.equal(failure.error.phase, phase)
      assert.equal(failure.error.sqlState, '23503')
      assert.equal(await persisted(id), false)
    }
  })

  await t.test('a STABLE wrapper can call a writer and must preserve write outcomes', async () => {
    const wrapped = (await load('wrapped')) as TypedSqlOperation<{ id: number }, unknown, 'write', 'one'>
    assert.equal(wrapped.access, 'write')
    assert.equal((await db.execute(wrapped, { id: 30 })).kind, 'completed')
    assert.equal(await persisted(30), true)
    assert.equal((await db.execute(wrapped, { id: 30 })).kind, 'notCommitted')
  })

  await t.test('an ordinary server timeout rejects the write, a lost deferred decision stays unknown', async () => {
    const limited = new Pool({ connectionString, max: 1 })
    try {
      await limited.query("set transaction_timeout='20s'; set statement_timeout='150ms'")
      const adapter = nodePostgres({ pool: limited })
      const attempt = (id: number) =>
        createDatabase(adapter, { deadlineAt: performance.now() + 1200 }).execute(save, { id })
      const ordinary = await attempt(41)
      assert.equal(ordinary.kind, 'notCommitted')
      assert.equal(ordinary.error.sqlState, '57014')
      assert.equal(await persisted(41), false)
      assert.equal(limited.idleCount, 1)
      const deferred = await attempt(42)
      assert.equal(deferred.kind, 'commitUnknown')
      assert.equal(deferred.error.phase, 'commit')
      assert.equal(limited.idleCount, 0)
      // A fresh writer to the same unique key waits for any surviving transaction.
      // Visibility alone could race a later commit after the client has stopped waiting.
      await observer.query('begin')
      try {
        const probe = await observer.query(`insert into ${schema}.attempt values (42, null) on conflict do nothing`)
        assert.equal(probe.rowCount, 1)
      } finally {
        await observer.query('rollback')
      }
    } finally {
      await limited.end()
    }
  })

  await t.test('an aborted lock wait retires the active backend before the next checkout', async () => {
    const dedicated = new Pool({ connectionString, max: 1 })
    const pid = async () => (await dedicated.query('select pg_backend_pid() as pid')).rows[0].pid as number
    const controller = new AbortController()
    await observer.query('begin')
    try {
      await observer.query(`insert into ${schema}.attempt values (43, null)`)
      const blocked = await pid()
      const database = createDatabase(nodePostgres({ pool: dedicated }), {
        deadlineAt: performance.now() + 10_000,
        signal: controller.signal,
      })
      const attempt = database.execute(checked, { id: 43 })
      for (let i = 0; ; i++) {
        const waiting = await observer.query('select pg_backend_pid() = any(pg_blocking_pids($1)) as waiting', [
          blocked,
        ])
        if (waiting.rows[0].waiting) break
        assert.ok(i < 200, 'The operation should block on the uncommitted key.')
        await delay(10)
      }
      controller.abort()
      const result = await attempt
      assert.equal(result.kind, 'notCommitted')
      assert.equal(result.error.phase, 'execute')
      assert.equal(dedicated.idleCount, 0)
      assert.notEqual(await pid(), blocked)
    } finally {
      controller.abort()
      await observer.query('rollback')
      await dedicated.end()
    }
    assert.equal(await persisted(43), false)
  })

  await t.test('a rejection can be a decoded, committed business outcome', async () => {
    const result = await db.execute(save, { id: 1 })
    assert.equal(result.kind, 'completed')
    assert.deepEqual(result.value.reply.value, { accepted: false })
    assert.equal(await persisted(1), true)
    const duplicate = await db.execute(save, { id: 1 })
    assert.equal(duplicate.kind, 'notCommitted')
    assert.equal(duplicate.error.sqlState, '23505')
    const stale = await db.execute(checked, { id: 0 })
    assert.equal(stale.kind, 'notCommitted')
    assert.equal(stale.error.sqlState, '40001')
    assert.equal(await persisted(0), false)
  })

  await t.test('the required snapshot and access mode are in force before the query', async () => {
    assert.deepEqual(await db.execute(snapshot), {
      kind: 'completed',
      value: { level: 'repeatable read', read_only: 'on' },
    })
    const other = new Pool({ connectionString, max: 1 })
    try {
      await other.query('set session characteristics as transaction isolation level serializable')
      const level = async () => (await other.query('show transaction_isolation')).rows[0]?.transaction_isolation
      assert.equal(await level(), 'serializable')
      const pinned = (await load('pinned')) as Snapshot
      const result = await createDatabase(nodePostgres({ pool: other })).execute(pinned)
      assert.deepEqual(result, { kind: 'completed', value: { level: 'read committed', read_only: 'on' } })
      assert.equal(await level(), 'serializable')
    } finally {
      await other.end()
    }
  })

  await t.test('the same malformed JSON can be durable or vetoed by generated checks', async () => {
    const durable = await db.execute(save, { id: -1 })
    assert.equal(durable.kind, 'committedWithoutResult')
    assert.equal(durable.error.phase, 'decode')
    assert.equal(await persisted(-1), true)
    const aborted = await db.execute(checked, { id: -2 })
    assert.equal(aborted.kind, 'notCommitted')
    assert.equal(aborted.error.phase, 'decode')
    assert.equal(await persisted(-2), false)
    assert.equal((await db.execute(checked, { id: 2 })).kind, 'completed')
    assert.equal(await persisted(2), true)
  })

  await t.test(
    'a deferred foreign key can reject an implicit or explicit commit after rows were produced',
    async () => {
      for (const [operation, id, phase] of [
        [save, 5, 'execute'],
        [checked, 6, 'commit'],
      ] as const) {
        const result = await db.execute(operation, { id })
        assert.equal(result.kind, 'notCommitted')
        assert.equal(result.error.phase, phase)
        assert.equal(result.error.sqlState, '23503')
        assert.equal(await persisted(id), false)
        assert.equal('value' in result, false)
      }
    }
  )

  function intercept(action: 'before' | 'after' | 'abort' | 'release' | 'dirty' | 'wrongField') {
    const calls: string[] = []
    const releases: boolean[] = []
    const adapter = nodePostgres({
      pool: {
        async connect() {
          const client = await pool.connect()
          if (action === 'dirty') await client.query('begin')
          return {
            getTransactionStatus: () => client.getTransactionStatus(),
            async query(config: NodePostgresTypedSqlQueryConfig) {
              calls.push(config.text)
              const decision = config.text === 'COMMIT' || (calls.length === 1 && !config.text.startsWith('BEGIN'))
              if (decision && action === 'before') throw new Error('connection lost')
              if (decision && action === 'abort') await assert.rejects(client.query('select 1/0'))
              const result = await client.query(config)
              if (decision && action === 'after') throw new Error('connection lost')
              if (action === 'wrongField') return { ...result, fields: [] }
              return result
            },
            release(error?: Error | boolean) {
              releases.push(Boolean(error))
              client.release(error)
              if (action === 'release') throw new Error('release failed')
            },
          }
        },
      },
    })
    return { database: createDatabase(adapter), calls, releases }
  }

  await t.test('a lost decision has both possible durable histories and the lease is discarded', async () => {
    let id = 10
    for (const operation of [save, checked]) {
      for (const action of ['before', 'after'] as const) {
        id++
        const { database, calls, releases } = intercept(action)
        const result = await database.execute(operation, { id })
        assert.equal(result.kind, 'commitUnknown')
        assert.equal(result.error.phase, operation === save ? 'execute' : 'commit')
        assert.equal(await persisted(id), action === 'after')
        assert.equal(calls.length, operation === save ? 1 : 3)
        assert.deepEqual(releases, [true])
      }
    }
  })

  await t.test('an idle connection and a ROLLBACK tag on COMMIT do not establish success', async () => {
    const { database, calls } = intercept('abort')
    const aborted = await database.execute(checked, { id: 20 })
    assert.equal(aborted.kind, 'notCommitted')
    assert.equal(aborted.error.phase, 'commit')
    assert.match(String(aborted.error.cause), /ROLLBACK/u)
    assert.equal(calls.at(-1), 'COMMIT')
    assert.equal(await persisted(20), false)
  })

  await t.test('an invalid field contract cannot erase evidence of implicit commit', async () => {
    const { database } = intercept('wrongField')
    assert.equal((await database.execute(save, { id: 21 })).kind, 'committedWithoutResult')
    assert.equal(await persisted(21), true)
    assert.equal((await database.execute(checked, { id: 22 })).kind, 'notCommitted')
    assert.equal(await persisted(22), false)
  })

  await t.test('a dirty lease is refused before dispatch and discarded', async () => {
    const { database, calls, releases } = intercept('dirty')
    const result = await database.execute(save, { id: 23 })
    assert.equal(result.kind, 'notCommitted')
    assert.equal(result.error.phase, 'acquire')
    assert.deepEqual(calls, [])
    assert.deepEqual(releases, [true])
    assert.equal(await persisted(23), false)
  })

  await t.test('release failures preserve both a confirmed success and a server rejection', async () => {
    const { database } = intercept('release')
    const success = await database.execute(checked, { id: 24 })
    assert.equal(success.kind, 'completed')
    assert.equal(success.cleanupErrors?.[0]?.phase, 'release')
    assert.equal(await persisted(24), true)
    const failure = await database.execute(save, { id: 24 })
    assert.equal(failure.kind, 'notCommitted')
    assert.equal(failure.error.sqlState, '23505')
    assert.equal(failure.cleanupErrors?.[0]?.phase, 'release')
  })
})
