import { openArchive, type Release } from '../src/archive.js'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { TestContext } from 'node:test'
import type { Artifact } from '../src/artifact.js'
import type { Source } from '../src/history.js'
import { MigrationError, hash } from '../src/io.js'

export function failure(code: string) {
  return (error: unknown) => {
    assert.ok(error instanceof MigrationError, String(error))
    assert.equal(error.code, code, error.message)
    return true
  }
}

export async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp('/tmp/pts-case-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  function git(...args: string[]) {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    }).trim()
  }
  async function write(path: string, content: string) {
    const file = join(root, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content)
    return file
  }
  function commit(message: string) {
    git('add', '-A')
    git('commit', '-qm', message)
    return git('rev-parse', 'HEAD')
  }
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  await write('.gitignore', 'node_modules/\n')
  return { root, write, git, commit }
}

// These clusters are private and have no external callers.
export const isolated = async (): Promise<string[]> => []

// Preserve beta.4/5 evidence in compatibility tests. Only an earlier
// producer may carry the retired conventions. Never execute it as a plan.
export function priorRelease(source: Artifact, checks: Source[], exercises?: Source[]): Artifact {
  const data = JSON.parse(Buffer.from(source.bytes).toString())
  delete data.catalogChanges
  delete data.generatedFiles
  const bytes = Buffer.from(JSON.stringify({ ...data, producer: hash('prior runner'), checks, exercises }) + '\n')
  return { bytes, sha256: hash(bytes) }
}

export async function opened(raw: Artifact) {
  const value = await openArchive(raw.sha256, raw.bytes)
  assert.ok(value.kind === 'release')
  return value
}
export function startAt(value: Release, position: number) {
  const start = value.starts.find((s) => s.position === position)
  assert.ok(start)
  return start
}
