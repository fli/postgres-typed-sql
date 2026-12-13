// Run on a disposable copy. Timings exclude process setup in the harness and
// include all worker creation, filesystem and digest checks in the public API.
import assert from 'node:assert/strict'
import { mkdtemp, realpath, writeFile, rm, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir, cpus } from 'node:os'
import { performance, PerformanceObserver } from 'node:perf_hooks'
import { getHeapStatistics } from 'node:v8'
import { setImmediate } from 'node:timers/promises'
import { openImmutableProject } from '../dist/reader.js'
import { openIncrementalProject, openQueryProject, openAnalysisSnapshot, openPreparedProject } from '../dist/project.js'

const count = Number(process.argv[2] ?? 250)
const samples = Number(process.argv[3] ?? 20)
assert(Number.isSafeInteger(count) && count > 0 && Number.isSafeInteger(samples) && samples > 0)
const root = await realpath(await mkdtemp(join(tmpdir(), 'sql-bench-')))
const config = join(root, 'config.mjs')
const path = join(root, 'lookup0.typed.sql')
const sql = 'select id, name from widget where id=:id'
const report = (row) => process.stdout.write(JSON.stringify(row) + '\n')
async function run(name, n, fn) {
  const times = []
  const gc = []
  const observer = new PerformanceObserver((list) => gc.push(...list.getEntries()))
  observer.observe({ entryTypes: ['gc'] })
  const allocation = getHeapStatistics().total_allocated_bytes
  const cpu = process.cpuUsage()
  let last
  for (let i = 0; i < n; i++) {
    const start = performance.now()
    last = await fn(i)
    times.push(performance.now() - start)
  }
  times.sort((a, b) => a - b)
  const usage = process.cpuUsage(cpu)
  const allocated = getHeapStatistics().total_allocated_bytes - allocation
  await setImmediate()
  gc.push(...observer.takeRecords())
  observer.disconnect()
  const quantile = (p) => +times[Math.ceil(n * p) - 1].toFixed(3)
  report({
    name,
    count,
    n,
    p50: quantile(0.5),
    p95: quantile(0.95),
    p99: quantile(0.99),
    controllerAllocatedBytes: Number.isFinite(allocated) ? allocated : undefined,
    controllerGcMs: +gc.reduce((n, entry) => n + entry.duration, 0).toFixed(3),
    controllerCpuMs: (usage.user + usage.system) / 1000,
    controllerMaxRssKiB: process.resourceUsage().maxRSS,
  })
  return last
}

try {
  report({
    node: process.version,
    arch: process.arch,
    cores: cpus().length,
    nativeReader: !!process.env.POSTGRES_TYPED_SQL_READER,
  })
  const workers = Number(process.env.WORKERS ?? 1)
  assert([1, 2, 3, 4].includes(workers))
  await writeFile(
    config,
    `export default {schema:'schema.sql',cache:{deterministic:true,schema:true,workers:${workers}}}`
  )
  await writeFile(join(root, 'schema.sql'), 'create table widget(id bigint primary key, name text not null)')
  for (let i = 0; i < count; i++) await writeFile(join(root, 'lookup' + i + '.typed.sql'), sql)
  const open = async (cold) => {
    const p = await openQueryProject(config)
    try {
      const facts = await p.analyzeProject()
      assert.equal(facts.statements.length, count)
      assert.equal(p.lastReuse.misses, cold ? count : 0)
      if (!cold) assert.equal(p.metrics.databaseStarts, 0)
      return p.metrics
    } finally {
      await p.close()
    }
  }
  report(await run('cold-analysis', 1, () => open(true)))
  const cache = join(root, 'node_modules', '.cache', 'postgres-typed-sql')
  const cacheFiles = (await readdir(cache, { recursive: true, withFileTypes: true })).filter((item) => item.isFile())
  let disk = 0
  for (const item of cacheFiles) disk += (await stat(join(item.parentPath, item.name))).size
  report({ cacheBytes: disk, cacheFiles: cacheFiles.length })
  report(await run('index-hit', 3, () => open(false)))
  const session = await openIncrementalProject(config)
  try {
    const before = session.current
    const idle = session.metrics
    await run('unchanged', samples, async () => assert.equal(await session.update({}), before))
    assert.deepEqual(session.metrics, idle)
    const receipt = await before.write(join(root, 'output.pts'))
    const immutable = await run('immutable', 5, () =>
      openImmutableProject(root, { ...receipt, configIdentity: before.configIdentity })
    )
    assert.equal(immutable.compile(path, sql), before.compile(path, sql))
    const loaded = await run('admission', 3, () => openPreparedProject(config, receipt))
    assert.equal(loaded.compile(path, sql), before.compile(path, sql))
    await run('prewarm', 1, () => session.prewarm())
    const generate = await run('first-generation', 1, () => session.generate())
    assert.equal(generate.length, count + 1)
    const verified = await run('check', 3, () => session.generate({ check: true }))
    assert.deepEqual(verified, [])
    const established = session.metrics
    const edit = (query) => async (i) => {
      const content = query(i)
      await writeFile(path, content)
      const next = await session.update({ changed: [path] })
      assert.equal(session.lastReuse.misses, 1)
      assert.notEqual(next.revision, before.revision)
      assert.throws(() => next.declarations(path, sql))
      assert.equal((await session.generate()).length, 1)
    }
    const variants = {
      comment: (i) => sql + '\n-- edit ' + i,
      column: (i) => `select id, name, id as extra${i} from widget where id=:id`,
      join: (i) => `select a.id, b.name as related${i} from widget a left join widget b on a.id=b.id where a.id=:id`,
      parameter: (i) => `select id, name from widget where id=:key${i}`,
      nested: (i) =>
        `select a.id,(select b.name from widget b where b.id=a.id) as nested${i} from widget a where a.id=:id`,
    }
    for (const [name, query] of Object.entries(variants)) await run('edit-' + name, samples, edit(query))
    assert.equal(
      session.metrics.analyzedStatements - established.analyzedStatements,
      samples * Object.keys(variants).length
    )
    assert.equal(session.metrics.configurationReads, established.configurationReads)
    assert.equal(session.metrics.databaseStarts, established.databaseStarts)
    assert.equal(session.metrics.catalogBuilds, established.catalogBuilds)
    assert.equal(session.metrics.inventoryScans, established.inventoryScans)
    assert.equal((await session.generate()).length, 0)
    // The latest change can predate or exceed the journal limit. A restored
    // project must resolve the same bytes without new SQL inference either way.
    const current = session.current.analysis(path)
    const restart = async () => {
      const fresh = await openQueryProject(config)
      try {
        const result = await fresh.analyzeProject()
        assert.equal(result.statements.length, count)
        assert.deepEqual(
          result.statements.find((q) => q.source === path),
          current
        )
        assert.equal(fresh.metrics.databaseStarts, 0)
        assert.equal(fresh.metrics.analyzedStatements, 0)
        return fresh.metrics
      } finally {
        await fresh.close()
      }
    }
    report(await run('restart-after-edits', 2, restart))
    await writeFile(path, sql)
    assert.equal((await session.update({ changed: [path] })).revision, before.revision)
    const archive = join(root, 'objects')
    const revision = await run('archive', 1, () => before.archive(archive))
    const reader = await openAnalysisSnapshot(archive, revision, root)
    await run('archived-query', 1, () => reader.analysis(path))
    await run('archived-query-warm', samples, () => reader.analysis(path))
    assert.deepEqual(await reader.analysis(path), before.analysis(path))
    report(session.metrics)
  } finally {
    await session.close()
  }
} finally {
  await rm(root, { recursive: true, force: true })
}
