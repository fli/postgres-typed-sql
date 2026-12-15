import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, realpath, rename, rm, writeFile, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import { openIncrementalProject, openAnalysisSnapshot, openPreparedProject, openQueryProject } from '../src/project.js'
import { planAnalysis, workerLimit } from '../src/analysis-scheduler.js'
import { compatibility } from '../src/compatibility.js'
import { generateTypedSql } from '../src/generator.js'

async function sample(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pts-delta-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const config = join(root, 'config.mjs'),
    schema = join(root, 'schema.sql'),
    a = join(root, 'a.typed.sql'),
    b = join(root, 'b.typed.sql')
  await writeFile(config, "export default {schema:'schema.sql',cache:{deterministic:true}}")
  const sql = 'select id from widget'
  await writeFile(schema, 'create table widget(id int);')
  await writeFile(a, sql)
  await writeFile(b, 'select 2 as value')
  return { root, config, schema, a, b, sql }
}
test('incremental updates analyze exactly the changed query and keep old revisions portable', async (t) => {
  const { root, config, a, b, sql } = await sample(t)
  const p = await openIncrementalProject(config)
  t.after(() => p.close())
  const initial = p.current
  const original = initial.analysis(a)
  const baseline = p.metrics
  assert.equal(await p.update({}), initial)
  assert.deepEqual(p.metrics, baseline)
  const objects = join(root, 'archive')
  const revision = await initial.archive(objects)
  const reopened = await openIncrementalProject(config)
  try {
    assert.equal(reopened.current.revision, revision)
    assert.equal(reopened.metrics.databaseStarts, 0)
    assert.equal(await reopened.current.archive(objects), revision)
  } finally {
    await reopened.close()
  }
  const edit = sql + ' where id=:id'
  await writeFile(a, edit)
  const [updated, second] = await Promise.all([p.update({ changed: [a, a] }), p.update({})])
  assert.equal(updated, second)
  assert.equal(p.metrics.analyzedStatements, baseline.analyzedStatements + 1)
  assert.equal(p.metrics.inventoryScans, baseline.inventoryScans)
  assert.notEqual(updated.revision, revision)
  assert.equal(updated.analysis(b), initial.analysis(b))
  assert.throws(() => updated.compile(a, sql))
  assert.equal(initial.compile(a, sql), original.moduleText)
  assert.equal(updated.compile(a, edit), updated.analysis(a).moduleText)
  const receipt = await updated.write(join(root, 'full.pts'))
  const full = await openPreparedProject(config, receipt)
  assert.equal(full.declarations(a, edit), updated.declarations(a, edit))
  await updated.archive(objects)
  const other = join(root, 'other')
  const saved = await openAnalysisSnapshot(objects, revision, other)
  const rebound = await saved.analysis(join(other, 'a.typed.sql'))
  assert.equal(rebound.moduleText, original.moduleText)
  assert.ok(Object.isFrozen(rebound.descriptor.columns))
  await assert.rejects(saved.analysis(a), /Unknown/)
  await writeFile(join(objects, revision.slice(0, 2), revision + '.ptsobj'), 'broken')
  await assert.rejects(openAnalysisSnapshot(objects, revision, other), /digest mismatch/)
  await writeFile(a, sql)
  assert.equal((await p.update({ changed: [a] })).revision, revision)
  await p.close()
  await assert.rejects(p.update({}), /closed/)
})

test('inventory changes, invalid edits, config refresh and abort cannot corrupt the last revision', async (t) => {
  const { root, config, a, b, sql, schema } = await sample(t)
  const controller = new AbortController()
  const p = await openIncrementalProject(config, { signal: controller.signal })
  t.after(() => p.close())
  const next = join(root, 'c.typed.sql')
  await rename(b, next)
  assert.deepEqual((await p.update({ changed: [next], removed: [b] })).sources, [a, next])
  const valid = p.current
  await writeFile(a, 'select missing from widget')
  await assert.rejects(p.update({ changed: [a] }), /missing/)
  assert.equal(p.current, valid)
  await writeFile(a, sql)
  assert.equal((await p.update({ changed: [a] })).revision, valid.revision)
  await writeFile(schema, 'create table widget(id text);')
  const types = await p.update({ changed: [schema] })
  assert.notEqual(types.declarations(a, sql), valid.declarations(a, sql))
  await assert.rejects(p.update({ changed: ['relative.sql'] }), /absolute/)
  controller.abort()
  await assert.rejects(p.update({}), /closed/)
})

