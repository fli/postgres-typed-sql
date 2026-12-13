import { Buffer } from 'node:buffer'
import { log } from 'node:console'
// Development experiment. Patch a private PGXS build and compare ordered batches.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFile, cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { resolveConfig } from '../../dist/config.js'
import { findTypedSqlFiles } from '../../dist/generator.js'
import { parseTypedSqlSource, compileNamedParameters } from '../../dist/sql-source.js'
import { createAnalysisDatabase } from '../../dist/engine.js'

const indexed = process.argv.includes('--indexed')
const inspection = process.argv.includes('--inspection')
assert(!(indexed && inspection))

// Project only the intentionally omitted inspection fields out of the
// reference before comparing every remaining value, outside the timer.
function projectEvidence(value) {
  if (!value || typeof value !== 'object') return
  if (Object.hasOwn(value, 'exprTag') && Object.hasOwn(value, 'resno')) {
    for (const key of Object.keys(value)) if (!['resno', 'resjunk', 'resname', 'expr'].includes(key)) delete value[key]
  }
  if (value.tag === 'Var') {
    if (value.varlevelsup === 0) delete value.varlevelsup
    if (value.varnullingrels?.length === 0) delete value.varnullingrels
    delete value.rteKind
  }
  if (Object.hasOwn(value, 'tag')) {
    if (!['FromExpr', 'JoinExpr', 'RangeTblRef'].includes(value.tag)) delete value.nodeTag
    for (const key of [
      'typmod',
      'collationOid',
      'paramTypeName',
      'paramTypmod',
      'paramCollationOid',
      'elementTypeOid',
      'elementTypeName',
    ])
      delete value[key]
  }
  for (const child of Object.values(value)) projectEvidence(child)
}
function expand(value) {
  const [nodes, tree] = JSON.parse(value)
  // The compact form preserves each Var's exact metadata and scope.
  function visit(obj) {
    if (obj === null || typeof obj !== 'object') return obj
    if (Object.hasOwn(obj, '$')) return nodes[obj.$]
    for (const key in obj) {
      const child = obj[key]
      if (child !== null && typeof child === 'object') obj[key] = visit(child)
    }
    return obj
  }
  return { ir: visit(tree), relations: nodes.filter((n) => n.relid > 0).map((n) => n.relid), nodes: nodes.length }
}
function decode(bytes) {
  let offset = 0
  function word() {
    const n = bytes.readUInt32BE(offset)
    offset += 4
    return n
  }
  assert.equal(word(), 1)
  const schemaVersion = word()
  const postgresVersionNum = word()
  return Array.from({ length: word() }, () => {
    const rawStatementCount = word()
    const paramTypeOids = Array.from({ length: word() }, word)
    const relations = Array.from({ length: word() }, word)
    const end = word() + offset
    const nested = JSON.parse(bytes.toString('utf8', offset, end))
    offset = end
    return { relations, ir: { schemaVersion, postgresVersionNum, rawStatementCount, paramTypeOids, ...nested } }
  })
}
const configFile = resolve(process.argv[2])
const settings = (await import(pathToFileURL(configFile))).default
assert.equal(settings.cache?.deterministic, true)
const config = resolveConfig({ ...settings, rootDir: resolve(dirname(configFile), settings.rootDir ?? '.') })
const sources = (await findTypedSqlFiles(config, ['.typed.sql'])).sort()
const queries = await Promise.all(
  sources.map(
    async (path) => compileNamedParameters(parseTypedSqlSource(await readFile(path, 'utf8'), path).sql, path).sql
  )
)
const folder = await mkdtemp(join(tmpdir(), 'pts-frames-'))
const pgConfig = process.env.PG_CONFIG ?? 'pg_config'
try {
  await cp(resolve(import.meta.dirname, '../../dist/native/postgres'), folder, { recursive: true })
  if (inspection) {
    const file = join(folder, 'postgres_typed_sql_analyzer.c')
    const source = await readFile(file, 'utf8')
    const start = source.indexOf('Datum\npostgres_typed_sql_analyze_batch(')
    assert(start > 0)
    const reference = source
      .slice(start)
      .replace('postgres_typed_sql_analyze_batch(', 'pts_inspection_batch(')
      .replace('PTS_COMPILE', 'PTS_INSPECT')
    await appendFile(file, '\nPG_FUNCTION_INFO_V1(pts_inspection_batch);\n' + reference)
  } else
    execFileSync('patch', ['-p1', '-i', join(import.meta.dirname, indexed ? 'indexed.patch' : 'frames.patch')], {
      cwd: folder,
    })
  execFileSync('make', ['PG_CONFIG=' + pgConfig], { cwd: folder })
  const name = (await readdir(folder)).find((f) => /\.(dylib|so)$/u.test(f))
  const library = join(folder, name)
  const db = await createAnalysisDatabase({ ...config, native: { pgConfig, library } })
  try {
    await db.query(
      'create function pg_temp.pts_frames(text[]) returns ' +
        (indexed || inspection ? 'text[]' : 'bytea') +
        " as '" +
        library.replaceAll("'", "''") +
        "', '" +
        (inspection ? 'pts_inspection_batch' : indexed ? 'pts_indexed_batch' : 'postgres_typed_sql_frames') +
        "' language c strict"
    )
    const timings = { frames: [], text: [] }
    let relationReferences = 0
    let nodes = 0
    const bytes = { frames: 0, text: 0 }
    for (let iteration = 0; iteration < 3; iteration++) {
      const total = { frames: 0, text: 0 }
      for (let i = 0; i < queries.length; i += 32) {
        const batch = queries.slice(i, i + 32)
        const values = {}
        for (const mode of (i / 32 + iteration) % 2 ? ['text', 'frames'] : ['frames', 'text']) {
          const start = performance.now()
          if (mode === 'text') {
            const result = await db.query(
              'select unnest(pg_temp.postgres_typed_sql_analyze_batch($1::text[])) as value',
              [batch]
            )
            values.text = result.rows.map((row) => JSON.parse(row.value))
            if (!iteration) for (const row of result.rows) bytes.text += Buffer.byteLength(row.value)
          } else {
            const result = await db.query(
              indexed || inspection
                ? 'select unnest(pg_temp.pts_frames($1::text[])) as value'
                : 'select pg_temp.pts_frames($1::text[]) as value',
              [batch]
            )
            if (!iteration) for (const row of result.rows) bytes.frames += Buffer.byteLength(row.value)
            const decoded = inspection
              ? result.rows.map((row) => ({ ir: JSON.parse(row.value), relations: [] }))
              : indexed
                ? result.rows.map((row) => expand(row.value))
                : decode(result.rows[0].value)
            if (!iteration && indexed) for (const item of decoded) nodes += item.nodes
            values.frames = decoded.map((row) => row.ir)
            if (!iteration) for (const item of decoded) relationReferences += item.relations.length
          }
          total[mode] += performance.now() - start
        }
        if (inspection) projectEvidence(values.frames)
        assert.deepEqual(values.frames, values.text)
      }
      for (const key of Object.keys(total)) timings[key].push(+total[key].toFixed(2))
    }
    log(JSON.stringify({ count: sources.length, indexed, inspection, bytes, nodes, relationReferences, timings }))
  } finally {
    await db.close()
  }
} finally {
  await rm(folder, { recursive: true, force: true })
}
