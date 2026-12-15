import { join } from 'node:path'
import type { Client } from 'pg'
import { stamp } from './catalog.js'
import { quote, withClient } from './database.js'
import { identity, requireThat } from './io.js'
import { createLedger, currentTarget, lock, prefix, transaction } from './ledger.js'
import { legacyInventory, type LegacyInventory, type LegacyRow } from './legacy.js'
import { checkReadOnly, type VerifiedPlan } from './runner.js'

/** One exact previously deployed implementation. The reviewed inventory
 * digest pins the current source as well as its path and execution mode. */
interface HistoricalImplementation {
  readonly version: string
  readonly script: string
  readonly type: 'SQL' | 'TS' | 'JS'
  readonly checksum: string
  readonly reason: string
}

export interface VersionedEnrollment {
  readonly directory: string
  readonly inventoryDigest: string
  /** Exact bytes of the reviewed seed for fresh installations. */
  readonly baselineSha256: string
  readonly schema: string
  readonly table: string
  readonly phaseBoundary?: number
  readonly baseline?: { readonly version: string; readonly script: string }
  readonly previous?: readonly HistoricalImplementation[]
}

export interface EnrollmentProof {
  readonly request: VersionedEnrollment
  readonly inventory: LegacyInventory
}

const name = /^[a-z_][a-z0-9_]{0,62}$/u
export function scope(names: readonly string[] = []) {
  requireThat(
    Array.isArray(names) &&
      names.every(
        (n) =>
          typeof n === 'string' &&
          name.test(n) &&
          !n.startsWith('pg_') &&
          !['public', 'information_schema', '_pts_migrate'].includes(n)
      ) &&
      new Set(names).size === names.length,
    'EXTERNAL_SCHEMA',
    'Name each independently managed schema once. The public schema is always checked.'
  )
  return [...names].sort()
}

export async function enrollmentProof(
  root: string,
  request: VersionedEnrollment,
  externalSchemas: readonly string[]
): Promise<EnrollmentProof> {
  requireThat(
    request.directory.split('/').every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/u.test(part)) &&
      name.test(request.schema) &&
      !request.schema.startsWith('pg_') &&
      !['information_schema', '_pts_migrate'].includes(request.schema) &&
      !externalSchemas.includes(request.schema) &&
      name.test(request.table),
    'ENROLLMENT_SOURCE',
    'Supply a project-relative migration directory and the application ledger.'
  )
  const inventory = await legacyInventory(join(root, request.directory), 'versioned', {
    phaseBoundary: request.phaseBoundary,
  })
  requireThat(
    inventory.files.length && inventory.digest === request.inventoryDigest,
    'ENROLLMENT_SOURCE',
    'The committed versioned inventory differs from the reviewed history.'
  )
  const byVersion = new Map(inventory.files.map((file) => [file.version, file]))
  if (request.baseline)
    requireThat(
      request.baseline.version === inventory.files[0]?.version && request.baseline.script,
      'ENROLLMENT_SOURCE',
      'Only the first version may be an explicit baseline.'
    )
  for (const variant of request.previous ?? []) {
    requireThat(
      byVersion.has(variant.version) &&
        variant.script &&
        ['SQL', 'JS', 'TS'].includes(variant.type) &&
        /^[a-f0-9]{32}$/u.test(variant.checksum) &&
        variant.reason.trim(),
      'ENROLLMENT_SOURCE',
      'Each historical implementation needs its exact identity, checksum and review reason.'
    )
  }
  return { request, inventory }
}

