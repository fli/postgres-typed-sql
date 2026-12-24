import { requalify } from '../src/archive.js'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chmod } from 'node:fs/promises'
import { rehearse } from '../src/rehearsal.js'
import { join } from 'node:path'
import test from 'node:test'
import { inspectCleanup, reconcileCleanup } from '../src/cleanup.js'
import { startCluster, withClient } from '../src/database.js'
import { hash } from '../src/io.js'
import { inspectInstallation, inspectTarget } from '../src/ledger.js'
import { refresh } from '../src/revision.js'
import { activate, adopt, apply, qualify, retain, status, writeArtifact, type Deployment } from '../src/release.js'
import { encode, open } from '../src/artifact.js'
import { opened, startAt, failure, fixture, isolated, priorRelease } from './fixtures.js'

function interrupt(input: Deployment, archive: string, edge: string) {
  const program = `
    import {channel} from 'node:diagnostics_channel'
    import {readFile} from 'node:fs/promises'
    import {apply,openArchive} from '${new URL('../src/index.js', import.meta.url).href}'
    const artifact=await openArchive(process.env.DIGEST,await readFile(process.env.ARCHIVE))
    channel('postgres-typed-sql.lifecycle').subscribe(({id})=>{
      if(id===process.env.EDGE)process.kill(process.pid,'SIGKILL')
    })
    await apply({url:process.env.SCRATCH,key:process.env.TARGET,observe:async()=>({
      selected:{generation:1,application:artifact.application,release:artifact.sha256},consumers:[]})},artifact)`
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      ARCHIVE: archive,
      DIGEST: input.artifact.sha256,
      EDGE: edge,
      SCRATCH: input.url,
      TARGET: input.target,
    },
  })
  assert.equal(child.signal, 'SIGKILL', child.stderr)
}

test('only an identical requalification can resume an interrupted release across PostgreSQL minors', async (t) => {
  const { root, write, commit } = await fixture(t)
  await write(
    'db/migrations/000001_seed.sql',
    `
    CREATE TABLE item(id int primary key, cost int, issued int NOT NULL);
    INSERT INTO item SELECT i,NULL,1 FROM generate_series(1,1003) i;
    ALTER TABLE item ALTER cost SET DEFAULT 7;
    ALTER TABLE item ADD CONSTRAINT priced CHECK (cost IS NOT NULL) NOT VALID;`
  )
  await write('db/migrations/000002_search.sql', 'CREATE INDEX CONCURRENTLY item_search ON item(issued)')
  await write('db/migrations/000003_fill.sql', "CALL _pts_migrate.backfill_default('public','item','cost')")
  await write('db/migrations/000004_correct.sql', 'UPDATE item SET issued=issued+1')
  await refresh({ root })
  commit('issue items')
  const artifact = await qualify(root, { application: hash('candidate') })
  const other = await qualify(root, { application: hash('different app') })
  const file = join(root, 'candidate.json')
  await writeArtifact(file, artifact)
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const { data } = await open(artifact)
  const previous = encode({ ...data, version: 180000 })
  const rechecked = await requalify({ root, release: await opened(previous) })
  for (const [edge, position] of [
    ['Target.executing.committed.verifying', 1],
    ['ConcurrentIndex.building.inspect.checking', 2],
    ['Backfill.working.batch.ready', 3],
  ] as const) {
    const { url } = await cluster.database()
    const input = { consumers: isolated, url, target: (await inspectTarget(url)).key, artifact }
    interrupt(input, file, edge)
    const ledger = () =>
      withClient(
        url,
        async (client) =>
          (await client.query('SELECT position, release FROM _pts_migrate.applied ORDER BY position')).rows
      )
    // Single-server CI. The real killed subprocess left a committed prefix
    // and possibly an outstanding attempt. Model the recorded writer at 18.0.
    await withClient(url, async (client) => {
      await client.query('UPDATE _pts_migrate.applied SET release=$1', [previous.sha256])
      await client.query('UPDATE _pts_migrate.attempt SET release=$1', [previous.sha256])
    })
    const before = await ledger()
    const conflict = position === 1 ? 'UNQUALIFIED_START' : 'ATTEMPT_CONFLICT'
    await assert.rejects(apply({ ...input, artifact: other }), failure(conflict))
    if (data.version > 180000) {
      await assert.rejects(apply({ ...input, artifact: previous }), failure('SERVER_VERSION'))
      await assert.rejects(apply(input), failure(conflict))
    }
    input.artifact = rechecked
    await assert.rejects(apply({ ...input, consumers: async () => [previous.sha256] }), failure('UNQUALIFIED_CONSUMER'))
    const pending = await status(input)
    assert.equal(pending.status, 'pending')
    assert.equal(pending.attempt, position === 1 ? undefined : position)
    if (position === 3) assert.equal(pending.processed, '1000')
    assert.deepEqual(await ledger(), before)
    const results = await Promise.all([apply(input), apply(input)])
    assert.deepEqual(
      results.flatMap((r) => r.applied),
      pending.remaining
    )
    assert.deepEqual((await ledger()).slice(0, before.length), before)
    assert.equal((await status(input)).status, 'complete')
    await withClient(url, async (client) => {
      assert.deepEqual((await client.query('SELECT count(*)::int AS n FROM item WHERE cost=7 AND issued=2')).rows, [
        { n: 1003 },
      ])
      assert.equal((await client.query('TABLE _pts_migrate.attempt')).rowCount, 0)
      if (data.version > 180000) {
        await client.query('UPDATE _pts_migrate.applied SET release=$1', [previous.sha256])
        const serving = { ...input, consumers: async () => [previous.sha256] }
        assert.equal((await status(serving)).status, 'complete')
        assert.deepEqual((await apply(serving)).applied, [])
        let live = { generation: 1, release: previous.sha256, application: data.application }
        const result = await activate(serving, 2, {
          serving: async () => live,
          activateIfSelected: async (requested) => {
            live = requested
          },
        })
        assert.deepEqual(result, { generation: 2, release: rechecked.sha256, application: data.application })
        await assert.rejects(status({ ...input, artifact }), failure('UNQUALIFIED_START'))
      }
    })
  }
})

