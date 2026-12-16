import { channel } from 'node:diagnostics_channel'
import { withResources } from '../src/resources.js'
import { withClient } from '../src/database.js'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { prepare, admit as admitCommit, type Candidate } from '../src/admission.js'
import { diff, show } from '../src/inspect.js'
import { hash } from '../src/io.js'
import { check, refresh } from '../src/revision.js'
import { qualify } from '../src/release.js'
import { lookup, submitLocal } from '../src/submit.js'
import { opened, failure, fixture } from './fixtures.js'

test('a moved parent preserves identical draft filenames and the host records a single landing per request', async (t) => {
  const { root, git, write, commit } = await fixture(t)
  await write(
    'db/migrations/000001_tags.sql',
    'CREATE TABLE tags(id integer, price integer); INSERT INTO tags VALUES(1,10); CREATE TABLE sizes(id integer);'
  )
  await refresh({ root })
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
  const request = { base, source: sourceB, id: 'stable' }
  const a = { base, source: sourceA }
  const host = (candidate: Candidate) => git('commit-tree', candidate.tree, '-p', candidate.parent, '-m', 'verified')
  const candidates: Candidate[] = []
  const result = await submitLocal({
    root,
    change: request,
    ref,
    async admit(candidate) {
      candidates.push(candidate)
      const id = host(candidate)
      if (candidates.length === 1) await submitLocal({ root, change: a, ref, admit: async (c) => host(c) })
      return id
    },
  })
  assert.deepEqual(
    candidates.map((c) => c.assigned[0]?.file),
    ['000002_adjust.sql', '000003_adjust.sql']
  )
  assert.equal(git('show', result.commit + ':db/migrations/000003_adjust.sql'), sql)
  assert.equal(git('rev-list', '--count', base + '..' + ref), '2')
  const resumed = await submitLocal({
    root,
    change: request,
    ref,
    admit: async () => assert.fail('retry made another commit'),
  })
  assert.deepEqual(resumed, result)
  assert.equal((await lookup({ root, ref, change: a }))?.commit, result.parent)
  await assert.rejects(
    submitLocal({ root, change: { ...a, id: request.id }, ref, admit: async (c) => host(c) }),
    failure('REQUEST_CONFLICT')
  )
  const { receipt: expected } = await admitCommit({
    root,
    change: request,
    parent: result.parent,
    candidate: { squash: result.commit },
  })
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
  await refresh({ root })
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
  const added = { base, source: commit('another column') }
  const prepared = await prepare({ root, change: added, parent: main })
  assert.match(git('show', prepared.tree + ':db/schema.sql'), /"position" integer,\s+colour text/u)
  assert.deepEqual(await prepare({ root, change: added, parent: main }), prepared)
  await assert.rejects(
    admitCommit({ root, change: added, parent: main, candidate: { squash: added.source } }),
    failure('WRONG_CANDIDATE')
  )
  await write(file, 'CREATE VIEW summary AS SELECT * FROM tags;')
  const view = { base, source: commit('view') }
  await assert.rejects(prepare({ root, change: view, parent: main }), failure('CHANGED_MEANING'))
  await write(file, 'CREATE OR REPLACE FUNCTION answer() RETURNS integer LANGUAGE sql AS $$ SELECT 2 $$;')
  await assert.rejects(
    prepare({ root, change: { base, source: commit('other routine') }, parent: main }),
    failure('CHANGED_MEANING')
  )
  await write(first, initial + ' ')
  await assert.rejects(
    prepare({ root, change: { base, source: commit('rewrite') }, parent: main }),
    failure('HISTORY_CHANGED')
  )
  git('switch', '-q', '-c', 'query', base)
  await write('read.typed.sql', 'select name from tags where id=:id')
  const query = { base, source: commit('new consumer') }
  git('switch', '-q', '-c', 'drop', base)
  await write(file, 'ALTER TABLE tags DROP name;')
  const dropped = commit('drop name')
  await assert.rejects(prepare({ root, change: query, parent: dropped }), /does not exist/u)
  await assert.rejects(prepare({ root, change: { base, source: dropped }, parent: query.source }), /does not exist/u)
  git('switch', '-q', '-c', 'docs', base)
  await write('README.md', 'read me')
  const documentation = await prepare({ root, change: { base, source: commit('docs') }, parent: main })
  assert.equal(documentation.revision, undefined)
  assert.equal(git('show', documentation.tree + ':README.md'), 'read me')
})

