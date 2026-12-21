import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import test from 'node:test'
import { join } from 'node:path'
import { compileProject } from 'postgres-typed-sql/project'
import { compatible, retainContracts, verifyContracts } from '../src/contracts.js'
import { startCluster, withClient } from '../src/database.js'
import { hash } from '../src/io.js'
import { inspectTarget } from '../src/ledger.js'
import { probe, verifyProbes } from '../src/probes.js'
import { refresh } from '../src/revision.js'
import { activate, apply, qualify, retain, type Serving, type Controller } from '../src/release.js'
import { opened, failure, fixture, isolated } from './fixtures.js'

test('observe the app actually served after a lost response, supersession and app-only rollback', async (t) => {
  const { root, write, commit } = await fixture(t)
  const old = Buffer.from('application version one')
  const next = Buffer.from('application version two')
  await write('db/migrations/000001_tags.sql', 'CREATE TABLE tags(id integer);')
  await refresh({ root })
  commit('one')
  const previous = await qualify(root, {
    application: hash(old),
    programs: [{ file: 'worker', sql: 'SELECT id FROM tags WHERE id=$1' }],
  })
  await write('db/migrations/000002_add.sql', 'ALTER TABLE tags ADD position integer;')
  await refresh({ root })
  commit('two')
  const artifact = await qualify(root, { application: hash(next), from: [previous] })
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const { url } = await cluster.database()
  const target = (await inspectTarget(url)).key
  const input = { consumers: isolated, url, target, artifact }
  let serving: Serving | undefined
  const router = createServer((_req, res) => {
    if (!serving) {
      res.writeHead(503).end()
      return
    }
    res.writeHead(200, { 'X-Generation': serving.generation, 'X-Release': serving.release })
    res.end(serving.application === hash(old) ? old : next)
  })
  router.listen(0, '127.0.0.1')
  await once(router, 'listening')
  t.after(() => {
    router.close()
  })
  const address = router.address()
  assert.ok(address && typeof address !== 'string')
  let selection: Serving = { generation: 1, release: previous.sha256, application: hash(old) }
  let switches = 0
  const controller: Controller = {
    async serving() {
      const response = await fetch('http://127.0.0.1:' + address.port)
      const bytes = Buffer.from(await response.arrayBuffer())
      if (response.status === 503) return
      return {
        generation: Number(response.headers.get('x-generation')),
        release: response.headers.get('x-release') ?? '',
        application: hash(bytes),
      }
    },
    async activateIfSelected(request) {
      assert.deepEqual(request, selection)
      serving = request
      switches++
      throw new Error('response lost after routing')
    },
  }
  await assert.rejects(activate(input, 2, controller), failure('PENDING'))
  assert.equal(switches, 0)
  await apply({ ...input, artifact: previous })
  assert.deepEqual(await activate({ ...input, artifact: previous }, 1, controller), selection)
  await apply(input)
  await assert.rejects(
    activate(input, 2, {
      serving: async () => ({ generation: 1, release: previous.sha256, application: hash(next) }),
      activateIfSelected: async () => assert.fail('unexpected application on earlier release'),
    }),
    failure('UNQUALIFIED_CONSUMER')
  )
  selection = { generation: 3, application: hash(next), release: artifact.sha256 }
  await assert.rejects(activate(input, 2, controller), failure('ACTIVATION_HELD'))
  assert.equal((await controller.serving())?.application, hash(old))
  assert.deepEqual(await activate(input, 3, controller), selection)
  await activate(input, 3, controller)
  assert.equal(switches, 2)
  await assert.rejects(activate(input, 2, controller), failure('SUPERSEDED'))
  await assert.rejects(activate(input, 4, controller, artifact), failure('UNQUALIFIED_ROLLBACK'))
  selection = { ...selection, generation: 4, application: hash(old) }
  const original = await retain(previous)
  // A record with the right release ID but missing its native reader is
  // different evidence, even when the altered bytes have their own digest.
  const parsed = JSON.parse(Buffer.from(original.bytes).toString())
  const bytes = Buffer.from(JSON.stringify({ ...parsed, queries: [] }))
  await assert.rejects(activate(input, 4, controller, { bytes, sha256: hash(bytes) }), failure('UNQUALIFIED_ROLLBACK'))
  assert.deepEqual(await activate(input, 4, controller, original), selection)
  assert.equal(switches, 3)
  assert.deepEqual(
    await withClient(
      url,
      async (c) => (await c.query('select position from _pts_migrate.applied order by position')).rows
    ),
    [{ position: 1 }, { position: 2 }]
  )
})

