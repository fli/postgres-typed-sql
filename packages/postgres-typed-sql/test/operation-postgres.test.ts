import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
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
      if k < 0 then return '{"accepted":"bad"}'; end if;
      if k = 0 then raise exception 'stale input' using errcode = '40001'; end if;
      return jsonb_build_object('accepted', k <> 1);
    end
    $$;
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

  await t.test('a STABLE wrapper can call a writer and must preserve write outcomes', async () => {
    const wrapped = (await load('wrapped')) as TypedSqlOperation<{ id: number }, unknown, 'write', 'one'>
    assert.equal(wrapped.access, 'write')
    assert.equal((await db.execute(wrapped, { id: 30 })).kind, 'completed')
    assert.equal(await persisted(30), true)
    assert.equal((await db.execute(wrapped, { id: 30 })).kind, 'notCommitted')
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
