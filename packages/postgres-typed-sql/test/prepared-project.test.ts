import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdtemp, readFile, readdir, realpath, rm, writeFile, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { generateTypedSql } from '../src/generator.js'
import { resolveConfig } from '../src/config.js'
import {
  compileProject,
  openImmutableProject,
  openBuildSession,
  SqlBuildProject,
  openQueryProject,
  openPreparedProject,
} from '../src/project.js'
import { diagnosticRange, sqlMappings } from '../src/mapper-spans.js'

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sql-cache-')))
  const schema = join(root, 'schema.sql')
  const config = join(root, 'postgres-typed-sql.config.mjs')
  const source = join(root, 'lookup.typed.sql')
  const other = join(root, 'another.typed.sql')
  const sql = 'select id, description from widget where id=:widget_id'
  const directory = join(root, 'cache')
  const artifact = join(root, 'cached.pts')
  await writeFile(schema, 'create table widget (id int primary key, description text);')
  await writeFile(
    config,
    "export default {schema:'schema.sql', cache:{deterministic:true,schema:true,directory:'cache'}}"
  )
  await writeFile(source, sql)
  await writeFile(other, 'select 42 as value')
  t.after(() => rm(root, { force: true, recursive: true }))
  return { root, schema, config, source, other, sql, directory, artifact }
}

test('one compilation supplies checked generation and immutable consumers without reopening inputs', async (t) => {
  const f = await fixture(t)
  const result = await compileProject(f.config, {
    outputs: {
      analysis: true,
      catalog: true,
      prepared: true,
      runtime: true,
      declarations: true,
      provenance: true,
      generate: true,
    },
  })
  assert.equal(result.metrics.databaseStarts, 1)
  assert.equal(result.metrics.analyzedStatements, 2)
  assert.equal(result.metrics.catalogBuilds, 1)
  assert.equal(result.provenance?.inputs, result.analysis?.inputs)
  assert.equal(result.writtenFiles?.length, 3)
  assert.ok(result.catalog)
  assert.ok(result.runtime && result.declarations && result.prepared)
  const runtime = result.runtime(f.source, f.sql)
  const types = result.declarations(f.source, f.sql)
  assert.equal(await readFile(f.source.replace(/\.typed\.sql$/u, '.typed-sql.ts'), 'utf8'), runtime)
  const full = await result.prepared.write(f.artifact)
  const check = await compileProject(f.config, { outputs: { generate: 'check', prepared: 'declarations' } })
  assert.equal(check.revision, result.revision)
  assert.deepEqual(check.writtenFiles, [])
  assert.equal(check.metrics.databaseStarts, 0)
  assert.ok(check.prepared)
  const receipt = await check.prepared.write(f.artifact + '.types')
  const thin = await compileProject(f.config, { outputs: { prepared: 'runtime' } })
  const runtimePack = thin.prepared
  assert.ok(runtimePack)
  const runtimeFile = await runtimePack.write(f.artifact + '.runtime')
  for (const partial of [receipt, runtimeFile])
    assert.ok((await stat(partial.file)).size < (await stat(full.file)).size)
  await rm(f.config)
  await rm(f.schema)
  await rm(f.other)
  const declarations = await openImmutableProject(f.root, { ...receipt, configIdentity: result.configIdentity })
  assert.equal(declarations.declarations(f.source, f.sql), types)
  assert.throws(() => declarations.compile(f.source, f.sql), /absent/u)
  assert.throws(() => runtimePack.declarations(f.source, f.sql), /absent/u)
  const immutable = {
    ...runtimeFile,
    rootDir: f.root,
    configIdentity: result.configIdentity,
    file: 'cached.pts.runtime',
  }
  const project = new SqlBuildProject({ immutable })
  t.after(() => project.close())
  assert.equal(await project.compile(f.source, f.sql), runtime)
  assert.deepEqual(project.watchedFiles, [runtimeFile.file])
  await assert.rejects(project.compile(f.source, f.sql + ' '), /does not match/u)
  await assert.rejects(openBuildSession({ immutable: { ...immutable, sha256: '0'.repeat(64) } }), /digest mismatch/u)
  await assert.rejects(openBuildSession({ immutable: { ...immutable, configIdentity: '0'.repeat(64) } }), /identity/u)
  await assert.rejects(openBuildSession({ immutable, config: f.config } as never), /cannot be combined/u)
})

