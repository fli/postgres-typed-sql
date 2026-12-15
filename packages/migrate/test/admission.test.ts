import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { capture, prepare, verifyCandidate, type Candidate } from '../src/admission.js'
import { diff, show } from '../src/inspect.js'
import { hash } from '../src/io.js'
import { check, withPreview } from '../src/preview.js'
import { qualify, describeRelease } from '../src/release.js'
import { lookup, submitLocal } from '../src/submit.js'
import { failure, fixture } from './fixtures.js'

test('a moved parent preserves identical draft filenames and the host records a single landing per request', async (t) => {
  const { root, git, write, commit } = await fixture(t)
  await write(
    'db/migrations/000001_tags.sql',
    'CREATE TABLE tags(id integer, price integer); INSERT INTO tags VALUES(1,10); CREATE TABLE sizes(id integer);'
  )
  await withPreview(root, async () => {})
  const base = commit('base')
  const ref = 'refs/heads/integration'
  git('branch', 'integration', base)
  const file = 'db/migrations/000002_adjust.sql'
  await write(file, 'UPDATE sizes SET id=id*2;')
  const sourceA = commit('double')
  git('switch', '-q', '-c', 'plus', base)
  const sql = 'UPDATE tags SET price=price+5;'
  await write(file, sql)
  const sourceB = commit('increase')
  const request = await capture(root, { base, source: sourceB, id: 'stable' })
  const a = await capture(root, { base, source: sourceA })
  const host = (candidate: Candidate) => git('commit-tree', candidate.tree, '-p', candidate.parent, '-m', 'verified')
  const candidates: Candidate[] = []
  const result = await submitLocal(root, request, {
    ref,
    async admit(candidate) {
      candidates.push(candidate)
      const id = host(candidate)
      if (candidates.length === 1) await submitLocal(root, a, { ref, admit: async (c) => host(c) })
      return id
    },
  })
  assert.deepEqual(
    candidates.map((c) => c.assigned[0]?.file),
    ['000002_adjust.sql', '000003_adjust.sql']
  )
  assert.equal(git('show', result.commit + ':db/migrations/000003_adjust.sql'), sql)
  assert.equal(git('rev-list', '--count', base + '..' + ref), '2')
  const resumed = await submitLocal(root, request, { ref, admit: async () => assert.fail('retry made another commit') })
  assert.deepEqual(resumed, result)
  assert.equal((await lookup(root, ref, a))?.commit, result.parent)
  await assert.rejects(
    submitLocal(root, { ...a, id: request.id }, { ref, admit: async (c) => host(c) }),
    failure('REQUEST_CONFLICT')
  )
  const expected = await verifyCandidate(root, request, { head: result.parent }, result.commit)
  assert.equal(expected.tree, result.tree)
  assert.equal(git('rev-parse', 'HEAD'), sourceB)
  assert.equal(git('status', '--porcelain'), '')
  assert.equal(await readFile(join(root, file), 'utf8'), sql)
})

