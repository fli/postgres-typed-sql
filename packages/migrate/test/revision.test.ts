import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { openImmutableProject } from 'postgres-typed-sql/reader'
import { withClient } from '../src/database.js'
import { classify, history, newMigration, readHistory, suffix } from '../src/history.js'
import { check, refresh, type Revision } from '../src/revision.js'
import { withResources, type Resources } from '../src/resources.js'
import { setTimeout as delay } from 'node:timers/promises'
import { failure, fixture } from './fixtures.js'

test('only the authored tail may move and PostgreSQL determines top-level execution', async (t) => {
  const { root, write } = await fixture(t)
  const file = await newMigration(root, 'add-tags')
  assert.equal(file, 'db/migrations/000001_add-tags.sql')
  await assert.rejects(readHistory(root), failure('EMPTY'))
  const sql = "CREATE TABLE tags(name text); DO $$ BEGIN PERFORM 'COMMIT;'; END $$;"
  await write(file, sql)
  const previous = await readHistory(root)
  assert.equal(previous.steps[0]?.execution.kind, 'transaction')
  const source = {
    file: '000002_lookup.sql',
    sql: '-- TRANSACTION\ncreate unique index concurrently lookup on tags(name);',
  }
  assert.deepEqual(await classify(source), {
    kind: 'concurrent-index',
    index: 'lookup',
    schema: 'public',
    table: 'tags',
  })
  await assert.rejects(classify({ ...source, sql: source.sql + ' drop table tags;' }), failure('INDEX_SHAPE'))
  await assert.rejects(classify({ ...source, sql: 'commit;' }), failure('UNSUPPORTED_SQL'))
  await assert.rejects(history([source]), failure('HISTORY_ORDER'))
  const next = await history([...previous.steps, source])
  assert.equal(suffix(previous, next)[0]?.file, source.file)
  await write(file, sql + '\n')
  const edited = await readHistory(root)
  assert.throws(() => suffix(previous, edited), failure('HISTORY_CHANGED'))
  await write('db/migrations/000001_duplicate.sql', 'select 1')
  await assert.rejects(readHistory(root), failure('HISTORY_ORDER'))
})

test('ANALYZE can collect statistics inside a migration, but VACUUM cannot run there', async (t) => {
  const { root, write } = await fixture(t)
  const file = '000001_stats.sql'
  for (const sql of ['VACUUM tags;', 'VACUUM ANALYZE tags;', 'ANALYZE tags; VACUUM (ANALYZE) tags;']) {
    await assert.rejects(classify({ file, sql }), failure('UNSUPPORTED_SQL'))
  }
  assert.deepEqual(await classify({ file, sql: 'ANALYZE;' }), { kind: 'transaction' })
  assert.deepEqual(await classify({ file, sql: 'ANALYSE (VERBOSE false) tags(id);' }), { kind: 'transaction' })
  await write(
    'db/migrations/' + file,
    `CREATE TEMP TABLE staged(id int) ON COMMIT DROP;
     INSERT INTO staged VALUES (1);
     ANALYZE pg_temp.staged;
     CREATE TABLE observed AS SELECT reltuples FROM pg_class WHERE oid = 'pg_temp.staged'::regclass;`
  )
  await refresh({ root }, (r) =>
    r.withDatabase(async ({ url }) => {
      const result = await withClient(url, (client) => client.query('SELECT reltuples FROM observed'))
      assert.deepEqual(result.rows, [{ reltuples: 1 }])
    })
  )
})

