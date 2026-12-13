import { log } from 'node:console'
// Development experiment. Patch a private PGXS build and compare ordered batches.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { resolveConfig } from '../../dist/config.js'
import { findTypedSqlFiles } from '../../dist/generator.js'
import { parseTypedSqlSource, compileNamedParameters } from '../../dist/sql-source.js'
import { createAnalysisDatabase } from '../../dist/engine.js'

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
  execFileSync('patch', ['-p1', '-i', join(import.meta.dirname, 'frames.patch')], { cwd: folder })
  execFileSync('make', ['PG_CONFIG=' + pgConfig], { cwd: folder })
  const name = (await readdir(folder)).find((f) => /\.(dylib|so)$/u.test(f))
  const library = join(folder, name)
  const db = await createAnalysisDatabase({ ...config, native: { pgConfig, library } })
  try {
    await db.query(
      "create function pg_temp.pts_frames(text[]) returns bytea as '" +
        library.replaceAll("'", "''") +
        "', 'postgres_typed_sql_frames' language c strict"
    )
    const timings = { frames: [], text: [] }
    let relationReferences = 0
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
          } else {
            const result = await db.query('select pg_temp.pts_frames($1::text[]) as value', [batch])
            const decoded = decode(result.rows[0].value)
            values.frames = decoded.map((row) => row.ir)
            if (!iteration) for (const item of decoded) relationReferences += item.relations.length
          }
          total[mode] += performance.now() - start
        }
        assert.deepEqual(values.frames, values.text)
      }
      for (const key of Object.keys(total)) timings[key].push(+total[key].toFixed(2))
    }
    log(JSON.stringify({ count: sources.length, relationReferences, timings }))
  } finally {
    await db.close()
  }
} finally {
  await rm(folder, { recursive: true, force: true })
}