test('two additions combine, but SELECT star, competing routines and a query-only race fail at admission', async (t) => {
  const { root, git, write, commit } = await fixture(t)
  const first = 'db/migrations/000001_tags.sql'
  const initial =
    'CREATE TABLE tags(id integer,name text); CREATE FUNCTION answer() RETURNS integer LANGUAGE sql AS $$ SELECT 0 $$;'
  await write(first, initial)
  await withPreview(root, async () => {})
  const base = commit('initial')
  const file = 'db/migrations/000002_adjust.sql'
  await write(
    file,
    'ALTER TABLE tags ADD position integer; CREATE OR REPLACE FUNCTION answer() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$;'
  )
  const main = commit('main adds position')
  git('switch', '-q', '-c', 'addition', base)
  await write(file, 'ALTER TABLE tags ADD colour text;')
  await write('db/schema.sql', '-- stale generated output')
  const added = await capture(root, { base, source: commit('another column') })
  const prepared = await prepare(root, added, { head: main })
  assert.match(git('show', prepared.tree + ':db/schema.sql'), /"position" integer,\s+colour text/u)
  assert.deepEqual(await prepare(root, added, { head: main }), prepared)
  await assert.rejects(verifyCandidate(root, added, { head: main }, added.source), failure('WRONG_CANDIDATE'))
  await write(file, 'CREATE VIEW summary AS SELECT * FROM tags;')
  const view = await capture(root, { base, source: commit('view') })
  await assert.rejects(prepare(root, view, { head: main }), failure('CHANGED_MEANING'))
  await write(file, 'CREATE OR REPLACE FUNCTION answer() RETURNS integer LANGUAGE sql AS $$ SELECT 2 $$;')
  await assert.rejects(
    prepare(root, await capture(root, { base, source: commit('other routine') }), { head: main }),
    failure('CHANGED_MEANING')
  )
  await write(first, initial + ' ')
  await assert.rejects(
    prepare(root, await capture(root, { base, source: commit('rewrite') }), { head: main }),
    failure('HISTORY_CHANGED')
  )
  git('switch', '-q', '-c', 'query', base)
  await write('read.typed.sql', 'select name from tags where id=:id')
  const query = await capture(root, { base, source: commit('new consumer') })
  git('switch', '-q', '-c', 'drop', base)
  await write(file, 'ALTER TABLE tags DROP name;')
  const dropped = commit('drop name')
  await assert.rejects(prepare(root, query, { head: dropped }), /does not exist/u)
  await assert.rejects(
    prepare(root, await capture(root, { base, source: dropped }), { head: query.source }),
    /does not exist/u
  )
  git('switch', '-q', '-c', 'docs', base)
  await write('README.md', 'read me')
  const documentation = await prepare(root, await capture(root, { base, source: commit('docs') }), { head: main })
  assert.equal(documentation.revision, undefined)
  assert.equal(git('show', documentation.tree + ':README.md'), 'read me')
})

test('a matching tree on the wrong parent or a rebased request cannot impersonate the checked contribution', async (t) => {
  const { root, git, commit, write } = await fixture(t)
  const base = commit('initial')
  await write('README.md', 'contribution')
  const request = await capture(root, { base, source: commit('draft') })
  git('switch', '-q', '-c', 'new-head', base)
  await write('docs/guide.md', 'landed')
  const head = commit('new head')
  const result = await prepare(root, request, { head })
  const wrong = git('commit-tree', result.tree, '-p', base, '-m', 'wrong parent')
  await assert.rejects(verifyCandidate(root, request, { head }, wrong), failure('WRONG_CANDIDATE'))
  assert.equal((await verifyCandidate(root, request, { head }, result.tree)).tree, result.tree)
  const rewritten = git('commit-tree', result.tree, '-p', head, '-m', 'rebased')
  await assert.rejects(prepare(root, await capture(root, { base, source: rewritten }), { head }), failure('LOST_BASE'))
  await assert.rejects(
    submitLocal(root, request, { ref: 'refs/heads/new-head', admit: async () => wrong }),
    failure('CHECKED_OUT')
  )
  git('branch', 'empty', base)
  await assert.rejects(
    submitLocal(root, await capture(root, { base, source: base }), {
      ref: 'refs/heads/empty',
      admit: async () => assert.fail('would create an empty commit'),
    }),
    failure('EMPTY_SUBMISSION')
  )
})

test('overlapping updates never auto-merge even with a passing legacy fixture', async (t) => {
  const { root, write, commit, git } = await fixture(t)
  await write('db/migrations/000001_tags.sql', 'CREATE TABLE tags(price integer);INSERT INTO tags VALUES(10);')
  await withPreview(root, async () => {})
  const base = commit('base')
  const path = 'db/migrations/000002_price.sql'
  await write(path, 'UPDATE tags SET price=price*2;')
  const head = commit('double')
  git('switch', '-qc', 'other', base)
  await write(path, 'UPDATE tags SET price=price+5;')
  const request = await capture(root, { base, source: commit('add five') })
  await assert.rejects(prepare(root, request, { head }), (error: Error & { details?: Record<string, unknown> }) => {
    assert.equal(error.details?.table, 'public.tags')
    assert.equal(error.details?.parent, head)
    assert.ok(error.details?.proposed && error.details?.landed)
    return failure('OVERLAPPING_DATA')(error)
  })
  const obsolete = { head, fixture: { expect: 'SELECT true' } }
  await assert.rejects(prepare(root, request, obsolete), failure('REMOVED_FIXTURE'))
  git('switch', '-qc', 'revised', head)
  await write('db/migrations/000003_adjust.sql', 'UPDATE tags SET price=price+5 WHERE price=20')
  const revised = await capture(root, { base: head, source: commit('adjust after doubling') })
  assert.equal((await prepare(root, revised, { head })).assigned[0]?.file, '000003_adjust.sql')
})

