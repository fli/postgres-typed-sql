import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { openImmutableProject } from 'postgres-typed-sql/reader'
import { withClient } from '../src/database.js'
import { classify, history, newMigration, readHistory, suffix } from '../src/history.js'
import { check, openPreview, withPreview } from '../src/preview.js'
import { writeReader } from '../src/project.js'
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
  await withPreview(root, async ({ url }) => {
    const result = await withClient(url, (client) => client.query('SELECT reltuples FROM observed'))
    assert.deepEqual(result.rows, [{ reltuples: 1 }])
  })
})

test('one preview owns the native database and typed reader for an exact draft revision', async (t) => {
  const { root, write } = await fixture(t)
  const first = 'db/migrations/000001_tags.sql'
  const second = 'db/migrations/000002_position.sql'
  const base = 'CREATE TABLE tags(id int primary key); INSERT INTO tags VALUES(1);'
  await write(first, base)
  const query = 'select position from tags where id=:id'
  const file = await write('tag.typed.sql', query)
  const preview = await openPreview(root)
  t.after(() => preview.close())
  await assert.rejects(preview.refresh(), /does not exist/u)
  await assert.rejects(preview.select(), failure('STALE'))
  assert.match(await readFile(join(root, 'db/schema.sql'), 'utf8'), /CREATE TABLE public.tags/u)
  const expand = 'ALTER TABLE tags ADD position integer;'
  await write(second, expand)
  const valid = await preview.refresh()
  assert.equal((await preview.select()).revision, valid.revision)
  assert.match(valid.compilation?.prepared?.declarations(file, query) ?? '', /position: number \| null/u)
  const receipt = await writeReader(root, valid, join(root, 'queries.pts'))
  await withClient(valid.url, async (client) => {
    await client.query('insert into tags(id) values(2)')
    assert.deepEqual((await client.query('select position from tags order by id')).rows, [
      { position: null },
      { position: null },
    ])
  })
  await write(second, expand + ' UPDATE tags SET position=10;')
  await assert.rejects(preview.select(), failure('STALE'))
  const backfilled = await preview.refresh()
  assert.equal(valid.schema, backfilled.schema)
  assert.notEqual(valid.revision, backfilled.revision)
  await withClient(backfilled.url, async (client) => {
    assert.deepEqual((await client.query('select * from tags')).rows, [{ id: 1, position: 10 }])
    assert.equal((await client.query('insert into tags(id) values(2) returning position')).rows[0].position, null)
  })
  await write(second, 'alter table tags add position integer not null default 0;')
  const superseded = preview.refresh()
  const current = preview.refresh()
  await assert.rejects(superseded, failure('SUPERSEDED'))
  const strict = await current
  const types = strict.compilation?.prepared?.declarations(file, query) ?? ''
  assert.match(types, /position: number/u)
  assert.doesNotMatch(types, /position: number \| null/u)
  assert.equal((await check(root)).revision, strict.revision)
  const snapshot = await readFile(join(root, 'db/schema.sql'), 'utf8')
  await write(second, 'alter table tags add')
  await assert.rejects(preview.refresh(), failure('PARSE'))
  assert.equal(await readFile(join(root, 'db/schema.sql'), 'utf8'), snapshot)
  await assert.rejects(preview.select(), failure('STALE'))
  await rm(join(root, second))
  await assert.rejects(preview.refresh(), /does not exist/u)
  await write(second, expand)
  await write('postgres-typed-sql.config.mjs', "export default {schema:'db/schema.sql',cache:{deterministic:true}}")
  const restored = await preview.refresh()
  await withClient(restored.url, (client) => client.query('alter table tags drop column position'))
  await assert.rejects(preview.select(), failure('STALE'))
  await write('db/schema.sql', '-- stale\n')
  await assert.rejects(check(root), failure('STALE_SCHEMA'))
  assert.equal(await readFile(join(root, 'db/schema.sql'), 'utf8'), '-- stale\n')
  await preview.close()
  assert.equal(preview.state, 'closed')
  await assert.rejects(withClient(restored.url, (c) => c.query('select 1')))
  const reader = await openImmutableProject(root, receipt)
  assert.match(reader.declarations(file, query), /position: number \| null/u)
  assert.throws(() => reader.compile(file, query + ' '), /does not match/u)
})

test('generation is bound to both the selected SQL and the generated modules', async (t) => {
  const { root, write } = await fixture(t)
  await write('db/migrations/000001_tags.sql', 'CREATE TABLE tags(id integer);')
  const source = await write('tags.typed.sql', 'SELECT id FROM tags')
  const output = join(root, 'tags.typed-sql.ts')
  const preview = await openPreview(root, { generatedFiles: true })
  t.after(() => preview.close())
  const selected = await preview.refresh()
  const contents = await readFile(output, 'utf8')
  assert.match(contents, /tags/u)
  assert.equal((await check(root)).outputs, selected.outputs)
  await assert.rejects(writeReader(root, selected, source), failure('INVALID_READER'))
  assert.equal(await readFile(source, 'utf8'), 'SELECT id FROM tags')
  await write('tags.typed-sql.ts', contents + '\n// changed')
  await assert.rejects(preview.select(), failure('STALE'))
  await assert.rejects(check(root), /generated|stale|differ|changed|update/iu)
  assert.equal(await readFile(output, 'utf8'), contents + '\n// changed')
  await preview.refresh()
  assert.equal(await readFile(output, 'utf8'), contents)
  await write('other.sql', await readFile(join(root, 'db/schema.sql'), 'utf8'))
  const config = 'postgres-typed-sql.config.mjs'
  await write(config, "export default {schema:'other.sql',cache:{deterministic:true}}")
  await assert.rejects(preview.refresh(), /do not match the expected revision/u)
  await write(config, "export default {schema:'db/schema.sql',typesOutput:'app.ts',cache:{deterministic:true}}")
  const app = await write('app.ts', 'export const name="test"')
  await assert.rejects(preview.refresh(), /generation destinations/u)
  assert.equal(await readFile(app, 'utf8'), 'export const name="test"')
  await rm(join(root, config))
  await rm(source)
  const empty = await preview.refresh()
  assert.equal(empty.compilation?.prepared?.sources.length, 0)
  await assert.rejects(readFile(output), { code: 'ENOENT' })
})

