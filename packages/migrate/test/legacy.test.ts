import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { legacyInventory, legacySelection, legacyStatus } from '../src/legacy.js'
import { failure, fixture } from './fixtures.js'

test('timestamp reconciliation preserves version-only evidence and exact trailing selections', async (t) => {
  const { root, write } = await fixture(t)
  const dir = join(root, 'db')
  const first = '20251215000001_tags.sql'
  const last = '20251217001234_lookup.sql'
  await write('db/' + first, '-- migrate:up\ncreate table tag(id int);')
  await write('db/' + last, '-- migrate:up transaction:false\ncreate index concurrently tag_id on tag(id);')
  const inventory = await legacyInventory(dir, 'dbmate')
  assert.deepEqual(
    inventory.files.map((f) => f.transaction),
    ['enabled', 'disabled']
  )
  const rollout = legacySelection(inventory, [last])
  assert.throws(() => legacySelection(inventory, [first]), failure('LEGACY_SUFFIX'))
  const row = { version: first.slice(0, 14) }
  assert.deepEqual(legacyStatus(rollout, [row]).versionOnly, [first])
  assert.equal(legacyStatus(inventory, [row]).status, 'pending')
  assert.throws(() => legacyStatus(inventory, [{ version: '20251217001234' }]), failure('DIVERGENT_HISTORY'))
  assert.throws(
    () => legacyStatus(inventory, [{ ...row, type: 'BASELINE', success: true }]),
    failure('DIVERGENT_HISTORY')
  )
  await write('db/20251215000001_also.sql', '-- migrate:up\nSELECT 1;')
  await assert.rejects(legacyInventory(dir, 'dbmate'), failure('DUPLICATE_VERSION'))
})

test('versioned histories retain baseline, gaps, non-SQL steps and narrowly approved checksum pairs', async (t) => {
  const { root, write } = await fixture(t)
  const dir = join(root, 'legacy')
  await write('legacy/V1__setup.sql', 'SELECT 1')
  await write('legacy/V3__old.ts', 'export function up() {}')
  await write('legacy/V4__Contract_clean.sql', 'SELECT 4')
  await write('legacy/V6__Expand_next.sql', 'SELECT 6')
  const inventory = await legacyInventory(dir, 'versioned', { phaseBoundary: 3 })
  const base = { version: '1', type: 'BASELINE', success: true }
  const rows = inventory.files.slice(1).map((f) => ({
    version: f.version,
    script: f.fileMigration,
    type: f.type,
    success: true,
    checksum: f.type === 'SQL' ? f.sourceChecksum : null,
  }))
  assert.equal(legacyStatus(inventory, [base]).status, 'blocked')
  assert.throws(() => legacyStatus(inventory, [{ ...base, version: '99' }]), failure('DIVERGENT_HISTORY'))
  assert.throws(() => legacyStatus(inventory, [base, ...rows.slice(1)]), failure('DIVERGENT_HISTORY'))
  assert.throws(
    () => legacyStatus(inventory, [base, { ...rows[0], version: '3', script: 'different' }]),
    failure('LEGACY_LEDGER')
  )
  const result = legacyStatus(inventory, [base, ...rows])
  assert.equal(result.status, 'complete')
  assert.deepEqual(result.versionOnly, ['V3__old.ts'])
  const old = 'b'.repeat(32)
  const altered = rows.map((row) => (row.version === '4' ? { ...row, checksum: old } : row))
  assert.throws(() => legacyStatus(inventory, [base, ...altered]), failure('LEGACY_CHECKSUM'))
  const accepted = legacyStatus(inventory, [base, ...altered], {
    classifyAppliedSqlMigrationChecksum: ({ sourceChecksum, appliedChecksum, version }) =>
      sourceChecksum === appliedChecksum
        ? 'exact'
        : version === '4' && appliedChecksum === old && sourceChecksum === rows[1]?.checksum
          ? 'historic'
          : null,
  })
  assert.deepEqual(accepted.exceptions, [{ file: 'V4__Contract_clean.sql', reason: 'historic' }])
  await assert.rejects(
    legacyInventory(dir, 'versioned', { policy: { isApprovedSqlMigrationSource: () => false } }),
    failure('LEGACY_SOURCE')
  )
  await write('legacy/V7__Next.sql', 'SELECT 7')
  await assert.rejects(legacyInventory(dir, 'versioned', { phaseBoundary: 3 }), failure('LEGACY_PHASE'))
})
