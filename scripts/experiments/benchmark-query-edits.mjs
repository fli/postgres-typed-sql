// Run on a disposable project. Keep reanalysis and comparison outside timers.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { log } from 'node:console'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { openIncrementalProject, openQueryProject } from '../../dist/project.js'

const samples = Number(process.argv[2] ?? 7)
const width = Number(process.argv[3] ?? 180)
assert(Number.isSafeInteger(samples) && samples > 0 && samples <= 1000)
assert(Number.isSafeInteger(width) && width >= 48 && width <= 1000)
const root = await realpath(await mkdtemp(join(tmpdir(), 'pts-edits-')))
const path = join(root, 'report.typed.sql')
const config = join(root, 'config.mjs')
const reference = join(root, 'clean.mjs')
const fields = Array.from(
  { length: width },
  (_, i) =>
    `(select max(detail.amount) from detail where detail.widget_id = w.id and detail.bucket = ${i}) as bucket_${i}`
).join(',\n')
function query(parameter, limit, threshold) {
  return `select w.id, ${fields} from widget w where w.id >= :${parameter} and w.id > ${threshold} order by w.id limit ${limit}`
}

async function measure(project, name, source, expectedWork) {
  const times = []
  const before = project.metrics.analyzedStatements
  for (let i = 0; i < samples; i++) {
    const text = source(i)
    const start = performance.now()
    await writeFile(path, text)
    await project.update({ changed: [path] })
    const written = await project.generate()
    times.push(performance.now() - start)
    assert.equal(written.length, 1)
  }
  const work = project.metrics.analyzedStatements - before
  assert.equal(work, expectedWork, name)
  const clean = await openQueryProject(reference)
  try {
    const result = await clean.analyzeProject()
    assert.equal(clean.metrics.analyzedStatements, 1)
    assert.deepEqual(project.current.analysis(path), result.statements[0])
  } finally {
    await clean.close()
    await rm(join(root, 'clean'), { recursive: true, force: true })
  }
  times.sort((a, b) => a - b)
  const percentile = (p) => +times[Math.ceil(samples * p) - 1].toFixed(2)
  log(JSON.stringify({ name, samples, work, medianMs: percentile(0.5), p95Ms: percentile(0.95) }))
}

try {
  await writeFile(
    join(root, 'schema.sql'),
    'create table widget(id integer primary key);create table detail(widget_id integer,bucket integer,amount integer);'
  )
  await writeFile(config, "export default {schema:'schema.sql',cache:{deterministic:true}}")
  await writeFile(reference, "export default {schema:'schema.sql',cache:{deterministic:true,directory:'clean'}}")
  const initial = query('id', 1, 0)
  await writeFile(path, initial)
  log(JSON.stringify({ bytes: Buffer.byteLength(initial), width }))
  const project = await openIncrementalProject(config)
  try {
    await project.generate()
    await measure(project, 'parameter', (i) => query('start_' + i, 1, 0), 0)
    await measure(project, 'limit', (i) => query('id', i + 2, 0), 0)
    await measure(project, 'predicate', (i) => query('id', 1, i + 1), samples)
  } finally {
    await project.close()
  }
} finally {
  await rm(root, { recursive: true, force: true })
}
