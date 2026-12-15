import { createHash } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { hash, identity, optionalFile, requireThat, utf8 } from './io.js'

export type LegacyFormat = 'dbmate' | 'versioned'
export interface LegacySource {
  readonly version: string
  readonly fileMigration: string
  readonly sourceChecksum: string
}

export interface LegacyPolicy {
  /** Owned by the original runner. Preserve approved checksum pairs there. */
  readonly isApprovedSqlMigrationSource?: (source: LegacySource) => boolean
  readonly classifyAppliedSqlMigrationChecksum?: (source: LegacySource & { appliedChecksum: string }) => string | null
}

export interface LegacyFile extends LegacySource {
  readonly sha256: string
  readonly type: 'SQL' | 'TS' | 'JS'
  readonly phase: 'expand' | 'contract' | 'legacy'
  readonly transaction: 'runner' | 'enabled' | 'disabled'
}

export interface LegacyInventory {
  readonly format: LegacyFormat
  readonly files: readonly LegacyFile[]
  readonly digest: string
}

export interface LegacyRow {
  readonly version: string
  readonly script?: string
  readonly type?: string
  readonly success?: boolean
  readonly checksum?: string | null
}

function order(version: string) {
  requireThat(/^\d+(?:\.\d+)*$/u.test(version), 'LEGACY_VERSION', 'Invalid version ' + version)
  return BigInt(version.replaceAll('.', ''))
}

function compare(a: LegacyRow, b: LegacyRow) {
  return order(a.version) < order(b.version) ? -1 : order(a.version) > order(b.version) ? 1 : 0
}

/** Inventory only. Headers, old checksums, gaps and non-SQL steps never
 * become instructions to the new executor. */
export async function legacyInventory(
  directory: string,
  format: LegacyFormat,
  options: { phaseBoundary?: number; policy?: LegacyPolicy } = {}
): Promise<LegacyInventory> {
  requireThat(format === 'dbmate' || format === 'versioned', 'LEGACY_FORMAT', 'Expected dbmate or versioned.')
  if (options.phaseBoundary !== undefined)
    requireThat(
      format === 'versioned' && Number.isSafeInteger(options.phaseBoundary) && options.phaseBoundary >= 0,
      'LEGACY_PHASE',
      'A phase boundary must be a nonnegative integer for a versioned inventory.'
    )
  const files: LegacyFile[] = []
  for (const name of (await readdir(directory)).sort()) {
    const match =
      format === 'dbmate'
        ? /^(\d{14})_([a-zA-Z0-9_-]+)\.(sql)$/u.exec(name)
        : /^V(\d+(?:\.\d+)*)__(.+)\.(sql|ts|js)$/u.exec(name)
    if (!match && format === 'versioned' && !name.startsWith('V') && !name.endsWith('.sql')) continue
    requireThat(match && match[1] && match[2] && match[3], 'LEGACY_NAME', 'Unexpected legacy entry ' + name)
    const version = match[1],
      description = match[2],
      type = match[3].toUpperCase() as LegacyFile['type']
    const bytes = await optionalFile(join(directory, name))
    requireThat(bytes, 'LEGACY_NAME', 'Missing file ' + name)
    const sql = utf8(bytes, name)
    const sha256 = hash(bytes)
    // MD5 here is solely the historical schema_history checksum format.
    const sourceChecksum = format === 'versioned' ? createHash('md5').update(bytes).digest('hex') : sha256
    const source = { fileMigration: name, version, sourceChecksum }
    let phase: LegacyFile['phase'] = 'legacy'
    let transaction: LegacyFile['transaction'] = 'runner'
    if (format === 'dbmate') {
      const up = sql.match(/^--\s*migrate:up(?:[ \t]+transaction:(true|false))?[ \t]*\r?$/mu)
      requireThat(up, 'LEGACY_HEADER', 'Missing dbmate up header in ' + name)
      transaction = up[1] === 'false' ? 'disabled' : 'enabled'
    } else {
      if (options.phaseBoundary === undefined || order(version) > BigInt(options.phaseBoundary)) {
        if (description.startsWith('Expand_')) phase = 'expand'
        else if (description.startsWith('Contract_')) phase = 'contract'
        else requireThat(options.phaseBoundary === undefined, 'LEGACY_PHASE', 'Missing phase in ' + name)
      }
      if (type === 'SQL')
        requireThat(
          options.policy?.isApprovedSqlMigrationSource?.(source) ?? true,
          'LEGACY_SOURCE',
          'Unapproved legacy source ' + name
        )
    }
    files.push({ ...source, type, phase, transaction, sha256 })
  }
  files.sort(compare)
  for (const [i, file] of files.entries())
    if (i)
      requireThat(
        compare(files[i - 1] as LegacyFile, file) < 0,
        'DUPLICATE_VERSION',
        'Duplicate legacy position ' + file.version
      )
  return { format, files, digest: identity([format, files]) }
}

