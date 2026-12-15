import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from 'pg'
import { baseline } from '../src/adoption.js'
import { cleanupSubject } from '../src/cleanup.js'
import { startCluster, withClient } from '../src/database.js'
import { readHistory } from '../src/history.js'
import { hash } from '../src/io.js'
import { createLedger, inspectTarget } from '../src/ledger.js'
import { withPreview } from '../src/preview.js'
import { adopt, apply, describeRelease, qualify, retain, status } from '../src/release.js'
import { failure, fixture } from './fixtures.js'

test('one verified baseline serves populated adoption and fresh installation without previous migration files', async (t) => {
  const { root, write, commit } = await fixture(t)
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const { url } = await cluster.database()
  const target = (await inspectTarget(url)).key
  const sql = (text: string) => withClient(url, async (c) => (await c.query(text)).rows)
  const schema = `CREATE TABLE account(id int primary key, credit int not null);
    CREATE TABLE currency(code text primary key);
    CREATE FUNCTION memo() RETURNS text LANGUAGE sql AS $$ SELECT 'café;
SET search_path = example;' $$;`
  await sql(schema + `INSERT INTO account VALUES(42,4); CREATE SCHEMA jobs; CREATE TABLE jobs.tasks(id int);`)
  const bin =
    process.env.PTS_PG_BIN ??
    execFileSync(process.env.PG_CONFIG ?? 'pg_config', ['--bindir'], { encoding: 'utf8' }).trim()
  const dump = execFileSync(
    join(bin, 'pg_dump'),
    ['--schema-only', '--no-owner', '--no-acl', '--no-tablespaces', '--exclude-schema=jobs', '--dbname', url],
    { encoding: 'utf8' }
  )
  await assert.rejects(baseline(root, dump.replace('\\unrestrict ', '\\unrestrict mismatch')), failure('DUMP_FORMAT'))
  await assert.rejects(
    baseline(root, dump.replace('\\unrestrict ', "INSERT INTO currency VALUES ('CHF');\n\\unrestrict ")),
    failure('DUMP_FORMAT')
  )
  const file = await baseline(root, dump)
  assert.equal(file, 'db/migrations/000001_baseline.sql')
  const draft = await readFile(join(root, file), 'utf8')
  assert.ok(draft.includes('café;\nSET search_path = example;'))
  assert.ok(!draft.includes('lock_timeout'))
  await assert.rejects(baseline(root, dump), failure('HISTORY_EXISTS'))
  await write(file, draft + "\nINSERT INTO public.currency VALUES('CHF');")
  await write(
    'db/checks/denomination.sql',
    "SELECT EXISTS(SELECT FROM currency WHERE code='CHF') AND NOT EXISTS(SELECT FROM account WHERE credit<0);"
  )
  await withPreview(root, async () => {})
  const base = commit('first reviewed release')
  const options = { application: hash('app'), externalSchemas: ['platform', 'jobs'] }
  const artifact = await qualify(root, options)
  const input = { url, target, artifact }
  assert.deepEqual((await describeRelease(artifact)).externalSchemas, ['jobs', 'platform'])
  const untouched = async () =>
    assert.deepEqual(await sql("SELECT to_regnamespace('_pts_migrate') IS NULL AS empty"), [{ empty: true }])
  await assert.rejects(adopt({ ...input, target: 'other' }), failure('WRONG_TARGET'))
  await assert.rejects(apply(input), failure('CATALOG_DRIFT'))
  await assert.rejects(adopt(input), failure('ASSERTION_FAILED'))
  await untouched()
  await sql("INSERT INTO currency VALUES('CHF'); ALTER TABLE account ADD extra int;")
  await assert.rejects(adopt(input), failure('CATALOG_DRIFT'))
  await untouched()
  await sql('ALTER TABLE account DROP extra')
  await assert.rejects(adopt({ ...input, consumers: async () => [hash('old app')] }), failure('UNQUALIFIED_CONSUMER'))
  await untouched()
  const receipts = await Promise.all([adopt(input), adopt(input)])
  assert.equal(receipts.filter((r) => r.created).length, 1)
  assert.equal(receipts[0]?.catalog, receipts[1]?.catalog)
  assert.equal((await adopt({ ...input, consumers: async () => [artifact.sha256] })).created, false)
  assert.deepEqual((await apply(input)).applied, [])
  assert.deepEqual(await sql('SELECT * FROM account'), [{ id: 42, credit: 4 }])
  assert.deepEqual(await sql('SELECT execution FROM _pts_migrate.applied'), [{ execution: 'baseline' }])
  await sql('ALTER TABLE jobs.tasks ADD extra boolean;')
  assert.equal((await status(input)).status, 'complete')
  await assert.rejects(cleanupSubject(input, 'relation', 'jobs', 'tasks'), failure('MISSING_SUBJECT'))
  await sql('UPDATE account SET credit=-1')
  await assert.rejects(adopt(input), failure('ASSERTION_FAILED'))
  await sql('UPDATE account SET credit=4')
  const parallel = await qualify(root, { ...options, application: hash('other') })
  await assert.rejects(adopt({ ...input, artifact: parallel }), failure('ADOPTION_CONFLICT'))
  const blank = await cluster.database()
  const fresh = { url: blank.url, target: (await inspectTarget(blank.url)).key, artifact }
  await assert.rejects(adopt(fresh), failure('CATALOG_DRIFT'))
  assert.deepEqual((await apply(fresh)).applied, ['000001_baseline.sql'])
  await assert.rejects(adopt(fresh), failure('ADOPTION_CONFLICT'))
  await withClient(blank.url, async (c) => {
    assert.deepEqual((await c.query('SELECT * FROM currency')).rows, [{ code: 'CHF' }])
    assert.deepEqual((await c.query('SELECT * FROM account')).rows, [])
  })
  await write('db/migrations/000002_correct.sql', 'UPDATE account SET credit=credit+1;')
  await withPreview(root, async () => {})
  commit('a second step with exactly the same catalog')
  const next = await qualify(root, { ...options, base })
  const other = await cluster.database()
  await withClient(other.url, (c) => c.query(schema))
  await assert.rejects(
    adopt({ url: other.url, target: (await inspectTarget(other.url)).key, artifact: next }),
    failure('INVALID_BASELINE')
  )
  assert.deepEqual((await apply({ ...input, artifact: next })).applied, ['000002_correct.sql'])
  assert.deepEqual(await sql('SELECT * FROM account'), [{ id: 42, credit: 5 }])
  await assert.rejects(qualify(root, { application: hash('bad'), from: [artifact] }), failure('EXTERNAL_SCHEMA'))
  const widened = await qualify(root, { ...options, base, externalSchemas: ['jobs', 'platform', 'other'] })
  await assert.rejects(status({ ...fresh, artifact: widened }), failure('PROJECT_SCOPE'))
})

