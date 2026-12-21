import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { resolveConfig } from '../src/config.js'
import { createAnalysisDatabase } from '../src/engine.js'
import { analyzeTypedSqlSource, generateTypedSql } from '../src/generator.js'
import { openQueryProject } from '../src/project.js'
import { createMinimalFixture } from './generator-test-support.js'

const schema = `create table item(id int primary key, label text check (label in ('first','second')));
  create view session_mutation as select set_config('TimeZone', 'UTC', false) as changed;
  create procedure change_many() language sql as $$ select 1 $$;
  create function public.pg_try_advisory_lock(text) returns boolean language sql immutable as $$select true$$;`
const query = 'select label from item where id = :item_id'
const base = { schema: 'schema.sql', include: ['queries'], operations: ['queries/public'] }
const direct = typeof process.getBuiltinModule('node:module').registerHooks === 'function'
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))

test('operation selection is explicit, validated, and limited to complete path components', async (t) => {
  const rootDir = await createMinimalFixture(schema, 'select id from item for update')
  t.after(() => rm(rootDir, { recursive: true, force: true }))
  assert.throws(() => resolveConfig({ ...base, operations: [] }), /operations must list/u)
  assert.throws(() => resolveConfig({ ...base, operations: ['  '] }), /operations must list/u)
  assert.throws(() => resolveConfig({ ...base, operations: ['queries/../outside'] }), /within include/u)
  await assert.rejects(generateTypedSql({ ...base, rootDir }), /did not match/u)
  for (const directory of ['public', 'publicity']) {
    await mkdir(join(rootDir, 'queries', directory))
    await writeFile(join(rootDir, 'queries', directory, 'find-item.typed.sql'), query)
  }
  const { analysis } = await generateTypedSql({ ...base, rootDir }, { analysis: true })
  const entries = analysis.statements.filter((entry) => entry.operation)
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.source, join(rootDir, 'queries/public/find-item.typed.sql'))
  assert.deepEqual(entries[0]?.operation, { isolation: 'default', validateBeforeCommit: false })
  assert.equal(entries[0]?.export, 'findItem')
  assert.equal(entries[0]?.access, 'read')
  const source = await readFile(join(rootDir, 'queries/public/find-item.typed-sql.ts'), 'utf8')
  assert.match(source, /export const findItem = createTypedSqlOperation</u)
  assert.match(source, /readonly itemId: number/u)
  assert.match(source, /'optional'/u)
  assert.doesNotMatch(source, /export default|createTypedSqlExecutor|createTypedSqlStatement/u)
  assert.match(
    await readFile(join(rootDir, 'queries/query.typed-sql.ts'), 'utf8'),
    /export default createTypedSqlExecutor/u
  )
  assert.match(
    await readFile(join(rootDir, 'queries/publicity/find-item.typed-sql.ts'), 'utf8'),
    /createTypedSqlStatement/u
  )
  await generateTypedSql({ ...base, rootDir }, { check: true })
  await assert.rejects(generateTypedSql({ ...base, rootDir, operations: undefined }, { check: true }))
})

test('standalone operations reject unsafe statements and contradictory requirements', async (t) => {
  const root = await createMinimalFixture(schema, query)
  t.after(() => rm(root, { recursive: true, force: true }))
  const config = resolveConfig({ ...base, rootDir: root })
  const database = await createAnalysisDatabase(config)
  t.after(() => database.close())
  const source = join(root, 'queries/public/update-item.typed.sql')
  const analyze = (content: string, sourcePath = source) =>
    analyzeTypedSqlSource({ config, database, sourcePath, content })
  for (const [sql, message] of [
    ['-- @isolation read uncommitted\nselect 1', /@isolation requires/u],
    ['/* preamble */\n-- @isolation serializable\nselect 1', /in the header/u],
    ['delete from item -- @validateBeforeCommit', /in the header/u],
    ['/* @isolation serializable */ delete from item', /in the header/u],
    ['-- @isolation serializable\n-- @isolation serializable\nselect 1', /duplicate @isolation/u],
    ['-- @validateBeforeCommit false\nselect 1', /takes no arguments/u],
    ['-- @validateBeforeCommit\n-- @validateBeforeCommit\nselect 1', /duplicate @validateBeforeCommit/u],
    ['-- @validateBeforeCommit\nselect 1 as id', /requires a write/u],
    ['-- @access read\ndelete from item', /@access read/u],
    ['call change_many()', /CALL cannot be an atomic operation/u],
    ['select id from item for update', /releases its row lock/u],
    ['select id from item for share', /releases its row lock/u],
    ['with held as (select id from item for update) select * from held', /releases its row lock/u],
    ['select * from session_mutation', /set_config can change session/u],
    ["select set_config('TimeZone', 'UTC', false) as changed", /set_config can change session/u],
    ['select pg_catalog.pg_try_advisory_lock(1) as held', /can change session/u],
    ['select pg_try_advisory_xact_lock(1) as held', /advisory lock ends/u],
    ['delete from item; select 1 as id', /exactly one PostgreSQL statement/u],
    ['commit', /unsupported|not supported/u],
    ['-- @name createTypedSqlOperation\nselect 1 as id', /createTypedSqlOperation/u],
  ] as const)
    await assert.rejects(analyze(sql), message, sql)
  await assert.rejects(
    analyze('-- @isolation serializable\nselect 1', join(root, 'queries/helper.typed.sql')),
    /selected by operations/u
  )
  const literal = await analyze("select '-- @validateBeforeCommit' as a, $$-- @isolation serializable$$ as b")
  assert.deepEqual(literal.descriptor.operation, { isolation: 'default', validateBeforeCommit: false })
  const resolved = await analyze("select public.pg_try_advisory_lock('a'::text) as flag, 'for update' as label")
  assert.equal(resolved.descriptor.access, 'write')
  assert.deepEqual(resolved.accessEvidence.concerns, [{ kind: 'opaqueRoutine' }])
  const mutation = await analyze(`-- @isolation REPEATABLE READ
    -- @validateBeforeCommit
    with candidate as (select id from item where id=:id for update)
    update item set label = :label from candidate where item.id = candidate.id returning item.id`)
  assert.equal(mutation.descriptor.access, 'write')
  assert.deepEqual(mutation.descriptor.operation, { isolation: 'repeatable read', validateBeforeCommit: true })
  assert.equal(mutation.exports.executor, null)
  assert.match(mutation.moduleText, /createTypedSqlOperation/u)
})

