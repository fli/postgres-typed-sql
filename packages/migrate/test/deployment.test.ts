import assert from 'node:assert/strict'
import test from 'node:test'
import { activate, adopt, apply, qualify, retain, status, type Deployment } from '../src/release.js'
import { inspectInstallation, inspectTarget } from '../src/ledger.js'
import { openArchive } from '../src/archive.js'
import { refresh } from '../src/revision.js'
import { withClient, withCluster } from '../src/database.js'
import { hash } from '../src/io.js'
import { failure, fixture, isolated } from './fixtures.js'

test('an absent, unreadable or stale inventory cannot authorize a shared deployment', async (t) => {
  const { root, write, commit } = await fixture(t)
  const schema = 'CREATE TABLE sale(id int PRIMARY KEY);'
  await write('db/migrations/000001_sales.sql', schema)
  await refresh({ root })
  const base = commit('sales')
  const first = await qualify(root, {
    application: hash('old'),
    programs: [{ file: 'writer', sql: 'INSERT INTO sale VALUES($1)' }],
  })
  const queries = (await openArchive(first.sha256, first.bytes)).queries
  const saved = await retain(first)
  assert.deepEqual(queries, (await openArchive(saved.sha256, saved.bytes)).queries)
  assert.ok(Object.isFrozen(queries) && Object.isFrozen(queries[0]))
  assert.equal(queries[0]?.sql, 'INSERT INTO sale VALUES($1)')
  await write('db/migrations/000002_change.sql', 'ALTER TABLE sale ADD note text')
  await refresh({ root })
  commit('extra column')
  const candidate = await qualify(root, { application: hash('app'), base })
  await withCluster(async (cluster) => {
    const { url } = await cluster.database()
    const identity = await inspectTarget(url)
    const target = identity.key
    const incomplete = { url, target, artifact: first } as Deployment
    const controller = {
      serving: async () => assert.fail('premature observation'),
      activateIfSelected: async () => assert.fail('premature activation'),
    }
    await assert.rejects(status(incomplete), failure('UNKNOWN_CONSUMERS'))
    await assert.rejects(apply(incomplete), failure('UNKNOWN_CONSUMERS'))
    await assert.rejects(activate(incomplete, 1, controller), failure('UNKNOWN_CONSUMERS'))
    for (const bad of [null, {}, [undefined], new Array(1), '[]', ['not-a-digest']]) {
      const input = { ...incomplete, consumers: async () => bad as string[] }
      await assert.rejects(apply(input), failure('UNKNOWN_CONSUMERS'))
    }
    await assert.rejects(
      apply({
        ...incomplete,
        consumers: async () => {
          throw new Error('offline')
        },
      }),
      failure('UNKNOWN_CONSUMERS')
    )
    assert.deepEqual(await inspectInstallation(url), { initialized: false, bound: false, count: 0 })
    const installation = { ...incomplete, consumers: isolated }
    assert.equal((await status(installation)).required, 'initialize')
    await withClient(url, async (client) => {
      assert.deepEqual(await inspectTarget(client), identity)
      await client.query(schema)
      await assert.rejects(adopt(incomplete), failure('UNKNOWN_CONSUMERS'))
      let observations = 0
      await assert.rejects(
        adopt({ ...incomplete, consumers: async () => (++observations === 1 ? [] : [candidate.sha256]) }),
        failure('UNQUALIFIED_CONSUMER')
      )
      assert.equal((await inspectInstallation(client)).initialized, false)
      await client.query('DROP TABLE sale')
    })
    await apply(installation)
    await assert.rejects(apply({ ...incomplete, artifact: candidate }), failure('UNKNOWN_CONSUMERS'))
    const unqualified = { ...installation, artifact: candidate, consumers: async () => [first.sha256] }
    await assert.rejects(apply(unqualified), failure('UNQUALIFIED_CONSUMER'))
    assert.equal((await inspectInstallation(url)).count, 1)
    let checks = 0
    const change = { ...unqualified, consumers: async () => (++checks === 1 ? [] : [first.sha256]) }
    await assert.rejects(apply(change), failure('UNQUALIFIED_CONSUMER'))
    // A new consumer at reconciliation holds traffic after the SQL committed.
    assert.equal((await inspectInstallation(url)).count, 2)
    await assert.rejects(activate(change, 1, controller), failure('UNQUALIFIED_CONSUMER'))
    assert.deepEqual((await apply({ ...change, consumers: isolated })).applied, [])
  })
})
