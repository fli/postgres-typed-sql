// A self-contained regression benchmark. All edits stay in the temporary project.
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { openPreparedProject, openQueryProject } from '../dist/project.js'

const count = Number(process.argv[2] ?? 250)
assert(Number.isSafeInteger(count) && count > 0)
const root = await realpath(await mkdtemp(join(tmpdir(), 'pts-benchmark-')))
const config = join(root, 'postgres-typed-sql.config.mjs')
const source = (i) => join(root, `lookup${i}.typed.sql`)
const query = (i) => `select id, name, ${i} as position from widget where id=:id`
const timed = async (name, operation) => {
  const start = performance.now()
  const result = await operation()
  process.stdout.write(JSON.stringify({ name, ms: Number((performance.now() - start).toFixed(2)), count }) + '\n')
  return result
}
async function analyze(name, misses) {
  return timed(name, async () => {
    const project = await openQueryProject(config)
    try {
      const output = await project.prepare()
      assert.equal(output.sources.length, count)
      assert.equal(project.lastReuse.hits, count - misses)
      assert.equal(project.lastReuse.misses, misses)
      assert.equal(project.lastReuse.databaseOpened, misses > 0)
      return output
    } finally {
      await project.close()
    }
  })
}

try {
  await writeFile(config, "export default {schema:'schema.sql',cache:{deterministic:true,schema:true}}")
  await writeFile(join(root, 'schema.sql'), 'create table widget(id bigint primary key, name text not null)')
  for (let i = 0; i < count; i++) await writeFile(source(i), query(i))
  const original = await analyze('cold', count)
  const receipt = await timed('publish', () => original.write(join(root, 'artifact.pts')))
  const hit = await analyze('new-process-hit', 0)
  const loaded = await timed('admit', () => openPreparedProject(config, receipt))
  for (let i = 0; i < count; i++) {
    assert.equal(original.compile(source(i), query(i)), hit.compile(source(i), query(i)))
    assert.equal(original.declarations(source(i), query(i)), loaded.declarations(source(i), query(i)))
  }
  await timed('declarations', () => {
    for (let i = 0; i < count; i++) loaded.declarations(source(i), query(i))
  })
  await writeFile(source(0), query(1))
  const edit = await analyze('one-edit', 1)
  assert.notEqual(edit.compile(source(0), query(1)), original.compile(source(0), query(0)))
  await assert.rejects(openPreparedProject(config, receipt), /does not match/u)
} finally {
  await rm(root, { recursive: true, force: true })
}
