import assert from 'node:assert/strict'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { prepare } from '../src/admission.js'
import { open, encode } from '../src/artifact.js'
import { openArchive, qualify as build, requalify } from '../src/archive.js'
import { withClient, withCluster } from '../src/database.js'
import { readHistory } from '../src/history.js'
import { hash, identity } from '../src/io.js'
import { inspectInstallation, inspectTarget } from '../src/ledger.js'
import { rehearseUpgrade } from '../src/upgrade.js'
import { rehearse } from '../src/rehearsal.js'
import { adopt, apply, qualify, retain, status } from '../src/release.js'
import { refresh } from '../src/revision.js'
import { failure, fixture, isolated, opened, startAt } from './fixtures.js'

const application = hash('application')
const setup = 'CREATE SCHEMA jobs; CREATE TABLE jobs.queue(id int primary key);'
const upgraded = 'ALTER TABLE jobs.queue ADD COLUMN priority integer;'
const tuned = 'CREATE INDEX by_priority ON jobs.queue(priority);'
const shared = `CREATE TABLE messages (id int references jobs.queue);
  CREATE FUNCTION audit() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RETURN NEW; END$$;
  CREATE TRIGGER enqueue AFTER INSERT ON jobs.queue FOR EACH ROW EXECUTE FUNCTION audit();`
const parent = 'db/replays/upgraded.sql'
const child = 'db/replays/upgraded/tuned.sql'

test('scratch SQL supports full, nested catalogs without running on a deployment or hiding shared objects', async (t) => {
  const { root, write, commit } = await fixture(t)
  await write('db/prerequisites.sql', setup)
  await write(parent, upgraded)
  await write(child, tuned)
  await write('db/migrations/000001_app.sql', shared)
  await refresh({ root })
  const ref = commit('shared queue')
  await write(child, 'SELECT 1;')
  const buildResult = await build({ root, application, commit: ref })
  const release = await opened(buildResult)
  assert.deepEqual(release.replays, [parent, child])
  const { plan, data } = await open(release)
  const first = plan.history.steps[0]
  assert.ok(first)
  assert.equal(first.key, identity(['pts/prerequisites/1', hash(setup), first.file, first.sha256, first.execution]))
  assert.equal((await requalify({ root, release })).sha256, release.sha256)
  const corrupt = encode({
    ...data,
    replays: [
      { file: parent, sql: tuned },
      { file: child, sql: upgraded },
    ],
  })
  await assert.rejects(openArchive(corrupt.sha256, corrupt.bytes), failure('ARTIFACT_PROOF'))
  await assert.rejects(
    rehearse(release, { replay: 'elsewhere.sql' }, async () => {}),
    failure('INVALID_REPLAY')
  )
  await rehearse(release, { replay: child }, async ({ url }) => {
    await withClient(url, async (c) =>
      assert.equal((await c.query("SELECT to_regclass('jobs.by_priority') IS NOT NULL AS tuned")).rows[0].tuned, true)
    )
  })
  await assert.rejects(
    rehearse(
      release,
      {
        from: startAt(release, 1),
        replay: parent,
        populate: async ({ url }) => {
          await withClient(url, (c) => c.query(tuned))
        },
      },
      async () => assert.fail('switched catalog')
    ),
    failure('CATALOG_DRIFT')
  )
  await withCluster(async (cluster) => {
    for (const extra of ['', upgraded, upgraded + tuned]) {
      const { url } = await cluster.database()
      const target = (await inspectTarget(url)).key
      const deployment = { url, target, artifact: release, consumers: isolated }
      const sql = (text: string) => withClient(url, (c) => c.query(text))
      await assert.rejects(apply(deployment), failure('CATALOG_DRIFT'))
      assert.equal((await inspectInstallation(url)).initialized, false)
      await sql(setup + extra)
      assert.equal((await apply(deployment)).applied.length, 1)
      assert.deepEqual((await apply(deployment)).applied, [])
      await sql('ALTER TABLE jobs.queue DISABLE TRIGGER enqueue')
      await assert.rejects(status(deployment), failure('CATALOG_DRIFT'))
    }
  })
})

