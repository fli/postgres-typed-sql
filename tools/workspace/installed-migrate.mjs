import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL, URL } from 'node:url'
import { trace } from './trace.mjs'

const [consumer, compiler, archive] = process.argv.slice(2)
const root = await realpath(consumer)
const require = createRequire(join(root, 'package.json'))
const api = await import(pathToFileURL(require.resolve('postgres-typed-sql-migrate')))
const { nodePostgres } = await import(pathToFileURL(require.resolve('postgres-typed-sql/adapters/node-postgres')))
const { Client } = require('pg')
const installed = JSON.parse(await readFile(join(root, 'node_modules/postgres-typed-sql-migrate/package.json'), 'utf8'))
assert.equal(installed.name, 'postgres-typed-sql-migrate')
assert.equal(installed.private, undefined)
assert.ok(
  (await readFile(join(root, 'node_modules/postgres-typed-sql-migrate/LICENSE'), 'utf8')).includes('MIT License')
)
const peer = JSON.parse(await readFile(join(root, 'node_modules/postgres-typed-sql/package.json'), 'utf8'))
assert.equal(installed.peerDependencies['postgres-typed-sql'], peer.version)
assert.equal(installed.dependencies['postgres-typed-sql'], undefined)
const fromMigrate = createRequire(require.resolve('postgres-typed-sql-migrate'))
for (const entry of ['postgres-typed-sql/project', 'postgres-typed-sql/reader'])
  assert.equal(fromMigrate.resolve(entry), require.resolve(entry))
