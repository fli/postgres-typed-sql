import assert from 'node:assert/strict'
import { test } from 'node:test'
import { channel } from 'node:diagnostics_channel'
import {
  apply,
  activate,
  status,
  inspect,
  qualify,
  openArchive,
  retain,
  refresh,
  rehearse,
  requalify,
  adopt,
  inspectCleanup,
  reconcileCleanup,
  type Target,
  type Serving,
  type Release,
  type Qualification,
  type Rehearsal,
} from '../src/index.js'
import { withCluster, withClient } from '../src/database.js'
import { hash } from '../src/io.js'
import { failure, fixture, opened } from './fixtures.js'

test('only a reopened current release authorizes deployment and stale generations cannot start new SQL', async (t) => {
  const { root, write, commit } = await fixture(t)
  const source = await write('item.typed.sql', 'SELECT id FROM items')
  await write('db/migrations/000001_items.sql', 'CREATE TABLE items(id integer)')
  await write('db/migrations/000002_rows.sql', 'INSERT INTO items VALUES(1)')
  await refresh({ root })
  const chosen = commit('application')
  const input = { root, commit: chosen, application: hash('app') }
  for (const invalid of [
    { ...input, commit: 'HEAD' },
    { ...input, target: 'forged' },
    { ...input, starts: [{ commit: chosen, writer: {} }] },
    { ...input, consumers: [{}] },
  ]) {
    await assert.rejects(qualify(invalid as Qualification))
  }
  const build = await qualify(input)
  assert.equal(build.kind, 'build')
  assert.ok(Object.isFrozen(build.queries[0]))
  const bytes = build.bytes
  const pending = openArchive(build.sha256, bytes)
  bytes.fill(0)
  const release = await pending
  assert.ok(release.kind === 'release')
  assert.equal(hash(release.bytes), release.sha256)
  assert.deepEqual(release.queries, build.queries)
  await assert.rejects(openArchive(hash('mismatch'), build.bytes), failure('ARTIFACT_DIGEST'))
  await assert.rejects(openArchive(build.sha256, bytes), failure('ARTIFACT_DIGEST'))
  const record = await retain(release)
  assert.equal(record.kind, 'consumer')
  assert.deepEqual(record.queries, release.queries)
  for (const [source, patch] of [
    [record, { externalSchemas: null }],
    [record, { queries: [null] }],
    [build, { source: { commit: chosen, project: '' } }],
    [build, { baseCommits: [null] }],
  ] as const) {
    const bytes = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(source.bytes).toString()), ...patch }))
    await assert.rejects(openArchive(hash(bytes), bytes), failure('ARTIFACT_PROOF'))
  }
  const renamed = await openArchive(record.sha256, record.bytes)
  assert.equal(renamed.kind, 'consumer')
  await rehearse(build, {}, async (final) => {
    assert.deepEqual(final.queries, release.queries)
    assert.equal(final.sql?.sources.length, 1)
    const path = final.sql?.sources[0]
    assert.ok(path && path !== source)
    assert.match(final.sql?.declarations(path, 'SELECT id FROM items') ?? '', /id: number/)
  })
  await withCluster(async (cluster) => {
    const { url } = await cluster.database()
    const { key } = await inspect(url, 'identity')
    let selected: Serving | null = null
    let inventory: string[] = []
    const target: Target = { key, url, observe: async () => ({ selected, consumers: inventory }) }
    const initial = await inspect(url)
    assert.equal(initial.installation.initialized, false)
    for (const fake of [build, record, { ...release }, Object.create(release)]) {
      await assert.rejects(apply(target, fake as unknown as Release), failure('ARCHIVE_KIND'))
    }
    assert.equal((await status(target, release)).kind, 'initialize')
    await assert.rejects(apply(target, release), failure('NOT_SELECTED'))
    await assert.rejects(adopt(target, release), failure('NOT_SELECTED'))
    await assert.rejects(
      status({ ...target, observe: async () => ({ consumers: [] }) } as unknown as Target, release),
      failure('ARGUMENT')
    )
    selected = { release: hash('different'), application: release.application, generation: 1 }
    await assert.rejects(apply(target, release), failure('NOT_SELECTED'))
    assert.equal((await inspect(url)).installation.initialized, false)
    selected = { ...selected, release: release.sha256 }
    inventory = [hash('unknown consumer')]
    await assert.rejects(apply(target, release), failure('UNQUALIFIED_CONSUMER'))
    inventory = []
    const events = channel('postgres-typed-sql.lifecycle')
    const change = (e: unknown) => {
      if ((e as { id: string }).id === 'Target.executing.committed.verifying' && selected)
        selected = { ...selected, generation: 2 }
    }
    events.subscribe(change)
    try {
      await assert.rejects(apply(target, release), failure('SUPERSEDED'))
    } finally {
      events.unsubscribe(change)
    }
    const partial = await status(target, release)
    assert.equal(partial.kind, 'apply')
    assert.equal(partial.count, 1)
    assert.ok(!('attempt' in partial))
    assert.deepEqual((await apply(target, release)).applied, ['000002_rows.sql'])
    assert.deepEqual((await apply(target, release)).applied, [])
    const completed = await status(target, release)
    assert.equal(completed.kind, 'complete')
    assert.ok(!('remaining' in completed))
    let switched: Serving | undefined
    const controller = {
      serving: async () => switched,
      activateIfSelected: async (s: Serving) => {
        assert.deepEqual(s, selected)
        switched = s
        throw new Error('lost acknowledgement')
      },
    }
    switched = { ...selected, generation: 0 }
    await assert.rejects(activate(target, release, controller), failure('INVALID_GENERATION'))
    assert.equal(switched.generation, 0)
    switched = undefined
    assert.deepEqual(await activate(target, release, controller), selected)
    const subject = await inspectCleanup({ target, release, subject: { kind: 'relation', path: ['public', 'items'] } })
    const proposal = await reconcileCleanup(
      { origin: chosen, owner: 'app', reason: 'retire', subject, outcome: 'removed', targets: [key] },
      [{ target, release }]
    )
    assert.equal(proposal.phase, 'proposed')
  })
})