async function observe(client: Client, { request, inventory }: EnrollmentProof) {
  const table = quote(request.schema) + '.' + quote(request.table)
  // The original executor writes its evidence in this table. Never race a
  // new row, trust a reported maximum or manufacture a missing checksum.
  await client.query(`LOCK TABLE ONLY ${table} IN SHARE MODE`)
  const { rows } = await client.query<LegacyRow>(
    `SELECT version::text,script::text,type::text,success,checksum::text FROM ONLY ${table} ORDER BY version::text COLLATE "C"`
  )
  const byVersion = new Map(inventory.files.map((file) => [file.version, file]))
  for (const row of rows) {
    const file = byVersion.get(row.version)
    requireThat(
      file && row.success === true && byVersion.delete(row.version),
      'DIVERGENT_HISTORY',
      'Unexpected or unsuccessful versioned history.'
    )
    if (row.type === 'BASELINE') {
      requireThat(
        row.version === request.baseline?.version && row.script === request.baseline.script && row.checksum === null,
        'DIVERGENT_HISTORY',
        'Unexpected historical baseline.'
      )
      continue
    }
    requireThat(
      row.checksum && /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/iu.test(row.checksum),
      'LEGACY_CHECKSUM',
      'Missing or invalid historical checksum at version ' + row.version
    )
    const checksum = row.checksum.replaceAll('-', '').toLowerCase()
    const exact = row.script === file.fileMigration && row.type === file.type && checksum === file.sourceChecksum
    const variant = request.previous?.some(
      (old) =>
        old.version === row.version && old.script === row.script && old.type === row.type && old.checksum === checksum
    )
    requireThat(exact || variant, 'LEGACY_CHECKSUM', 'Unverified historical implementation at version ' + row.version)
  }
  requireThat(
    !byVersion.size && rows.some((row) => row.type !== 'BASELINE'),
    'INCOMPLETE',
    'The original executor has not completed this inventory.'
  )
  return identity(rows)
}

export async function enrollVersioned(url: string, target: string, plan: VerifiedPlan, proof?: EnrollmentProof) {
  const step = plan.history.steps[0],
    boundary = plan.proof.boundaries[0]
  requireThat(
    proof &&
      step?.execution.kind === 'transaction' &&
      boundary &&
      step.sha256 === proof.request.baselineSha256 &&
      proof.inventory.digest === proof.request.inventoryDigest &&
      proof.inventory.digest === identity(['versioned', proof.inventory.files]),
    'ENROLLMENT_SOURCE',
    'This release has no qualified baseline to enroll.'
  )
  return withClient(url, async (client) => {
    await lock(client)
    const observedTarget = await currentTarget(client)
    requireThat(observedTarget.key === target, 'WRONG_TARGET', 'The selected database or role changed.')
    requireThat(
      observedTarget.version === plan.version,
      'SERVER_VERSION',
      'The selected PostgreSQL version was not qualified.'
    )
    return transaction(client, async () => {
      const before = await prefix(client, plan.history)
      const prior = before.enrollment
      requireThat(
        !before.initialized || prior?.release === plan.digest,
        'ENROLLMENT_CONFLICT',
        'This target has a different migration history.'
      )
      const source = proof.inventory.digest
      const observed = await observe(client, proof)
      requireThat(
        !prior || (prior.source === source && prior.observed === observed),
        'DIVERGENT_HISTORY',
        'The enrolled evidence has changed.'
      )
      requireThat(!before.attempt, 'ATTEMPT_CONFLICT', 'Resume the unfinished migration with apply.')
      const expected = prior ? plan.proof.boundaries[before.count - 1] : boundary
      requireThat(
        (await stamp(client, undefined, plan.externalSchemas)) === expected?.catalog,
        'CATALOG_DRIFT',
        'The application catalog differs from the qualified boundary.'
      )
      if (!prior) {
        await createLedger(client)
        await client.query(`CREATE TABLE _pts_migrate.enrollment(
          position integer PRIMARY KEY CHECK(position=1) REFERENCES _pts_migrate.applied(position),
          source text NOT NULL CHECK(source ~ '^[a-f0-9]{64}$'),
          observed text NOT NULL CHECK(observed ~ '^[a-f0-9]{64}$')
        )`)
        await client.query(
          `INSERT INTO _pts_migrate.applied(position,filename,sha256,execution,step_key,release)
          VALUES(1,$1,$2,'enrollment',$3,$4)`,
          [step.file, step.sha256, step.key, plan.digest]
        )
        await client.query('INSERT INTO _pts_migrate.enrollment(position,source,observed) VALUES(1,$1,$2)', [
          source,
          observed,
        ])
      }
      if ((before.count || 1) === plan.history.steps.length && plan.checks.length)
        await checkReadOnly(client, plan.checks)
      return { target, release: plan.digest, source, observed, position: 1, created: !prior }
    })
  })
}