test('compiler identity separates clients, rendering, inference and database compatibility', () => {
  const ids = (file: string, version = 'a') => compatibility([[file, version]], [], [], undefined, 3)
  const empty = compatibility([], [], [], undefined, 3)
  for (const file of ['cli.js', 'esbuild.js', 'content-mapper.js', 'mapper-spans.js'])
    assert.deepEqual(ids(file), empty)
  for (const [file, stage] of [
    ['declaration-render.js', 'declarations'],
    ['runtime-render.js', 'runtime'],
    ['catalog-generator.js', 'catalog'],
  ] as const) {
    const keys = ids(file)
    assert.deepEqual({ ...keys, [stage]: empty[stage] }, empty)
    assert.notEqual(keys[stage], empty[stage])
  }
  assert.notEqual(ids('engine.js').engine, empty.engine)
  assert.notEqual(ids('analyzer-ir.js').analysis, empty.analysis)
  assert.notEqual(ids('future.js').analysis, empty.analysis)
  assert.equal(ids('analyzer-ir.js').engine, empty.engine)
})

test('a journal restores live edits without rewriting the base and recovers from a torn append', async (t) => {
  const { root, config, a, b } = await sample(t)
  const dir = join(root, 'node_modules/.cache/postgres-typed-sql')
  const project = await openIncrementalProject(config)
  t.after(() => project.close())
  const file = async (kind: string) => {
    const name = (await readdir(dir)).find((f) => f.endsWith('.' + kind))
    assert.ok(name)
    return join(dir, name)
  }
  const base = await readFile(await file('facts'))
  const baseline = project.metrics
  for (const [path, content] of [
    [a, 'select 41 as n'],
    [b, 'select 42 as n'],
  ] as const) {
    await writeFile(path, content)
    await project.update({ changed: [path] })
  }
  assert.equal(project.metrics.configurationReads, baseline.configurationReads)
  assert.deepEqual(await readFile(await file('facts')), base)
  await project.close()
  const journal = await file('journal')
  const complete = await readFile(journal)
  for (const corrupt of [false, true]) {
    if (corrupt) await writeFile(journal, complete.subarray(0, complete.length - 1))
    const p = await openQueryProject(config)
    const snapshot = await p.analyzeProject().finally(() => p.close())
    assert.equal(p.metrics.databaseStarts, 0)
    assert.equal(p.metrics.analyzedStatements, 0)
    if (!corrupt) assert.equal(p.metrics.workerRequests, 2)
    for (const q of snapshot.statements) assert.deepEqual(q, project.current.analysis(q.source))
  }
})

test('extension and projection schemas reuse a safe append and invalidate changed resolution and dependencies', async (t) => {
  const { config, schema, b } = await sample(t)
  const base =
    "create table widget(id int); create function public.read_json() returns jsonb language sql as $$select '{}'::jsonb$$;"
  await writeFile(
    config,
    `export default {schema:'schema.sql',extensions:['pg_trgm'],cache:{deterministic:true},jsonbFunctionContracts:[
 {schema:'public',name:'read_json',argumentTypes:[],returns:{projection:'a.typed.sql'}}
 ]}`
  )
  await writeFile(b, 'select public.read_json() as payload')
  const run = async (sql: string) => {
    await writeFile(schema, sql)
    const p = await openQueryProject(config)
    const facts = await p.analyzeProject().finally(() => p.close())
    return { statements: facts.statements, misses: p.lastReuse?.misses }
  }
  const first = await run(base)
  const append = await run(base + '\ncreate table public.unrelated(id int);')
  assert.deepEqual(append.statements, first.statements)
  assert.equal(append.misses, 0)
  const change = await run(base.replace('id int', 'id text'))
  assert.notDeepEqual(change.statements, first.statements)
  assert.equal(change.misses, 2)
  const overload = await run(
    base + " create function public.read_json(integer) returns text language sql as $$select 'x'::text$$;"
  )
  // The scalar read has no path to the function. Its JSONB caller still reanalyzes.
  assert.equal(overload.misses, 1)
  assert.deepEqual(overload.statements, first.statements)
  const column = await run(base + ' alter table widget add column title text;')
  assert.equal(column.misses, 0)
  assert.deepEqual(column.statements, first.statements)
})