assert.ok(!JSON.stringify(installed).includes('workspace:'))
// A peer warning is not enforceable. Exercise the installed CLI in an
// isolated copy with an incompatible peer requirement, without changing
// either installed package or starting a database.
const mismatch = join(root, 'mismatch')
await cp(join(root, 'node_modules/postgres-typed-sql-migrate'), mismatch, { recursive: true })
await writeFile(
  join(mismatch, 'package.json'),
  JSON.stringify({ ...installed, peerDependencies: { 'postgres-typed-sql': '0.0.0-incompatible' } })
)
const refused = spawnSync(process.execPath, [join(mismatch, 'dist/cli.js'), 'refresh', '--json'], {
  cwd: mismatch,
  env: { ...process.env, PTS_PG_BIN: join(root, 'absent-tools') },
  encoding: 'utf8',
})
assert.equal(refused.status, 1)
assert.equal(JSON.parse(refused.stderr).code, 'COMPILER_VERSION')
await assert.rejects(readFile(join(mismatch, 'db/schema.sql')), { code: 'ENOENT' })
const app = join(root, 'app')
const cli = join(root, 'node_modules/.bin/pts-migrate')
const git = (...args) =>
  execFileSync('git', args, {
    cwd: app,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim()
const inventory = join(root, 'inventory')
async function select(release) {
  const observation = JSON.stringify({
    selected: { generation: 1, release: release.sha256, application: release.application },
    consumers: [],
  })
  await writeFile(inventory, `#!/bin/sh\ntest "$#" = 1 || exit 1\necho '${observation}'\n`, { mode: 0o700 })
}
function rollout(url, key, release, generation = 1) {
  return {
    url,
    key,
    observe: async () => ({
      selected: { generation, release: release.sha256, application: release.application },
      consumers: [],
    }),
  }
}
async function reopen(build) {
  const release = await api.openArchive(build.sha256, build.bytes)
  assert.equal(release.kind, 'release')
  return release
}
async function qualify(application, consumers = []) {
  return api.qualify({ root: app, commit: git('rev-parse', 'HEAD'), application, consumers })
}
function run(args, { status = 0, url, provider = inventory } = {}) {
  const result = spawnSync(cli, [...args, '--json'], {
    cwd: app,
    encoding: 'utf8',
    env: { ...process.env, PTS_MIGRATE_URL: url ?? '', PTS_MIGRATE_ROLLOUT: provider },
  })
  assert.equal(result.status, status, result.stderr + ' ' + result.stdout)
  return JSON.parse(status === 1 ? result.stderr : result.stdout)
}

// A scoped revision owns this private PostgreSQL server. A separate database
// represents an existing installation without a native migration ledger.
async function verifyAdoption(url) {
  const host = new Client({ connectionString: url })
  await host.connect()
  try {
    await host.query('CREATE DATABASE existing TEMPLATE template0')
  } finally {
    await host.end()
  }
  const database = new URL(url)
  database.pathname = '/existing'
  const existing = database.href
  const client = new Client({ connectionString: existing })
  await client.connect()
  try {
    await client.query('CREATE TABLE account(id int PRIMARY KEY); INSERT INTO account VALUES(42)')
    const bin =
      process.env.PTS_PG_BIN ??
      execFileSync(process.env.PG_CONFIG ?? 'pg_config', ['--bindir'], { encoding: 'utf8' }).trim()
    const dump = join(root, 'schema.dump')
    execFileSync(join(bin, 'pg_dump'), [
      '--schema-only',
      '--no-owner',
      '--no-acl',
      '--no-tablespaces',
      '--file',
      dump,
      '--dbname',
      existing,
    ])
    const project = join(root, 'baseline')
    await mkdir(project)
    const local = (...args) => git('-C', project, ...args)
    local('init', '-q')
    const here = ['--root', project]
    const { file } = run(['baseline', dump, ...here])
    assert.equal(file, 'db/migrations/000001_baseline.sql')
    const second = '000002_reconcile.sql'
    await writeFile(join(project, 'db/migrations', second), 'UPDATE account SET id=id+1;')
    run(['refresh', ...here])
    local('add', 'db')
    local('-c', 'user.name=Package test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'adopt')
    const appFile = join(root, 'application')
    await writeFile(appFile, 'standalone')
    const path = join(root, 'baseline.json')
    const commit = local('rev-parse', 'HEAD')
    const { sha256, starts } = run(['qualify', '--commit', commit, '--app', appFile, '--out', path, ...here])
    assert.deepEqual(
      starts.map((s) => [s.position, s.baseline]),
      [[1, true]]
    )
    const release = await api.openArchive(sha256, await readFile(path))
    const { key: target } = await api.inspect(existing)
    const input = rollout(existing, target, release)
    await select(release)
    const args = [path, '--sha256', sha256, '--target', target]
    assert.equal(run(['apply', ...args], { url: existing, status: 1 }).code, 'CATALOG_DRIFT')
    await assert.rejects(
      api.adopt({ ...input, key: '0'.repeat(64) }, release),
      (error) => error.code === 'WRONG_TARGET'
    )
    assert.equal((await api.adopt(input, release)).created, true)
    const retry = run(['adopt', ...args], { url: existing, status: 2 })
    assert.equal(retry.created, false)
    assert.equal(retry.kind, 'apply')
    assert.deepEqual(retry.remaining, [second])
    assert.equal((await api.adopt(input, release)).created, false)
    assert.equal((await api.status(input, release)).kind, 'apply')
    assert.deepEqual((await client.query('TABLE account')).rows, [{ id: 42 }])
    assert.deepEqual((await client.query('SELECT position,execution FROM _pts_migrate.applied')).rows, [
      { position: 1, execution: 'baseline' },
    ])
    assert.deepEqual(run(['apply', ...args], { url: existing }).applied, [second])
    assert.deepEqual((await api.apply(input, release)).applied, [])
    assert.deepEqual((await client.query('TABLE account')).rows, [{ id: 43 }])
    assert.equal((await api.status(input, release)).kind, 'complete')
    assert.equal(run(['adopt', ...args], { url: existing, status: 1 }).code, 'ADOPTION_CONFLICT')
    const again = join(root, 'requalified.json')
    const followup = run(['qualify', '--commit', commit, '--app', appFile, '--out', again, '--base', commit, ...here])
    assert.deepEqual(
      followup.starts.map((start) => start.position),
      [1, 2]
    )
    assert.equal(
      run(['status', again, '--sha256', followup.sha256, '--target', target], { url: existing }).kind,
      'complete'
    )
    assert.equal(
      run(['apply', again, '--sha256', followup.sha256, '--target', target], { url: existing, status: 1 }).code,
      'NOT_SELECTED'
    )
  } finally {
    await client.end()
  }
}

const observed = await trace('migrate', [compiler, archive], async () => {
  await mkdir(app)
  for (const removed of ['legacy', 'enroll', 'capture', 'dev', 'target'])
    assert.equal(run([removed], { status: 1 }).code, 'ARGUMENT')
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Package test')
  git('config', 'user.email', 'test@example.invalid')
  await writeFile(join(app, '.gitignore'), 'node_modules/\n')
  git('add', '.')
  git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  const { file } = run(['new', 'tags'])
  assert.equal(file, 'db/migrations/000001_tags.sql')
  const sql = `CREATE TABLE tags(id integer primary key, position integer);
    INSERT INTO tags VALUES (1,10),(2,NULL);
    ALTER TABLE tags ALTER position SET DEFAULT 0;
    ALTER TABLE tags ADD CONSTRAINT required CHECK(position IS NOT NULL) NOT VALID;`
  await writeFile(join(app, file), sql)
  const lookup = run(['new', 'lookup'])
  await writeFile(join(app, lookup.file), 'CREATE INDEX CONCURRENTLY tags_position ON tags(position);')
  const source = join(app, 'read.typed.sql')
  const query = 'SELECT position FROM tags WHERE id=:id'
  await writeFile(source, query)
  const draft = run(['refresh', '--reader', join(root, 'snapshot.pts')])
  assert.equal(draft.queries, 1)
  assert.equal('exercises' in draft || 'checks' in draft, false)
  assert.equal(run(['check', '--base', base], { status: 1 }).code, 'ARGUMENT')
  assert.equal(run(['check']).revision, draft.revision)
  assert.match(run(['show', 'tags']).definitions.join('\n'), /CREATE INDEX tags_position/u)
  const dev = spawnSync(
    cli,
    [
      'check',
      '--',
      process.execPath,
      '--input-type=module',
      '-e',
      `
    import {Client} from 'pg'
    import {openImmutableProject} from 'postgres-typed-sql/reader'
    const reader=await openImmutableProject(process.cwd(),JSON.parse(process.env.PTS_MIGRATE_READER))
    if (process.env.PTS_MIGRATE_URL || process.env.PTS_MIGRATE_ROLLOUT || process.env.PGPASSWORD) throw new Error('Target settings leaked into dev.')
    const client=new Client()
    await client.connect()
    try {
      const rows=(await client.query('select position from tags where id=1')).rows
      process.stdout.write(JSON.stringify([reader.sources.length,rows[0].position,process.env.PTS_MIGRATE_REVISION]))
    } finally {await client.end()}`,
    ],
    {
      cwd: app,
      encoding: 'utf8',
      env: {
        ...process.env,
        PGPASSWORD: 'ambient',
        PGHOST: 'invalid.example',
        PGUSER: 'other',
        PGDATABASE: 'other',
        PTS_MIGRATE_URL: 'ignored',
        PTS_MIGRATE_ROLLOUT: inventory,
        DATABASE_URL: 'ignored',
      },
    }
  )
  assert.equal(dev.status, 0, dev.stderr)
  assert.deepEqual(JSON.parse(dev.stdout), [1, 10, draft.revision])
  git('add', '.')
  git('commit', '-qm', 'draft')
  for (const directory of ['checks', 'exercises', 'upgrade']) {
    const obsolete = join(app, 'db', directory)
    await mkdir(obsolete)
    await writeFile(join(obsolete, 'seed.sql'), 'SELECT true;')
    assert.equal(run(['check'], { status: 1 }).code, 'REMOVED_INPUT')
    await rm(obsolete, { recursive: true })
  }
  const request = { root: app, change: { base, source: git('rev-parse', 'HEAD') } }
  const prepared = await api.prepare({ ...request, parent: base })
  assert.equal(run(['admit', '--parent', base, '--direct', request.change.source]).tree, prepared.tree)
  assert.equal(prepared.tree, git('rev-parse', 'HEAD^{tree}'))
  assert.equal(git('status', '--porcelain'), '')
  git('branch', 'integrate', base)
  const ref = 'refs/heads/integrate'
  const landing = await api.submitLocal({
    ...request,
    ref,
    async admit(candidate) {
      assert.equal(prepared.tree, candidate.tree)
      return git('commit-tree', candidate.tree, '-p', candidate.parent, '-m', 'Host attested')
    },
  })
  assert.equal(git('rev-parse', ref), landing.commit)
  assert.deepEqual(
    await api.submitLocal({ ...request, ref, admit: async () => assert.fail('duplicate commit') }),
    landing
  )
  const application = createHash('sha256').update('app').digest('hex')
  assert.deepEqual(await api.lookup({ ...request, ref }), landing)
  const artifact = await reopen(await qualify(application))
  const path = join(root, 'release.json')
  await writeFile(path, artifact.bytes)
  const empty = join(root, 'target')
  await mkdir(empty)
  await api.withResources(async (resources) => {
    const project = { root: empty, resources }
    const { receipt: clean } = await api.refresh(project, (revision) =>
      revision.withDatabase(async ({ url }) => {
        await verifyAdoption(url)
        const { key: target } = run(['inspect'], { url })
        const options = { target: rollout(url, target, artifact), release: artifact }
        await select(artifact)
        const args = [path, '--sha256', artifact.sha256, '--target', target]
        assert.equal(run(['status', ...args], { url, status: 1, provider: '' }).code, 'UNKNOWN_CONSUMERS')
        await assert.rejects(api.apply({ key: target, url }, artifact), (error) => error.code === 'UNKNOWN_CONSUMERS')
        assert.equal(run(['status', ...args], { status: 2, url }).remaining.length, 2)
        const queries = artifact.queries
        assert.equal(queries.length, 1)
        assert.equal(queries[0].file, 'read.typed.sql')
        assert.ok(queries[0].sql.includes('$1'))
        assert.ok(Object.isFrozen(queries) && Object.isFrozen(queries[0]))
        await assert.rejects(
          api.apply({ ...options.target, key: '0'.repeat(64) }, artifact),
          (e) => e.code === 'WRONG_TARGET'
        )
        const attempts = await Promise.all([api.apply(options.target, artifact), api.apply(options.target, artifact)])
        assert.deepEqual(attempts.map((a) => a.applied.length).sort(), [0, 2])
        assert.equal(run(['apply', ...args], { url }).applied.length, 0)
        assert.equal(run(['status', ...args], { url }).kind, 'complete')
        const module = join(root, 'query.mts')
        await api.check({ root: app }, async (revision) => writeFile(module, revision.sql.compile(source, query)))
        // Compile the actual output with the consumer's module settings. The
        // minimum supported Node release does not load .mts files by default.
        execFileSync(
          join(import.meta.dirname, '../../packages/migrate/node_modules/.bin/tsrs'),
          ['--strict', '--noEmitOnError', '--target', 'ES2022', '--module', 'nodenext', module],
          { cwd: root, stdio: 'inherit' }
        )
        const execute = (await import(pathToFileURL(join(root, 'query.mjs')))).default
        const client = new Client({ connectionString: url })
        await client.connect()
        try {
          await client.query(
            "SET DateStyle='ISO,YMD'; SET IntervalStyle=postgres; SET TimeZone='UTC'; SET extra_float_digits=3"
          )
          const row = await execute(nodePostgres({ client }), { id: 1 })
          assert.equal(row.position, 10)
          assert.equal((await client.query('SELECT 1 FROM tags WHERE id=42')).rowCount, 0)
        } finally {
          await client.end()
        }
        const { suggestions } = await api.inspectCleanup({ url, key: target })
        assert.equal(suggestions.length, 1)
        assert.deepEqual(
          await api.inspectCleanup({
            ...options,
            subject: { kind: 'constraint', path: ['public', 'tags', 'required'] },
          }),
          suggestions[0].subject
        )
        const task = {
          origin: artifact.sha256,
          owner: 'team',
          reason: 'finish validation',
          targets: [target],
          outcome: 'validated',
          subject: suggestions[0].subject,
        }
        assert.equal((await api.reconcileCleanup(task, [options])).phase, 'proposed')
        const batch = run(['new', 'fill'])
        await writeFile(join(app, batch.file), "CALL _pts_migrate.backfill_default('public','tags','position');")
        const validation = run(['new', 'validate'])
        await writeFile(join(app, validation.file), 'ALTER TABLE tags VALIDATE CONSTRAINT required;')
        await api.refresh({ root: app })
        git('add', '.')
        git('commit', '-qm', 'enforce')
        const nextApp = createHash('sha256').update('new').digest('hex')
        const record = join(root, 'retained.json')
        const { sha256 } = run(['retain', path, '--sha256', artifact.sha256, '--out', record])
        const consumer = await api.openArchive(sha256, await readFile(record))
        assert.equal((await api.retain(artifact)).sha256, sha256)
        assert.ok(!Buffer.from(consumer.bytes).toString().includes('CREATE TABLE tags'))
        await assert.rejects(api.apply(options.target, consumer), (e) => e.code === 'ARCHIVE_KIND')
        const next = await reopen(await qualify(nextApp, [consumer]))
        const input = { target: rollout(url, target, next), release: next }
        const accepted = { ...task, release: next.sha256 }
        assert.equal((await api.reconcileCleanup(accepted, [input])).phase, 'blocked')
        assert.equal((await api.apply(input.target, next)).applied.length, 2)
        assert.equal((await api.reconcileCleanup(accepted, [input])).phase, 'verified')
        // This small host serves objects selected by refs. The real Git
        // transaction must compare its selection at the point of switching.
        const selected = { generation: 1, release: next.sha256, application: nextApp }
        const choice = join(root, 'choice.json')
        await writeFile(choice, JSON.stringify(selected))
        const oid = git('hash-object', '-w', choice)
        git('update-ref', 'refs/deployment/selected', oid)
        const controller = {
          async serving() {
            if (!git('for-each-ref', 'refs/deployment/active')) return
            return JSON.parse(git('cat-file', 'blob', 'refs/deployment/active'))
          },
          async activateIfSelected(request) {
            assert.deepEqual(request, selected)
            execFileSync('git', ['update-ref', '--stdin'], {
              cwd: app,
              input: `verify refs/deployment/selected ${oid}\ncreate refs/deployment/active ${oid}\n`,
            })
            throw new Error('response lost')
          },
        }
        assert.deepEqual(await api.activate(input.target, next, controller), selected)
        assert.deepEqual(await controller.serving(), selected)
        // A parallel build from this very commit has identical migration
        // bytes without a rehearsed start at this position. Keep it off traffic.
        const parallel = await reopen(await qualify(application))
        await assert.rejects(
          api.activate(rollout(url, target, parallel, 2), parallel, controller),
          (error) => error.code === 'UNQUALIFIED_START'
        )
        assert.deepEqual(await controller.serving(), selected)
        // Ordinary conversion guards abort their own transaction. Exercise
        // the actual migration in a populated rehearsal and in the live runner.
        const change = run(['new', 'adjust'])
        await writeFile(
          join(app, change.file),
          `UPDATE tags SET position=position+1;
      DO $$ BEGIN IF EXISTS(SELECT FROM tags WHERE position=100) THEN RAISE EXCEPTION 'unexpected position'; END IF; END $$;`
        )
        git('add', '.')
        git('commit', '-qm', 'adjust prices')
        const adjusted = await reopen(await qualify(application, [next]))
        const destination = rollout(url, target, adjusted, 3)
        const tracked = []
        const visit = async ({ url: connectionString }, work) => {
          const client = new Client({ connectionString })
          await client.connect()
          try {
            return await work(client)
          } finally {
            await client.end()
          }
        }
        await api.rehearse(
          adjusted,
          {
            from: adjusted.starts.find((s) => s.consumers.includes(next.sha256)),
            atBoundary: async (db) => {
              tracked.push(db.position)
              await visit(db, (c) => c.query('INSERT INTO tags(id) VALUES(42)'))
            },
          },
          (db) => visit(db, async (c) => assert.equal((await c.query('SELECT FROM tags WHERE id=42')).rowCount, 0))
        )
        assert.deepEqual(tracked, [4, 5])
        await assert.rejects(
          api.rehearse(
            adjusted,
            {
              from: adjusted.starts.find((s) => s.consumers.includes(next.sha256)),
              populate: (db) => visit(db, (c) => c.query('UPDATE tags SET position=99 WHERE id=1')),
            },
            async () => assert.fail('unexpected success')
          ),
          /unexpected position/u
        )
        const writer = new Client({ connectionString: url })
        await writer.connect()
        try {
          await writer.query('UPDATE tags SET position=99 WHERE id=1')
          assert.equal((await api.inspect(writer, 'identity')).key, target)
          const installation = (await api.inspect(writer)).installation
          assert.equal(installation.bound, true)
          assert.equal(installation.lastRelease, next.sha256)
          await assert.rejects(api.apply(destination, adjusted), /unexpected position/u)
          const state = await writer.query(
            'SELECT position,(SELECT max(position) FROM _pts_migrate.applied) AS step FROM tags WHERE id=1'
          )
          assert.deepEqual(state.rows, [{ position: 99, step: 4 }])
          await writer.query('UPDATE tags SET position=42 WHERE id=1')
          assert.deepEqual((await api.apply(destination, adjusted)).applied, ['000005_adjust.sql'])
          assert.deepEqual((await writer.query('SELECT position FROM tags WHERE id=1')).rows, [{ position: 43 }])
          assert.equal(
            (await api.reconcileCleanup(accepted, [{ target: destination, release: adjusted }], next)).phase,
            'verified'
          )
        } finally {
          await writer.end()
        }
      })
    )
    // The empty revision is reusable even though the app mutated its copy.
    assert.equal(clean.position, 0)
    const scratch = join(empty, 'db/migrations/000001_scratch.sql')
    await mkdir(join(empty, 'db/migrations'), { recursive: true })
    await writeFile(scratch, 'CREATE TABLE scratch(id integer)')
    const { receipt: expanded } = await api.refresh(project)
    assert.equal(expanded.position, 1)
    assert.notEqual(expanded.schema, clean.schema)
    await writeFile(scratch, 'SELECT 1/0')
    await assert.rejects(api.refresh(project), /division by zero/u)
    await rm(scratch)
    await api.refresh(project, (revision) =>
      revision.withDatabase(async (original) => {
        assert.equal(original.revision, clean.revision)
        const fresh = new Client({ connectionString: original.url })
        await fresh.connect()
        try {
          assert.deepEqual(
            (await fresh.query("SELECT to_regclass('tags') AS tags, to_regclass('scratch') AS scratch")).rows,
            [{ tags: null, scratch: null }]
          )
        } finally {
          await fresh.end()
        }
      })
    )
  })
  await writeFile(join(app, file), sql + ' ALTER TABLE tags ADD unexpected int;')
  assert.equal(run(['check'], { status: 1 }).code, 'STALE_SCHEMA')
  await assert.rejects(api.check({ root: app }), /differs from PostgreSQL/u)
})
for (const expected of [
  'Admission.checking.checked.prepared',
  'Adoption.observing.reject.held',
  'Adoption.observing.match.recording',
  'Adoption.observing.retry.checking',
  'Adoption.checking.commit.committing',
  'Adoption.committing.committed.adopted',
  'Template.checking.valid.ready',
  'Template.checking.extend.building',
  'Template.requested.build.building',
  'Template.building.reject.held',
  'Revision.draining.settled.closed',
  'Borrow.returning.drop.closed',
  'Archive.verified.current.release',
  'Archive.verified.compact.consumer',
  'Rollout.unobserved.select.selected',
  'Rollout.selected.confirm.selected',
  'Qualification.upgrades.freeze.qualified',
  'Rehearsal.testing.done.passed',
  'Rehearsal.running.fail.held',
  'Target.binding.bound.verifying',
  'ConcurrentIndex.checking.commit.recorded',
  'Target.verifying.verified.complete',
  'Target.observing.stop.held',
  'Target.executing.stop.held',
  'Submission.reconciling.confirmed.accepted',
  'Submission.reconciling.duplicate.accepted',
  'Backfill.working.batch.ready',
  'Cleanup.observing.wait.blocked',
  'Cleanup.observing.confirmed.verified',
  'Activation.selected.reject.held',
  'Activation.switching.unknown.observing',
  'Activation.observing.confirmed.serving',
])
  assert.ok(observed.has(expected), 'Missing runtime transition ' + expected)
process.stdout.write('Installed migration CLI, adoption, retention, concurrency and native query verified.\n')