test('checked SQL can build without a clone and pair separate writable databases with the same source', async (t) => {
  const { root, write } = await fixture(t)
  await write(
    'db/migrations/000001_tags.sql',
    'CREATE TABLE tags(id int primary key,nonce uuid DEFAULT gen_random_uuid()); INSERT INTO tags VALUES(1);'
  )
  const query = 'select position from tags where id=:id'
  const file = await write('tag.typed.sql', query)
  const second = 'db/migrations/000002_position.sql'
  const expand = 'ALTER TABLE tags ADD position integer;'
  await withResources(async (resources) => {
    const project = { root, resources }
    await assert.rejects(refresh(project), /does not exist/u)
    assert.match(await readFile(join(root, 'db/schema.sql'), 'utf8'), /CREATE TABLE public.tags/u)
    await write(second, expand)
    const { receipt, value: reader } = await refresh(project, async (r) => {
      assert.match(r.sql?.declarations(file, query) ?? '', /position: number \| null/u)
      return r.writeReader(join(root, 'reader.pts'))
    })
    const valid = await check(project, async (r) => {
      const writeOne = () =>
        r.withDatabase(async ({ url, sql, revision }) => {
          assert.equal(revision, receipt.revision)
          assert.equal(sql, r.sql)
          return withClient(url, async (c) => {
            const nonce = (await c.query('SELECT nonce FROM tags')).rows[0].nonce
            await c.query('INSERT INTO tags(id) VALUES(2)')
            await c.query('ALTER TABLE tags DROP COLUMN position')
            return { url, nonce }
          })
        })
      return Promise.all([writeOne(), writeOne()])
    })
    assert.equal(valid.receipt.revision, receipt.revision)
    assert.notEqual(valid.value[0].url, valid.value[1].url)
    assert.equal(valid.value[0].nonce, valid.value[1].nonce)
    for (const { url } of valid.value) await assert.rejects(withClient(url, (c) => c.query('SELECT 1')))
    await write(second, expand + ' UPDATE tags SET position=10;')
    const next = await check(project, (r) =>
      r.withDatabase((db) => withClient(db.url, async (c) => (await c.query('SELECT id,position FROM tags')).rows))
    )
    assert.deepEqual(next.value, [{ id: 1, position: 10 }])
    assert.equal(next.receipt.schema, receipt.schema)
    assert.notEqual(next.receipt.revision, receipt.revision)
    await write(second, 'alter table tags add position integer not null default 0;')
    await refresh(project, async (r) => {
      const types = r.sql?.declarations(file, query) ?? ''
      assert.match(types, /position: number/u)
      assert.doesNotMatch(types, /position: number \| null/u)
    })
    const snapshot = await readFile(join(root, 'db/schema.sql'), 'utf8')
    await write(second, 'alter table tags add')
    await assert.rejects(refresh(project), failure('PARSE'))
    assert.equal(await readFile(join(root, 'db/schema.sql'), 'utf8'), snapshot)
    await rm(join(root, second))
    await assert.rejects(refresh(project), /does not exist/u)
    await write(second, expand)
    await write('postgres-typed-sql.config.mjs', "export default {schema:'db/schema.sql',cache:{deterministic:true}}")
    await refresh(project)
    await write('db/schema.sql', '-- stale\n')
    await assert.rejects(check(project), failure('STALE_SCHEMA'))
    assert.equal(await readFile(join(root, 'db/schema.sql'), 'utf8'), '-- stale\n')
    const old = await openImmutableProject(root, reader)
    assert.match(old.declarations(file, query), /position: number \| null/u)
    assert.throws(() => old.compile(file, query + ' '), /does not match/u)
  })
})

test('resource and revision scopes drain admitted work, propagate dropped failures and revoke expired handles', async (t) => {
  const { root, write } = await fixture(t)
  await write('db/migrations/000001_tags.sql', 'CREATE TABLE tags(id integer)')
  const seen: string[] = []
  let expired: Revision | undefined
  const handle = await withResources(async (resources) => {
    const project = { root, resources }
    await refresh(project)
    await assert.rejects(
      check(project, async (revision) => {
        expired = revision
        void revision.withDatabase(async (db) => {
          await delay(35)
          await withClient(db.url, (c) => c.query('INSERT INTO tags VALUES(3)'))
          seen.push('drained')
        })
        void revision.withDatabase(async () => {
          throw new Error('unawaited')
        })
      }),
      /unawaited/u
    )
    assert.deepEqual(seen, ['drained'])
    assert.ok(expired)
    await assert.rejects(
      expired.withDatabase(async () => {}),
      failure('CLOSED')
    )
    await assert.rejects(expired.writeReader('out.pts'), failure('CLOSED'))
    const sibling = check(project, (r) =>
      r.withDatabase(async (db) => {
        await write('db/migrations/000002_change.sql', 'ALTER TABLE tags ADD note text')
        await refresh(project)
        return withClient(db.url, async (c) => (await c.query('SELECT * FROM tags')).fields.map((f) => f.name))
      })
    )
    const aborted = new AbortController()
    aborted.abort()
    await assert.rejects(check({ ...project, signal: aborted.signal }), failure('CANCELLED'))
    assert.deepEqual((await sibling).value, ['id'])
    return resources
  })
  for (const resources of [handle, {} as Resources]) await assert.rejects(check({ root, resources }), failure('CLOSED'))
  await assert.rejects(check({ root, url: 'unused' } as unknown as { root: string }), failure('ARGUMENT'))
})

