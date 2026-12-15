import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { SqlBuildProject } from '../src/build-project.js'
import { postgresTypedSql } from '../src/vite.js'

const execFileAsync = promisify(execFile)
const imports = { runtime: 'postgres-typed-sql/adapters/node-postgres', scalars: 'postgres-typed-sql/scalars' }

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'typed-sql-build-')))
  const config = join(root, 'config.mjs')
  const schema = join(root, 'schema.sql')
  const helper = join(root, 'helper.mjs')
  const dependency = join(root, 'style.json')
  await writeFile(schema, 'create table widget (id integer primary key, display_name text);')
  await writeFile(helper, "export default {resultColumns: 'camelCase'}")
  await writeFile(dependency, JSON.stringify({ resultColumns: 'preserve' }))
  await writeFile(
    config,
    `import naming from './helper.mjs'; export default {schema:'schema.sql',  imports:${JSON.stringify(imports)}, naming}`
  )
  return { root, config, schema, helper, dependency, source: join(root, 'query.typed.sql') }
}

test('build project refreshes saved inputs, handles parallel requests and recovers after SQL errors', async () => {
  const f = await fixture()
  const project = new SqlBuildProject({ config: f.config, configDependencies: ['style.json'] })
  const sql = 'select id, display_name from widget where id = :id'
  try {
    const [first, second] = await Promise.all([project.compile(f.source, sql), project.compile(f.source, sql)])
    assert.equal(first, second)
    assert.match(first, /readonly displayName: string \| null/u)
    assert.ok(project.watchedFiles.includes(f.helper))
    await writeFile(f.helper, "export default {resultColumns: 'preserve'}")
    assert.match(await project.compile(f.source, sql), /readonly display_name: string \| null/u)
    await writeFile(f.schema, 'create table widget (id integer, display_name text);')
    assert.match(await project.compile(f.source, sql), /resultKind: 'many'/u)
    await assert.rejects(project.compile(f.source, 'select from'))
    assert.match(await project.compile(f.source, sql), /resultKind: 'many'/u)
    await writeFile(f.config, 'invalid javascript !')
    await assert.rejects(project.compile(f.source, sql))
    assert.ok(project.watchedFiles.includes(f.config))
    await writeFile(
      f.config,
      `import {readFileSync} from 'node:fs'; const naming = JSON.parse(readFileSync(new URL('./style.json', import.meta.url))); export default {schema:'schema.sql',imports:${JSON.stringify(imports)},naming}`
    )
    assert.match(await project.compile(f.source, sql), /readonly display_name: string \| null/u)
    await writeFile(f.dependency, JSON.stringify({ resultColumns: 'camelCase' }))
    assert.match(await project.compile(f.source, sql), /readonly displayName: string \| null/u)
  } finally {
    await project.close()
    await rm(f.root, { recursive: true, force: true })
  }
})

test('build project reloads a large schema after a same-size edit with unchanged timestamps', async () => {
  const f = await fixture()
  const project = new SqlBuildProject({ config: f.config })
  const timestamp = new Date('2025-01-01T00:00:00Z')
  const writeSchema = async (type: string) => {
    await writeFile(f.schema, ' '.repeat(256 * 1024) + `create table widget (id ${type} not null);`)
    await utimes(f.schema, timestamp, timestamp)
  }
  const compile = () => project.compile(f.source, 'select id from widget')
  try {
    await writeSchema('int4')
    const first = await compile()
    assert.match(first, /readonly id: number/u)
    assert.equal(await compile(), first)
    await writeSchema('text')
    const second = await compile()
    assert.match(second, /readonly id: string/u)
    assert.equal(await compile(), second)
    await rm(f.schema)
    await mkdir(f.schema)
    const error = await readFile(f.schema).catch((error: unknown) => error)
    assert.ok(error instanceof Error)
    await assert.rejects(compile(), error)
  } finally {
    await project.close()
    await rm(f.root, { recursive: true, force: true })
  }
})