test('retry adoption with the same artifact after a real COMMIT whose response was lost', async (t) => {
  const { root, write, commit } = await fixture(t)
  const schema = 'CREATE TABLE existing(id int primary key);'
  await write('db/migrations/000001_initial.sql', schema)
  await withPreview(root, async () => {})
  commit('baseline')
  const artifact = await qualify(root, { application: hash('only') })
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const { url } = await cluster.database()
  const input = { url, target: (await inspectTarget(url)).key, artifact }
  await withClient(url, (c) => c.query(schema + 'INSERT INTO existing VALUES(7);'))
  // Let PostgreSQL perform the real transaction. Discard only the reply.
  const query = Client.prototype.query
  const fault = t.mock.method(Client.prototype, 'query', function (this: Client, ...args: unknown[]) {
    const result = Reflect.apply(query, this, args)
    if (args[0] !== 'COMMIT') return result
    return Promise.resolve(result).then(() => {
      throw new Error('acknowledgement lost')
    })
  })
  try {
    await assert.rejects(adopt(input), failure('OUTCOME_UNKNOWN'))
  } finally {
    fault.mock.restore()
  }
  assert.equal((await adopt(input)).created, false)
  await withClient(url, async (c) => {
    assert.deepEqual((await c.query('TABLE existing')).rows, [{ id: 7 }])
    assert.deepEqual((await c.query('SELECT position FROM _pts_migrate.applied')).rows, [{ position: 1 }])
  })
})

