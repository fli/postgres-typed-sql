import { readFile } from 'node:fs/promises'
import { openArchive } from '../src/archive.js'
import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { join } from 'node:path'
import test from 'node:test'
import { startCluster, withClient, type Scratch } from '../src/database.js'
import { hash } from '../src/io.js'
import { rehearse } from '../src/rehearsal.js'
import { inspectTarget } from '../src/ledger.js'
import { refresh } from '../src/revision.js'
import { apply, qualify, retain, status, writeArtifact } from '../src/release.js'
import { opened, startAt, failure, fixture, isolated, priorRelease } from './fixtures.js'

test('independent committed bases support restored backups, data-only steps and a returning worker', async (t) => {
  const { root, write, commit, git } = await fixture(t)
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const deploy = async ({ url }: Scratch) => ({ consumers: isolated, url, target: (await inspectTarget(url)).key })
  const db = await cluster.database()
  const current = await deploy(db)
  const original = 'CREATE TABLE balance(units int);INSERT INTO balance VALUES(1);'
  await write('db/migrations/000001_balance.sql', original)
  await refresh({ root })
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
  // Distinct supported starts share one upgrade pass. Count the commits
  // performed by the actual runner, including the initial clean replay.
  const lifecycle = channel('postgres-typed-sql.lifecycle')
  let commits = 0
  const count = (event: unknown) => {
    if (event && typeof event === 'object' && 'id' in event && event.id === 'Target.executing.committed.verifying')
      commits++
  }
  lifecycle.subscribe(count)
  const selected = await qualify(root, { application, base: [second, first, second] }).finally(() =>
    lifecycle.unsubscribe(count)
  )
  const evidence = await opened(selected)
  assert.equal(commits, evidence.position * 2)
  assert.deepEqual(
    evidence.starts.filter((s) => s.commits.length).map((s) => s.position),
    [1, 2]
  )
  assert.deepEqual(evidence.consumers, [])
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
  assert.deepEqual(
    (await opened(unsupported)).starts.filter((s) => s.commits.length).map((s) => s.position),
    [2]
  )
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
  const { root, write, commit } = await fixture(t)
  await write('db/migrations/000001_tags.sql', 'CREATE TABLE tags(id integer); -- archived migration body')
  await refresh({ root })
  commit('first caller')
  const first = priorRelease(await qualify(root, { application: hash('first') }), [
    { file: 'retired.sql', sql: 'SELECT NOT EXISTS(SELECT FROM tags WHERE id<0)' },
  ])
  const record = await retain(first)
  assert.ok(!Buffer.from(record.bytes).toString().includes('archived migration body'))
  const path = join(root, 'retained.json')
  const saved = { ...record }
  const pending = writeArtifact(path, saved)
  saved.sha256 = hash('other')
  const digest = await pending
  assert.equal(digest, record.sha256)
  const loaded = await openArchive(digest, await readFile(path))
  await assert.rejects(openArchive(first.sha256, await readFile(path)), failure('ARTIFACT_DIGEST'))
  await assert.rejects(
    apply({ consumers: isolated, target: 'unused', url: 'unused', artifact: loaded }),
    failure('ARTIFACT_VERSION')
  )
  await write('db/migrations/000002_other.sql', 'CREATE TABLE marker(id int);')
  await refresh({ root })
  const second = commit('second database position')
  const application = hash('next')
  const full = await qualify(root, { application, base: second, from: [first] })
  const populate = async ({ url }: { url: string }) => {
    await withClient(url, (c) => c.query('INSERT INTO tags VALUES(-1)'))
  }
  const plan = await opened(full)
  await assert.rejects(
    rehearse(plan, { from: startAt(plan, 2), populate }, async () => assert.fail('old check skipped')),
    failure('ASSERTION_FAILED')
  )
  const copy = { bytes: Buffer.from(loaded.bytes), sha256: loaded.sha256 }
  const inProgress = qualify(root, { application, base: second, from: [copy] })
  copy.bytes.fill(0)
  assert.equal((await inProgress).sha256, full.sha256)
  const compact = await qualify(root, { application, base: second, from: [loaded, first] })
  assert.equal(full.sha256, compact.sha256)
  assert.deepEqual((await opened(compact)).consumers, [
    { position: 1, release: first.sha256, application: hash('first'), evidence: record.sha256 },
  ])
})