test('retired inputs fail loudly, including on docs-only submissions, but can be removed in one upgrade', async (t) => {
  const { root, write, commit, git } = await fixture(t)
  await write('db/migrations/000001_tags.sql', 'CREATE TABLE tags(id integer);')
  await withPreview(root, async () => {})
  const base = commit('base')
  for (const file of ['db/checks/a.sql', 'db/exercises/a.sql', 'db/upgrade/seed.sql']) {
    await write(file, 'SELECT true')
    await assert.rejects(check(root), failure('REMOVED_INPUT'))
    const source = commit('retired input')
    await assert.rejects(qualify(root, { application: hash('app') }), failure('REMOVED_INPUT'))
    await assert.rejects(prepare(root, await capture(root, { base, source }), { head: base }), failure('REMOVED_INPUT'))
    await write('README.md', file)
    const docs = commit('documentation')
    await assert.rejects(
      prepare(root, await capture(root, { base: source, source: docs }), { head: source }),
      failure('REMOVED_INPUT')
    )
    git('rm', '-q', file)
    await write('db/migrations/000002_add.sql', 'ALTER TABLE tags ADD title text')
    const removal = commit('move to app tests')
    await prepare(root, await capture(root, { base: docs, source: removal }), { head: docs })
    git('switch', '-q', '--detach', base)
  }
})

test('a nested database project owns just its SQL while admission and release bind the entire repository', async (t) => {
  const { root, write, git, commit } = await fixture(t)
  const location = 'packages/db'
  const project = join(root, location)
  const path = location + '/db/migrations/'
  await write(path + '000001_initial.sql', 'CREATE TABLE tags(id integer);')
  await write('packages/web/other.typed.sql', 'SELECT external FROM a_different_database')
  await write('packages/web/other.typed-sql.ts', 'unrelated generated file')
  const shared = 'packages/web/shared.txt'
  const content = 'one\n2\n3\n4\n5\n6\n7\n8\nnine'
  await write(shared, content)
  await withPreview(project, async () => {})
  const base = commit('monorepo')
  await write(path + '000002_change.sql', 'ALTER TABLE tags ADD quantity integer')
  await write('packages/web/main.ts', 'app on main')
  await write(shared, content.replace('one', 'main'))
  const head = commit('main')
  git('branch', 'integration', head)
  git('switch', '-q', '-c', 'feature', base)
  await write(path + '000002_change.sql', 'ALTER TABLE tags ADD colour text')
  await write(location + '/tag.typed.sql', 'SELECT colour FROM tags')
  await write('packages/web/feature.ts', 'app on branch')
  await write(shared, content.replace('nine', 'feature'))
  await withPreview(project, async () => {})
  const source = commit('feature')
  await check(project, { base })
  assert.match((await show(project, 'tags', source)).definitions.join(' '), /colour text/u)
  assert.match((await diff(project, 'tags', base)).added.join(' '), /colour text/u)
  const request = await capture(project, { base, source })
  await assert.rejects(prepare(root, request, { head }), failure('REQUEST_CHANGED'))
  await assert.rejects(prepare(root, await capture(root, { base, source }), { head }), failure('PROJECT_SCOPE'))
  const ref = 'refs/heads/integration'
  const accepted = await submitLocal(project, request, {
    ref,
    async admit(candidate) {
      assert.equal(candidate.assigned[0]?.file, '000003_change.sql')
      return git('commit-tree', candidate.tree, '-p', candidate.parent, '-m', 'both')
    },
  })
  assert.equal(git('show', ref + ':packages/web/main.ts'), 'app on main')
  assert.equal(git('show', ref + ':' + shared), content.replace('one', 'main').replace('nine', 'feature'))
  assert.equal(git('show', ref + ':packages/web/feature.ts'), 'app on branch')
  assert.equal(git('show', ref + ':packages/web/other.typed-sql.ts'), 'unrelated generated file')
  assert.match(git('show', ref + ':' + location + '/db/schema.sql'), /quantity integer,\s+colour text/u)
  const release = await describeRelease(await qualify(project, { ref, application: hash('bundle') }))
  assert.deepEqual(release.source, { commit: accepted.commit, tree: accepted.tree, project: location })
  assert.equal(release.position, 3)
  await assert.rejects(lookup(root, ref, request), failure('REQUEST_CHANGED'))
  assert.deepEqual(await lookup(project, ref, request), accepted)
  assert.equal(git('status', '--porcelain'), '')
})