test('a removed enrollment option, data without checks and a no-op baseline cannot silently adopt a target', async (t) => {
  const { root, write, commit } = await fixture(t)
  const file = 'db/migrations/000001_base.sql'
  const options = { application: hash('app'), enrollment: { directory: 'history' } }
  await write(file, 'CREATE TABLE required(id int); INSERT INTO required VALUES(1);')
  await withPreview(root, async () => {})
  commit('data')
  await assert.rejects(qualify(root, options), failure('REMOVED_ENROLLMENT'))
  const input = { url: 'unused', target: 'unused' }
  await assert.rejects(
    adopt({ ...input, artifact: await qualify(root, { application: options.application }) }),
    failure('BASELINE_CHECKS')
  )
  await write(file, 'CREATE TABLE required AS SELECT 1 AS id;')
  await withPreview(root, async () => {})
  commit('seeded without an insert')
  await assert.rejects(
    adopt({ ...input, artifact: await qualify(root, { application: options.application }) }),
    failure('BASELINE_CHECKS')
  )
  await write(file, 'SELECT 1;')
  await withPreview(root, async () => {})
  commit('empty')
  await assert.rejects(
    adopt({ ...input, artifact: await qualify(root, { application: options.application }) }),
    failure('INVALID_BASELINE')
  )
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

test('an unbound native ledger requires its actual writer once and preserves the beta.3 receipt', async (t) => {
  const { root, write, commit } = await fixture(t)
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const { url } = await cluster.database()
  const schema = 'CREATE TABLE account(id int PRIMARY KEY);'
  await write('db/migrations/000001_account.sql', schema)
  await withPreview(root, async () => {})
  const base = commit('native SQL')
  const first = await qualify(root, { application: hash('first') })
  // Model the wire format and already-applied native ledger of a prior
  // runner. No original migration directory or old executor is available.
  const prior = JSON.parse(Buffer.from(first.bytes).toString())
  prior.format = 1
  delete prior.bases
  delete prior.emptyBaseline
  const bytes = Buffer.from(JSON.stringify(prior) + '\n')
  const writer = { bytes, sha256: hash(bytes) }
  const [step] = (await readHistory(root)).steps
  assert.ok(step)
  await withClient(url, async (client) => {
    await client.query(schema + 'INSERT INTO account VALUES(42)')
    await createLedger(client)
    await client.query(
      `INSERT INTO _pts_migrate.applied(position,filename,sha256,execution,step_key,release)
      VALUES(1,$1,$2,'enrollment',$3,$4)`,
      [step.file, step.sha256, step.key, writer.sha256]
    )
    await client.query('CREATE TABLE _pts_migrate.enrollment(position int PRIMARY KEY,source text,observed text)')
    await client.query('INSERT INTO _pts_migrate.enrollment VALUES(1,$1,$2)', [hash('source'), hash('observed')])
  })
  const target = (await inspectTarget(url)).key
  const sql = (statement: string) => withClient(url, async (c) => (await c.query(statement)).rows)
  const bound = async () => (await sql("SELECT to_regclass('_pts_migrate.project') IS NOT NULL AS bound"))[0].bound
  const application = hash('current')
  await assert.rejects(apply({ url, target, artifact: writer }), failure('ARTIFACT_VERSION'))
  for (const artifact of [
    await qualify(root, { application, base }),
    await qualify(root, { application, from: [first] }),
  ])
    await assert.rejects(apply({ url, target, artifact }), failure('UNBOUND_PROJECT'))
  const origin = await sql('TABLE _pts_migrate.enrollment')
  const artifact = await qualify(root, { application, from: [await retain(writer)] })
  const input = { url, target, artifact }
  assert.equal((await status(input)).status, 'complete')
  assert.equal(await bound(), false)
  assert.deepEqual((await apply(input)).applied, [])
  assert.equal(await bound(), true)
  await write('db/migrations/000002_correct.sql', 'UPDATE account SET id=id+1;')
  commit('move on from the original writer')
  const next = { ...input, artifact: await qualify(root, { application, base }) }
  assert.deepEqual((await apply(next)).applied, ['000002_correct.sql'])
  assert.deepEqual(await sql('TABLE account'), [{ id: 43 }])
  assert.deepEqual(await sql('TABLE _pts_migrate.enrollment'), origin)
  await sql('DELETE FROM _pts_migrate.enrollment')
  await assert.rejects(status(next), failure('DIVERGENT_HISTORY'))
})
