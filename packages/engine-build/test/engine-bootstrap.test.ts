import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import test from 'node:test'

const projectRoot = resolve(import.meta.dirname, '../..')
const enginePatches = ['patches/postgres-pglite-analyzer.patch', 'patches/pglite-result-decoding.patch']
const nativeSourceDirectory = resolve(projectRoot, 'engine/postgres_typed_sql_analyzer')

async function nativeSources(): Promise<string[]> {
  return (await readdir(nativeSourceDirectory))
    .filter((name) => name === 'Makefile' || name.endsWith('.c') || name.endsWith('.h'))
    .sort()
}

async function copyIdentityFixture(): Promise<string> {
  const sources = await nativeSources()
  const root = await mkdtemp(resolve(tmpdir(), 'postgres-typed-sql-engine-identity-'))
  await mkdir(resolve(root, 'scripts'), { recursive: true })
  await mkdir(resolve(root, 'patches'), { recursive: true })
  await mkdir(resolve(root, 'engine/postgres_typed_sql_analyzer'), { recursive: true })
  await cp(resolve(projectRoot, 'scripts/prepare-engine.sh'), resolve(root, 'scripts/prepare-engine.sh'))
  for (const patch of enginePatches) {
    await cp(resolve(projectRoot, patch), resolve(root, patch))
  }
  await Promise.all(
    sources.map((nativeSource) =>
      cp(
        resolve(projectRoot, 'engine/postgres_typed_sql_analyzer', nativeSource),
        resolve(root, 'engine/postgres_typed_sql_analyzer', nativeSource)
      )
    )
  )
  return root
}

function identity(root: string): string {
  return execFileSync('sh', [resolve(root, 'scripts/prepare-engine.sh'), '--print-identity'], {
    cwd: root,
    encoding: 'utf8',
  })
}

test('engine cache identity declares every native input', async (context) => {
  const root = await copyIdentityFixture()
  const sources = await nativeSources()
  context.after(() => rm(root, { force: true, recursive: true }))
  const output = identity(root)

  assert.match(output, /^key=[0-9a-f]+$/m)
  assert.match(output, /^cache-format=4$/m)
  assert.match(output, /^pglite-revision=25d0a55e1f1e4c59f26d9e125150dda88a33fd00$/m)
  assert.match(output, /^postgres-pglite-revision=7b4ee5086055dc5e54ae1e13e487888249438e68$/m)
  assert.match(output, /^pglite-result-decoding-patch=[0-9a-f]+$/m)
  assert.match(output, /^postgres-pglite-patch=[0-9a-f]+$/m)
  assert.deepEqual(
    [...output.matchAll(/^native-source:([^=]+)=/gm)].map((match) => match[1]),
    sources.map((nativeSource) => `engine/postgres_typed_sql_analyzer/${nativeSource}`)
  )
  for (const nativeSource of sources) {
    assert.match(
      output,
      new RegExp(
        `^native-source:engine/postgres_typed_sql_analyzer/${nativeSource.replace('.', '\\.')}=[0-9a-f]+$`,
        'm'
      )
    )
  }
  assert.match(output, /^platform=.+$/m)
  assert.match(output, /^architecture=.+$/m)
  assert.match(output, /^node-abi=.+$/m)
  assert.match(output, /^pnpm-version=.+$/m)
})

test('engine cache identity invalidates when each native input or patch changes', async (context) => {
  const sources = await nativeSources()
  const roots: string[] = []
  context.after(() => Promise.all(roots.map((root) => rm(root, { force: true, recursive: true }))))

  for (const input of [
    ...sources.map((nativeSource) => `engine/postgres_typed_sql_analyzer/${nativeSource}`),
    ...enginePatches,
  ]) {
    const root = await copyIdentityFixture()
    roots.push(root)
    const before = identity(root).match(/^key=(.+)$/m)?.[1]
    const inputPath = resolve(root, input)
    await writeFile(inputPath, `${await readFile(inputPath, 'utf8')}\n/* identity test */\n`)
    const after = identity(root).match(/^key=(.+)$/m)?.[1]

    assert.notEqual(after, before, `${input} did not invalidate the engine cache identity`)
  }
})