test('an index claim after adoption prevents re-adoption and premature activation', async (t) => {
  const { root, write, commit } = await fixture(t)
  const first = 'CREATE TABLE orders (id int PRIMARY KEY, issued int)'
  await write('db/migrations/000001_schema.sql', first)
  await write('db/migrations/000002_index.sql', 'CREATE INDEX CONCURRENTLY orders_date ON orders(issued)')
  await refresh({ root })
  commit('schema and pending index')
  const artifact = await qualify(root, { application: hash('app') })
  const path = join(root, 'archive.json')
  await writeArtifact(path, artifact)
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const { url } = await cluster.database()
  await withClient(url, (client) => client.query(first))
  const input = { consumers: isolated, url, target: (await inspectTarget(url)).key, artifact }
  assert.equal((await adopt(input)).status, 'pending')
  interrupt(input, path, 'ConcurrentIndex.observed.claim.claimed')
  assert.equal((await status(input)).attempt, 2)
  await assert.rejects(adopt(input), failure('ADOPTION_CONFLICT'))
  await assert.rejects(
    activate(input, 1, {
      serving: async () => assert.fail('queried the router before the final boundary'),
      activateIfSelected: async () => assert.fail('activated a pending release'),
    }),
    failure('PENDING')
  )
  assert.deepEqual((await apply(input)).applied, ['000002_index.sql'])
  assert.equal((await status(input)).status, 'complete')
})