test('cache options require explicit deterministic analysis', () => {
  for (const cache of [
    {},
    true,
    { deterministic: false },
    { deterministic: true, schema: 1 },
    { deterministic: true, directory: '' },
  ]) {
    assert.throws(() => resolveConfig({ schema: 'x', cache: cache as never }), /deterministic/u)
  }
})

test('prepared output round-trips, validates exact bytes and leaves PostgreSQL unopened on a hit', async (t) => {
  const { config, source, sql, artifact, other, directory } = await fixture(t)
  const first = await openQueryProject(config)
  t.after(() => first.close())
  const built = await first.prepare()
  assert.deepEqual(first.lastReuse, { hits: 0, misses: 2, databaseOpened: true })
  assert.equal(await first.prepare(), built)
  assert.deepEqual(first.lastReuse, { hits: 2, misses: 0, databaseOpened: true })
  const text = built.compile(source, sql)
  const types = built.declarations(source, sql)
  assert.equal(text, await first.compile(source, sql))
  assert.match(types, /export declare const lookup/u)
  assert.doesNotMatch(types, /from widget|rowBounds:/u)
  assert.equal(types, await first.declarations(source, sql))
  const [receipt, second] = await Promise.all([built.write(artifact), built.write(artifact)])
  assert.deepEqual(receipt, second)
  await first.close()
  const loaded = await openPreparedProject(config, receipt)
  assert.equal(loaded.compile(source, sql), text)
  assert.equal(loaded.declarations(source, sql), types)
  assert.throws(() => loaded.declarations(source, sql + ' '), /does not match/u)
  const warm = await openQueryProject(config)
  t.after(() => warm.close())
  assert.equal(await warm.compile(source, sql), text)
  await warm.analyzeProject()
  assert.deepEqual(warm.lastReuse, { hits: 2, misses: 0, databaseOpened: false })
  assert.match(await warm.declarations(source, 'select 1 as edited'), /readonly edited/u)
  const file = (await readdir(directory)).find((name) => name.endsWith('.schema'))
  assert.ok(file)
  const image = join(directory, file)
  const before = await stat(image)
  const original = await stat(other)
  await writeFile(other, 'select 43 as value')
  await utimes(other, original.atime, original.mtime)
  await assert.rejects(openPreparedProject(config, receipt), /does not match/u)
  const edited = await openQueryProject(config)
  t.after(() => edited.close())
  const changed = await edited.analyzeProject()
  assert.deepEqual(edited.lastReuse, { hits: 1, misses: 1, databaseOpened: true })
  assert.equal((await stat(image)).ino, before.ino)
  assert.match(changed.statements[0]?.moduleText ?? '', /select 43/u)
  await rm(other)
  await assert.rejects(openPreparedProject(config, receipt), /inventory/u)
  await assert.rejects(edited.verify(changed), /inventory/u)
  assert.equal((await edited.analyzeProject()).statements.length, 1)
  assert.deepEqual(edited.lastReuse, { hits: 1, misses: 0, databaseOpened: true })
  await writeFile(artifact, Buffer.from('stale'))
  await assert.rejects(openPreparedProject(config, receipt), /digest/u)
})

test('bad input, corrupt cache, concurrent publication and schema changes cannot serve stale statements', async (t) => {
  const { config, source, sql, other, schema, directory, artifact } = await fixture(t)
  const run = async () => {
    const project = await openQueryProject(config)
    try {
      const snapshot = await project.prepare()
      return { snapshot, reuse: project.lastReuse }
    } finally {
      await project.close()
    }
  }
  const a = await run()
  const receipt = await a.snapshot.write(artifact)
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true }))
    if (entry.isFile()) await writeFile(join(entry.parentPath, entry.name), 'corrupt')
  const b = await run()
  assert.equal(b.reuse?.hits, 0)
  assert.equal(a.snapshot.compile(source, sql), b.snapshot.compile(source, sql))
  await writeFile(other, 'select broken from')
  await assert.rejects(run(), /another\.typed\.sql/u)
  await writeFile(other, 'select 42 as value')
  assert.equal((await run()).reuse?.hits, 2)
  await writeFile(schema, 'create table widget (id int primary key, description int);')
  await assert.rejects(openPreparedProject(config, receipt), /identity/u)
  const changed = await run()
  assert.equal(changed.reuse?.hits, 0)
  assert.notEqual(a.snapshot.declarations(source, sql), changed.snapshot.declarations(source, sql))
  assert.equal((await readdir(directory)).filter((name) => name.endsWith('.schema')).length, 1)
  await writeFile(config, (await readFile(config, 'utf8')).replace('deterministic:true', 'deterministic:true '))
  assert.equal((await run()).reuse?.hits, 0)
})