test('a matching tree on the wrong parent or a rebased request cannot impersonate the checked contribution', async (t) => {
  const { root, git, commit, write } = await fixture(t)
  const base = commit('initial')
  await write('README.md', 'contribution')
  const request = { base, source: commit('draft') }
  git('switch', '-q', '-c', 'new-head', base)
  await write('docs/guide.md', 'landed')
  const head = commit('new head')
  const result = await prepare({ root, change: request, parent: head })
  const wrong = git('commit-tree', result.tree, '-p', base, '-m', 'wrong parent')
  await assert.rejects(
    admitCommit({ root, change: request, parent: head, candidate: { squash: wrong } }),
    failure('WRONG_CANDIDATE')
  )
  await assert.rejects(
    admitCommit({ root, change: request, parent: head, candidate: { squash: result.tree } }),
    failure('WRONG_CANDIDATE')
  )
  const rewritten = git('commit-tree', result.tree, '-p', head, '-m', 'rebased')
  await assert.rejects(prepare({ root, change: { base, source: rewritten }, parent: head }), failure('LOST_BASE'))
  await assert.rejects(
    submitLocal({ root, change: request, ref: 'refs/heads/new-head', admit: async () => wrong }),
    failure('CHECKED_OUT')
  )
  git('branch', 'empty', base)
  await assert.rejects(
    submitLocal({
      root,
      change: { base, source: base },
      ref: 'refs/heads/empty',
      admit: async () => assert.fail('would create an empty commit'),
    }),
    failure('EMPTY_SUBMISSION')
  )
})

test('overlapping updates never auto-merge even with a passing legacy fixture', async (t) => {
  const { root, write, commit, git } = await fixture(t)
  await write('db/migrations/000001_tags.sql', 'CREATE TABLE tags(price integer);INSERT INTO tags VALUES(10);')
  await refresh({ root })
  const base = commit('base')
  const path = 'db/migrations/000002_price.sql'
  await write(path, 'UPDATE tags SET price=price*2;')
  const head = commit('double')
  git('switch', '-qc', 'other', base)
  await write(path, 'UPDATE tags SET price=price+5;')
  const request = { base, source: commit('add five') }
  await assert.rejects(
    prepare({ root, change: request, parent: head }),
    (error: Error & { details?: Record<string, unknown> }) => {
      assert.equal(error.details?.table, 'public.tags')
      assert.equal(error.details?.parent, head)
      assert.ok(error.details?.proposed && error.details?.landed)
      return failure('OVERLAPPING_DATA')(error)
    }
  )
  const obsolete = { head, fixture: { expect: 'SELECT true' } }
  await assert.rejects(prepare({ root, change: request, parent: head, ...obsolete }), failure('ARGUMENT'))
  git('switch', '-qc', 'revised', head)
  await write('db/migrations/000003_adjust.sql', 'UPDATE tags SET price=price+5 WHERE price=20')
  const revised = { base: head, source: commit('adjust after doubling') }
  assert.equal((await prepare({ root, change: revised, parent: head })).assigned[0]?.file, '000003_adjust.sql')
})