test('freeze committed bytes, serialize concurrent index builds, reconcile killed runners and fail closed on drift', async (t) => {
  const { root, write, commit } = await fixture(t)
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const initial = 'CREATE TABLE tags(id integer); INSERT INTO tags VALUES(1);'
  const path = 'db/migrations/000001_tags.sql'
  await write(path, initial)
  await refresh({ root })
  commit('tags')
  const first = await qualify(root, { application: hash('first') })
  const index = 'CREATE UNIQUE INDEX CONCURRENTLY tags_id ON tags(id);'
  await write('db/migrations/000002_lookup.sql', index)
  await write('db/migrations/000003_update.sql', 'UPDATE tags SET id=id+1;')
  await refresh({ root })
  const revision = commit('unique index and data fix')
  await write(path, 'DROP TABLE tags;')
  const artifact = await qualify(root, { application: hash('second'), from: [first] })
  const manifest = await opened(artifact)
  assert.equal(manifest.source.commit, revision)
  assert.equal(manifest.position, 3)
  const archive = join(root, 'second.json')
  await writeArtifact(archive, artifact)
  await assert.rejects(writeArtifact(archive, first), failure('ARTIFACT_EXISTS'))
  async function target() {
    const db = await cluster.database()
    const descriptor = await inspectTarget(db.url)
    return { consumers: isolated, url: db.url, target: descriptor.key, artifact }
  }
  const live = await target()
  const sql = (d: Deployment, text: string) => withClient(d.url, async (c) => (await c.query(text)).rows)
  await assert.rejects(apply({ ...live, artifact: { ...artifact, sha256: first.sha256 } }), failure('ARTIFACT_DIGEST'))
  await assert.rejects(apply({ ...live, target: 'a'.repeat(64) }), failure('WRONG_TARGET'))
  assert.equal((await status(live)).remaining.length, 3)
  assert.deepEqual(await sql(live, "SELECT to_regnamespace('_pts_migrate') AS name"), [{ name: null }])
  const results = await Promise.all([apply(live), apply(live), apply(live)])
  assert.deepEqual(results.map((r) => r.applied.length).sort(), [0, 0, 3])
  assert.deepEqual(await sql(live, 'select * from tags'), [{ id: 2 }])
  assert.equal((await status(live)).status, 'complete')
  await sql(live, 'ALTER TABLE tags ADD stray integer')
  await assert.rejects(status(live), (error: Error & { details?: Record<string, unknown> }) => {
    assert.equal(error.details?.position, 3)
    assert.deepEqual(error.details?.differences, [
      { kind: 'column', path: ['public', 'tags', 'stray'], change: 'unexpected' },
      { kind: 'order', path: ['public', 'tags'], change: 'changed' },
    ])
    return failure('CATALOG_DRIFT')(error)
  })
  await sql(live, 'ALTER TABLE tags DROP stray; DROP INDEX tags_id')
  await assert.rejects(status(live), (error: Error & { details?: Record<string, unknown> }) => {
    assert.deepEqual(error.details?.differences, [{ kind: 'index', path: ['public', 'tags_id'], change: 'missing' }])
    return failure('CATALOG_DRIFT')(error)
  })
  await sql(live, index)
  assert.equal((await status(live)).status, 'complete')
  await sql(live, "UPDATE _pts_migrate.applied SET sha256='incorrect' WHERE position=1")
  await assert.rejects(apply(live), failure('DIVERGENT_HISTORY'))

  const partial = await target()
  interrupt(partial, archive, 'Target.executing.committed.verifying')
  assert.deepEqual(await sql(partial, 'select position from _pts_migrate.applied'), [{ position: 1 }])
  interrupt(partial, archive, 'ConcurrentIndex.building.inspect.checking')
  assert.equal((await status(partial)).attempt, 2)
  assert.equal((await status(partial)).required, 'recover')
  const pending = await inspectInstallation(partial.url)
  assert.equal(pending.attempt?.release, artifact.sha256)
  assert.equal(pending.attempt?.kind, 'concurrent-index')
  assert.equal(pending.attempt?.basePosition, 0)
  const upgraded = await target()
  await apply({ ...upgraded, artifact: first })
  interrupt(upgraded, archive, 'ConcurrentIndex.observed.claim.claimed')
  assert.equal((await inspectInstallation(upgraded.url)).attempt?.basePosition, 1)
  assert.deepEqual((await apply(upgraded)).applied, ['000002_lookup.sql', '000003_update.sql'])
  const replacement = await qualify(root, { application: hash('replacement'), from: [first] })
  await assert.rejects(apply({ ...partial, artifact: replacement }), failure('ATTEMPT_CONFLICT'))
  assert.deepEqual(await sql(partial, "select indisvalid from pg_index where indexrelid='tags_id'::regclass"), [
    { indisvalid: true },
  ])
  assert.equal((await apply(partial)).applied.length, 2)
  assert.equal((await apply(partial)).applied.length, 0)
  assert.deepEqual(await sql(partial, 'select id from tags'), [{ id: 2 }])

  const invalid = await target()
  await apply({ ...invalid, artifact: first })
  await sql(invalid, 'insert into tags values(1)')
  await assert.rejects(apply(invalid), /could not create unique index/u)
  await assert.rejects(apply(invalid), failure('INDEX_INVALID'))
  await sql(invalid, 'DROP INDEX tags_id')
  await sql(invalid, 'CREATE INDEX tags_id ON tags(id)')
  await assert.rejects(apply(invalid), failure('INDEX_CONFLICT'))
  assert.deepEqual(await sql(invalid, 'select position from _pts_migrate.applied'), [{ position: 1 }])
  await sql(invalid, 'DROP INDEX tags_id')
  await sql(invalid, 'TRUNCATE tags')
  await sql(invalid, 'INSERT INTO tags VALUES(42)')
  await apply(invalid)
  assert.deepEqual(await sql(invalid, 'select id from tags'), [{ id: 43 }])
  await sql(invalid, 'TRUNCATE tags')
  assert.equal((await status(invalid)).status, 'complete') // Row counts are an application concern.
})

