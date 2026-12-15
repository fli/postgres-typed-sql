import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from 'pg'
import { baseline } from '../src/adoption.js'
import { cleanupSubject } from '../src/cleanup.js'
import { startCluster, withClient } from '../src/database.js'
import { readHistory } from '../src/history.js'
import { hash } from '../src/io.js'
import { createLedger, inspectTarget, inspectInstallation } from '../src/ledger.js'
import { withPreview } from '../src/preview.js'
import { withRehearsal } from '../src/rehearsal.js'
import { activate, adopt, apply, describeRelease, qualify, retain, status } from '../src/release.js'
import { failure, fixture, isolated } from './fixtures.js'

test('one verified baseline serves populated adoption and fresh installation without previous migration files', async (t) => {
  const { root, write, commit } = await fixture(t)
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const { url } = await cluster.database()
  const target = (await inspectTarget(url)).key
  const sql = (text: string) => withClient(url, async (c) => (await c.query(text)).rows)
  const schema = `CREATE TABLE account(id int primary key, credit int not null CHECK(credit>=0));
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
  await withPreview(root, async () => {})
  const base = commit('first reviewed release')
  const options = { application: hash('app'), externalSchemas: ['platform', 'jobs'] }
  const artifact = await qualify(root, options)
  const input = { consumers: isolated, url, target, artifact }
  assert.deepEqual((await describeRelease(artifact)).externalSchemas, ['jobs', 'platform'])
  const untouched = async () =>
    assert.deepEqual(await sql("SELECT to_regnamespace('_pts_migrate') IS NULL AS empty"), [{ empty: true }])
  await assert.rejects(adopt({ ...input, target: 'other' }), failure('WRONG_TARGET'))
  await assert.rejects(apply(input), failure('CATALOG_DRIFT'))
  await assert.rejects(sql('UPDATE account SET credit=-1'), /check constraint/u)
  await untouched()
  await sql('UPDATE account SET credit=4; ALTER TABLE account ADD extra int;')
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
  await assert.rejects(sql('UPDATE account SET credit=-1'), /check constraint/u)
  await sql('UPDATE account SET credit=4')
  const parallel = await qualify(root, { ...options, application: hash('other') })
  await assert.rejects(adopt({ ...input, artifact: parallel }), failure('ADOPTION_CONFLICT'))
  const blank = await cluster.database()
  const fresh = { consumers: isolated, url: blank.url, target: (await inspectTarget(blank.url)).key, artifact }
  await assert.rejects(adopt(fresh), failure('CATALOG_DRIFT'))
  assert.deepEqual((await apply(fresh)).applied, ['000001_baseline.sql'])
  await assert.rejects(adopt(fresh), failure('ADOPTION_CONFLICT'))
  await withClient(blank.url, async (c) => {
    assert.deepEqual((await c.query('SELECT * FROM currency')).rows, [])
    assert.deepEqual((await c.query('SELECT * FROM account')).rows, [])
  })
  await write('db/migrations/000002_correct.sql', 'UPDATE account SET credit=credit+1;')
  await withPreview(root, async () => {})
  commit('a second step with exactly the same catalog')
  const next = await qualify(root, { ...options, base })
  const other = await cluster.database()
  await withClient(other.url, (c) => c.query(schema))
  const longer = { consumers: isolated, url: other.url, target: (await inspectTarget(other.url)).key, artifact: next }
  const start = await adopt(longer)
  assert.equal(start.status, 'pending')
  assert.equal(start.history, receipts[0]?.history)
  assert.deepEqual(start.remaining, ['000002_correct.sql'])
  assert.equal((await adopt(longer)).created, false)
  assert.deepEqual((await apply(longer)).applied, start.remaining)
  await assert.rejects(adopt(longer), failure('ADOPTION_CONFLICT'))
  assert.deepEqual((await apply({ ...input, artifact: next })).applied, ['000002_correct.sql'])
  assert.deepEqual(await sql('SELECT * FROM account'), [{ id: 42, credit: 5 }])
  const inherited = await qualify(root, { application: hash('inherited'), from: [artifact] })
  assert.deepEqual((await describeRelease(inherited)).externalSchemas, ['jobs', 'platform'])
  await assert.rejects(
    qualify(root, { application: hash('bad'), from: [artifact], externalSchemas: [] }),
    failure('EXTERNAL_SCHEMA')
  )
  const widened = await qualify(root, { ...options, base, externalSchemas: ['jobs', 'platform', 'other'] })
  await assert.rejects(status({ ...fresh, artifact: widened }), failure('PROJECT_SCOPE'))
})

test('one real commit adopts only schema and runs reconciliation on both paths', async (t) => {
  const { root, write, commit } = await fixture(t)
  const schema = `
    CREATE TABLE company(id bigint GENERATED ALWAYS AS IDENTITY (START WITH 41) PRIMARY KEY, region text);
    CREATE TABLE market(code text PRIMARY KEY, currency text NOT NULL);
    CREATE MATERIALIZED VIEW active AS SELECT id FROM company WITH NO DATA;`
  const reconcile = `
    INSERT INTO market VALUES ('CH','CHF') ON CONFLICT (code) DO NOTHING;
    DO $$ BEGIN
      IF (SELECT currency FROM market WHERE code='CH') IS DISTINCT FROM 'CHF' THEN
        RAISE EXCEPTION 'Review the existing currency';
      END IF;
    END $$;
    ALTER TABLE company ADD COLUMN currency text;
    UPDATE company SET currency=(SELECT currency FROM market WHERE code=region);
    ALTER TABLE company ALTER COLUMN currency SET NOT NULL;
    REFRESH MATERIALIZED VIEW active;`
  await write('db/migrations/000001_schema.sql', schema)
  await write('db/migrations/000002_markets.sql', reconcile)
  await write('company.typed.sql', 'SELECT currency FROM company WHERE id=:id')
  await withPreview(root, async () => {})
  const ref = commit('the real candidate contains both steps and the final typed query')
  const options = { application: hash('release') }
  const artifact = await qualify(root, options)
  assert.equal((await describeRelease(artifact)).source.commit, ref)
  assert.deepEqual((await describeRelease(artifact)).bases, [])
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const install = async () => {
    const { url } = await cluster.database()
    return { consumers: isolated, url, target: (await inspectTarget(url)).key, artifact }
  }
  const sql = (url: string, query: string) => withClient(url, async (client) => (await client.query(query)).rows)
  const existing = await install()
  await sql(existing.url, schema + "INSERT INTO company(region) VALUES('CH'); INSERT INTO market VALUES('CH','CHF');")
  const receipt = await adopt(existing)
  assert.equal(receipt.position, 1)
  assert.equal(receipt.status, 'pending')
  assert.deepEqual(receipt.remaining, ['000002_markets.sql'])
  assert.deepEqual((await status(existing)).remaining, receipt.remaining)
  await assert.rejects(
    status({ ...existing, consumers: async () => [artifact.sha256] }),
    failure('UNQUALIFIED_CONSUMER')
  )
  const results = await Promise.all([apply(existing), apply(existing)])
  assert.deepEqual(
    results.flatMap((r) => r.applied),
    receipt.remaining
  )
  assert.deepEqual(await sql(existing.url, 'SELECT id::int,currency FROM company'), [{ id: 41, currency: 'CHF' }])
  assert.deepEqual(await sql(existing.url, 'SELECT id::int FROM active'), [{ id: 41 }])
  await assert.rejects(adopt(existing), failure('ADOPTION_CONFLICT'))
  const fresh = await install()
  assert.deepEqual((await apply(fresh)).applied, ['000001_schema.sql', '000002_markets.sql'])
  assert.deepEqual(await sql(fresh.url, 'TABLE market'), [{ code: 'CH', currency: 'CHF' }])
  assert.deepEqual(await sql(fresh.url, 'TABLE company'), [])
  const conflict = await install()
  await sql(conflict.url, schema + "INSERT INTO market VALUES('CH','NZD');")
  await adopt(conflict)
  await assert.rejects(apply(conflict), failure('POSTGRES'))
  assert.equal((await status(conflict)).count, 1)
  assert.deepEqual(await sql(conflict.url, 'TABLE market'), [{ code: 'CH', currency: 'NZD' }])
  await withRehearsal(
    {
      to: artifact,
      from: 1,
      populate: async ({ url }) => {
        await sql(url, "INSERT INTO company(region) VALUES('CH')")
      },
    },
    async ({ url }) => {
      assert.deepEqual(await sql(url, 'SELECT currency FROM company'), [{ currency: 'CHF' }])
    }
  )
  await assert.rejects(
    withRehearsal(
      {
        to: artifact,
        from: 1,
        populate: async ({ url }) => {
          await sql(url, "INSERT INTO market VALUES('CH','NZD')")
        },
      },
      async () => assert.fail('unexpected success')
    ),
    failure('POSTGRES')
  )
})

test('later cleanup cannot hide a seeded first boundary', async (t) => {
  const { root, write, commit } = await fixture(t)
  await write(
    'db/migrations/000001_data.sql',
    `
    CREATE TABLE needed(id int PRIMARY KEY);
    CREATE TABLE source(id int PRIMARY KEY);
    CREATE FUNCTION populate() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO needed VALUES(NEW.id); RETURN NEW; END $$;
    CREATE CONSTRAINT TRIGGER populate AFTER INSERT ON source DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION populate();
    DO $$ BEGIN INSERT INTO source VALUES (1); END $$;`
  )
  await write('db/migrations/000002_clear.sql', 'DELETE FROM source; DELETE FROM needed;')
  await withPreview(root, async () => {})
  commit('both tables are empty after full replay')
  const artifact = await qualify(root, { application: hash('app') })
  await assert.rejects(
    adopt({ consumers: isolated, url: 'unused', target: 'unused', artifact }),
    failure('BASELINE_DATA')
  )
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const { url } = await cluster.database()
  assert.equal((await apply({ consumers: isolated, url, target: (await inspectTarget(url)).key, artifact })).count, 2)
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
  const input = { consumers: isolated, url, target: (await inspectTarget(url)).key, artifact }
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

test('a removed enrollment option, skipped data and a no-op baseline cannot silently adopt a target', async (t) => {
  const { root, write, commit } = await fixture(t)
  const file = 'db/migrations/000001_base.sql'
  const options = { application: hash('app'), enrollment: { directory: 'history' } }
  await write(file, 'CREATE TABLE required(id int); INSERT INTO required VALUES(1);')
  await withPreview(root, async () => {})
  commit('data')
  await assert.rejects(qualify(root, options), failure('REMOVED_ENROLLMENT'))
  const input = { consumers: isolated, url: 'unused', target: 'unused' }
  await assert.rejects(
    adopt({ ...input, artifact: await qualify(root, { application: options.application }) }),
    failure('BASELINE_DATA')
  )
  await write('db/checks/meaningless.sql', 'SELECT true;')
  commit('a passing assertion is no longer accepted')
  await assert.rejects(qualify(root, { application: options.application }), failure('REMOVED_INPUT'))
  await rm(join(root, 'db/checks/meaningless.sql'))
  await write(file, 'CREATE TABLE required AS SELECT 1 AS id;')
  await withPreview(root, async () => {})
  commit('seeded without an insert')
  await assert.rejects(
    adopt({ ...input, artifact: await qualify(root, { application: options.application }) }),
    failure('BASELINE_DATA')
  )
  for (const schema of [
    'CREATE TABLE t(i int); UPDATE t SET i=7;',
    'CREATE TABLE t(i int); WITH changed AS (DELETE FROM t RETURNING i) SELECT count(*) FROM changed;',
    'CREATE TABLE t(i int); DO $$ BEGIN INSERT INTO t VALUES (7); END $$;',
    'CREATE TABLE t(i int) PARTITION BY LIST(i); CREATE TABLE child PARTITION OF t DEFAULT; INSERT INTO t VALUES (7);',
    "CREATE SEQUENCE seq; DO $$ BEGIN PERFORM setval('seq', 81, false); END $$;",
    "CREATE SEQUENCE seq; DO $$ BEGIN PERFORM nextval('seq'); END $$;",
    'CREATE MATERIALIZED VIEW snapshot AS SELECT 1 AS n;',
    'CREATE TABLE t(i int); DO $$ BEGIN PERFORM lo_create(0); END $$;',
  ]) {
    await write(file, schema)
    await withPreview(root, async () => {})
    commit(schema)
    await assert.rejects(
      adopt({ ...input, artifact: await qualify(root, { application: options.application }) }),
      failure('BASELINE_DATA')
    )
  }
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
  await assert.rejects(apply({ consumers: isolated, url, target, artifact: writer }), failure('ARTIFACT_VERSION'))
  for (const artifact of [
    await qualify(root, { application, base }),
    await qualify(root, { application, from: [first] }),
  ])
    await assert.rejects(apply({ consumers: isolated, url, target, artifact }), failure('UNBOUND_PROJECT'))
  const origin = await sql('TABLE _pts_migrate.enrollment')
  const artifact = await qualify(root, { application, from: [await retain(writer)] })
  const input = { consumers: isolated, url, target, artifact }
  const pending = await status(input)
  assert.equal(pending.status, 'pending')
  assert.equal(pending.required, 'bind')
  assert.deepEqual(pending.remaining, [])
  await assert.rejects(
    activate(input, 1, {
      serving: async () => assert.fail('premature observation'),
      activateIfSelected: async () => assert.fail('premature activation'),
    }),
    failure('PENDING')
  )
  assert.equal(await bound(), false)
  const before = await inspectInstallation(url)
  assert.equal(before.bound, false)
  assert.equal(before.origin, 'enrollment')
  assert.equal(before.lastRelease, writer.sha256)
  assert.deepEqual((await apply(input)).applied, [])
  assert.equal((await status(input)).status, 'complete')
  assert.equal(await bound(), true)
  assert.equal((await inspectInstallation(url)).lastRelease, writer.sha256)
  await write('db/migrations/000002_correct.sql', 'UPDATE account SET id=id+1;')
  commit('move on from the original writer')
  const next = { ...input, artifact: await qualify(root, { application, base }) }
  assert.deepEqual((await apply(next)).applied, ['000002_correct.sql'])
  assert.deepEqual(await sql('TABLE account'), [{ id: 43 }])
  assert.deepEqual(await sql('TABLE _pts_migrate.enrollment'), origin)
  await sql('DELETE FROM _pts_migrate.enrollment')
  await assert.rejects(status(next), failure('DIVERGENT_HISTORY'))
})