export function legacySelection(inventory: LegacyInventory, deferred: readonly string[]) {
  requireThat(
    inventory.format === 'dbmate' && Array.isArray(deferred),
    'LEGACY_SUFFIX',
    'Only dbmate deployments support a deferred file list.'
  )
  const count = inventory.files.length - deferred.length
  requireThat(
    count > 0 && identity(inventory.files.slice(count).map((f) => f.fileMigration)) === identity(deferred),
    'LEGACY_SUFFIX',
    'Only the exact trailing legacy suffix may be deferred.'
  )
  const files = inventory.files.slice(0, count)
  return { ...inventory, files, digest: identity([inventory.format, files]) }
}

export function legacyStatus(inventory: LegacyInventory, rows: readonly LegacyRow[], policy?: LegacyPolicy) {
  const baseline = rows.filter((r) => r.type === 'BASELINE')
  requireThat(baseline.length <= 1, 'DIVERGENT_HISTORY', 'Multiple historical baselines.')
  const start = baseline[0]
  if (start) {
    const last = inventory.files.at(-1)
    requireThat(
      inventory.format === 'versioned' && start.success === true && last && compare(start, last) <= 0,
      'DIVERGENT_HISTORY',
      'The historical baseline is unsupported, failed or beyond the selected inventory.'
    )
  }
  const expected = inventory.files.filter((file) => !start || compare(file, start) > 0)
  const applied = rows.filter((r) => r.type !== 'BASELINE').sort(compare)
  const exceptions: { file: string; reason: string }[] = []
  const versionOnly: string[] = []
  for (const [i, row] of applied.entries()) {
    const file = expected[i]
    requireThat(
      file && row.success !== false && row.version === file.version && (!row.type || row.type === file.type),
      'DIVERGENT_HISTORY',
      'Unexpected or failed legacy row at ' + row.version
    )
    if (inventory.format === 'versioned')
      requireThat(
        row.script === file.fileMigration && row.success === true && row.type === file.type,
        'LEGACY_LEDGER',
        'Incomplete row for ' + file.fileMigration
      )
    if (inventory.format === 'versioned' && file.type === 'SQL') {
      requireThat(row.checksum, 'LEGACY_LEDGER', 'Incomplete row for ' + file.fileMigration)
      const appliedChecksum = row.checksum.replaceAll('-', '').toLowerCase()
      const classification = policy?.classifyAppliedSqlMigrationChecksum
        ? policy.classifyAppliedSqlMigrationChecksum({ ...file, appliedChecksum })
        : appliedChecksum === file.sourceChecksum
          ? 'exact'
          : null
      requireThat(classification, 'LEGACY_CHECKSUM', 'Checksum mismatch in ' + file.fileMigration)
      if (classification !== 'exact') exceptions.push({ file: file.fileMigration, reason: classification })
    } else {
      if (row.checksum)
        requireThat(
          row.checksum.replace(/^sha256:/u, '') === file.sha256,
          'LEGACY_CHECKSUM',
          'Checksum mismatch in ' + file.fileMigration
        )
      else versionOnly.push(file.fileMigration)
    }
  }
  const pending = expected.slice(applied.length)
  const firstContract = pending.findIndex((f) => f.phase === 'contract')
  const blocked = firstContract < 0 ? [] : pending.slice(firstContract + 1).filter((f) => f.phase === 'expand')
  return {
    status: blocked.length ? 'blocked' : pending.length ? 'pending' : 'complete',
    applied: applied.length,
    pending: pending.map((f) => f.fileMigration),
    blocked: blocked.map((f) => f.fileMigration),
    exceptions,
    versionOnly,
  }
}
