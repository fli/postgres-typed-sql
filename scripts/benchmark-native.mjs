// Optional development experiment. Never connects to an existing server.
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { enableAnalysisCatalogReuse } from '../dist/analyzer-ir.js'
import { jsonbContractProjectionPaths, resolveConfig } from '../dist/config.js'
import { analysisBatchSize, analyzeIndependentSources, findTypedSqlFiles } from '../dist/generator.js'
import { createAnalysisDatabase } from '../dist/engine.js'

const [modulePath, configPath] = process.argv.slice(2)
assert(modulePath && configPath, 'Pass a local PostgreSQL 18.3 analyzer library and a trusted SQL config.')
const input = (await import(pathToFileURL(resolve(configPath)).href)).default
assert(input.cache?.deterministic === true, 'Benchmark requires deterministic inputs')
const config = resolveConfig({ ...input, rootDir: resolve(dirname(configPath), input.rootDir ?? '.') })
const paths = (await findTypedSqlFiles(config, ['.typed.sql'])).sort()
const sources = await Promise.all(
  paths.map(async (sourcePath) => ({ sourcePath, content: await readFile(sourcePath, 'utf8') }))
)
const projections = jsonbContractProjectionPaths(config.jsonbFunctionContracts).map((p) => resolve(config.rootDir, p))
const projectionContents = new Map(
  await Promise.all(projections.map(async (path) => [path, await readFile(path, 'utf8')]))
)
const time = async (label, fn) => {
  const start = performance.now()
  const result = await fn()
  process.stdout.write(JSON.stringify({ label, ms: Math.round(performance.now() - start) }) + '\n')
  return result
}
async function analyze(database) {
  enableAnalysisCatalogReuse(database, { reuseIndexAnalysis: true })
  const session = { config, database, sharedProjections: {}, projectionContents }
  const statements = []
  for (let start = 0; start < sources.length; start += analysisBatchSize) {
    statements.push(...(await analyzeIndependentSources(session, sources.slice(start, start + analysisBatchSize))))
  }
  return statements
}
const options = { schemaFiles: config.schemaFiles, extensions: config.extensions }
const native = await time('native cluster, schema and bind', () =>
  createAnalysisDatabase({
    ...options,
    native: { library: resolve(modulePath), pgConfig: process.env.PG_CONFIG ?? 'pg_config' },
  })
)
try {
  const candidate = await time('native analysis', () => analyze(native))
  const wasm = await time('embedded schema and bind', () => createAnalysisDatabase(options))
  try {
    const reference = await time('embedded analysis', () => analyze(wasm))
    assert.equal(candidate.length, reference.length)
    for (const field of ['declarationText', 'moduleText', 'accessEvidence', 'parameters']) {
      const differences = reference.filter((s, i) => JSON.stringify(s[field]) !== JSON.stringify(candidate[i][field]))
      process.stdout.write(
        JSON.stringify({
          field,
          count: reference.length,
          differences: differences.length,
          example: differences[0]?.exports.statement,
        }) + '\n'
      )
      if (differences.length) process.exitCode = 1
    }
  } finally {
    await wasm.close()
  }
} finally {
  await native.close()
}