test('loader registers dependencies and lets its host process exit after use', async () => {
  const f = await fixture()
  const loader = new URL('../src/turbopack-loader.cjs', import.meta.url)
  const script = `
    const loader = require(${JSON.stringify(loader.pathname)});
    const watched = [];
    loader.call({resourcePath: ${JSON.stringify(f.source)}, getOptions: () => ({config: ${JSON.stringify(f.config)}}),
      addDependency: file => watched.push(file), async: () => (error, code) => {
        if (error) throw error;
        if (!code.includes('displayName') || !watched.includes(${JSON.stringify(f.helper)})) process.exitCode = 1;
      }}, 'select display_name from widget');
  `
  try {
    await execFileAsync(process.execPath, ['-e', script], { timeout: 30000 })
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('Vite refreshes when a large optional helper appears or disappears', async () => {
  const f = await fixture()
  const optional = join(f.root, 'optional.mjs')
  await writeFile(
    f.config,
    `let naming = {resultColumns: 'camelCase'};
    try { naming = (await import('./optional.mjs')).default } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    }
    export default {schema:'schema.sql',imports:${JSON.stringify(imports)},naming}`
  )
  const plugin = postgresTypedSql({ config: f.config })
  const watched = new Set<string>()
  const context = { addWatchFile: (file: string) => watched.add(file) }
  const compile = () => plugin.transform.call(context, 'select display_name from widget', f.source)
  try {
    assert.match((await compile())?.code ?? '', /propertyName: "displayName"/u)
    assert.ok(watched.has(optional))
    await writeFile(optional, ' '.repeat(256 * 1024) + "export default {resultColumns: 'preserve'}")
    assert.match((await compile())?.code ?? '', /propertyName: "display_name"/u)
    await rm(optional)
    assert.match((await compile())?.code ?? '', /propertyName: "displayName"/u)
  } finally {
    await plugin.closeBundle()
    await rm(f.root, { recursive: true, force: true })
  }
})

test('prepared bundlers share immutable runtime modules and reject changed content', async (t) => {
  const f = await fixture()
  t.after(() => rm(f.root, { recursive: true, force: true }))
  const { openQueryProject } = await import('../src/project.js')
  const { postgresTypedSql: esbuildPlugin } = await import('../src/esbuild.js')
  const { build } = await import('esbuild')
  const sql = 'select display_name from widget'
  await writeFile(
    f.config,
    (await readFile(f.config, 'utf8')).replace('export default {', 'export default {cache:{deterministic:true},')
  )
  await writeFile(f.source, sql)
  const project = await openQueryProject(f.config)
  const prepared = await project.prepare().finally(() => project.close())
  const receipt = await prepared.write(join(f.root, 'modules.pts'))
  const options = { config: f.config, prepared: { ...receipt, file: 'modules.pts' } }
  const loader = new SqlBuildProject(options)
  t.after(() => loader.close())
  assert.equal(await loader.compile(f.source, sql), prepared.compile(f.source, sql))
  assert.ok(loader.watchedFiles.includes(receipt.file))
  await assert.rejects(loader.compile(f.source, sql + ' '), /does not match/u)
  const vite = postgresTypedSql(options)
  t.after(() => vite.closeBundle())
  const watched: string[] = []
  const transformed = await vite.transform.call({ addWatchFile: (file) => watched.push(file) }, sql, f.source)
  assert.match(transformed?.code ?? '', /displayName/u)
  assert.ok(watched.includes(receipt.file))
  const bundle = async (input: Parameters<typeof esbuildPlugin>[0] = options) =>
    build({
      entryPoints: [f.source],
      bundle: true,
      write: false,
      format: 'esm',
      packages: 'external',
      logLevel: 'silent',
      plugins: [esbuildPlugin(input)],
    })
  assert.match((await bundle()).outputFiles[0]?.text ?? '', /displayName/u)
  await writeFile(f.source, sql + ' ')
  await assert.rejects(bundle(), /does not match/u)
  await rm(f.config)
  await rm(f.schema)
  const immutable = {
    rootDir: f.root,
    file: 'modules.pts',
    sha256: receipt.sha256,
    configIdentity: prepared.configIdentity,
  }
  await assert.rejects(bundle({ immutable }), /does not match/u)
  await writeFile(f.source, sql)
  assert.match((await bundle({ immutable })).outputFiles[0]?.text ?? '', /displayName/u)
  const standalone = postgresTypedSql({ immutable })
  t.after(() => standalone.closeBundle())
  const files: string[] = []
  const output = await standalone.transform.call({ addWatchFile: (file) => files.push(file) }, sql, f.source)
  assert.deepEqual(files, [receipt.file])
  assert.equal(output?.code, transformed?.code)
  const loaderFile = new URL('../src/turbopack-loader.cjs', import.meta.url)
  const script = `
    const loader=require(${JSON.stringify(loaderFile.pathname)})
    loader.call({resourcePath:${JSON.stringify(f.source)},getOptions:()=>(${JSON.stringify({ immutable })}),
      addDependency(file){if(file!==${JSON.stringify(receipt.file)})throw Error(file)},
      async:()=> (e,value)=>{if(e)throw e;process.stdout.write(value)}},${JSON.stringify(sql)})
  `
  assert.match((await execFileAsync(process.execPath, ['-e', script])).stdout, /displayName/u)
})