test('a populated upgrade enforces actual SQL and ledger atomicity before advancing a release', async (t) => {
  const { root, write, commit } = await fixture(t)
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const db = await cluster.database()
  const target = (await inspectTarget(db.url)).key
  await write('db/migrations/000001_tags.sql', 'CREATE TABLE tags(id int,position integer);')
  await refresh({ root })
  commit('base')
  const initial = await qualify(root, { application: hash('app') })
  await apply({ consumers: isolated, url: db.url, target, artifact: initial })
  await withClient(db.url, (c) => c.query('insert into tags values(1,null)'))
  await write(
    'db/migrations/000002_required.sql',
    'CREATE TABLE side_effect(id int); ALTER TABLE tags ALTER position SET NOT NULL;'
  )
  await refresh({ root })
  commit('empty replay succeeds')
  const unqualified = await qualify(root, { application: hash('new') })
  await assert.rejects(
    apply({ consumers: isolated, url: db.url, target, artifact: unqualified }),
    failure('UNQUALIFIED_START')
  )
  const release = await qualify(root, { application: hash('new'), from: [initial] })
  await assert.rejects(apply({ consumers: isolated, url: db.url, target, artifact: release }), /contains null values/u)
  await withClient(db.url, async (c) => {
    assert.deepEqual(
      (await c.query("select to_regclass('side_effect') as relation, max(position) as last from _pts_migrate.applied"))
        .rows,
      [{ relation: null, last: 1 }]
    )
  })
  const upgrade = await opened(release)
  await assert.rejects(
    rehearse(
      upgrade,
      {
        from: startAt(upgrade, 1),
        populate: async ({ url }) => {
          await withClient(url, (c) => c.query('insert into tags values(1,null)'))
        },
      },
      async () => assert.fail('upgrade must reject nulls')
    ),
    /contains null values/u
  )
})