test('quoted SQL bodies are revalidated, and data-dependent PL/pgSQL runs through real checks', async (t) => {
  const { root, write } = await fixture(t)
  const first = `CREATE TABLE tags(name text);
    CREATE VIEW old_tags AS SELECT name FROM tags;
    CREATE FUNCTION lookup() RETURNS SETOF text LANGUAGE sql AS $$ SELECT name FROM old_tags $$;`
  await write('db/migrations/000001_bridge.sql', first)
  const session = await openPreview(root)
  t.after(() => session.close())
  await session.refresh()
  const remove = 'db/migrations/000002_remove.sql'
  await write(remove, 'DROP VIEW old_tags RESTRICT;')
  await assert.rejects(session.refresh(), failure('ROUTINE_INVALID'))
  const fixed = `CREATE OR REPLACE FUNCTION lookup() RETURNS SETOF text LANGUAGE sql AS $$ SELECT name FROM tags $$;
    DROP VIEW old_tags RESTRICT;
    CREATE FUNCTION branch(flag boolean) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN IF flag THEN PERFORM name FROM old_tags; END IF; RETURN true; END $$;`
  await write(remove, fixed)
  await write('db/checks/branch.sql', 'SELECT branch(false);')
  await session.refresh()
  await write('db/checks/branch.sql', 'SELECT branch(true);')
  await assert.rejects(session.refresh(), /old_tags.*does not exist/u)
  await assert.rejects(session.select(), failure('STALE'))
  await write(remove, fixed.replace('PERFORM name FROM old_tags', 'PERFORM name FROM tags'))
  await session.refresh()
  await write('db/checks/branch.sql', "SELECT 'true'::jsonb")
  await assert.rejects(session.refresh(), failure('ASSERTION_FAILED'))
  await write('db/checks/branch.sql', "WITH attempt AS (INSERT INTO tags VALUES('no')) SELECT true")
  await assert.rejects(session.refresh(), /read-only transaction/u)
  await write('db/checks/branch.sql', 'SELECT true; SELECT true;')
  await assert.rejects(session.refresh(), failure('INVALID_CHECK'))
})

test('the serial check guards accepted data-only steps even when the generated snapshot is identical', async (t) => {
  const { root, write, commit } = await fixture(t)
  const file = 'db/migrations/000001_tags.sql'
  const base = 'CREATE TABLE tags(id integer); INSERT INTO tags VALUES(1);'
  await write(file, base)
  const session = await openPreview(root)
  t.after(() => session.close())
  const accepted = await session.refresh()
  const head = commit('accepted')
  await write(file, base.replace('VALUES(1)', 'VALUES(2)'))
  assert.equal((await session.refresh()).schema, accepted.schema)
  await assert.rejects(check(root, { base: head }), failure('HISTORY_CHANGED'))
  await write(file, base)
  await write('db/migrations/000002_update.sql', 'UPDATE tags SET id=id+1;')
  const current = await check(root, { base: head })
  assert.equal(current.schema, accepted.schema)
  assert.notEqual(current.history.digest, accepted.history.digest)
})

test('edits and withdrawals replay only work missing from an exact private prefix', async (t) => {
  const { root, write } = await fixture(t)
  const first = 'db/migrations/000001_tags.sql'
  const second = 'db/migrations/000002_adjust.sql'
  await write(first, 'CREATE TABLE tags(id integer); INSERT INTO tags VALUES(10)')
  const preview = await openPreview(root)
  t.after(() => preview.close())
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
    const selected = await preview.refresh()
    assert.equal(committed, expectedCommits)
    await withClient(selected.url, async (c) => {
      assert.deepEqual((await c.query('SELECT id FROM tags')).rows, [{ id: value }])
      await c.query('INSERT INTO tags VALUES(123)')
    })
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
  await assert.rejects(preview.refresh(), failure('ASSERTION_FAILED'))
  await assert.rejects(preview.select(), failure('STALE'))
  await write('db/checks/enabled.sql', 'SELECT true')
  await read(0, 30)
  await write(first, 'CREATE TABLE tags(id integer); INSERT INTO tags VALUES(4)')
  await read(2, 12)
  await write(second, 'UPDATE tags SET id=id*10')
  const third = await write('db/migrations/000003_fails.sql', 'SELECT 1/0')
  await assert.rejects(preview.refresh(), /division by zero/u)
  await assert.rejects(preview.select(), failure('STALE'))
  await rm(third)
  await read(2, 40)
})
