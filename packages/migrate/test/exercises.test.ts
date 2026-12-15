import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { capture, prepare } from '../src/admission.js'
import { cleanupSubject, inspectCleanup, reconcileCleanup } from '../src/cleanup.js'
import { startCluster, withClient } from '../src/database.js'
import { hash } from '../src/io.js'
import { inspectTarget } from '../src/ledger.js'
import { openPreview, withPreview } from '../src/preview.js'
import { apply, qualify, retain, status, type Deployment } from '../src/release.js'
import { failure, fixture } from './fixtures.js'

const trigger = `CREATE CONSTRAINT TRIGGER copy_line AFTER INSERT ON invoices
   DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION copy_line();`
const legacy = `CREATE TABLE invoices(id serial PRIMARY KEY,note text);
  CREATE TABLE lines(id int PRIMARY KEY);
  CREATE FUNCTION copy_line() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN INSERT INTO lines VALUES(new.id); RETURN new; END $$;
  ${trigger}`
const writeInvoice = "INSERT INTO invoices(note) VALUES('☃; receipt');"
const expectLine = 'SELECT count(*)=1 AND min(id)=1 FROM lines;'
const oldWriter = writeInvoice + ' -- pending until commit\n' + expectLine

async function untouched(url: string) {
  await withClient(url, async (c) => {
    assert.deepEqual(
      (
        await c.query(
          'SELECT is_called, (SELECT count(*)::int FROM invoices) AS invoices, (SELECT count(*)::int FROM lines) AS lines FROM invoices_id_seq'
        )
      ).rows,
      [{ is_called: false, invoices: 0, lines: 0 }]
    )
  })
}

test('exercise a committed write on a private clone and leave the preview and actual target untouched', async (t) => {
  const { root, write, commit } = await fixture(t)
  await write('db/migrations/000001_start.sql', legacy)
  const path = 'db/exercises/copy.sql'
  await write(path, oldWriter)
  await write('db/exercises/second.sql', writeInvoice + '\n' + expectLine)
  const session = await openPreview(root)
  t.after(() => session.close())
  const first = await session.refresh()
  await untouched(first.url)
  await write(path, writeInvoice + ' SELECT false')
  await assert.rejects(session.select(), failure('STALE'))
  await assert.rejects(session.refresh(), failure('EXERCISE_FAILED'))
  await assert.rejects(session.select(), failure('STALE'))
  await write(path, 'BEGIN; SELECT true')
  await assert.rejects(session.refresh(), failure('UNSUPPORTED_SQL'))
  await write(path, writeInvoice)
  await assert.rejects(session.refresh(), failure('INVALID_EXERCISE'))
  await write(path, oldWriter)
  assert.equal((await session.refresh()).revision, first.revision)
  await untouched((await session.select()).url)
  commit('covered writer')
  const artifact = await qualify(root, { application: hash('old') })
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const { url } = await cluster.database()
  const target = (await inspectTarget(url)).key
  await apply({ url, target, artifact })
  assert.equal((await status({ url, target, artifact })).status, 'complete')
  await untouched(url)
})

test('old writes are exercised at admission and every retained boundary even after their test is deleted', async (t) => {
  const { root, write, commit } = await fixture(t)
  await write('db/migrations/000001_start.sql', legacy)
  const path = 'db/exercises/old.sql'
  await write(path, oldWriter)
  await withPreview(root, async () => {})
  const base = commit('old writer')
  const prior = await qualify(root, { application: hash('old') })
  await rm(join(root, path))
  await write('db/migrations/000002_remove.sql', 'DROP TRIGGER copy_line ON invoices RESTRICT;')
  await withPreview(root, async () => {})
  const source = commit('remove trigger and old writer')
  const request = await capture(root, { base, source })
  await assert.rejects(prepare(root, request, { head: base }), failure('EXERCISE_FAILED'))
  await write('db/migrations/000003_restore.sql', trigger)
  await withPreview(root, async () => {})
  commit('restore the effect too late')
  await qualify(root, { application: hash('current') })
  await assert.rejects(qualify(root, { application: hash('current'), from: [await retain(prior)] }), (error) => {
    assert.match(String(error), /old\.sql/u)
    assert.match(String(error), /000002_remove\.sql/u)
    return failure('EXERCISE_FAILED')(error)
  })
})

test('known cleanup follows a coalesced deployment and reopens on a returning trigger', async (t) => {
  const { root, write, commit } = await fixture(t)
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const { url } = await cluster.database()
  const target = (await inspectTarget(url)).key
  const release = async (name: string, from?: Deployment) => {
    await withPreview(root, async () => {})
    commit(name)
    const artifact = await qualify(root, { application: hash(name), from: from ? [from.artifact] : [] })
    return { url, target, artifact }
  }
  await write('db/migrations/000001_start.sql', legacy)
  const initial = await release('installed')
  await apply(initial)
  assert.deepEqual((await inspectCleanup(url, target)).suggestions, [])
  await assert.rejects(cleanupSubject(initial, 'trigger', 'public', 'invoices', 'typo'), failure('MISSING_SUBJECT'))
  const subject = await cleanupSubject(initial, 'trigger', 'public', 'invoices', 'copy_line')
  const task = {
    origin: initial.artifact.sha256,
    owner: 'invoicing',
    reason: 'old writers retired',
    subject,
    outcome: 'removed' as const,
    targets: [target],
  }
  const before = await reconcileCleanup(task, [initial])
  assert.equal(before.phase, 'proposed')
  const remove = 'db/migrations/000002_remove.sql'
  const drop = 'DROP TRIGGER copy_line ON invoices RESTRICT;'
  await write(remove, drop + ' -- different bytes')
  const sibling = await release('alternative', initial)
  await write(remove, drop)
  const cleanup = await release('remove', initial)
  const accepted = { ...task, release: cleanup.artifact.sha256 }
  await write('db/migrations/000003_colour.sql', 'ALTER TABLE invoices ADD colour text;')
  const combined = await release('combined', initial)
  assert.equal((await reconcileCleanup(accepted, [combined], cleanup.artifact)).phase, 'blocked')
  await apply(combined)
  assert.equal((await reconcileCleanup(accepted, [combined])).phase, 'blocked')
  const alternative = { ...task, release: sibling.artifact.sha256 }
  assert.equal((await reconcileCleanup(alternative, [combined], sibling.artifact)).phase, 'blocked')
  const after = await reconcileCleanup(accepted, [combined], cleanup.artifact)
  assert.equal(after.key, before.key)
  assert.equal(after.phase, 'verified')
  await write('db/migrations/000004_return.sql', trigger)
  const returned = await release('return', combined)
  await apply(returned)
  const again = await reconcileCleanup(accepted, [returned], cleanup.artifact)
  assert.equal(again.phase, 'blocked')
  assert.match(again.blockers[0]?.reason ?? '', /still present/u)
})