test('source mappings use UTF-16 positions, ignore quoted text and preserve parameter spelling', () => {
  const source = "select '🚲 :fake' as label, :real_id::int as value"
  const text =
    'export interface TestParams {\n  readonly realId: number\n}\nexport interface TestRow {\n  readonly label: string\n  readonly value: number\n}'
  const mappings = sqlMappings(source, text)
  assert.deepEqual(
    mappings.map(([a, n, b, m]) => [text.slice(a, a + n), source.slice(b, b + m)]),
    [
      ['realId', 'real_id'],
      ['label', 'label'],
      ['value', 'value'],
    ]
  )
  assert.deepEqual(diagnosticRange('select 🚲, missing', 'column "missing" does not exist'), { start: 11, length: 7 })
})

test('projection changes invalidate dependants and a clean concurrent build publishes complete generations', async (t) => {
  const { config, schema, source, other, artifact } = await fixture(t)
  await writeFile(schema, "create function public.payload() returns jsonb language sql as $$select '{}'::jsonb$$;")
  await writeFile(
    config,
    `export default {schema:'schema.sql',cache:{deterministic:true},jsonbFunctionContracts:[
 {schema:'public',name:'payload',argumentTypes:[],returns:{projection:'another.typed.sql'}}
 ]}`
  )
  const sql = 'select public.payload() as data'
  await writeFile(source, sql)
  const run = async () => {
    const project = await openQueryProject(config)
    try {
      const snapshot = await project.prepare()
      return { snapshot, reuse: project.lastReuse }
    } finally {
      await project.close()
    }
  }
  const [a, b] = await Promise.all([run(), run()])
  const receipt = await a.snapshot.write(artifact)
  assert.equal(a.snapshot.compile(source, sql), b.snapshot.compile(source, sql))
  assert.equal((await run()).reuse?.databaseOpened, false)
  await writeFile(other, 'select 42 as other')
  await assert.rejects(openPreparedProject(config, receipt), /identity/u)
  const next = await run()
  assert.equal(next.reuse?.misses, 2)
  assert.notEqual(next.snapshot.declarations(source, sql), a.snapshot.declarations(source, sql))
})

test('prepared packs and shared statement entries relocate to an equivalent checkout', async (t) => {
  const { root, config, source, sql, artifact, directory } = await fixture(t)
  const copy = await realpath(await mkdtemp(join(tmpdir(), 'sql-copy-')))
  t.after(() => rm(copy, { recursive: true, force: true }))
  await writeFile(
    config,
    `export default {schema:'schema.sql',cache:{deterministic:true,directory:${JSON.stringify(directory)}}}`
  )
  await cp(root, copy, { recursive: true })
  const first = await openQueryProject(config)
  const original = await first.prepare().finally(() => first.close())
  const receipt = await original.write(artifact)
  assert.ok(!(await readFile(artifact)).includes(root))
  const next = join(copy, 'postgres-typed-sql.config.mjs')
  const loaded = await openPreparedProject(next, receipt)
  const target = join(copy, 'lookup.typed.sql')
  assert.equal(loaded.compile(target, sql), original.compile(source, sql))
  assert.throws(() => loaded.compile(source, sql), /does not match/u)
  const second = await openQueryProject(next)
  t.after(() => second.close())
  await second.analyzeProject()
  assert.deepEqual(second.lastReuse, { hits: 2, misses: 0, databaseOpened: false })
  await writeFile(target, sql + ' ')
  await assert.rejects(openPreparedProject(next, receipt), /does not match/u)
})

test('direct imports populate the disk cache without a preparation pass', async (t) => {
  const { config, source, sql } = await fixture(t)
  const first = await openQueryProject(config)
  const expected = await first.compile(source, sql).finally(() => first.close())
  const second = await openQueryProject(config)
  t.after(() => second.close())
  assert.equal(await second.compile(source, sql), expected)
  assert.deepEqual(second.lastReuse, { hits: 1, misses: 0, databaseOpened: false })
  await second.declarations(source, 'select 2 as edited')
  assert.deepEqual(second.lastReuse, { hits: 0, misses: 1, databaseOpened: true })
  assert.equal(await second.compile(source, sql), expected)
})

