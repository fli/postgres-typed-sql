import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { trace } from './trace.mjs'

const [consumer, archive] = process.argv.slice(2)
const require = createRequire(resolve(consumer, 'package.json'))
const { openIncrementalProject } = await import(pathToFileURL(require.resolve('postgres-typed-sql/project')))
const { openImmutableProject } = await import(pathToFileURL(require.resolve('postgres-typed-sql/reader')))
const root = resolve(consumer, 'lifecycle')
const config = resolve(root, 'config.mjs')
const schema = resolve(root, 'schema.sql')
const source = resolve(root, 'tags.typed.sql')
const query = 'select position from lesson_tags'
const table = 'create table lesson_tags(position integer)'
const type = (snapshot) => snapshot.declarations(source, query).match(/readonly position: (.+)/u)?.[1]
const edges = await trace('compiler', [archive], async () => {
  await mkdir(root)
  await writeFile(config, "export default {schema:'schema.sql',cache:{deterministic:true}}")
  await writeFile(schema, table)
  await writeFile(source, query)
  const project = await openIncrementalProject(config)
  try {
    const original = project.current
    assert.equal(type(original), 'number | null')
    await writeFile(schema, table.replace('integer', 'integer not null'))
    const strict = await project.update({ changed: [schema] })
    assert.equal(type(strict), 'number')
    assert.notEqual(original.revision, strict.revision)
    await assert.rejects(project.transform(source, query, original.revision), /revision changed/u)
    const receipt = { ...(await strict.write(resolve(root, 'queries.pts'))), configIdentity: strict.configIdentity }
    assert.equal(
      createHash('sha256')
        .update(await readFile(receipt.file))
        .digest('hex'),
      receipt.sha256
    )
    await writeFile(schema, table.replace('position', 'removed'))
    await assert.rejects(project.update({ changed: [schema] }), /does not exist/u)
    assert.equal(project.current, strict)
    await writeFile(schema, table)
    const first = project.refresh()
    const second = project.update()
    const closing = project.close()
    assert.equal(project.close(), closing)
    await assert.rejects(project.update(), /closed/u)
    assert.equal(type(await first), 'number | null')
    assert.equal(type(await second), 'number | null')
    await closing
    await assert.rejects(project.update(), /closed/u)
    assert.equal(type(strict), 'number')
    const immutable = await openImmutableProject(root, receipt)
    assert.equal(type(immutable), 'number')
    assert.throws(() => immutable.compile(source, query + ' '), /does not match/u)
    assert.equal(immutable.compile(source, query), strict.compile(source, query))
    await assert.rejects(
      openImmutableProject(root, { ...receipt, configIdentity: '0'.repeat(64) }),
      /identity changed/u
    )
    await writeFile(receipt.file, 'different bytes')
    await assert.rejects(openImmutableProject(root, receipt), /digest mismatch/u)
    assert.equal(type(immutable), 'number')
  } finally {
    await project.close()
  }
})
for (const required of [
  'IncrementalProject.running.failed.idle',
  'IncrementalProject.queued.close.draining',
  'IncrementalProject.draining.done.releasing',
  'IncrementalProject.closed.refuse.closed',
  'QueryWorker.closing.exit.closed',
  'PreparedReader.encoded.reject.refused',
  'PreparedReader.received.reject.refused',
  'PreparedReader.ready.mismatch.ready',
])
  assert.ok(edges.has(required), 'Missing runtime transition ' + required)