test(
  'direct imports, prepared artifacts, cache reuse and contract checks agree on an operation',
  { skip: !direct },
  async (t) => {
    const root = await createMinimalFixture(schema, 'select id from item for update')
    t.after(() => rm(root, { recursive: true, force: true }))
    const config = join(root, 'postgres-typed-sql.config.mjs')
    const source = join(root, 'queries/public/change.typed.sql')
    await mkdir(join(root, 'queries/public'))
    const projectConfig = { ...base, cache: { deterministic: true as const } }
    await writeFile(config, `export default ${JSON.stringify(projectConfig)}`)
    // Exercise the long-statement template cache, where header lines are absent from the compiled SQL.
    const sql = `/*${'x'.repeat(4100)}*/ update item set label = :label where id = :id returning id, label`
    await writeFile(source, sql)
    const project = await openQueryProject(config)
    t.after(() => project.close())
    const compiled = await project.compile(source, sql)
    assert.match(compiled, /validateBeforeCommit: false/u)
    const declarations = await project.declarations(source, sql)
    assert.match(declarations, /createTypedSqlOperation</u)
    assert.doesNotMatch(declarations, /export default/u)
    const artifact = await project.prepare()
    assert.equal(artifact.compile(source, sql), compiled)
    assert.equal(artifact.declarations(source, sql), declarations)
    const args = [cli, 'operations', '--root', root]
    const run = promisify(execFile)
    const { stdout } = await run(process.execPath, args)
    const report = JSON.parse(stdout)
    assert.equal(report.operations.length, 1)
    assert.equal(report.operations[0].source, 'queries/public/change.typed.sql')
    assert.equal(report.operations[0].requiresTransaction, false)
    assert.equal(report.operations[0].access, 'write')
    assert.equal(report.operations[0].parameters[0].nullBinding, 'nonNull')
    assert.equal(typeof report.operations[0].parameters[0].nullAdmission, 'string')
    assert.match(report.operations[0].declarations.join('\n'), /readonly label: .*'first'.*'second'/u)
    assert.doesNotMatch(stdout, /for update|query\.typed\.sql|xxxxxx/u)
    const snapshot = join(root, 'contracts.json')
    await writeFile(snapshot, stdout)
    await run(process.execPath, [...args, '--check', snapshot])

    const next = `-- @isolation serializable\n-- @validateBeforeCommit\n${sql}`
    await writeFile(source, next)
    const analysis = (await project.analyzeProject()).statements.find((s) => s.source === source)
    assert.deepEqual(analysis?.descriptor.operation, { isolation: 'serializable', validateBeforeCommit: true })
    assert.match(analysis?.moduleText ?? '', /validateBeforeCommit: true/u)
    assert.match(await project.declarations(source, next), /'write', 'optional', true/u)
    await assert.rejects(run(process.execPath, [...args, '--check', snapshot]), /Operation contracts changed/u)
    const { analysis: generated } = await generateTypedSql({ ...projectConfig, rootDir: root }, { analysis: true })
    assert.deepEqual(
      generated.statements.find((entry) => entry.source === source)?.operation,
      analysis?.descriptor.operation
    )
    assert.equal(await readFile(join(root, 'queries/public/change.typed-sql.ts'), 'utf8'), analysis?.moduleText)
    assert.throws(() => artifact.compile(source, next))

    // Removing the last operation must also fail on a warm analysis index.
    await rm(source)
    await assert.rejects(run(process.execPath, args), /Operation path .* did not match/u)
    await writeFile(source, sql)
    // A change in the permitted string literals can leave PostgreSQL's Describe result identical.
    await writeFile(join(root, 'schema.sql'), schema.replace("'second'", "'third'"))
    await assert.rejects(run(process.execPath, [...args, '--check', snapshot]), /Operation contracts changed/u)
  }
)