test('writer evidence admits a database without admitting its application, starts belong to the build', async (t) => {
  const { root, write, commit } = await fixture(t)
  await write('db/migrations/000001_account.sql', 'CREATE TABLE account(id int PRIMARY KEY)')
  await refresh({ root })
  const base = commit('writer')
  const previous = await opened(await qualify({ root, commit: base, application: hash('old') }))
  const record = await retain(previous)
  await write('db/migrations/000002_add.sql', 'ALTER TABLE account ADD label text')
  await refresh({ root })
  const current = { root, commit: commit('new'), application: hash('new') }
  const build = await qualify({ ...current, starts: [{ writer: previous }] })
  const upgrade = await opened(build)
  assert.equal(upgrade.consumers.length, 0)
  const start = build.starts[0]
  assert.ok(start)
  assert.deepEqual(start.writers, [previous.sha256])
  await assert.rejects(
    rehearse(upgrade, { from: start }, async () => {}),
    failure('UNQUALIFIED_START')
  )
  await assert.rejects(
    rehearse(build, { from: undefined } as Rehearsal, async () => {}),
    failure('UNQUALIFIED_START')
  )
  let calls = 0
  await rehearse(
    build,
    {
      from: start,
      populate: async (db) => {
        calls++
        await withClient(db.url, (c) => c.query('INSERT INTO account VALUES (42)'))
      },
    },
    async (db) => {
      const rows = await withClient(db.url, async (c) => (await c.query('TABLE account')).rows)
      assert.deepEqual(rows, [{ id: 42, label: null }])
    }
  )
  assert.equal(calls, 1)
  const both = await opened(
    await qualify({ ...current, starts: [{ commit: base }, { writer: previous }], consumers: [record, previous] })
  )
  assert.equal(both.starts.length, 1)
  assert.deepEqual(both.starts[0]?.commits, [base])
  assert.deepEqual(both.starts[0]?.consumers, [previous.sha256])
  await assert.rejects(requalify({ root, release: both }), failure('MISSING_EVIDENCE'))
  await assert.rejects(
    requalify({ root, release: both, resolve: async () => record.bytes }),
    failure('ARTIFACT_DIGEST')
  )
  const copy = await requalify({
    root,
    release: both,
    resolve: async (id) => (id === previous.sha256 ? previous.bytes : record.bytes),
  })
  assert.equal(copy.sha256, both.sha256)
  await withCluster(async (cluster) => {
    const { url } = await cluster.database()
    const { key } = await inspect(url)
    const host = (release: Release, consumers: string[] = [], application = release.application) => ({
      key,
      url,
      observe: async () => ({ selected: { release: release.sha256, application, generation: 1 }, consumers }),
    })
    await apply(host(previous), previous)
    const inventory = [previous.sha256]
    await assert.rejects(status(host(upgrade, inventory), upgrade), failure('UNQUALIFIED_CONSUMER'))
    await assert.rejects(
      activate(
        host(upgrade, [], previous.application),
        upgrade,
        { serving: async () => undefined, activateIfSelected: async () => assert.fail() },
        previous
      ),
      failure('UNQUALIFIED_ROLLBACK')
    )
    assert.deepEqual((await apply(host(upgrade), upgrade)).applied, ['000002_add.sql'])
    const next = await opened(await qualify({ ...current, consumers: [previous], starts: [{ writer: upgrade }] }))
    assert.equal((await status(host(next, inventory), next)).kind, 'complete')
    let currentApp: Serving | undefined
    const serving = await activate(
      host(next, inventory, previous.application),
      next,
      {
        serving: async () => currentApp,
        activateIfSelected: async (request) => {
          currentApp = request
        },
      },
      record
    )
    assert.equal(serving.application, previous.application)
  })
})
