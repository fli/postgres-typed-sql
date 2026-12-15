import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { join } from 'node:path'
import test from 'node:test'
import { startCluster, withClient, type Scratch } from '../src/database.js'
import { hash } from '../src/io.js'
import { inspectTarget } from '../src/ledger.js'
import { withPreview } from '../src/preview.js'
import { apply, describeRelease, qualify, readArtifact, retain, status, writeArtifact } from '../src/release.js'
import { failure, fixture } from './fixtures.js'

test('independent committed bases support restored backups, data-only steps and a returning worker', async (t) => {
  const { root, write, commit, git } = await fixture(t)
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const deploy = async ({ url }: Scratch) => ({ url, target: (await inspectTarget(url)).key })
  const db = await cluster.database()
  const current = await deploy(db)
  const original = 'CREATE TABLE balance(units int);INSERT INTO balance VALUES(1);'
  await write('db/migrations/000001_balance.sql', original)
  await withPreview(root, async () => {})
  const first = commit('original database')
  const initial = await qualify(root, { application: hash('initial') })
  await apply({ ...current, artifact: initial })
  const backup = await deploy(await db.clone())
  await write('db/migrations/000002_credit.sql', 'UPDATE balance SET units=units+2;')
  const second = commit('data-only correction')
  const next = await qualify(root, { application: hash('second'), base: first })
  await apply({ ...current, artifact: next })
  await write('db/migrations/000003_more.sql', 'UPDATE balance SET units=units+4;')
  await write('db/migrations/000004_last.sql', 'UPDATE balance SET units=units+8;')
  commit('later release')
  const application = hash('final')
  const selected = await qualify(root, { application, base: [second, first, second] })
  const evidence = await describeRelease(selected)
  assert.deepEqual(evidence.bases, [1, 2])
  assert.deepEqual(evidence.starts, [])
  assert.equal((await qualify(root, { application, base: [first, second] })).sha256, selected.sha256)
  // The base moves while PostgreSQL is replaying the candidate. The
  // resulting release must still identify the input observed at selection.
  git('branch', 'deployed', second)
  const events = channel('postgres-typed-sql.lifecycle')
  const advance = (event: unknown) => {
    if (event && typeof event === 'object' && 'id' in event && event.id === 'Qualification.selected.freeze.replay')
      git('branch', '-f', 'deployed', first)
  }
  events.subscribe(advance)
  const unsupported = await qualify(root, { application, base: 'deployed' }).finally(() => events.unsubscribe(advance))
  assert.equal(git('rev-parse', 'deployed'), first)
  assert.deepEqual((await describeRelease(unsupported)).bases, [2])
  await assert.rejects(apply({ ...backup, artifact: unsupported }), failure('UNQUALIFIED_START'))
  await assert.rejects(apply({ ...current, artifact: initial }), failure('DIVERGENT_HISTORY'))
  const read = (url: string) => withClient(url, async (c) => (await c.query('TABLE balance')).rows)
  let calls = 0
  const changing = { ...current, artifact: selected, consumers: async () => (++calls === 1 ? [] : [initial.sha256]) }
  await assert.rejects(apply(changing), failure('UNQUALIFIED_CONSUMER'))
  assert.deepEqual(await read(current.url), [{ units: 7 }])
  // The committed boundary of a partial release is resumable with the exact archive.
  assert.deepEqual((await apply({ ...current, artifact: selected, consumers: async () => [] })).applied, [
    '000004_last.sql',
  ])
  assert.equal((await apply({ ...backup, artifact: selected })).applied.length, 3)
  for (const input of [backup, current]) {
    assert.deepEqual(await read(input.url), [{ units: 15 }])
    assert.equal((await status({ ...input, artifact: selected })).status, 'complete')
  }
  await withClient(backup.url, (client) => client.query("UPDATE _pts_migrate.applied SET release='' WHERE position=1"))
  await assert.rejects(status({ ...backup, artifact: selected }), failure('DIVERGENT_HISTORY'))
  git('checkout', '-qb', 'fork', first)
  await write('db/migrations/000001_balance.sql', original + ' -- same structure, different bytes')
  const divergent = commit('divergent first step')
  await assert.rejects(qualify(root, { application, base: first, ref: divergent }), failure('HISTORY_CHANGED'))
})

test('a compact record preserves each caller at later populated starts without retaining old migration bodies', async (t) => {
  const { root, write, commit, git } = await fixture(t)
  await write('db/migrations/000001_tags.sql', 'CREATE TABLE tags(id integer); -- archived migration body')
  await write('db/checks/retired.sql', 'SELECT NOT EXISTS(SELECT FROM tags WHERE id<0)')
  await withPreview(root, async () => {})
  commit('first caller')
  const first = await qualify(root, { application: hash('first') })
  const record = await retain(first)
  assert.ok(!Buffer.from(record.bytes).toString().includes('archived migration body'))
  const path = join(root, 'retained.json')
  const saved = { ...record }
  const pending = writeArtifact(path, saved)
  saved.sha256 = hash('other')
  const digest = await pending
  assert.equal(digest, record.sha256)
  const loaded = await readArtifact(path, digest)
  await assert.rejects(readArtifact(path, first.sha256), failure('ARTIFACT_DIGEST'))
  await assert.rejects(apply({ target: 'unused', url: 'unused', artifact: loaded }), failure('ARTIFACT_VERSION'))
  git('rm', '-q', 'db/checks/retired.sql')
  await write('db/migrations/000002_other.sql', 'CREATE TABLE marker(id int);')
  await withPreview(root, async () => {})
  const second = commit('second database position')
  // A first-position rehearsal never sees this row. Stage a data regression
  // exclusively at the later starting position while the first worker is live.
  await write(
    'db/upgrade/seed.sql',
    `DO $$ BEGIN IF to_regclass('marker') IS NOT NULL THEN
    INSERT INTO tags VALUES(-1); END IF; END $$`
  )
  commit('the older worker is still live')
  const application = hash('next')
  await qualify(root, { application, from: [loaded] })
  await assert.rejects(qualify(root, { application, base: second, from: [loaded] }), failure('ASSERTION_FAILED'))
  await write('db/upgrade/seed.sql', 'INSERT INTO tags VALUES(1);')
  commit('supported data')
  const full = await qualify(root, { application, base: second, from: [first] })
  const copy = { bytes: Buffer.from(loaded.bytes), sha256: loaded.sha256 }
  const inProgress = qualify(root, { application, base: second, from: [copy] })
  copy.bytes.fill(0)
  assert.equal((await inProgress).sha256, full.sha256)
  const compact = await qualify(root, { application, base: second, from: [loaded, first] })
  assert.equal(full.sha256, compact.sha256)
  assert.deepEqual((await describeRelease(compact)).starts, [
    { position: 1, release: first.sha256, application: hash('first'), evidence: record.sha256 },
  ])
})
