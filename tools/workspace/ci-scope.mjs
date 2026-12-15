import { spawnSync } from 'node:child_process'

// A PR checkout is normally GitHub's merge candidate. Inherit only from its
// actual first parent. Pushes and incomplete comparisons always qualify fully.
function scope({ GITHUB_EVENT_NAME: event, GITHUB_SHA: head, PR_BASE_SHA: base }) {
  if (event !== 'pull_request' || ![head, base].every((sha) => /^[a-f0-9]{40}$/u.test(sha ?? ''))) return 'full'
  const git = (...args) => spawnSync('git', ['--no-replace-objects', ...args], { encoding: 'utf8' })
  const parents = git('show', '-s', '--format=%P', 'HEAD')
  const current = git('rev-parse', 'HEAD')
  if (
    current.status !== 0 ||
    current.stdout.trim() !== head ||
    parents.status !== 0 ||
    !parents.stdout.startsWith(base + ' ')
  )
    return 'full'
  const diff = git('diff', '--name-only', '-z', '--no-renames', base, head)
  if (diff.status !== 0 || !diff.stdout.endsWith('\0')) return 'full'
  const files = diff.stdout.slice(0, -1).split('\0')
  const affected = files.filter((path) => !/^(README\.md|docs\/.+\.md|packages\/migrate\/README\.md)$/u.test(path))
  if (!affected.length) return 'docs'
  if (affected.every((path) => path.startsWith('packages/migrate/'))) return 'migrate'
  return 'full'
}

process.stdout.write('scope=' + scope(process.env) + '\n')