test('committed batches survive a killed runner, write protection and cleanup span two real targets', async (t) => {
  const { root, write, commit } = await fixture(t)
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const schema = `CREATE TABLE tags(id int primary key, position integer);
    INSERT INTO tags (id) SELECT generate_series(1,2050);
    ALTER TABLE tags ALTER position SET DEFAULT 0;
    ALTER TABLE tags ADD CONSTRAINT required CHECK(position IS NOT NULL) NOT VALID;`
  await write('db/migrations/000001_guard.sql', schema)
  await refresh({ root })
  commit('guard')
  const prior = await qualify(root, { application: hash('guard') })
  const targets: Deployment[] = []
  for (let i = 0; i < 2; i++) {
    const { url } = await cluster.database()
    const { key: target } = await inspectTarget(url)
    const plan = { consumers: isolated, target, url, artifact: prior }
    await apply(plan)
    targets.push(plan)
  }
  const [one, two] = targets
  assert.ok(one && two)
  const observation = await inspectCleanup(one.url, one.target)
  const subject = observation.suggestions[0]?.subject
  assert.ok(subject)
  const task = {
    origin: prior.sha256,
    owner: 'database',
    reason: 'validate after filling legacy rows',
    subject,
    outcome: 'validated' as const,
    targets: targets.map((t) => t.target),
  }
  assert.equal((await reconcileCleanup(task, targets)).phase, 'proposed')
  await write('db/migrations/000002_batch.sql', "CALL _pts_migrate.backfill_default('public','tags','position');")
  await write(
    'db/migrations/000003_validate.sql',
    'ALTER TABLE tags VALIDATE CONSTRAINT required; ALTER TABLE tags ALTER position SET NOT NULL;'
  )
  const file = await write('query.typed.sql', 'SELECT position FROM tags WHERE id=:id')
  await refresh({ root }, async (s) => {
    assert.match(s.sql?.declarations(file, 'SELECT position FROM tags WHERE id=:id') ?? '', /position: number\n/u)
  })
  commit('backfill and enforce')
  const release = await qualify(root, { application: hash('strict'), from: [prior] })
  const output = join(root, 'backfill.json')
  await writeArtifact(output, release)
  const a = { ...one, artifact: release },
    b = { ...two, artifact: release }
  interrupt(a, output, 'Backfill.working.batch.ready')
  assert.equal((await status(a)).processed, '1000')
  const changed = await qualify(root, { application: hash('different'), from: [prior] })
  await assert.rejects(apply({ ...a, artifact: changed }), failure('ATTEMPT_CONFLICT'))
  await withClient(a.url, async (client) => {
    assert.deepEqual((await client.query('SELECT count(*)::int AS n FROM tags WHERE position IS NULL')).rows, [
      { n: 1050 },
    ])
    await assert.rejects(client.query('insert into tags values(4001,null)'), /violates check/u)
    await client.query('insert into tags(id) values(4002)')
  })
  await apply(a)
  await withClient(a.url, async (client) => {
    assert.deepEqual((await client.query('SELECT count(*)::int AS n FROM tags WHERE position=0')).rows, [{ n: 2051 }])
  })
  const accepted = { ...task, release: release.sha256 }
  assert.equal((await reconcileCleanup(accepted, [a, b])).phase, 'blocked')
  assert.equal((await reconcileCleanup(accepted, [a])).phase, 'blocked')
  await apply(b)
  const confirmed = await reconcileCleanup(accepted, [a, b])
  assert.deepEqual(confirmed.blockers, [])
  assert.equal(confirmed.phase, 'verified')
})

