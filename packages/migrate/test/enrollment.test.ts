import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { cleanupSubject } from '../src/cleanup.js'
import { startCluster, withClient } from '../src/database.js'
import { hash } from '../src/io.js'
import { inspectTarget } from '../src/ledger.js'
import { legacyInventory } from '../src/legacy.js'
import { withPreview } from '../src/preview.js'
import { apply, describeRelease, enroll, qualify, status } from '../src/release.js'
import { failure, fixture } from './fixtures.js'

test('an application baseline needs independent history, exact structure, data checks and an explicit enrollment', async (t) => {
  const { root, write, commit } = await fixture(t)
  const schema = `CREATE TABLE history(version text,script text,type text,success boolean,checksum text);
  CREATE TABLE account(id int primary key, credit int not null);`
  const base = schema + ' INSERT INTO account VALUES(11,10);'
  await write('db/migrations/000001_base.sql', base)
  await write('db/checks/credit.sql', 'SELECT count(*)=1 FROM account WHERE credit>=0;')
  await write('previous/V1__start.sql', schema)
  await write('previous/V2__convert.ts', '/* Original implementation */')
  await write('previous/V3__credit.sql', 'UPDATE account SET credit=credit+5;')
  const inventory = await legacyInventory(join(root, 'previous'), 'versioned')
  const implementation = {
    version: '2',
    script: 'V2__convert.js',
    type: 'JS' as const,
    checksum: '7'.repeat(32),
    reason: 'Signed build prior to the source ledger',
  }
  await withPreview(root, async () => {})
  commit('reviewed transition')
  const options = {
    application: hash('app'),
    externalSchemas: ['jobs', 'platform'],
    enrollment: {
      directory: 'previous',
      baselineSha256: hash(base),
      inventoryDigest: inventory.digest,
      table: 'history',
      schema: 'public',
      baseline: { version: '1', script: 'initial' },
      previous: [implementation],
    },
  }
  const artifact = await qualify(root, options)
  assert.equal((await describeRelease(artifact)).enrollment, inventory.digest)
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const { url } = await cluster.database()
  const target = (await inspectTarget(url)).key
  const deployment = { url, target, artifact }
  const sql = (text: string) => withClient(url, async (c) => (await c.query(text)).rows)
  const verifyEmpty = async () =>
    assert.deepEqual(await sql("SELECT to_regnamespace('_pts_migrate') IS NULL AS empty"), [{ empty: true }])
  const third = inventory.files[2]?.sourceChecksum
  assert.ok(third)
  await sql(
    schema +
      `CREATE SCHEMA jobs; CREATE TABLE jobs.pending(id int);CREATE SCHEMA platform;
 INSERT INTO history VALUES ('1','initial','BASELINE',true,null),('2','V2__convert.js','JS',true,'${implementation.checksum}');
 INSERT INTO account VALUES(42,-1);`
  )
  await assert.rejects(apply(deployment), failure('CATALOG_DRIFT'))
  await assert.rejects(enroll({ ...deployment, target: 'other' }), failure('WRONG_TARGET'))
  await assert.rejects(enroll(deployment), failure('INCOMPLETE'))
  await verifyEmpty()
  await sql(`INSERT INTO history VALUES('3','V3__credit.sql','SQL',false,'${third}')`)
  await assert.rejects(enroll(deployment), failure('DIVERGENT_HISTORY'))
  await sql("UPDATE history SET success=true,checksum='changed' WHERE version='3'")
  await assert.rejects(enroll(deployment), failure('LEGACY_CHECKSUM'))
  await sql(
    `UPDATE history SET checksum='${third}' WHERE version='3'; UPDATE history SET checksum=null WHERE version='2';`
  )
  await assert.rejects(enroll(deployment), failure('LEGACY_CHECKSUM'))
  await sql(`UPDATE history SET checksum='${implementation.checksum}' WHERE version='2';CREATE SCHEMA unreviewed;`)
  await assert.rejects(enroll(deployment), failure('CATALOG_DRIFT'))
  await sql('DROP SCHEMA unreviewed')
  await assert.rejects(enroll(deployment), failure('ASSERTION_FAILED'))
  await verifyEmpty()
  await sql('UPDATE account SET credit=4')
  const receipt = await Promise.all([enroll(deployment), enroll(deployment)])
  assert.equal(receipt.filter((r) => r.created).length, 1)
  assert.ok(receipt[0]?.observed)
  assert.equal(receipt[0].observed, receipt[1]?.observed)
  assert.deepEqual((await apply(deployment)).applied, [])
  assert.deepEqual(await sql('SELECT * FROM account'), [{ id: 42, credit: 4 }])
  assert.deepEqual(await sql('SELECT execution FROM _pts_migrate.applied'), [{ execution: 'enrollment' }])
  await sql('ALTER TABLE jobs.pending ADD COLUMN deferred boolean')
  assert.equal((await status(deployment)).status, 'complete')
  await assert.rejects(cleanupSubject(deployment, 'relation', 'jobs', 'pending'), failure('MISSING_SUBJECT'))
  await sql("UPDATE history SET checksum=null WHERE version='2'")
  await assert.rejects(enroll(deployment), failure('LEGACY_CHECKSUM'))
  await sql("UPDATE history SET checksum='" + implementation.checksum + "' WHERE version='2'")
  await sql('ALTER TABLE account ADD changed boolean')
  await assert.rejects(status(deployment), failure('CATALOG_DRIFT'))
  await assert.rejects(enroll(deployment), failure('CATALOG_DRIFT'))
  await sql('ALTER TABLE account DROP changed')
  const empty = await cluster.database()
  const fresh = { url: empty.url, target: (await inspectTarget(empty.url)).key, artifact }
  assert.equal((await apply(fresh)).status, 'complete')
  await assert.rejects(enroll(fresh), failure('ENROLLMENT_CONFLICT'))
  await write('db/migrations/000002_next.sql', 'CREATE INDEX CONCURRENTLY by_credit ON account(credit);')
  await withPreview(root, async () => {})
  commit('next')
  const next = await qualify(root, {
    application: hash('next'),
    from: [artifact],
    externalSchemas: ['platform', 'jobs'],
  })
  assert.deepEqual((await apply({ ...deployment, artifact: next })).applied, ['000002_next.sql'])
  await assert.rejects(qualify(root, { application: hash('bad'), from: [artifact] }), failure('EXTERNAL_SCHEMA'))
  await assert.rejects(
    qualify(root, { ...options, enrollment: { ...options.enrollment, baselineSha256: hash('other') } }),
    failure('ENROLLMENT_SOURCE')
  )
  await write('previous/V3__credit.sql', 'UPDATE account SET credit=999;')
  commit('tampered original')
  await assert.rejects(qualify(root, options), failure('ENROLLMENT_SOURCE'))
})

