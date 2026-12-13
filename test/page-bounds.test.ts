import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIncrementalProject, openQueryProject } from '../src/project.js'

test('literal pagination reuses PostgreSQL evidence while honoring result kind, text and dependencies', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pts-page-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const config = join(root, 'config.mjs')
  const source = join(root, 'list.typed.sql')
  const schema = join(root, 'schema.sql')
  await writeFile(schema, 'create table widget(id int not null);')
  await writeFile(config, "export default {schema:'schema.sql',cache:{deterministic:true}}")
  const verify = async (sql: string, reuse: boolean) => {
    await writeFile(source, sql)
    const project = await openQueryProject(config)
    const result = await project.analyzeProject().finally(() => project.close())
    assert.equal(project.metrics.analyzedStatements, reuse ? 0 : 1, sql)
    if (reuse) assert.equal(project.metrics.databaseStarts, 0, sql)
    const clean = await openQueryProject(join(root, 'clean.mjs'))
    const reference = await clean.analyzeProject().finally(() => clean.close())
    assert.deepEqual(result.statements, reference.statements)
    await rm(join(root, 'clean'), { force: true, recursive: true })
  }
  await writeFile(
    join(root, 'clean.mjs'),
    "export default {schema:'schema.sql',cache:{deterministic:true,directory:'clean'}}"
  )
  const prefix = "select 'α' as name,id from widget where id > :minimum order by id LIMIT "
  await verify(prefix + '1', false)
  await verify(prefix + '200', true)
  await verify(prefix + '0', true)
  await verify(prefix + '2147483648', false)
  await verify(prefix + '1 OFFSET 21;', false)
  await verify(prefix + '12 OFFSET 0;', true)
  await verify('select 1 as value offset 0', false)
  await verify('select 1 as value offset 4', true)
  await verify('select 1 as value limit 1 -- limit 1', false)
  await verify('select 1 as value limit 1 -- limit 2', false)
  await verify('select (select id from widget limit 1) as value limit 1', false)
  await verify('select (select id from widget limit 2) as value limit 2', false)
  await writeFile(schema, 'create table widget(id bigint);')
  await verify(prefix + '9', false)
})

test('parameter renames reuse identical positional SQL across processes and in pinned editor buffers', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pts-bindings-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'list.typed.sql')
  const config = join(root, 'config.mjs')
  const reference = join(root, 'reference.mjs')
  await writeFile(join(root, 'schema.sql'), 'create table widget(id int);')
  await writeFile(config, "export default {schema:'schema.sql', cache:{deterministic:true}}")
  await writeFile(reference, "export default {schema:'schema.sql', cache:{deterministic:true,directory:'other'}}")
  const query = (a: string, b: string, n: number) =>
    `select id /* ${'x'.repeat(4096)} */ from widget where id between :${a} and :${b} limit ${n}`
  const initial = query('first', 'last', 1)
  const edit = query('beginning', 'end', 5)
  await writeFile(file, initial)
  const live = await openIncrementalProject(config)
  try {
    const before = live.current
    const work = live.metrics.analyzedStatements
    const overlay = await live.transform(file, edit, before.revision)
    assert.equal(live.current, before)
    assert.deepEqual(
      overlay.parameters.map((p) => p.name),
      ['beginning', 'end']
    )
    assert.equal(live.metrics.analyzedStatements, work)
    const clean = await openQueryProject(reference)
    assert.deepEqual(overlay, await clean.analyze(file, edit).finally(() => clean.close()))
    const alias = await live.transform(file, query('first', 'first', 1), before.revision)
    assert.equal(alias.parameters.length, 1)
    assert.equal(live.metrics.analyzedStatements, work + 1)
    assert.equal(before.analysis(file).parameters.length, 2)
  } finally {
    await live.close()
  }
  async function verify(text: string, misses: number) {
    await writeFile(file, text)
    const project = await openQueryProject(config)
    const result = await project.analyzeProject().finally(() => project.close())
    assert.equal(project.metrics.analyzedStatements, misses)
    if (!misses) assert.equal(project.metrics.databaseStarts, 0)
    await rm(join(root, 'other'), { force: true, recursive: true })
    const clean = await openQueryProject(reference)
    assert.deepEqual(result.statements, (await clean.analyzeProject().finally(() => clean.close())).statements)
  }
  await verify(edit, 0)
  await verify(query('fromId', 'untilId', 1), 0)
  await verify('-- @bindNull beginning\n' + edit, 1)
  await verify('-- @name renamedList\n' + edit, 1)
  await verify(query('first', 'first', 1), 1)
})