test('generation is bound to both the selected SQL and the generated modules', async (t) => {
  const { root, write } = await fixture(t)
  await write('db/migrations/000001_tags.sql', 'CREATE TABLE tags(id integer);')
  const source = await write('tags.typed.sql', 'SELECT id FROM tags')
  const output = join(root, 'tags.typed-sql.ts')
  const project = { root, generatedFiles: true }
  const selected = await refresh(project)
  const contents = await readFile(output, 'utf8')
  assert.match(contents, /tags/u)
  assert.equal((await check({ root })).receipt.outputs, selected.receipt.outputs)
  await assert.rejects(
    check(project, (r) => r.writeReader(source)),
    failure('INVALID_READER')
  )
  assert.equal(await readFile(source, 'utf8'), 'SELECT id FROM tags')
  await write('tags.typed-sql.ts', contents + '\n// changed')
  await assert.rejects(check({ root }), /generated|stale|differ|changed|update/iu)
  assert.equal(await readFile(output, 'utf8'), contents + '\n// changed')
  await refresh(project)
  assert.equal(await readFile(output, 'utf8'), contents)
  await write('other.sql', await readFile(join(root, 'db/schema.sql'), 'utf8'))
  const config = 'postgres-typed-sql.config.mjs'
  await write(config, "export default {schema:'other.sql',cache:{deterministic:true}}")
  await assert.rejects(refresh(project), /do not match the expected revision/u)
  await write(config, "export default {schema:'db/schema.sql',typesOutput:'app.ts',cache:{deterministic:true}}")
  const app = await write('app.ts', 'export const name="test"')
  await assert.rejects(refresh(project), /generation destinations/u)
  assert.equal(await readFile(app, 'utf8'), 'export const name="test"')
  await rm(join(root, config))
  await rm(source)
  const empty = await refresh(project)
  assert.equal(empty.receipt.queries, 0)
  await assert.rejects(readFile(output), { code: 'ENOENT' })
})

test('quoted SQL bodies are revalidated, and application tests execute PL/pgSQL branches on the preview', async (t) => {
  const { root, write } = await fixture(t)
  const first = `CREATE TABLE tags(name text);
    CREATE VIEW old_tags AS SELECT name FROM tags;
    CREATE FUNCTION lookup() RETURNS SETOF text LANGUAGE sql AS $$ SELECT name FROM old_tags $$;`
  await write('db/migrations/000001_bridge.sql', first)
  const project = { root }
  await refresh(project)
  const remove = 'db/migrations/000002_remove.sql'
  await write(remove, 'DROP VIEW old_tags RESTRICT;')
  await assert.rejects(refresh(project), failure('ROUTINE_INVALID'))
  const fixed = `CREATE OR REPLACE FUNCTION lookup() RETURNS SETOF text LANGUAGE sql AS $$ SELECT name FROM tags $$;
    DROP VIEW old_tags RESTRICT;
    CREATE FUNCTION branch(flag boolean) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN IF flag THEN PERFORM name FROM old_tags; END IF; RETURN true; END $$;`
  await write(remove, fixed)
  await refresh(project, (r) =>
    r.withDatabase((db) =>
      withClient(db.url, async (c) => {
        assert.equal((await c.query('SELECT branch(false) AS value')).rows[0].value, true)
        await assert.rejects(c.query('SELECT branch(true)'), /old_tags.*does not exist/u)
      })
    )
  )
  await write(remove, fixed.replace('PERFORM name FROM old_tags', 'PERFORM name FROM tags'))
  await refresh(project, (r) =>
    r.withDatabase((db) =>
      withClient(db.url, async (c) => assert.equal((await c.query('SELECT branch(true) AS value')).rows[0].value, true))
    )
  )
})

test('edits and withdrawals replay only work missing from an exact private prefix', async (t) => {
  const { root, write } = await fixture(t)
  const first = 'db/migrations/000001_tags.sql'
  const second = 'db/migrations/000002_adjust.sql'
  await write(first, 'CREATE TABLE tags(id integer); INSERT INTO tags VALUES(10)')
  await withResources(async (resources) => {
    const project = { root, resources }
    let committed = 0
    const events = channel('postgres-typed-sql.lifecycle')
    const count = (entry: unknown) => {
      if (entry && typeof entry === 'object' && 'id' in entry && entry.id === 'Target.executing.committed.verifying')
        committed++
    }
    events.subscribe(count)
    t.after(() => {
      events.unsubscribe(count)
    })
    async function read(expectedCommits: number, value: number) {
      committed = 0
      await refresh(project, (r) =>
        r.withDatabase((db) =>
          withClient(db.url, async (c) => {
            assert.equal(committed, expectedCommits)
            assert.deepEqual((await c.query('SELECT id FROM tags')).rows, [{ id: value }])
            await c.query('INSERT INTO tags VALUES(123)')
          })
        )
      )
    }
    await read(1, 10)
    await write(second, 'UPDATE tags SET id=id+1')
    await read(1, 11)
    await write(second, 'UPDATE tags SET id=id*2')
    await read(1, 20)
    await rm(join(root, second))
    await read(0, 10)
    await write(second, 'UPDATE tags SET id=id*3')
    await write('db/checks/enabled.sql', 'SELECT false')
    await assert.rejects(refresh(project), failure('REMOVED_INPUT'))
    await rm(join(root, 'db/checks/enabled.sql'))
    await read(0, 30)
    await write(first, 'CREATE TABLE tags(id integer); INSERT INTO tags VALUES(4)')
    await read(2, 12)
    await write(second, 'UPDATE tags SET id=id*10')
    const third = await write('db/migrations/000003_fails.sql', 'SELECT 1/0')
    await assert.rejects(refresh(project), /division by zero/u)
    await rm(third)
    await read(2, 40)
  })
})
