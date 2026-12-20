import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

function checkout(t) {
  const root = mkdtempSync(join(tmpdir(), 'sql-land-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'work')
  mkdirSync(cwd)
  const env = {
    HOME: root,
    PATH: root + ':' + process.env.PATH,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  }
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  const edit = (name, value) => writeFileSync(join(cwd, name), value + '\n')
  const commit = (name, message) => {
    edit(name, message)
    git('add', name)
    git('commit', '-qm', message)
    return git('rev-parse', 'HEAD')
  }
  git('init', '-q', '--bare', '-b', 'main', '../upstream')
  git('init', '-qb', 'main')
  git('config', 'user.name', 'Candidate')
  git('config', 'user.email', 'ci@example.invalid')
  git('remote', 'add', 'origin', '../upstream')
  const base = commit('shared', 'base')
  git('push', '-q', 'origin', 'main')
  git('switch', '-qc', 'change')
  const land = (check = 'true') => {
    writeFileSync(join(root, 'mise'), '#!/bin/sh\nset -eu\ntest "$*" = "run check"\n' + check + '\n', { mode: 0o755 })
    return spawnSync('sh', [join(import.meta.dirname, 'land.sh')], { cwd, env, encoding: 'utf8' })
  }
  const main = () => git('-C', '../upstream', 'rev-parse', 'main')
  return { base, git, edit, commit, land, main }
}

test('a competing fast-forward forces a new check of the combined candidate', (t) => {
  const { git, commit, land, main } = checkout(t)
  const first = commit('ours', 'proposed')
  git('switch', '-q', 'main')
  const competitor = commit('theirs', 'concurrent')
  git('switch', '-q', 'change')
  const result = land(`if ! git show-ref -q --verify refs/heads/checked; then
    git branch checked HEAD
    git push -q origin main
  else
    git branch rechecked HEAD
  fi`)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(git('rev-parse', 'checked'), first)
  assert.equal(git('rev-parse', 'rechecked'), main())
  assert.equal(git('rev-parse', 'HEAD^'), competitor)
  assert.equal(git('show', 'HEAD:ours'), 'proposed')
  assert.equal(git('show', 'HEAD:theirs'), 'concurrent')
  assert.equal(land('exit 1').status, 0)
})

test('a conflicting rebase restores the branch and stops before checks', (t) => {
  const { git, commit, land, main } = checkout(t)
  const first = commit('shared', 'proposed')
  git('switch', '-q', 'main')
  const other = commit('shared', 'upstream')
  git('push', '-q', 'origin', 'main')
  git('switch', '-q', 'change')
  const result = land('exit 42')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Resolve the overlap/u)
  assert.equal(main(), other)
  assert.equal(git('rev-parse', 'HEAD'), first)
  assert.equal(git('branch', '--show-current'), 'change')
  assert.equal(git('status', '--porcelain'), '')
})

test('failed checks, changed HEAD, skip directives and dirty work cannot land', (t) => {
  const { base, edit, commit, land, main } = checkout(t)
  commit('ours', 'proposed')
  assert.match(land('exit 42').stderr, /Check failed/u)
  assert.match(land('git commit -q --allow-empty -m changed').stderr, /HEAD changed/u)
  assert.match(land('touch extra').stderr, /Commit or save/u)
  edit('extra', 'unstaged')
  assert.match(land().stderr, /Commit or save/u)
  commit('extra', 'skip [ci skip]')
  commit('more', 'ordinary')
  assert.match(land().stderr, /skip directive/u)
  assert.equal(main(), base)
})