test('staging validation rejects output built for another analyzer identity', async (context) => {
  const root = await copyIdentityFixture()
  context.after(() => rm(root, { force: true, recursive: true }))
  const source = resolve(root, 'source/pglite')
  await mkdir(resolve(source, 'packages/pglite/dist'), { recursive: true })
  await mkdir(resolve(source, 'postgres-pglite/dist/extensions/other'), { recursive: true })
  await writeFile(resolve(source, 'postgres-pglite/dist/extensions/other/postgres_typed_sql_analyzer.tar.gz'), '')
  await writeFile(resolve(source, '.postgres-typed-sql-build-identity'), 'stale\n')

  assert.throws(() => {
    try {
      execFileSync('sh', [resolve(root, 'scripts/prepare-engine.sh'), '--verify-built'], {
        cwd: root,
        env: { ...process.env, PGLITE_SOURCE_DIR: source },
        stdio: 'pipe',
      })
    } catch (error) {
      assert.match(String((error as { stderr?: Buffer }).stderr), /native engine build is stale/)
      throw error
    }
  })
})

test('engine preparation refuses to overwrite an invalid external source directory', async (context) => {
  const root = await copyIdentityFixture()
  const externalSource = resolve(root, 'external-pglite')
  const sentinel = resolve(externalSource, 'keep-me.txt')
  context.after(() => rm(root, { force: true, recursive: true }))
  await mkdir(externalSource)
  await writeFile(sentinel, 'user-owned\n')

  assert.throws(() => {
    try {
      execFileSync('sh', [resolve(root, 'scripts/prepare-engine.sh')], {
        cwd: root,
        env: { ...process.env, PGLITE_SOURCE_DIR: externalSource },
        stdio: 'pipe',
      })
    } catch (error) {
      assert.match(
        String((error as { stderr?: Buffer }).stderr),
        /Refusing to initialize the non-Git PGLITE_SOURCE_DIR/
      )
      throw error
    }
  })
  assert.equal(await readFile(sentinel, 'utf8'), 'user-owned\n')
})

async function createSourceTree(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' })
  git('init', '--quiet')
  await writeFile(resolve(directory, 'input'), 'original\n')
  await writeFile(resolve(directory, 'other'), 'unchanged\n')
  git('add', 'input', 'other')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--no-gpg-sign', '-qm', 'fixture')
  return git('rev-parse', 'HEAD').trim()
}

function sourcePatch(value: string): string {
  return `--- a/input\n+++ b/input\n@@ -1 +1 @@\n-original\n+${value}\n`
}

async function patchSwitchFixture(context: test.TestContext) {
  const root = await copyIdentityFixture()
  context.after(() => rm(root, { force: true, recursive: true }))
  const source = resolve(root, 'source/pglite')
  const script = resolve(root, 'scripts/prepare-engine.sh')
  const cache = resolve(root, 'cache')
  const patch = resolve(root, 'patches/pglite-result-decoding.patch')
  const revision = await createSourceTree(source)
  const postgresRevision = await createSourceTree(resolve(source, 'postgres-pglite'))
  await writeFile(
    script,
    (await readFile(script, 'utf8'))
      .replace(/^pglite_revision=.*$/m, `pglite_revision=${revision}`)
      .replace(/^postgres_revision=.*$/m, `postgres_revision=${postgresRevision}`)
  )
  await writeFile(resolve(root, 'patches/postgres-pglite-analyzer.patch'), sourcePatch('postgres'))
  await writeFile(patch, sourcePatch('first'))
  const prepare = (external = '') =>
    execFileSync('sh', [script], {
      cwd: root,
      env: {
        ...process.env,
        GIT_ALLOW_PROTOCOL: 'file',
        POSTGRES_TYPED_SQL_ENGINE_CACHE_DIR: cache,
        PGLITE_SOURCE_DIR: external,
      },
      stdio: 'pipe',
    })
  prepare()
  assert.equal(await readFile(resolve(source, 'input'), 'utf8'), 'first\n')

  await writeFile(patch, sourcePatch('second'))
  const expected = identity(root)
  const key = expected.match(/^key=(.+)$/m)?.[1]
  assert.ok(key)
  const prepared = resolve(cache, 'entries', key, 'prepared')
  await cp(source, resolve(prepared, 'source'), { recursive: true })
  await writeFile(resolve(prepared, 'source/input'), 'second\n')
  await writeFile(resolve(prepared, 'identity'), expected)
  await writeFile(resolve(prepared, 'complete'), '')

  return { root, source, prepared, prepare, expected }
}