test('same SQL can advance without writer lineage while unverified callers and serving generations stay blocked', async (t) => {
  const { root, write, commit } = await fixture(t)
  const cluster = await startCluster()
  t.after(() => cluster.close())
  await write('db/migrations/000001_base.sql', 'CREATE TABLE tags(id integer);')
  await refresh({ root })
  commit('schema')
  const initial = await qualify(root, { application: hash('one') })
  const other = await qualify(root, { application: hash('different') })
  await write('styles.css', 'body { color: black; }')
  commit('app only')
  const css = await qualify(root, { application: hash('styles'), from: [initial] })
  const { url } = await cluster.database()
  const target = (await inspectTarget(url)).key
  await apply({ consumers: isolated, url, target, artifact: initial })
  // All three builds have exactly one migration. The parallel build never
  // qualified the installed release, even though it has no new SQL to run.
  const parallel = { consumers: isolated, url, target, artifact: other }
  await assert.rejects(status(parallel), failure('UNQUALIFIED_START'))
  await assert.rejects(apply(parallel), failure('UNQUALIFIED_START'))
  let contacted = false
  await assert.rejects(
    activate(parallel, 2, {
      async serving() {
        contacted = true
        return undefined
      },
      async activateIfSelected() {
        contacted = true
      },
    }),
    failure('UNQUALIFIED_START')
  )
  assert.equal(contacted, false)
  assert.deepEqual((await apply({ consumers: isolated, url, target, artifact: css })).applied, [])
  assert.equal((await status({ consumers: isolated, url, target, artifact: css })).status, 'complete')
  await write('db/migrations/000002_tags.sql', 'ALTER TABLE tags ADD colour text;')
  await refresh({ root })
  commit('new column')
  const unsupported = await qualify(root, { application: hash('two'), from: [other] })
  const current = { url, target, artifact: unsupported, consumers: async () => [css.sha256] }
  await assert.rejects(status(current), failure('UNQUALIFIED_CONSUMER'))
  await assert.rejects(apply(current), failure('UNQUALIFIED_CONSUMER'))
  const waiter = { generation: 1, release: initial.sha256, application: hash('one') }
  await assert.rejects(
    activate({ consumers: isolated, url, target, artifact: css }, 2, {
      async serving() {
        return { ...waiter, release: other.sha256, application: hash('different') }
      },
      async activateIfSelected() {
        assert.fail('unqualified application was switched')
      },
    }),
    failure('UNQUALIFIED_CONSUMER')
  )
  // No intermediate application ever rewrote the last SQL row. Only the CSS build is still serving.
  const supported = await qualify(root, { application: hash('two'), from: [await retain(css)] })
  assert.deepEqual((await apply({ ...current, artifact: supported })).applied, ['000002_tags.sql'])
  await assert.rejects(apply({ consumers: isolated, url, target, artifact: initial }), failure('DIVERGENT_HISTORY'))
})

test('a lost COMMIT response is reconciled after both a rollback and a successful commit', async (t) => {
  const { root, write, commit } = await fixture(t)
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const { url } = await cluster.database()
  const target = (await inspectTarget(url)).key
  // Only this disposable database's own session exits. Deferring the trigger
  // moves the failure beyond the SQL and completion-row writes to COMMIT.
  await write(
    'db/migrations/000001_fixture.sql',
    `
    CREATE TABLE work(id integer PRIMARY KEY);
    CREATE FUNCTION disconnect_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.id=9 THEN PERFORM pg_terminate_backend(pg_backend_pid()); END IF;
      IF NEW.id=21 THEN PERFORM pg_advisory_xact_lock(288021); END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER disconnect_on_commit AFTER UPDATE ON work
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION disconnect_fixture();`
  )
  await refresh({ root })
  commit('fault fixture')
  const first = await qualify(root, { application: hash('prior') })
  await apply({ consumers: isolated, url, target, artifact: first })
  await withClient(url, (c) => c.query('INSERT INTO work VALUES (8)'))
  await write('db/migrations/000002_update.sql', 'UPDATE work SET id=id+1;')
  await refresh({ root })
  commit('batch')
  const artifact = await qualify(root, { application: hash('new'), from: [first] })
  const input = { consumers: isolated, url, target, artifact }
  await assert.rejects(apply(input), failure('OUTCOME_UNKNOWN'))
  assert.deepEqual((await status(input)).remaining, ['000002_update.sql'])
  await withClient(url, async (c) => {
    assert.deepEqual((await c.query('SELECT id FROM work')).rows, [{ id: 8 }])
    await c.query('UPDATE work SET id=20')
  })
  // Hold COMMIT inside its deferred trigger until the CLI has been killed.
  // The backend can finish, but its caller cannot possibly see the reply.
  const archive = join(root, 'next.json')
  await writeArtifact(archive, artifact)
  await withClient(url, async (gate) => {
    await gate.query('SELECT pg_advisory_lock(288021)')
    const observed = JSON.stringify({
      selected: { generation: 1, release: artifact.sha256, application: hash('new') },
      consumers: [],
    })
    const inventory = await write('inventory', "#!/bin/sh\necho '" + observed + "'\n")
    await chmod(inventory, 0o700)
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL('../src/cli.js', import.meta.url)),
        'apply',
        archive,
        '--target',
        target,
        '--sha256',
        artifact.sha256,
      ],
      { env: { ...process.env, PTS_MIGRATE_URL: url, PTS_MIGRATE_ROLLOUT: inventory }, timeout: 20000 }
    )
    const closed = once(child, 'close')
    let log = ''
    child.stderr.on('data', (chunk) => {
      log += chunk
    })
    try {
      const deadline = Date.now() + 15000
      for (;;) {
        const waiting = await gate.query(`SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND query='COMMIT'
            AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`)
        if (waiting.rowCount === 1) break
        assert.ok(child.exitCode === null && Date.now() < deadline, log || 'The CLI did not reach the deferred commit')
        await delay(15)
      }
      assert.ok(child.kill('SIGKILL'))
      assert.equal((await closed)[1], 'SIGKILL', log)
    } finally {
      if (child.exitCode === null && !child.killed) child.kill('SIGKILL')
      await gate.query('SELECT pg_advisory_unlock(288021)')
      await closed
    }
  })
  assert.equal((await status(input)).status, 'complete')
  assert.deepEqual((await apply(input)).applied, [])
  assert.deepEqual(await withClient(url, async (c) => (await c.query('SELECT id FROM work')).rows), [{ id: 21 }])
})