test('cached generation restores missing modules and catalog, keeps provenance and removes stale outputs', async (t) => {
  const { root, other } = await fixture(t)
  const settings = { rootDir: root, schema: 'schema.sql' }
  const original = await generateTypedSql(settings, { analysis: true })
  const catalog = join(root, 'postgres-typed-sql.types.ts')
  const expected = await readFile(catalog, 'utf8')
  const cached = { ...settings, cache: { deterministic: true as const } }
  const cold = await generateTypedSql(cached, { analysis: true })
  assert.deepEqual(cold.analysis, original.analysis)
  assert.equal(cold.reuse?.misses, 2)
  await rm(catalog)
  await rm(join(root, 'lookup.typed-sql.ts'))
  const hit = await generateTypedSql(cached, { analysis: true })
  assert.deepEqual(hit.reuse, { hits: 2, misses: 0, databaseOpened: false })
  assert.deepEqual(hit.analysis, original.analysis)
  assert.equal(await readFile(catalog, 'utf8'), expected)
  await rm(other)
  assert.equal((await generateTypedSql(cached)).removedFiles, 1)
})

test('schema prefixes and independent lookups survive a change to a different table', async (t) => {
  const { config, other, root, directory } = await fixture(t)
  const extra = join(root, 'extra.sql')
  await writeFile(extra, 'create table example (v text)')
  await writeFile(other, 'select v from example')
  await writeFile(
    config,
    "export default {schema:['schema.sql','extra.sql'],cache:{deterministic:true,schema:true,directory:'cache'}}"
  )
  async function analyze() {
    const p = await openQueryProject(config)
    try {
      return { snapshot: await p.analyzeProject(), reuse: p.lastReuse }
    } finally {
      await p.close()
    }
  }
  const a = await analyze()
  const images = async () =>
    Promise.all(
      (await readdir(directory))
        .filter((n) => n.endsWith('.schema'))
        .map(async (n) => (await stat(join(directory, n))).ino)
    )
  const before = await images()
  assert.equal(before.length, 2)
  await writeFile(extra, 'create table example (v int)')
  const b = await analyze()
  assert.deepEqual(b.reuse, { hits: 1, misses: 1, databaseOpened: true })
  assert.equal((await images()).filter((n) => before.includes(n)).length, 1)
  assert.notEqual(a.snapshot.statements[0]?.moduleText, b.snapshot.statements[0]?.moduleText)
  await writeFile(extra, 'create table example (v int); create view other as select 1 as a')
  assert.equal((await analyze()).reuse?.misses, 2)
  await writeFile(extra, 'create table invalid (bad text, bad text)')
  await rm(other)
  await assert.rejects(analyze(), /specified more than once/u)
})

test('a nested projection edit invalidates transitive readers and preserves unrelated results', async (t) => {
  const { config, root, other, source, schema } = await fixture(t)
  await writeFile(
    schema,
    `
  create function public.inner_data() returns jsonb language sql as $$select '{}'::jsonb$$;
  create function public.outer_data() returns jsonb language sql as $$select '{}'::jsonb$$;
 `
  )
  await writeFile(
    config,
    `export default {schema:'schema.sql',cache:{deterministic:true},jsonbFunctionContracts:[
  {schema:'public',name:'inner_data',argumentTypes:[],returns:{projection:'another.typed.sql'}},
  {schema:'public',name:'outer_data',argumentTypes:[],returns:{projection:'middle.typed.sql'}}
 ]}`
  )
  await writeFile(join(root, 'middle.typed.sql'), 'select public.inner_data() as nested')
  await writeFile(join(root, 'unrelated.typed.sql'), 'select 10 as independent')
  const content = 'select public.outer_data() as result'
  await writeFile(source, content)
  const run = async () => {
    const p = await openQueryProject(config)
    try {
      const prepared = await p.prepare()
      return { types: prepared.declarations(source, content), reuse: p.lastReuse }
    } finally {
      await p.close()
    }
  }
  const a = await run()
  await writeFile(other, 'select 42 as renamed')
  const b = await run()
  assert.equal(b.reuse?.hits, 1)
  assert.equal(b.reuse?.misses, 3)
  assert.notEqual(a.types, b.types)
  assert.match(b.types, /renamed/u)
  // A schema comment changes the full project identity, forcing statement
  // lookups. Both direct and transitive readers must match their own inputs.
  const ddl = await readFile(schema, 'utf8')
  await writeFile(other, 'select 42 as value')
  await writeFile(schema, '-- revision A\n' + ddl)
  const restored = await run()
  assert.deepEqual(restored.reuse, { hits: 4, misses: 0, databaseOpened: true })
  assert.equal(restored.types, a.types)
  await writeFile(other, 'select 42 as renamed')
  await writeFile(schema, '-- revision B\n' + ddl)
  const returned = await run()
  assert.equal(returned.reuse?.misses, 0)
  assert.equal(returned.types, b.types)
})