test('retired inputs fail loudly, including on docs-only submissions, but can be removed in one upgrade', async (t) => {
  const { root, write, commit, git } = await fixture(t)
  await write('db/migrations/000001_tags.sql', 'CREATE TABLE tags(id integer);')
  await refresh({ root })
  const base = commit('base')
  for (const file of ['db/checks/a.sql', 'db/exercises/a.sql', 'db/upgrade/seed.sql']) {
    await write(file, 'SELECT true')
    await assert.rejects(check({ root }), failure('REMOVED_INPUT'))
    const source = commit('retired input')
    await assert.rejects(qualify(root, { application: hash('app') }), failure('REMOVED_INPUT'))
    await assert.rejects(prepare({ root, change: { base, source }, parent: base }), failure('REMOVED_INPUT'))
    await write('README.md', file)
    const docs = commit('documentation')
    await assert.rejects(
      prepare({ root, change: { base: source, source: docs }, parent: source }),
      failure('REMOVED_INPUT')
    )
    git('rm', '-q', file)
    await write('db/migrations/000002_add.sql', 'ALTER TABLE tags ADD title text')
    const removal = commit('move to app tests')
    await prepare({ root, change: { base: docs, source: removal }, parent: docs })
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
  await refresh({ root: project })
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
  await refresh({ root: project })
  const source = commit('feature')
  await check({ root: project })
  assert.match((await show(project, 'tags', source)).definitions.join(' '), /colour text/u)
  assert.match((await diff(project, 'tags', base)).added.join(' '), /colour text/u)
  const request = { base, source, id: 'nested' }
  await assert.rejects(prepare({ root, change: { base, source }, parent: head }), failure('PROJECT_SCOPE'))
  const ref = 'refs/heads/integration'
  const accepted = await submitLocal({
    root: project,
    change: request,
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
  const release = await opened(await qualify(project, { ref, application: hash('bundle') }))
  assert.deepEqual(release.source, { commit: accepted.commit, tree: accepted.tree, project: location })
  assert.equal(release.position, 3)
  await assert.rejects(lookup({ root, ref, change: request }), failure('REQUEST_CONFLICT'))
  assert.deepEqual(await lookup({ root: project, ref, change: request }), accepted)
  assert.equal(git('status', '--porcelain'), '')
})

test('identical SQL in sibling projects cannot authorize a cross-project upgrade or rollback', async (t) => {
  const { root, write, commit } = await fixture(t)
  for (const project of ['one', 'two']) {
    await write(project + '/db/migrations/000001_tags.sql', 'CREATE TABLE tags(id integer);')
    await refresh({ root: join(root, project) })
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
    const request = { base, source: commit('docs'), id: 'one-request' }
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
      submitLocal({ root, change: request, ref, admit }),
      submitLocal({ root, change: request, ref, admit }),
    ])
    assert.deepEqual(a, b)
    assert.equal(git('rev-list', '--count', base + '..' + ref), '1')
    assert.equal(git('rev-parse', ref), a.commit)
    assert.equal(
      (await admitCommit({ root, parent: base, change: request, candidate: { squash: a.commit } })).receipt.tree,
      a.tree
    )
    assert.deepEqual(await lookup({ root, ref, change: request }), a)
  }
)

test('direct, squash and merge verify the exact parents before replay and full Git tree before app callbacks', async (t) => {
  const { root, git, write, commit } = await fixture(t)
  const file = 'db/migrations/000001_items.sql'
  await write(file, 'CREATE TABLE items(id int primary key); INSERT INTO items VALUES(1)')
  await refresh({ root })
  const base = commit('initial')
  await write('contract.txt', 'proposed')
  await write('db/migrations/000002_note.sql', 'ALTER TABLE items ADD note text')
  await refresh({ root })
  const source = commit('proposal')
  const direct = await admitCommit({ root, parent: base, candidate: { direct: source } })
  assert.equal(direct.receipt.commit, source)
  git('switch', '-qc', 'different', base)
  await write('db/migrations/000002_date.sql', 'ALTER TABLE items ADD created date')
  await refresh({ root })
  const parent = commit('main')
  const change = { base, source }
  await withResources(async (resources) => {
    const request = { root, change, parent, resources }
    const expected = await prepare(request)
    const merge = (tree: string, a: string, b: string) => git('commit-tree', tree, '-p', a, '-p', b, '-m', 'integrate')
    const correct = merge(expected.tree, parent, source)
    const wrong = merge(expected.tree, source, parent)
    const other = merge(git('rev-parse', parent + '^{tree}'), parent, source)
    let executions = 0
    const events = channel('postgres-typed-sql.lifecycle')
    const detect = (e: unknown) => {
      if ((e as { owner: string }).owner === 'Target') executions++
    }
    events.subscribe(detect)
    t.after(() => {
      events.unsubscribe(detect)
    })
    const never = async () => assert.fail('callback ran on a different Git object')
    await assert.rejects(
      admitCommit({ ...request, resources: undefined, candidate: { merge: wrong } }, never),
      failure('WRONG_CANDIDATE')
    )
    await assert.rejects(admitCommit({ ...request, candidate: { squash: correct } }, never), failure('WRONG_CANDIDATE'))
    await assert.rejects(admitCommit({ ...request, candidate: { merge: 'HEAD' } }, never), failure('INVALID_COMMIT'))
    assert.equal(executions, 0)
    await assert.rejects(admitCommit({ ...request, candidate: { merge: other } }, never), failure('WRONG_CANDIDATE'))
    await write('contract.txt', 'dirty')
    const actual = await admitCommit({ ...request, candidate: { merge: correct } }, async (revision) => {
      assert.equal(await revision.read('contract.txt'), 'proposed')
      return revision.withDatabase((db) =>
        withClient(db.url, async (c) => (await c.query('SELECT * FROM items')).fields.map((f) => f.name))
      )
    })
    assert.deepEqual(actual.value, ['id', 'created', 'note'])
    assert.deepEqual(actual.receipt.parents, [parent, source])
    assert.equal(actual.receipt.tree, expected.tree)
    const squash = git('commit-tree', expected.tree, '-p', parent, '-m', 'squash')
    assert.equal((await admitCommit({ ...request, candidate: { squash } })).receipt.tree, expected.tree)
  })
})

test('direct admission guards accepted data and generated outputs and a requested callback defeats inheritance', async (t) => {
  const { root, write, commit, git } = await fixture(t)
  const file = 'db/migrations/000001_numbers.sql'
  const sql = 'CREATE TABLE numbers(n int); INSERT INTO numbers VALUES(1);'
  await write(file, sql)
  await write('numbers.typed.sql', 'SELECT n FROM numbers')
  await refresh({ root, generatedFiles: true })
  const parent = commit('accepted')
  await write(file, sql.replace('VALUES(1)', 'VALUES(2)'))
  const rewritten = commit('rewrite data only')
  await assert.rejects(admitCommit({ root, parent, candidate: { direct: rewritten } }), failure('HISTORY_CHANGED'))
  git('switch', '-qc', 'removed', parent)
  git('rm', '-q', 'numbers.typed-sql.ts', 'postgres-typed-sql.types.ts')
  await assert.rejects(
    admitCommit({ root, parent, candidate: { direct: commit('strip outputs') } }),
    failure('WRONG_CANDIDATE')
  )
  git('switch', '-qc', 'docs', parent)
  await write('docs/readme.md', 'guide')
  const input = { root, parent, candidate: { direct: commit('docs') } }
  assert.equal((await admitCommit(input)).receipt.verification, 'inherited')
  const selected = await admitCommit(input, async (revision) => revision.read('docs/readme.md'))
  assert.equal(selected.receipt.verification, 'checked')
  assert.equal(selected.value, 'guide')
})