test('an intermediate break or untyped writer failure holds a release even when the final reader compiles', async (t) => {
  const { root, write, commit } = await fixture(t)
  await write('db/migrations/000001_tags.sql', 'CREATE TABLE tags(id integer);')
  await refresh({ root })
  commit('one')
  const previous = async (sql: string) =>
    qualify(root, { application: hash('old'), programs: [{ file: 'handler', sql }] })
  const reader = await previous('SELECT id FROM tags')
  const star = await previous('SELECT * FROM tags')
  const writer = await previous('INSERT INTO tags (id) VALUES ($1)')
  const expand = 'db/migrations/000002_expand.sql'
  const final = 'db/migrations/000003_final.sql'
  await write(expand, 'ALTER TABLE tags RENAME id TO tag_id;')
  await write(final, 'ALTER TABLE tags RENAME tag_id TO id;')
  await refresh({ root })
  commit('temporarily incompatible')
  await assert.rejects(qualify(root, { application: hash('new'), from: [reader] }), failure('NATIVE_QUERY'))
  await write(expand, 'ALTER TABLE tags ADD position int;')
  await write(final, 'ALTER TABLE tags ALTER position SET NOT NULL;')
  await refresh({ root })
  commit('required column')
  await assert.rejects(
    qualify(root, { application: hash('new'), from: [star, reader] }),
    (error: Error & { details?: Record<string, unknown> }) => {
      assert.equal(error.details?.file, 'handler')
      assert.equal(error.details?.position, 2)
      assert.equal(error.details?.migration, '000002_expand.sql')
      assert.deepEqual(error.details?.releases, [star.sha256])
      assert.notDeepEqual(error.details?.expected, error.details?.actual)
      return failure('CHANGED_RESULT')(error)
    }
  )
  await assert.rejects(qualify(root, { application: hash('new'), from: [reader, writer] }), failure('MISSING_WRITE'))
  await write(final, 'ALTER TABLE tags ALTER position SET DEFAULT 0, ALTER position SET NOT NULL;')
  await refresh({ root })
  commit('protect older writers')
  // Two active releases share one history. Count production commits in
  // the clean replay and the one populated upgrade, including its prefix.
  const events = channel('postgres-typed-sql.lifecycle')
  let committed = 0
  const count = (entry: unknown) => {
    if (entry && typeof entry === 'object' && 'id' in entry && entry.id === 'Target.executing.committed.verifying')
      committed++
  }
  const application = hash('new')
  events.subscribe(count)
  const release = await qualify(root, { application, from: [reader, writer, reader] }).finally(() =>
    events.unsubscribe(count)
  )
  const description = await opened(release)
  assert.equal(committed, description.position * 2)
  assert.deepEqual(description.consumers.map((s) => s.release).sort(), [reader.sha256, writer.sha256].sort())
  const equivalent = await qualify(root, { application, from: [await retain(writer), await retain(reader), reader] })
  assert.equal(equivalent.sha256, release.sha256)
  const invalid = { ...reader, bytes: writer.bytes }
  await assert.rejects(qualify(root, { application, from: [reader, invalid] }), failure('ARTIFACT_DIGEST'))
})

test('retained operation plans survive relocation alongside private SQL helpers', async (t) => {
  const { root, write } = await fixture(t)
  const ddl = 'create table tags(id integer primary key, colour text not null);'
  const schema = await write('schema.sql', ddl)
  const file = 'public/change.typed.sql'
  await write(
    file,
    `-- @isolation repeatable read
-- @validateBeforeCommit
update tags set colour = :colour where id = :id returning id`
  )
  await write('helpers/lock.typed.sql', 'select id from tags for update')
  const compiled = await compileProject(
    { rootDir: root, schema, operations: [join(root, 'public')], cache: { deterministic: true } },
    { outputs: { analysis: true, provenance: true } }
  )
  const contracts = await retainContracts(compiled)
  assert.ok(contracts)
  assert.deepEqual(contracts.profile.operations, ['public'])
  assert.equal(JSON.stringify(contracts).includes(root), false)
  await verifyContracts(contracts, ddl)
  const operation = compiled.analysis?.statements.find((q) => q.descriptor.operation)?.descriptor
  assert.ok(operation)
  const prior = contracts.statements.find((q) => q.file === file)
  assert.ok(prior)
  assert.throws(
    () => compatible(file, prior.descriptor, { ...operation, operation: undefined }),
    failure('CHANGED_RESULT')
  )
})