test('a target cannot switch between two qualified paths during a transaction', async (t) => {
  const { root, write, commit } = await fixture(t)
  await write('db/environment.sql', setup)
  await write(parent, upgraded)
  await write(
    'db/migrations/000001_queue.sql',
    `DO $$BEGIN IF EXISTS (SELECT FROM jobs.queue) THEN
      ALTER TABLE jobs.queue ADD COLUMN priority integer; END IF; END$$;
      CREATE TABLE inbox (id integer);`
  )
  await refresh({ root })
  commit('conditional migration')
  const artifact = await qualify(root, { application })
  await withCluster(async (cluster) => {
    const { url } = await cluster.database()
    const target = (await inspectTarget(url)).key
    await withClient(url, (c) => c.query(setup + 'INSERT INTO jobs.queue VALUES (1);'))
    await assert.rejects(apply({ url, target, artifact, consumers: isolated }), failure('UNEXPECTED_EFFECT'))
    assert.equal((await inspectInstallation(url)).count, 0)
    const row = await withClient(url, (c) => c.query("SELECT to_regclass('inbox') AS inbox"))
    assert.equal(row.rows[0].inbox, null)
  })
})

test('retained callers require their original paths, and adoption observes the installed first boundary', async (t) => {
  const { root, write, commit } = await fixture(t)
  await write('db/environment.sql', setup)
  await write('db/migrations/000001_app.sql', shared)
  await refresh({ root })
  commit('original')
  const previous = await qualify(root, { application })
  await write(parent, upgraded)
  commit('upgrade')
  const prior = await qualify(root, { application, from: [previous] })
  const record = await retain(prior)
  await write(child, tuned)
  commit('tune')
  const artifact = await qualify(root, { application, from: [record], writers: [prior] })
  await withCluster(async (cluster) => {
    const { url } = await cluster.database()
    const target = (await inspectTarget(url)).key
    await withClient(url, (c) => c.query(setup + upgraded + tuned + shared + 'INSERT INTO jobs.queue VALUES(1);'))
    const deploy = { url, target, artifact, consumers: async () => [prior.sha256] }
    await assert.rejects(
      adopt({ ...deploy, consumers: async () => [hash('unknown')] }),
      failure('UNQUALIFIED_CONSUMER')
    )
    assert.equal((await adopt(deploy)).position, 1)
    assert.equal((await status(deploy)).status, 'complete')
  })
  await write(parent, upgraded + ' -- replaced')
  commit('change recorded replay bytes')
  await assert.rejects(qualify(root, { application, from: [record] }), failure('START_DRIFT'))
  await rm(join(root, parent))
  commit('orphan')
  await assert.rejects(qualify(root, { application }), failure('INVALID_REPLAY'))
  await write(parent, 'BEGIN; SELECT 1;')
  commit('transaction control')
  await assert.rejects(qualify(root, { application }), failure('UNSUPPORTED_SQL'))
})

test('changing the current environment invalidates the revision and catalog, never the existing SQL keys', async (t) => {
  const { root, write, commit } = await fixture(t)
  await write('db/prerequisites.sql', setup)
  await write('db/migrations/000001_app.sql', shared)
  const first = await refresh({ root })
  const previous = commit('old setup')
  const original = await readHistory(root)
  await write('db/environment.sql', setup + upgraded)
  const second = await refresh({ root })
  assert.notEqual(first.receipt.revision, second.receipt.revision)
  assert.equal(original.digest, (await readHistory(root)).digest)
  const current = commit('new environment')
  const release = await qualify(root, { application, base: current })
  const old = await qualify(root, { application, ref: previous })
  await assert.rejects(qualify(root, { application, writers: [old] }), failure('START_DRIFT'))
  await withCluster(async (cluster) => {
    const { url } = await cluster.database()
    const target = (await inspectTarget(url)).key
    const input = { url, target, artifact: release, consumers: isolated }
    await withClient(url, (c) => c.query(setup))
    await apply({ ...input, artifact: old })
    await assert.rejects(apply(input), failure('CATALOG_DRIFT'))
    await withClient(url, (c) => c.query(upgraded))
    assert.deepEqual((await apply(input)).applied, [])
  })
  await write('db/prerequisites.sql', setup + ' -- rewritten')
  commit('rewrite')
  await assert.rejects(qualify(root, { application, base: previous }), failure('HISTORY_CHANGED'))
})