test('analysis index reads frozen facts without a database and rejects mismatched bytes', async (t) => {
  const { config, a, sql } = await sample(t)
  const p = await openQueryProject(config)
  const first = await p.analyzeProject().finally(() => p.close())
  const warm = await openQueryProject(config)
  t.after(() => warm.close())
  const hit = await warm.analyzeProject()
  assert.equal(warm.metrics.analysisIndexHits, 1)
  assert.equal(warm.metrics.databaseQueries, 0)
  assert.equal(warm.metrics.databaseStarts, 0)
  assert.deepEqual(hit, first)
  assert.ok(Object.isFrozen(hit.statements[0]?.descriptor.columns))
  await writeFile(a, sql + ' ')
  await assert.rejects(warm.verify(hit), /input changed/)
  const fresh = await warm.analyzeProject()
  assert.notEqual(fresh.statements[0]?.sourceSha256, first.statements[0]?.sourceSha256)
  assert.equal(warm.metrics.analyzedStatements, 1)
  assert.equal(warm.metrics.analysisIndexHits, 2)
  assert.equal(warm.lastReuse?.hits, 1)
  const again = await openQueryProject(config)
  assert.deepEqual(await again.analyzeProject().finally(() => again.close()), fresh)
  assert.equal(again.metrics.databaseStarts, 0)
})

test('verification-only generation never changes generated files, including stale and missing files', async (t) => {
  const { root, b } = await sample(t)
  const options = { rootDir: root, schema: 'schema.sql', cache: { deterministic: true as const } }
  const check = () => generateTypedSql(options, { check: true })
  await assert.rejects(check(), /out of date/)
  const first = await generateTypedSql(options)
  assert.equal(first.writtenFiles.length, 3)
  assert.deepEqual((await check()).writtenFiles, [])
  const cache = join(root, 'node_modules', '.cache', 'postgres-typed-sql')
  const manifest = (await readdir(cache)).find((name) => name.endsWith('.outputs'))
  assert.ok(manifest)
  await writeFile(join(cache, manifest), 'broken')
  assert.equal((await generateTypedSql(options)).writtenFiles.length, 0)
  const output = join(root, 'a.typed-sql.ts')
  await writeFile(output, 'manually changed')
  await assert.rejects(check(), /out of date/)
  assert.equal(await readFile(output, 'utf8'), 'manually changed')
  assert.deepEqual((await generateTypedSql(options)).writtenFiles, [output])
  await rm(b)
  await assert.rejects(check(), /b.typed-sql.ts/)
  assert.match(await readFile(join(root, 'b.typed-sql.ts'), 'utf8'), /auto-generated/)
  await rm(output)
  await symlink(join(root, 'schema.sql'), output)
  await assert.rejects(check(), /overlaps|symbolic link/)
})

test('live generation only installs deltas after a complete successful transaction', async (t) => {
  const { root, config, a, sql } = await sample(t)
  const p = await openIncrementalProject(config)
  t.after(() => p.close())
  assert.equal((await p.generate()).length, 3)
  const baseline = p.metrics
  assert.deepEqual(await p.generate(), [])
  assert.deepEqual(p.metrics, baseline)
  assert.deepEqual(await p.generate({ check: true }), [])
  assert.equal(p.metrics.analysisIndexHits, baseline.analysisIndexHits)
  assert.equal(p.metrics.catalogBuilds, baseline.catalogBuilds)
  await writeFile(a, sql + ' where id=:id')
  await p.update({ changed: [a] })
  assert.deepEqual(await p.generate(), [join(root, 'a.typed-sql.ts')])
  assert.deepEqual(await p.generate({ check: true }), [])
  await writeFile(a, sql)
  await p.update({ changed: [a] })
  await writeFile(a, sql + ' ')
  await assert.rejects(p.generate(), /input changed/)
})
test(
  'watch events refresh SQL and configuration, with explicit reconciliation available',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { config, a, sql } = await sample(t)
    const p = await openIncrementalProject(config, { watch: true, prewarm: true })
    t.after(() => p.close())
    const first = p.current
    await writeFile(a, sql + ' ')
    for (let i = 0; i < 40 && p.current === first; i++) {
      await delay(50)
      await p.update()
    }
    assert.notEqual(p.current.revision, first.revision)
    const revision = p.current.revision
    assert.equal((await p.refresh()).revision, revision)
  }
)