test('identical SQL in sibling projects cannot authorize a cross-project upgrade or rollback', async (t) => {
  const { root, write, commit } = await fixture(t)
  for (const project of ['one', 'two']) {
    await write(project + '/db/migrations/000001_tags.sql', 'CREATE TABLE tags(id integer);')
    await withPreview(join(root, project), async () => {})
  }
  commit('independent databases')
  const previous = await qualify(join(root, 'one'), { application: hash('one') })
  await assert.rejects(
    qualify(join(root, 'two'), { application: hash('two'), from: [previous] }),
    failure('PROJECT_SCOPE')
  )
})

test('inspection reads an old framed dump with trailing SQL without executing any statement', async (t) => {
  const { root, write, commit } = await fixture(t)
  const snapshot = 'db/schema.sql'
  const dump = `-- PostgreSQL database dump
\\restrict dbmate
SELECT 1/0;
SELECT 'γ';
CREATE TABLE public.tags(id int primary key);
CREATE TABLE public.items (id int REFERENCES public.tags);
\\unrestrict dbmate
INSERT INTO legacy.ledger VALUES(42);
`
  await write(snapshot, dump)
  const revision = commit('old database snapshot')
  const { sha256, definitions } = await show(root, 'tags', revision)
  assert.equal(sha256, hash(dump))
  assert.deepEqual(definitions, [
    'CREATE TABLE public.tags(id int primary key);',
    'CREATE TABLE public.items (id int REFERENCES public.tags);',
  ])
  await write(snapshot, dump.replace('unrestrict dbmate', 'unrestrict other'))
  await assert.rejects(show(root, 'tags'), failure('DUMP_FORMAT'))
  await write(snapshot, dump + '\\unrestrict dbmate\n')
  await assert.rejects(show(root, 'tags'), failure('DUMP_FORMAT'))
})

test(
  'two simultaneous deliveries of the same request agree on the single published commit',
  { timeout: 20000 },
  async (t) => {
    const { root, write, git, commit } = await fixture(t)
    const base = commit('base')
    const ref = 'refs/heads/integration'
    git('branch', 'integration', base)
    await write('README.md', 'proposed')
    const request = await capture(root, { base, source: commit('docs'), id: 'one-request' })
    let release!: () => void
    const ready = new Promise<void>((resolve) => {
      release = resolve
    })
    let count = 0
    async function admit(candidate: Candidate) {
      const attempt = ++count
      const oid = git('commit-tree', candidate.tree, '-p', candidate.parent, '-m', 'delivery ' + attempt)
      if (attempt === 2) release()
      await ready
      return oid
    }
    const [a, b] = await Promise.all([
      submitLocal(root, request, { ref, admit }),
      submitLocal(root, request, { ref, admit }),
    ])
    assert.deepEqual(a, b)
    assert.equal(git('rev-list', '--count', base + '..' + ref), '1')
    assert.equal(git('rev-parse', ref), a.commit)
    assert.equal((await verifyCandidate(root, request, { head: base }, ref)).tree, a.tree)
    assert.deepEqual(await lookup(root, ref, request), a)
  }
)
