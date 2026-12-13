// Profile only SQL processing. Input configuration must guarantee repeatability.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { resolveConfig, jsonbContractProjectionPaths } from '../dist/config.js'
import { enableAnalysisCatalogReuse } from '../dist/analyzer-ir.js'
import { createAnalysisDatabase } from '../dist/engine.js'
import { findTypedSqlFiles, analyzeIndependentSources, analysisBatchSize } from '../dist/generator.js'

const path = resolve(process.argv[2])
const settings = (await import(pathToFileURL(path))).default
assert.equal(settings.cache?.deterministic, true, 'Use a deterministic project.')
const config = resolveConfig({ ...settings, rootDir: resolve(dirname(path), settings.rootDir ?? '.') })
const sources = []
for (const sourcePath of (await findTypedSqlFiles(config, ['.typed.sql'])).sort())
  sources.push({ sourcePath, content: await readFile(sourcePath, 'utf8') })
const projectionContents = new Map()
for (const p of jsonbContractProjectionPaths(config.jsonbFunctionContracts)) {
  const source = resolve(config.rootDir, p)
  projectionContents.set(source, await readFile(source, 'utf8'))
}
const start = performance.now()
const database = await createAnalysisDatabase(config)
const init = performance.now() - start
try {
  enableAnalysisCatalogReuse(database, { reuseIndexAnalysis: true })
  const session = { database, config, projectionContents, sharedProjections: {} }
  const query = database.query.bind(database)
  const counts = { analyzer: 0, catalog: 0, probe: 0 }
  const times = { analyzer: 0, catalog: 0, probe: 0 }
  database.query = async (sql, args) => {
    const key = sql.includes('pg_temp.postgres_typed_sql_analyze')
      ? 'analyzer'
      : sql === 'select 1'
        ? 'probe'
        : 'catalog'
    counts[key]++
    const t = performance.now()
    try {
      return await query(sql, args)
    } finally {
      times[key] += performance.now() - t
    }
  }
  const t = performance.now()
  const modules = []
  for (let i = 0; i < sources.length; i += analysisBatchSize) {
    const result = await analyzeIndependentSources(session, sources.slice(i, i + analysisBatchSize))
    modules.push(...result.map((q) => q.moduleText))
  }
  const ms = performance.now() - t
  const output = {
    init,
    ms,
    statements: modules.length,
    counts: { ...counts },
    times: { ...times },
    outsideDb: ms - Object.values(times).reduce((a, b) => a + b, 0),
  }
  // An isolated second sweep ranks individual statements on a warm database.
  // It cannot be summed with the batched wall time.
  const rows = []
  for (const [i, source] of sources.entries()) {
    const db = times.analyzer
    const before = performance.now()
    const [result] = await analyzeIndependentSources(session, [source])
    rows.push({
      path: relative(config.rootDir, source.sourcePath),
      ms: performance.now() - before,
      analyzerMs: times.analyzer - db,
    })
    assert.equal(result.moduleText, modules[i])
  }
  process.stdout.write(JSON.stringify({ ...output, individual: rows.sort((a, b) => b.ms - a.ms) }, null, 2) + '\n')
} finally {
  await database.close()
}