test('catalog fingerprints preserve explicit projections while invalidating stars and index evidence', async (t) => {
  const { root, config, a, b, schema } = await sample(t)
  const grow = async () => {
    const p = await openQueryProject(config)
    try {
      return { result: await p.analyzeProject(), reuse: p.lastReuse }
    } finally {
      await p.close()
    }
  }
  await writeFile(b, 'select * from widget')
  const one = await grow()
  await writeFile(schema, 'create table widget(id int);alter table widget add column title text;')
  const two = await grow()
  assert.deepEqual(two.reuse, { hits: 1, misses: 1, databaseOpened: true })
  assert.deepEqual(one.result.statements[0], two.result.statements[0])
  assert.notEqual(two.result.statements[1]?.moduleText, one.result.statements[1]?.moduleText)
  await writeFile(schema, 'create table widget(id int, title text); create unique index ux on widget(id);')
  assert.equal((await grow()).reuse?.misses, 2)
  await writeFile(schema, 'create table widget(id int not null, title text); create unique index ux on widget(id);')
  const required = await grow()
  assert.equal(required.reuse?.misses, 2)
  assert.equal(required.result.statements[0]?.source, a)
  await writeFile(
    join(root, 'schema.sql'),
    'create table widget(id int not null, title text); create view v as select id from widget;'
  )
  assert.equal((await grow()).reuse?.misses, 2)
})
test('immutable consumption needs both trusted digests and checks each buffer without reading the checkout', async (t) => {
  const { openImmutableProject } = await import('../src/reader.js')
  const { root, config, a, sql } = await sample(t)
  const p = await openQueryProject(config)
  const prepared = await p.prepare().finally(() => p.close())
  const receipt = { ...(await prepared.write(join(root, 'verified.pts'))), configIdentity: prepared.configIdentity }
  await rm(config)
  await rm(a)
  const saved = await openImmutableProject(root, receipt)
  assert.equal(saved.compile(a, sql), prepared.compile(a, sql))
  assert.throws(() => saved.compile(a, sql + ' '), /does not match/)
  await assert.rejects(openImmutableProject(root, { ...receipt, sha256: 'f'.repeat(64) }), /digest/)
  await assert.rejects(openImmutableProject(root, { ...receipt, configIdentity: 'f'.repeat(64) }), /identity/)
})

test('compressed schema checkpoints recover from absent blocks and preserve SQL semantics', async (t) => {
  const { root, a, config, sql } = await sample(t)
  await writeFile(
    config,
    "export default {schema:'schema.sql',cache:{deterministic:true,schema:'blocks',directory:'cache'}}"
  )
  const run = async () => {
    const p = await openQueryProject(config)
    try {
      return (await p.analyzeProject()).statements[0]?.descriptor.columns
    } finally {
      await p.close()
    }
  }
  const first = await run()
  await writeFile(a, sql + ' ')
  assert.deepEqual(await run(), first)
  const directory = join(root, 'cache', 'blocks')
  const blocks = (await readdir(directory, { recursive: true })).filter((n) => n.endsWith('.block'))
  assert.ok(blocks[0])
  await rm(join(directory, blocks[0]))
  await writeFile(a, sql + '  ')
  assert.deepEqual(await run(), first)
})

test('workers honor memory limits and schedule skewed and oversized batches exactly once', () => {
  assert.equal(workerLimit(4, 100, 1000, 2048 * 1024 ** 2), 2)
  assert.equal(workerLimit(4, 2048, 1000, 2048 * 1024 ** 2), 1)
  assert.equal(workerLimit(4, 10, 127, 8192 * 1024 ** 2), 1)
  const tasks = Array.from({ length: 300 }, (_, i) => ({
    path: String(i),
    cost: i < 4 ? 500 : 1,
    bytes: i === 0 ? 512 * 1024 : 100,
  }))
  const groups = planAnalysis(tasks, 4)
  assert.equal(groups.flat().length, 300)
  assert.deepEqual(new Set(groups.flat()), new Set(tasks.map((t) => t.path)))
  assert.ok(groups.every((g) => g.length <= 64 && g.filter((p) => Number(p) < 4).length <= 1))
  assert.deepEqual(
    groups.find((g) => g.includes('0')),
    ['0']
  )
})

test('cold parallel workers produce ordered facts and cache a verified complete analysis', async (t) => {
  const { root, config } = await sample(t)
  await writeFile(config, "export default {schema:'schema.sql',cache:{deterministic:true,workers:2}}")
  for (let i = 0; i < 254; i++) await writeFile(join(root, 'extra' + i + '.typed.sql'), 'select ' + i + ' as value')
  const p = await openQueryProject(config)
  const first = await p.analyzeProject().finally(() => p.close())
  assert.equal(first.statements.length, 256)
  assert.equal(p.metrics.databaseStarts, 2)
  assert.equal(p.metrics.analyzedStatements, 256)
  const warm = await openQueryProject(config)
  const second = await warm.analyzeProject().finally(() => warm.close())
  assert.deepEqual(second, first)
  assert.equal(warm.metrics.databaseStarts, 0)
})
