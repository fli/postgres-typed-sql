import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'

import { supportedExtensions } from '../dist/supported-extensions.js'

const projectRoot = resolve(import.meta.dirname, '..')
const engineRoot = dirname(fileURLToPath(import.meta.resolve('@postgres-typed-sql/engine-build/package.json')))
const sourceRoot = resolve(process.env.PGLITE_SOURCE_DIR ?? resolve(engineRoot, 'source/pglite'))
const pgliteDist = resolve(sourceRoot, 'packages/pglite/dist')
const contribDir = resolve(pgliteDist, 'contrib')
const analyzerArchive = resolve(sourceRoot, 'postgres-pglite/dist/extensions/other/postgres_typed_sql_analyzer.tar.gz')
const vendorRoot = resolve(projectRoot, 'dist/vendor')

execFileSync('sh', [resolve(engineRoot, 'scripts/prepare-engine.sh'), '--verify-built'], {
  cwd: engineRoot,
  env: process.env,
  stdio: 'inherit',
})

for (const file of ['LICENSE', 'NOTICE', 'SECURITY.md']) {
  await cp(resolve(projectRoot, '../..', file), resolve(projectRoot, file))
}
await rm(vendorRoot, { force: true, recursive: true })
await mkdir(resolve(vendorRoot, 'licenses'), { recursive: true })
const stagedPglite = resolve(vendorRoot, 'pglite')
await cp(pgliteDist, stagedPglite, {
  recursive: true,
  filter: (path) => {
    if (dirname(path) === contribDir && path.endsWith('.js')) return false
    if (dirname(path) === pgliteDist && path.endsWith('.tar.gz')) return false
    return !/\.(?:cjs|d\.c?ts|c?js\.map)$/u.test(path)
  },
})
for (const name of supportedExtensions) {
  if (name === 'plpgsql') continue
  const entry = `contrib/${name.replaceAll('-', '_')}.js`
  for (const file of [entry, `${name}.tar.gz`]) {
    await cp(resolve(pgliteDist, file), resolve(stagedPglite, file))
  }
}
for (const file of await readdir(stagedPglite, { recursive: true })) {
  if (!file.endsWith('.js')) continue
  const path = resolve(stagedPglite, file)
  const source = await readFile(path, 'utf8')
  const runtime = source.replace(
    /\n\/\/# sourceMappingURL=\S+\.js\.map\s*$/u,
    '\n// postgres-typed-sql removed the source map reference.\n'
  )
  if (runtime !== source) await writeFile(path, runtime)
}
await cp(analyzerArchive, resolve(vendorRoot, 'postgres_typed_sql_analyzer.tar.gz'))
await cp(resolve(sourceRoot, 'LICENSE'), resolve(vendorRoot, 'licenses/PGLITE-LICENSE'))
await cp(resolve(sourceRoot, 'postgres-pglite/COPYRIGHT'), resolve(vendorRoot, 'licenses/POSTGRESQL-COPYRIGHT'))

// Package a pristine cluster from the same engine. A live dump includes postmaster.pid.
process.env.TZ = 'UTC'
const { PGlite } = await import('../dist/vendor/pglite/index.js')
const template = await PGlite.create()
await template.close()

const gzipAsync = promisify(gzip)
const compression = Promise.allSettled(
  ['pglite.data', 'pglite.wasm'].map(async (file) => {
    const path = resolve(stagedPglite, file)
    const bytes = await gzipAsync(await readFile(path), { level: 6, chunkSize: 256 * 1024 })
    return { path, bytes }
  })
)

const archive = await template.fs.dumpTar('pgdata', 'gzip')
await writeFile(resolve(vendorRoot, 'pgdata.tar.gz'), new Uint8Array(await archive.arrayBuffer()))

for (const result of await compression) {
  if (result.status === 'rejected') throw result.reason
  const { path, bytes } = result.value
  await writeFile(`${path}.gz`, bytes)
  await rm(path)
}

// Ship matching PGXS sources for users who explicitly select native PostgreSQL.
const nativeSource = resolve(engineRoot, 'engine/postgres_typed_sql_analyzer')
const pgxs = resolve(projectRoot, 'dist/native/postgres')
await mkdir(pgxs, { recursive: true })
for (const file of await readdir(nativeSource)) {
  if (file === 'Makefile' || /\.[ch]$/u.test(file)) await cp(resolve(nativeSource, file), resolve(pgxs, file))
}