test('external infrastructure is scoped by extension membership or exact independently owned routine', async (t) => {
  const { root, write, commit } = await fixture(t)
  await write(
    'db/migrations/000001_app.sql',
    `CREATE TABLE jobs(id int);
    CREATE FUNCTION memo() RETURNS text LANGUAGE sql AS $$ SELECT '雪;
-- Name: still data
;' $$;`
  )
  await refresh({ root })
  const dump = await readFile(join(root, 'db/schema.sql'), 'utf8')
  assert.ok(dump.includes('雪;\n-- Name: still data\n;'))
  commit('original')
  await withCluster(async (cluster) => {
    const { url } = await cluster.database()
    const target = (await inspectTarget(url)).key
    const sql = (text: string) => withClient(url, (c) => c.query(text))
    await sql(`CREATE ROLE platform; CREATE EXTENSION hstore;
      CREATE FUNCTION worker() RETURNS int LANGUAGE SQL AS 'SELECT 7';`)
    const routine = hash((await sql("SELECT pg_get_functiondef('worker()'::regprocedure) AS body")).rows[0].body)
    const artifact = await qualify(root, { application, externalExtensions: ['hstore'], externalRoutines: [routine] })
    const deployment = { url, target, artifact, consumers: isolated }
    await assert.rejects(apply(deployment), failure('CATALOG_DRIFT'))
    await sql('ALTER FUNCTION worker() OWNER TO platform')
    assert.equal((await apply(deployment)).status, 'complete')
    await sql('CREATE TABLE unrelated(id integer)')
    await assert.rejects(status(deployment), failure('CATALOG_DRIFT'))
    await sql("DROP TABLE unrelated; CREATE OR REPLACE FUNCTION worker() RETURNS int LANGUAGE SQL AS 'SELECT 42';")
    await assert.rejects(status(deployment), failure('CATALOG_DRIFT'))
    await assert.rejects(
      qualify(root, { application, from: [artifact], externalRoutines: [] }),
      failure('EXTERNAL_ROUTINE')
    )
    await assert.rejects(
      qualify(root, { application, from: [artifact], externalExtensions: [] }),
      failure('EXTERNAL_EXTENSION')
    )
  })
  await write('db/environment.sql', 'CREATE EXTENSION hstore;')
  await refresh({ root })
  commit('overlap')
  await assert.rejects(qualify(root, { application, externalExtensions: ['hstore'] }), failure('EXTERNAL_EXTENSION'))
})
test('an external installer must reproduce a qualified environment at the same completed SQL boundary', async (t) => {
  const { root, write, commit } = await fixture(t)
  await write('db/environment.sql', setup)
  await write(parent, upgraded)
  await write('db/migrations/000001_app.sql', shared)
  await refresh({ root })
  commit('prior')
  const from = await opened(await qualify(root, { application }))
  const change = 'ALTER TABLE jobs.queue ADD COLUMN enabled boolean'
  // An upgraded install appends its column after priority. Fresh installs
  // put it in the same position only after replaying the variant explicitly.
  await write('db/environment.sql', setup + change + ';')
  await write(parent, 'ALTER TABLE jobs.queue DROP COLUMN enabled;' + upgraded + change + ';')
  await refresh({ root })
  const ref = commit('installer revision')
  const options = { root, commit: ref, application: hash('new installer'), starts: [{ commit: ref }] }
  const draft = await build(options)
  const original = await retain(from)
  await assert.rejects(build({ ...options, consumers: [from] }), failure('START_DRIFT'))
  const calls: (string | undefined)[] = []
  const checked = await rehearseUpgrade(from, draft, {
    consumers: [from],
    upgrade: async ({ url, replay }) => {
      calls.push(replay)
      await withClient(url, (c) => c.query(change))
    },
  })
  assert.deepEqual(calls, [undefined, parent])
  assert.equal(checked.paths.length, 2)
  assert.ok(checked.paths.every((path) => path.before !== path.after))
  const [caller] = checked.consumers
  assert.ok(caller)
  assert.equal(caller.release, from.sha256)
  assert.equal(caller.application, from.application)
  assert.notEqual(caller.sha256, original.sha256)
  const release = await opened(await build({ ...options, consumers: checked.consumers }))
  assert.equal(release.consumers[0]?.evidence, caller.sha256)
  await withCluster(async (cluster) => {
    const { url } = await cluster.database()
    const target = (await inspectTarget(url)).key
    await withClient(url, (c) => c.query(setup + upgraded))
    const input = { url, target, artifact: release, consumers: async () => [from.release] }
    await apply({ ...input, artifact: from, consumers: isolated })
    await assert.rejects(apply(input), failure('CATALOG_DRIFT'))
    await withClient(url, (c) => c.query(change))
    assert.deepEqual((await apply(input)).applied, [])
  })
  for (const sql of [
    change + '; DROP TRIGGER enqueue ON jobs.queue',
    change + "; COMMENT ON TABLE jobs.queue IS 'unexpected'",
    change + "; UPDATE _pts_migrate.applied SET release=repeat('a',64)",
    'SELECT 1',
  ]) {
    await assert.rejects(
      rehearseUpgrade(from, draft, {
        consumers: [from],
        upgrade: async ({ url }) => {
          await withClient(url, (c) => c.query(sql))
        },
      }),
      failure('UPGRADE_DRIFT')
    )
  }
  await assert.rejects(
    rehearseUpgrade(from, draft, { consumers: [release], upgrade: async () => assert.fail('unexpected caller') }),
    failure('UNQUALIFIED_CONSUMER')
  )
  await write('db/migrations/000002_data.sql', 'SELECT 1;')
  await refresh({ root })
  const next = await build({ ...options, commit: commit('later migration'), consumers: checked.consumers })
  await assert.rejects(
    rehearseUpgrade(from, next, { consumers: [from], upgrade: async () => assert.fail('different SQL') }),
    failure('UPGRADE_INPUTS')
  )
})
test('setup cannot create ledger entries or provide hidden data dependencies', async (t) => {
  const { root, write, commit } = await fixture(t)
  await write('db/migrations/000001_schema.sql', 'CREATE TABLE inbox(id int);')
  await write('db/environment.sql', setup)
  await refresh({ root })
  for (const sql of [
    'INSERT INTO jobs.queue VALUES(42);',
    'CREATE SCHEMA _pts_migrate;',
    "CREATE SEQUENCE seq; SELECT nextval('seq');",
  ]) {
    await write(parent, sql)
    commit('invalid fixture')
    await assert.rejects(qualify(root, { application }), failure('INVALID_ENVIRONMENT'))
  }
  await write('db/environment.sql', setup + 'INSERT INTO jobs.queue VALUES (1);')
  await assert.rejects(refresh({ root }), failure('INVALID_ENVIRONMENT'))
})
test('a new environment cannot silently change the meaning of a concurrent migration', async (t) => {
  const { root, write, git, commit } = await fixture(t)
  await write('db/environment.sql', setup)
  await write('db/migrations/000001_app.sql', shared)
  await refresh({ root })
  const base = commit('queue')
  await write('db/migrations/000002_priority.sql', 'ALTER TABLE jobs.queue ADD COLUMN IF NOT EXISTS priority bigint;')
  const main = commit('add priority')
  git('switch', '-q', '-c', 'environment', base)
  await write('db/environment.sql', setup + upgraded)
  const source = commit('platform adds integer priority')
  for (const [parent, proposal] of [
    [main, source],
    [source, main],
  ] as const) {
    await assert.rejects(prepare({ root, parent, change: { base, source: proposal } }), failure('CHANGED_MEANING'))
  }
})
