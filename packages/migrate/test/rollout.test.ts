import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'
import { startCluster, withClient } from '../src/database.js'
import { hash } from '../src/io.js'
import { inspectTarget } from '../src/ledger.js'
import { withPreview } from '../src/preview.js'
import { activate, apply, qualify, type Serving, type Controller } from '../src/release.js'
import { failure, fixture } from './fixtures.js'

test('observe the app actually served after a lost response, supersession and app-only rollback', async (t) => {
  const { root, write, commit } = await fixture(t)
  const old = Buffer.from('application version one')
  const next = Buffer.from('application version two')
  await write('db/migrations/000001_tags.sql', 'CREATE TABLE tags(id integer);')
  await withPreview(root, async () => {})
  commit('one')
  const previous = await qualify(root, {
    application: hash(old),
    programs: [{ file: 'worker', sql: 'SELECT id FROM tags WHERE id=$1' }],
  })
  await write('db/migrations/000002_add.sql', 'ALTER TABLE tags ADD position integer;')
  await withPreview(root, async () => {})
  commit('two')
  const artifact = await qualify(root, { application: hash(next), from: [previous] })
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const { url } = await cluster.database()
  const target = (await inspectTarget(url)).key
  const input = { url, target, artifact }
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
  selection = { generation: 3, application: hash(next), release: artifact.sha256 }
  await assert.rejects(activate(input, 2, controller), failure('ACTIVATION_HELD'))
  assert.equal((await controller.serving())?.application, hash(old))
  assert.deepEqual(await activate(input, 3, controller), selection)
  await activate(input, 3, controller)
  assert.equal(switches, 2)
  await assert.rejects(activate(input, 2, controller), failure('SUPERSEDED'))
  await assert.rejects(activate(input, 4, controller, artifact), failure('UNQUALIFIED_ROLLBACK'))
  selection = { ...selection, generation: 4, application: hash(old) }
  assert.deepEqual(await activate(input, 4, controller, previous), selection)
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
  await withPreview(root, async () => {})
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
  await withPreview(root, async () => {})
  commit('temporarily incompatible')
  await assert.rejects(qualify(root, { application: hash('new'), from: [reader] }), failure('NATIVE_QUERY'))
  await write(expand, 'ALTER TABLE tags ADD position int;')
  await write(final, 'ALTER TABLE tags ALTER position SET NOT NULL;')
  await withPreview(root, async () => {})
  commit('required column')
  await assert.rejects(qualify(root, { application: hash('new'), from: [star] }), failure('CHANGED_RESULT'))
  await assert.rejects(qualify(root, { application: hash('new'), from: [writer] }), failure('MISSING_WRITE'))
  await write(final, 'ALTER TABLE tags ALTER position SET DEFAULT 0, ALTER position SET NOT NULL;')
  await withPreview(root, async () => {})
  commit('protect older writers')
  await qualify(root, { application: hash('new'), from: [reader, writer] })
})

test('recompile retired typed consumers and preserve non-null guarantees through an upgrade', async (t) => {
  const { root, write, commit, git } = await fixture(t)
  await write('db/migrations/000001_tags.sql', 'CREATE TABLE tags(id integer primary key,colour text NOT NULL);')
  await write('colour.typed.sql', 'SELECT colour FROM tags WHERE id=:id')
  await withPreview(root, async () => {})
  commit('required colour')
  const previous = await qualify(root, { application: hash('old') })
  assert.equal((await qualify(root, { application: hash('old') })).sha256, previous.sha256)
  git('rm', '-q', 'colour.typed.sql')
  const migration = 'db/migrations/000002_adjust.sql'
  await write(migration, 'ALTER TABLE tags ALTER COLUMN colour DROP NOT NULL;')
  await withPreview(root, async () => {})
  commit('remove query and relax column')
  await assert.rejects(qualify(root, { application: hash('new'), from: [previous] }), failure('CHANGED_RESULT'))
  await write(migration, 'ALTER TABLE tags ADD display_name text;')
  await withPreview(root, async () => {})
  commit('remove query safely')
  await qualify(root, { application: hash('new'), from: [previous] })
})