test('recompile retired typed consumers and preserve non-null guarantees through an upgrade', async (t) => {
  const { root, write, commit, git } = await fixture(t)
  await write('db/migrations/000001_tags.sql', 'CREATE TABLE tags(id integer primary key,colour text NOT NULL);')
  await write('colour.typed.sql', 'SELECT colour FROM tags WHERE id=:id')
  const current = await refresh({ root })
  const { compile } = await import('../src/project.js')
  const descriptor = (await compile(root, current.receipt.schema, false))?.analysis?.statements[0]?.descriptor
  assert.ok(descriptor)
  commit('required colour')
  const previous = await qualify(root, { application: hash('old') })
  assert.equal((await qualify(root, { application: hash('old') })).sha256, previous.sha256)
  const compact = await retain(previous)
  const expected = JSON.parse(Buffer.from(compact.bytes).toString()).contracts.statements[0].descriptor
  assert.deepEqual(expected.columns, [false])
  assert.ok(!('text' in expected))
  // Earlier releases stored the full compiler descriptor. Both inputs
  // must enforce the same contract when the old source is gone.
  const earlier = JSON.parse(Buffer.from(previous.bytes).toString())
  earlier.format = 1
  earlier.contracts.statements[0].descriptor = descriptor
  const bytes = Buffer.from(JSON.stringify(earlier))
  const old = await retain({ bytes, sha256: hash(bytes) })
  assert.deepEqual(JSON.parse(Buffer.from(old.bytes).toString()).contracts.statements[0].descriptor, expected)
  git('rm', '-q', 'colour.typed.sql')
  const migration = 'db/migrations/000002_adjust.sql'
  await write(migration, 'ALTER TABLE tags ALTER COLUMN colour DROP NOT NULL;')
  await refresh({ root })
  commit('remove query and relax column')
  for (const retained of [compact, old]) {
    await assert.rejects(qualify(root, { application: hash('new'), from: [retained] }), failure('CHANGED_RESULT'))
  }
  await write(migration, 'ALTER TABLE tags ADD display_name text;')
  await refresh({ root })
  commit('remove query safely')
  await qualify(root, { application: hash('new'), from: [previous] })
})

test('native query descriptions preserve column labels and modifiers without executing the supplied programs', async (t) => {
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const { url } = await cluster.database()
  await withClient(url, async (client) => {
    await client.query('CREATE TABLE tags(id integer, label varchar(20));')
    const programs = await probe(client, [
      { file: 'raw reader', sql: 'SELECT * FROM tags WHERE id=$1' },
      { file: 'raw write', sql: "INSERT INTO tags VALUES(10,'new') RETURNING *" },
    ])
    await verifyProbes(client, programs)
    assert.equal((await client.query('SELECT * FROM tags')).rowCount, 0)
    await client.query('ALTER TABLE tags RENAME label TO name')
    await assert.rejects(verifyProbes(client, programs), failure('CHANGED_RESULT'))
    await client.query('ALTER TABLE tags RENAME name TO label; ALTER TABLE tags ALTER label TYPE varchar(12)')
    await assert.rejects(verifyProbes(client, programs), failure('CHANGED_RESULT'))
    await assert.rejects(
      probe(client, [{ file: 'extra', sql: 'SELECT 1; INSERT INTO tags VALUES(3)' }]),
      failure('NATIVE_QUERY')
    )
    await assert.rejects(probe(client, [{ file: 'ddl', sql: 'DROP TABLE tags' }]), failure('NATIVE_QUERY'))
    assert.equal((await client.query('SELECT * FROM tags')).rowCount, 0)
  })
})

test('native writer admission checks positional values, CTEs, explicit DEFAULT and MERGE inserts', async (t) => {
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const { url } = await cluster.database()
  await withClient(url, async (client) => {
    await client.query(
      'CREATE TABLE tags(old int,id integer, label text); ALTER TABLE tags DROP old; ALTER TABLE tags ADD CONSTRAINT filled CHECK(label IS NOT NULL) NOT VALID'
    )
    const checks = [
      'INSERT INTO tags VALUES($1)',
      'INSERT INTO tags(label,id) VALUES(DEFAULT,1)',
      "INSERT INTO tags VALUES(1,'a'),(2,DEFAULT)",
      'WITH inserted AS (INSERT INTO tags(id) VALUES(1) RETURNING *) SELECT * FROM inserted',
      'MERGE INTO tags USING (SELECT 2 AS id) AS incoming ON tags.id=incoming.id WHEN NOT MATCHED THEN INSERT (id) VALUES(incoming.id)',
    ]
    for (const sql of checks) await assert.rejects(probe(client, [{ file: 'writer', sql }]), failure('MISSING_WRITE'))
    await probe(client, [{ file: 'complete', sql: 'INSERT INTO tags VALUES($1,$2)' }])
    await client.query("ALTER TABLE tags ALTER label SET DEFAULT 'ready'")
    await probe(
      client,
      checks.map((sql, i) => ({ file: 'writer ' + i, sql }))
    )
    assert.equal((await client.query('SELECT * FROM tags')).rowCount, 0)
  })
})