test('qualification cannot hide application-owned objects in an external schema', async (t) => {
  const { root, write, commit } = await fixture(t)
  await write('db/migrations/000001_jobs.sql', 'CREATE SCHEMA jobs; CREATE TABLE jobs.account(id int);')
  await withPreview(root, async () => {})
  commit('application jobs')
  for (const externalSchemas of [['jobs'], ['public'], ['pg_catalog'], ['jobs', 'jobs']]) {
    await assert.rejects(qualify(root, { application: hash('app'), externalSchemas }), failure('EXTERNAL_SCHEMA'))
  }
})

test('enrollment occupies only the reviewed starting point even when the next step changes data alone', async (t) => {
  const { root, write, commit } = await fixture(t)
  const base =
    'CREATE TABLE log(version text, script text, type text, success boolean, checksum text); CREATE TABLE balance(units int);'
  await write('db/migrations/000001_initial.sql', base)
  await write('db/migrations/000002_extra.sql', 'UPDATE balance SET units=units+1')
  await write('old/V1__seed.sql', base)
  const inventory = await legacyInventory(join(root, 'old'), 'versioned')
  await withPreview(root, async () => {})
  commit('one enrolled step and one new effect')
  const artifact = await qualify(root, {
    application: hash('app'),
    enrollment: {
      directory: 'old',
      schema: 'public',
      table: 'log',
      inventoryDigest: inventory.digest,
      baselineSha256: hash(base),
    },
  })
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const { url } = await cluster.database()
  const target = (await inspectTarget(url)).key
  const deployment = { url, target, artifact }
  const query = (sql: string) => withClient(url, async (client) => (await client.query(sql)).rows)
  assert.ok(inventory.files[0])
  await query(
    base +
      `INSERT INTO log VALUES('1','V1__seed.sql','SQL',true,'${inventory.files[0].sourceChecksum}');
   INSERT INTO balance VALUES(10);INSERT INTO log SELECT * FROM log;`
  )
  await assert.rejects(enroll(deployment), failure('DIVERGENT_HISTORY'))
  await query('DELETE FROM log WHERE ctid=(SELECT ctid FROM log LIMIT 1)')
  assert.equal((await enroll(deployment)).created, true)
  assert.deepEqual((await status(deployment)).remaining, ['000002_extra.sql'])
  assert.deepEqual(await query('TABLE balance'), [{ units: 10 }])
  const attempts = await Promise.all([apply(deployment), apply(deployment)])
  assert.deepEqual(
    attempts.flatMap((result) => result.applied),
    ['000002_extra.sql']
  )
  assert.equal((await enroll(deployment)).created, false)
  assert.equal((await status(deployment)).status, 'complete')
  assert.deepEqual(await query('TABLE balance'), [{ units: 11 }])
})
