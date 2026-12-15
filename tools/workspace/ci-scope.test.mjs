import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('CI narrows only a pull request on its recorded base and checks every push fully', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'sql-ci-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  git('init', '-qb', 'main')
  git('config', 'user.name', 'Candidate')
  git('config', 'user.email', 'ci@example.invalid')
  await writeFile(join(cwd, 'build.ts'), 'original')
  git('add', 'build.ts')
  git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  const scope = (event = 'pull_request', parent = base) =>
    execFileSync(process.execPath, [join(import.meta.dirname, 'ci-scope.mjs')], {
      cwd,
      env: { ...env, GITHUB_EVENT_NAME: event, PR_BASE_SHA: parent, GITHUB_SHA: git('rev-parse', 'HEAD') },
      encoding: 'utf8',
    }).trim()
  const candidate = () => {
    git('add', '-A')
    const tree = git('write-tree')
    const incoming = git('commit-tree', tree, '-p', base, '-m', 'source')
    const merged = git('commit-tree', tree, '-p', base, '-p', incoming, '-m', 'candidate')
    git('update-ref', 'HEAD', merged)
  }
  assert.equal(scope(), 'scope=full')
  await writeFile(join(cwd, 'README.md'), 'docs')
  candidate()
  assert.equal(scope(), 'scope=docs')
  assert.equal(scope('push'), 'scope=full')
  assert.equal(scope('pull_request', '0'.repeat(40)), 'scope=full')
  await mkdir(join(cwd, 'packages/migrate'), { recursive: true })
  await writeFile(join(cwd, 'packages/migrate/command.ts'), 'export {}')
  candidate()
  assert.equal(scope(), 'scope=migrate')
  assert.equal(scope('push'), 'scope=full')
  // The rename destination alone would hide removal of a build input.
  git('mv', 'build.ts', 'packages/migrate/renamed.ts')
  candidate()
  assert.equal(scope(), 'scope=full')
})
