// Optional verification of both native paths through the installed public API.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [archive] = process.argv.slice(2)
assert(archive?.endsWith('.tgz'), 'Pass a built package tarball.')
const root = await realpath(await mkdtemp(join(tmpdir(), 'pts-native-consumer-')))
const run = (tool, ...args) =>
  execFileSync(tool, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()
try {
  await writeFile(join(root, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  run('npm', 'install', '--ignore-scripts', '--no-audit', '--no-fund', resolve(archive), 'pg@8.23.1')
  const require = createRequire(join(root, 'package.json'))
  const project = require.resolve('postgres-typed-sql/project')
  const { openQueryProject, openPreparedProject } = await import(pathToFileURL(project).href)
  const build = join(root, 'node_modules/postgres-typed-sql/native/build.mjs')
  const output = join(root, 'built')
  const reader = run(process.execPath, build, 'reader', output)
  const library = run(process.execPath, build, 'postgres', output).split('\n').at(-1)
  const pgConfig = process.env.PG_CONFIG ?? run('which', 'pg_config')
  const config = join(root, 'config.mjs')
  const source = join(root, 'widget.typed.sql')
  const sql = 'select id from widget where id=:id'
  await writeFile(join(root, 'schema.sql'), 'create table widget(id int primary key)')
  await writeFile(source, sql)
  await writeFile(join(root, 'second.typed.sql'), 'select :id::text as value')
  const compile = async (native) => {
    const settings = { native, schema: 'schema.sql', cache: { deterministic: true } }
    await writeFile(
      config,
      `import {defineConfig} from 'postgres-typed-sql'
export default defineConfig(${JSON.stringify(settings)})`
    )
    const project = await openQueryProject(config)
    const prepared = await project.prepare().finally(() => project.close())
    assert.equal(prepared.sources.length, 2)
    return prepared
  }
  const js = await compile()
  const native = await compile({ library, pgConfig })
  assert.equal(js.compile(source, sql), native.compile(source, sql))
  const receipt = await native.write(join(root, 'queries.pts'))
  process.env.POSTGRES_TYPED_SQL_READER = reader
  const { openImmutableProject } = await import(pathToFileURL(require.resolve('postgres-typed-sql/reader')).href)
  const immutable = await openImmutableProject(root, { ...receipt, configIdentity: native.configIdentity })
  assert.equal(immutable.compile(source, sql), native.compile(source, sql))
  const binding = require(reader)
  assert.deepEqual(binding.inventory([root], ['node_modules', 'built']).sort(), [
    join(root, 'second.typed.sql'),
    source,
  ])
  const hash = createHash('sha256').update(sql).digest('hex')
  assert.deepEqual(await binding.hashSources(Array(257).fill(source)), Array(257).fill(hash))
  const loaded = await openPreparedProject(config, receipt)
  assert.equal(loaded.compile(source, sql), js.compile(source, sql))
  assert.equal(loaded.declarations(source, sql), js.declarations(source, sql))
  assert.throws(() => loaded.compile(source, sql + ' '), /does not match/u)
  process.stdout.write('Installed native reader and PostgreSQL backend verified.\n')
} finally {
  await rm(root, { recursive: true, force: true })
}