test('a native batch keeps parameter scopes separate and attributes a rejected source to its own file', async (t) => {
  const { config, source, other } = await fixture(t)
  const first = await openQueryProject(config)
  t.after(() => first.close())
  await writeFile(source, 'select :id::text as value')
  await writeFile(other, 'select :id::int as value')
  const a = await first.analyzeProject()
  assert.notEqual(a.statements[0]?.descriptor.parameters[0]?.pgType, a.statements[1]?.descriptor.parameters[0]?.pgType)
  await writeFile(source, 'select missing_column from widget')
  await writeFile(other, 'select :other::boolean as b')
  await assert.rejects(first.analyzeProject(), /lookup\.typed\.sql[\s\S]*missing_column/u)
  await writeFile(source, 'select 1 as fixed')
  assert.equal((await first.analyzeProject()).statements.length, 2)
})

test('prepared deltas preserve prior versions and prune only recognized expired cache files', async (t) => {
  const f = await fixture(t)
  const { pruneCache } = await import('../src/artifact-io.js')
  const prepare = async () => {
    const project = await openQueryProject(f.config)
    try {
      return { pack: await project.prepare(), reuse: project.lastReuse }
    } finally {
      await project.close()
    }
  }
  const original = await prepare()
  const old = original.pack.compile(f.source, f.sql)
  await writeFile(f.source, f.sql + ' ')
  const edited = await prepare()
  assert.deepEqual(edited.reuse, { hits: 1, misses: 1, databaseOpened: true })
  assert.throws(() => edited.pack.compile(f.source, f.sql), /does not match/u)
  await writeFile(f.source, f.sql)
  await rm(f.other)
  const back = await prepare()
  assert.deepEqual(back.reuse, { hits: 1, misses: 0, databaseOpened: false })
  assert.equal(back.pack.compile(f.source, f.sql), old)
  assert.deepEqual(back.pack.sources, [f.source])
  const unrelated = join(f.directory, 'd'.repeat(64) + '.queries')
  await writeFile(unrelated, 'mine')
  const ancient = new Date(0)
  const entries = await readdir(f.directory, { withFileTypes: true, recursive: true })
  const query = entries.find((e) => e.isFile() && e.name.endsWith('.queries') && e.parentPath !== f.directory)
  assert.ok(query)
  await utimes(join(query.parentPath, query.name), ancient, ancient)
  await utimes(unrelated, ancient, ancient)
  assert.equal((await pruneCache(f.directory, 10)).files, 1)
  assert.equal(await readFile(unrelated, 'utf8'), 'mine')
  await assert.rejects(pruneCache(f.directory, 0))
})

test('inline compilation is independent of config modules and binds generation to the verified schema bytes', async (t) => {
  const f = await fixture(t)
  await writeFile(f.config, "throw new Error('must not evaluate this project module')")
  const sql = await readFile(f.schema)
  const sha256 = createHash('sha256').update(sql).digest('hex')
  const config = {
    rootDir: f.root,
    schema: f.schema,
    naming: { parameterProperties: 'preserve' },
    cache: { deterministic: true },
  } as const
  const output = join(f.root, 'postgres-typed-sql.types.ts')
  const options = {
    expectedSchema: [{ path: f.schema, sha256 }],
    expectedGeneration: { rootDir: f.root, typesOutput: output },
    outputs: { analysis: true, generate: true, provenance: true },
  } as const
  await assert.rejects(compileProject({ ...config, typesOutput: f.source }, options), /generation destinations/u)
  assert.equal(await readFile(f.source, 'utf8'), f.sql)
  await assert.rejects(
    compileProject(config, { ...options, expectedSchema: [{ path: f.schema, sha256: '0'.repeat(64) }] }),
    /schema inputs/u
  )
  await assert.rejects(stat(output), { code: 'ENOENT' })
  const result = await compileProject(config, options)
  assert.equal(result.provenance?.profile.naming?.parameterProperties, 'preserve')
  assert.equal(result.analysis?.statements.length, 2)
  assert.ok((await stat(output)).size > 0)
})