test('live data checks see each pending write and can still roll back its completion', async (t) => {
  const { root, write, commit } = await fixture(t)
  const cluster = await startCluster()
  t.after(() => cluster.close())
  const { url } = await cluster.database()
  const target = (await inspectTarget(url)).key
  await write('db/migrations/000001_tags.sql', 'CREATE TABLE tags(price integer);')
  await refresh({ root })
  commit('worker requires the price cap')
  const installed = await qualify(root, { application: hash('prior') })
  const prior = priorRelease(installed, [
    {
      file: 'retained.sql',
      sql: "SELECT current_setting('transaction_read_only')='on' AND NOT EXISTS(SELECT FROM tags WHERE price>10)",
    },
  ])
  await apply({ consumers: isolated, url, target, artifact: installed })
  await write('db/migrations/000002_adjust.sql', 'UPDATE tags SET price=price+2;')
  await write(
    'db/migrations/000003_finish.sql',
    `UPDATE tags SET price=price-1;
    DO $$ BEGIN IF EXISTS(SELECT FROM tags WHERE price=5) THEN RAISE EXCEPTION 'unexpected price'; END IF; END $$`
  )
  await refresh({ root })
  commit('two steps and a new assertion')
  const artifact = await qualify(root, { application: hash('next'), from: [prior] })
  const input = { consumers: isolated, url, target, artifact }
  const inspect = () =>
    withClient(
      url,
      async (c) =>
        (await c.query('SELECT price, (SELECT max(position) FROM _pts_migrate.applied) AS step FROM tags')).rows
    )
  await withClient(url, (c) => c.query('INSERT INTO tags VALUES(9)'))
  // The final value would be 10. The old worker can still see 11 between files.
  await assert.rejects(apply(input), /retained\.sql/u)
  assert.deepEqual(await inspect(), [{ price: 9, step: 1 }])
  await withClient(url, (c) => c.query('UPDATE tags SET price=4'))
  await assert.rejects(apply(input), /unexpected price/u)
  assert.deepEqual(await inspect(), [{ price: 6, step: 2 }])
  await withClient(url, (c) => c.query('UPDATE tags SET price=7'))
  assert.deepEqual((await apply(input)).applied, ['000003_finish.sql'])
  assert.deepEqual(await inspect(), [{ price: 6, step: 3 }])
  await withClient(url, (c) => c.query('UPDATE tags SET price=22'))
  await assert.rejects(status(input), /retained\.sql/u)
})