test('managed engine preparation switches decoding patches at the same revision', async (context) => {
  const { root, source, prepared, prepare, expected } = await patchSwitchFixture(context)
  prepare()
  assert.equal(await readFile(resolve(source, 'input'), 'utf8'), 'second\n')
  assert.equal(await readFile(resolve(root, 'source/.pglite-cache-identity'), 'utf8'), expected)
  prepare()
  await writeFile(resolve(source, 'other'), 'my edit\n')
  assert.throws(() => prepare(), /unexpected modifications/)
  assert.equal(await readFile(resolve(source, 'other'), 'utf8'), 'my edit\n')
  assert.equal(await readFile(resolve(prepared, 'source/other'), 'utf8'), 'unchanged\n')
})

test('switching decoding patches preserves local edits even if cache restoration fails', async (context) => {
  const { root, source, prepared, prepare } = await patchSwitchFixture(context)
  const external = resolve(root, 'external')
  await writeFile(resolve(source, 'other'), 'my edit\n')
  await cp(source, external, { recursive: true })
  assert.throws(() => prepare(external), /unexpected modifications/)
  assert.equal(await readFile(resolve(external, 'input'), 'utf8'), 'first\n')
  assert.equal(await readFile(resolve(external, 'other'), 'utf8'), 'my edit\n')

  await rename(resolve(prepared, 'source'), resolve(prepared, 'missing'))
  assert.throws(() => prepare())
  assert.equal(await readFile(resolve(source, 'input'), 'utf8'), 'first\n')
  assert.equal(await readFile(resolve(source, 'other'), 'utf8'), 'my edit\n')

  await rename(resolve(prepared, 'missing'), resolve(prepared, 'source'))
  prepare()
  assert.equal(await readFile(resolve(source, 'input'), 'utf8'), 'second\n')
  const backup = (await readdir(resolve(root, 'source'))).find((name) => name.startsWith('.pglite.previous.'))
  assert.ok(backup)
  assert.equal(await readFile(resolve(root, 'source', backup, 'pglite/other'), 'utf8'), 'my edit\n')
})

test('a completion marker cannot publish a stale or truncated cache entry into a worktree', async (context) => {
  const root = await copyIdentityFixture()
  context.after(() => rm(root, { recursive: true, force: true }))
  const expected = identity(root)
  const key = expected.match(/^key=(.+)$/m)?.[1]
  assert.ok(key)
  const cache = resolve(root, 'cache')
  const built = resolve(cache, 'entries', key, 'built')
  const source = resolve(built, 'source')
  await createSourceTree(source)
  await writeFile(resolve(built, 'identity'), expected + 'extra\n')
  await writeFile(resolve(built, 'complete'), '')
  await writeFile(resolve(source, '.postgres-typed-sql-build-identity'), key + '\n')
  const run = () =>
    execFileSync('sh', [resolve(root, 'scripts/prepare-engine.sh')], {
      cwd: root,
      stdio: 'pipe',
      env: {
        ...process.env,
        POSTGRES_TYPED_SQL_ENGINE_CACHE_DIR: cache,
        PGLITE_SOURCE_DIR: '',
        GIT_ALLOW_PROTOCOL: 'file',
      },
    })
  assert.throws(run, /stale shared engine entry/u)
  await writeFile(resolve(built, 'identity'), expected)
  assert.throws(run, /incomplete shared engine entry/u)
  await assert.rejects(readFile(resolve(root, 'source/pglite/input')), { code: 'ENOENT' })
  assert.equal(await readFile(resolve(source, 'input'), 'utf8'), 'original\n')
})
