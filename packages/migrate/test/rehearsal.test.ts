import assert from 'node:assert/strict'
import test from 'node:test'
import { withRehearsal } from '../src/rehearsal.js'
import { cleanupSubject, inspectCleanup, reconcileCleanup } from '../src/cleanup.js'
import { startCluster, withClient } from '../src/database.js'
import { hash } from '../src/io.js'
import { inspectTarget } from '../src/ledger.js'
import { withPreview } from '../src/preview.js'
import { apply, qualify, retain, type Deployment } from '../src/release.js'
import { failure, fixture, isolated, priorRelease } from './fixtures.js'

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

test('application tests use a fresh clone at every committed position, even for deferred trigger effects', async (t) => {
  const { root, write, commit } = await fixture(t)
  await write('db/migrations/000001_start.sql', legacy)
  await withPreview(root, async () => {})
  commit('first')
  const prior = await qualify(root, { application: hash('earlier') })
  await write('db/migrations/000002_note.sql', 'ALTER TABLE invoices ADD extra int;')
  await write('db/migrations/000003_idx.sql', 'CREATE INDEX CONCURRENTLY by_note ON invoices(note);')
  await withPreview(root, async () => {})
  commit('later')
  const to = await qualify(root, { application: hash('current'), from: [prior] })
  const seen: number[] = []
  const urls: string[] = []
  const output = await withRehearsal(
    {
      to,
      from: await retain(prior),
      atBoundary: async ({ url, position, release }) => {
        seen.push(position)
        urls.push(url)
        assert.equal(release, to.sha256)
        await untouched(url)
        await withClient(url, async (c) => {
          await c.query(writeInvoice)
          assert.deepEqual((await c.query('TABLE lines')).rows, [{ id: 1 }])
        })
      },
    },
    async ({ url, position }) => {
      await untouched(url)
      assert.ok(!urls.includes(url))
      return position
    }
  )
  assert.equal(output, 3)
  assert.deepEqual(seen, [1, 2, 3])
  await withRehearsal({ to }, async ({ url }) => untouched(url))
  await assert.rejects(
    withRehearsal({ to, from: 2 }, async () => {}),
    failure('UNQUALIFIED_START')
  )
  await assert.rejects(
    withRehearsal({ to, from: to }, async () => {}),
    failure('UNQUALIFIED_START')
  )
  const unwanted = { to, url: 'not a scratch database' }
  await assert.rejects(
    withRehearsal(unwanted, async () => {}),
    failure('REHEARSAL_TARGET')
  )
  await assert.rejects(
    withRehearsal({ to, populate: async () => {} }, async () => {}),
    failure('UNQUALIFIED_START')
  )
  await assert.rejects(
    withRehearsal(
      {
        to,
        from: prior,
        populate: async ({ url }) => {
          await withClient(url, (c) => c.query('ALTER TABLE lines ADD surprise text'))
        },
      },
      async () => assert.fail('setup drift')
    ),
    failure('CATALOG_DRIFT')
  )
})

test('earlier archived writes still run at every boundary and current application tests catch the same regression', async (t) => {
  const { root, write, commit } = await fixture(t)
  await write('db/migrations/000001_start.sql', legacy)
  await withPreview(root, async () => {})
  commit('old writer')
  const original = await qualify(root, { application: hash('old') })
  const prior = priorRelease(original, [], [{ file: 'old.sql', sql: oldWriter }])
  await write('db/migrations/000002_remove.sql', 'DROP TRIGGER copy_line ON invoices RESTRICT;')
  await write('db/migrations/000003_restore.sql', trigger)
  await withPreview(root, async () => {})
  commit('restore the effect too late')
  const to = await qualify(root, { application: hash('current'), from: [original] })
  await assert.rejects(
    withRehearsal(
      {
        to,
        from: original,
        atBoundary: async ({ url, position }) => {
          await withClient(url, async (c) => {
            await c.query(writeInvoice)
            if (!(await c.query('TABLE lines')).rowCount) throw new Error('missing receipt at ' + position)
          })
        },
      },
      async () => assert.fail('test failed earlier')
    ),
    /missing receipt at 2/u
  )
  await assert.rejects(qualify(root, { application: hash('current'), from: [prior] }), failure('EXERCISE_FAILED'))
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
    return { consumers: isolated, url, target, artifact }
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
