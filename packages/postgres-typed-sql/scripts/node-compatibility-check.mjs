import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import * as nodeModule from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'

const archive = resolve(process.argv[2] ?? '')
assert(archive.endsWith('.tgz'), 'Provide the verified package tarball')
const root = await realpath(await mkdtemp(join(tmpdir(), 'typed-sql-node-compat-')))
try {
  await writeFile(join(root, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', archive, 'esbuild@0.25.12'], {
    cwd: root,
    stdio: 'inherit',
  })
  const require = nodeModule.createRequire(join(root, 'package.json'))
  const { generateTypedSql } = await import(pathToFileURL(require.resolve('postgres-typed-sql')).href)
  const { openQueryProject } = await import(pathToFileURL(require.resolve('postgres-typed-sql/project')).href)
  const { createDatabase, createPostgresExecutor } = await import(
    pathToFileURL(require.resolve('postgres-typed-sql/runtime')).href
  )
  const { transform } = await import(pathToFileURL(require.resolve('esbuild')).href)
  await writeFile(join(root, 'schema.sql'), 'create table widget (id integer primary key);')
  const query = join(root, 'query.typed.sql')
  await writeFile(query, 'select 7 as value')
  const generated = await generateTypedSql({ rootDir: root, schema: 'schema.sql' })
  assert.deepEqual(generated.generatedFiles, [join(root, 'query.typed-sql.ts')])
  const checked = join(root, 'checked.typed.sql')
  await writeFile(checked, 'select 7 as value')
  const config = join(root, 'config.mjs')
  await writeFile(
    config,
    `export default {schema:'schema.sql',include:['.'],operations:['checked.typed.sql'],imports:{runtime:'postgres-typed-sql/adapters/node-postgres',scalars:'postgres-typed-sql/scalars'}}`
  )
  const project = await openQueryProject(config)
  try {
    const source = await project.compile(query, 'select 7 as value')
    const { code } = await transform(source, { loader: 'ts', format: 'esm' })
    const modulePath = join(root, 'query.mjs')
    await writeFile(modulePath, code)
    const { default: execute } = await import(pathToFileURL(modulePath).href)
    const executor = createPostgresExecutor(async () => ({
      rows: [['7']],
      rowCount: 1,
    }))
    assert.deepEqual(await execute(executor, {}), { value: 7 })
    const compiled = await project.compile(checked, 'select 7 as value')
    const operationPath = join(root, 'checked.mjs')
    await writeFile(operationPath, (await transform(compiled, { loader: 'ts', format: 'esm' })).code)
    const operation = await import(pathToFileURL(operationPath).href)
    assert.deepEqual(Object.keys(operation), ['checked'])
    const adapter = {
      async acquire() {
        return {
          async execute(request) {
            return { kind: 'executed', result: await executor.execute(request) }
          },
          release() {},
        }
      },
    }
    const expected = { kind: 'completed', value: { value: 7 } }
    assert.deepEqual(await createDatabase(adapter).execute(operation.checked), expected)
    const controller = new globalThis.AbortController()
    const db = createDatabase(
      { acquireFor: adapter.acquire },
      { deadlineAt: performance.now() + 5000, signal: controller.signal }
    )
    assert.deepEqual(await db.execute(operation.checked), expected)
    controller.abort()
    const cancelled = await db.execute(operation.checked)
    assert.equal(cancelled.kind, 'failed')
    assert.equal(cancelled.error.cause, controller.signal.reason)
    if (typeof nodeModule.registerHooks === 'function') {
      assert.deepEqual(await project.sources(), [checked, query])
      const snapshot = await project.analyzeProject()
      await project.verify(snapshot)
    } else {
      await assert.rejects(project.sources(), /Node.js 22\.15/u)
      await assert.rejects(project.analyzeProject(), /Node.js 22\.15/u)
      await assert.rejects(project.catalog(), /Node.js 22\.15/u)
    }
  } finally {
    await project.close()
  }
} finally {
  await rm(root, { recursive: true, force: true })
}
