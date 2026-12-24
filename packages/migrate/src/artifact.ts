import { readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { catalogScope, scopeIdentity, type CatalogScope, type CatalogChanges } from './catalog.js'
import { requirements, type Contracts } from './contracts.js'
import { classify, history, statements, type Source } from './history.js'
import { hash, identity, MigrationError, optionalFile, requireThat, utf8 } from './io.js'
import type { Probe } from './probes.js'
import { reproduced, type Proof, type VerifiedPlan } from './runner.js'

export interface Artifact {
  /** Expected digest supplied by the release builder, independently of bytes. */
  readonly sha256: string
  readonly bytes: Uint8Array
}

interface Behavior {
  generatedFiles?: boolean
  checks: Source[]
  exercises?: Source[]
  contracts?: Contracts
  queries: Probe[]
}

export interface Payload extends Behavior, CatalogScope {
  prerequisites?: string
  environment?: string
  replays?: Source[]
  replayChanges?: CatalogChanges[]
  format: 1 | 2 | 3
  baseCommits?: { commit: string; position: number }[]
  writers?: { release: string; position: number; proof: string; paths?: readonly string[] }[]
  programs?: Source[]
  recovery?: { version: number; release: string }[]
  producer: string
  source: { commit: string; tree: string; project: string }
  application: string
  version: number
  schema: string
  revision: string
  files: Source[]
  proof: Proof
  catalogChanges?: CatalogChanges
  bases?: number[]
  emptyBaseline?: boolean
  starts: { position: number; release: string; application?: string; evidence?: string; checks: Source[] }[]
}

// Portable, independently pinned input for compatibility checks. No migration
// bodies, previous releases or executable JavaScript belong in this value.
export interface RecordData extends Behavior, CatalogScope {
  /** Rechecked at a completed SQL boundary after a separately managed change. */
  upgrade?: {
    from: string
    to: string
    prior: string
    paths: { before: string; after: string }[]
  }
  paths?: readonly string[]
  format: 'consumer/1'
  release: string
  application: string
  project: string
  externalSchemas: readonly string[]
  history: string
  position: number
  proof: string
}

export type Consumer = RecordData & { digest: string }

export const digestPattern = /^[a-f0-9]{64}$/u

export async function producer() {
  const names = (await readdir(import.meta.dirname)).filter((n) => n.endsWith('.js')).sort()
  const inputs = await Promise.all(
    names.map(async (name) => [name, hash(await readFile(join(import.meta.dirname, name)))])
  )
  for (const name of ['pg', 'libpg-query']) {
    const entry = fileURLToPath(import.meta.resolve(name))
    const root = dirname(dirname(entry))
    const paths = ['package.json']
    for (const directory of name === 'pg' ? ['lib', 'esm'] : ['wasm']) {
      for (const file of await readdir(join(root, directory), { recursive: true }))
        if (/\.(?:[mc]?js|wasm)$/u.test(file)) paths.push(join(directory, file))
    }
    for (const path of paths.sort()) inputs.push([name + '/' + path, hash(await readFile(join(root, path)))])
  }
  return identity(inputs)
}

export function encode(data: Payload | RecordData): Artifact {
  const bytes = Buffer.from(JSON.stringify(data) + '\n')
  return { bytes, sha256: hash(bytes) }
}

// Only an explicit requalification carries recovery authority. Reconstruct
// every pinned predecessor including its own earlier recovery evidence.
// An upgrade base or a serving caller never authorizes an interrupted claim.
function earlierMinor(data: Payload) {
  const ids = new Set<string>()
  const chain = data.recovery ?? []
  requireThat(Array.isArray(chain) && chain.length < 10000, 'ARTIFACT_PROOF', 'Invalid recovery history.')
  let last = 179999
  for (const [index, link] of chain.entries()) {
    const original = encode({ ...data, version: link.version, recovery: index ? chain.slice(0, index) : undefined })
    requireThat(
      Number.isSafeInteger(link.version) &&
        link.version > last &&
        link.version < data.version &&
        link.release === original.sha256,
      'ARTIFACT_PROOF',
      'Recovery must reproduce the original pinned release with only a PostgreSQL minor change.'
    )
    last = link.version
    ids.add(link.release)
  }
  return (writer: string) => ids.has(writer)
}

export function decode(artifact: Artifact) {
  // Copy before awaiting so a buffer retained by the caller cannot rewrite a
  // qualified command between its digest check and its execution.
  const bytes = Buffer.from(artifact.bytes)
  const digest = artifact.sha256
  requireThat(
    digestPattern.test(digest) && hash(bytes) === digest,
    'ARTIFACT_DIGEST',
    'Release bytes differ from the selected digest.'
  )
  let data: Payload | RecordData
  try {
    data = JSON.parse(utf8(bytes, 'release'))
  } catch {
    throw new MigrationError('ARTIFACT_PROOF', 'Expected an intact release archive.')
  }
  requireThat(data && typeof data === 'object', 'ARTIFACT_PROOF', 'Expected a release or consumer archive.')
  return { data, digest }
}

export function open(artifact: Artifact, requireProducer = true) {
  return verifyRelease(decode(artifact), requireProducer)
}

function validSources(sources: readonly Source[]) {
  return (
    Array.isArray(sources) &&
    sources.every(
      (source) => source && typeof source.file === 'string' && source.file.length && typeof source.sql === 'string'
    )
  )
}

function verifyBehavior(data: Behavior) {
  requireThat(
    validSources(data.queries) &&
      data.queries.every((item) => typeof item.signature === 'string' && digestPattern.test(item.signature)) &&
      validSources(data.checks) &&
      (data.exercises === undefined || validSources(data.exercises)) &&
      (data.generatedFiles === undefined || typeof data.generatedFiles === 'boolean'),
    'ARTIFACT_PROOF',
    'Missing or malformed release contracts.'
  )
}

async function verifyRelease({ data, digest }: ReturnType<typeof decode>, requireProducer: boolean) {
  requireThat(
    (data.format === 3 || (!requireProducer && (data.format === 1 || data.format === 2))) &&
      Number.isSafeInteger(data.version) &&
      data.version >= 180000 &&
      data.version < 190000 &&
      data.source &&
      /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(data.source.commit) &&
      typeof data.source.project === 'string' &&
      validSources(data.files) &&
      Array.isArray(data.starts) &&
      Array.isArray(data.checks) &&
      Array.isArray(data.queries) &&
      data.proof &&
      Array.isArray(data.proof.boundaries) &&
      digestPattern.test(data.application) &&
      (!requireProducer || data.producer === (await producer())),
    'ARTIFACT_VERSION',
    'Incompatible migration artifact or runner build.'
  )
  verifyBehavior(data)
  requireThat(
    data.format !== 3 ||
      (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(data.source.tree) &&
        [data.producer, data.schema, data.revision].every(
          (value) => typeof value === 'string' && digestPattern.test(value)
        ) &&
        (data.programs === undefined || validSources(data.programs)) &&
        (data.emptyBaseline === undefined || typeof data.emptyBaseline === 'boolean')),
    'ARTIFACT_PROOF',
    'Missing or invalid source, toolchain or projection evidence.'
  )
  requireThat(
    !requireProducer || (data.checks.length === 0 && !data.exercises?.length),
    'REMOVED_INPUT',
    'Only earlier retained releases may carry application checks and exercises.'
  )
  // beta.3 stored entire descriptors. Project them through the same
  // comparison as a new build before deriving the compact record.
  if (data.format === 1)
    for (const contract of data.contracts?.statements ?? []) contract.descriptor = requirements(contract.descriptor)
  const current = await history(data.files, data.prerequisites, data.environment)
  const { proof } = data
  requireThat(
    digestPattern.test(proof.initial) &&
      current.steps.length === proof.boundaries.length &&
      current.steps.every((step, i) => {
        const item = proof.boundaries[i]
        return (
          item?.key === step.key &&
          digestPattern.test(item.catalog) &&
          (step.execution.kind === 'concurrent-index' ? !!item.index : !item.index)
        )
      }),
    'ARTIFACT_PROOF',
    'Missing or invalid migration proof.'
  )
  if (proof.replays !== undefined || data.replayChanges !== undefined || data.replays !== undefined) {
    requireThat(
      Array.isArray(proof.replays) &&
        proof.replays.length > 0 &&
        Array.isArray(data.replayChanges) &&
        proof.replays.length === data.replayChanges.length &&
        new Set(proof.replays.map((entry) => entry?.source)).size === proof.replays.length &&
        proof.replays.every(
          (path) =>
            path &&
            digestPattern.test(path.source) &&
            digestPattern.test(path.initial) &&
            Array.isArray(path.boundaries) &&
            path.boundaries.length === current.steps.length &&
            proof.boundaries.every((b, i) => {
              const entry = path.boundaries[i]
              return entry?.key === b.key && digestPattern.test(entry.catalog) && entry.index === b.index
            })
        ),
      'ARTIFACT_PROOF',
      'Invalid catalog replay evidence.'
    )
    if (requireProducer || data.replays !== undefined) {
      requireThat(
        validSources(data.replays ?? []) &&
          data.replays?.length === proof.replays.length &&
          new Set(data.replays.map((r) => r.file)).size === data.replays.length,
        'ARTIFACT_PROOF',
        'Missing replay inputs.'
      )
      for (const [i, row] of data.replays.entries()) {
        requireThat(
          identity([row.file, row.sql]) === proof.replays[i]?.source && (await classify(row)).kind === 'transaction',
          'ARTIFACT_PROOF',
          'Replay source differs from the verified input.'
        )
      }
    }
  }
  const bases = data.bases ?? []
  requireThat(
    Array.isArray(bases) && bases.every((n) => Number.isSafeInteger(n) && n > 0 && n <= current.steps.length),
    'ARTIFACT_PROOF',
    'Invalid database starting position.'
  )
  const writers = data.writers ?? []
  if (data.format === 3) {
    const commits = data.baseCommits ?? []
    requireThat(
      Array.isArray(commits) &&
        commits.every((c) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(c.commit) && bases.includes(c.position)) &&
        bases.every((n) => commits.some((c) => c.position === n)),
      'ARTIFACT_PROOF',
      'Missing or invalid starting commit.'
    )
    requireThat(
      Array.isArray(writers) &&
        writers.every(
          (w) =>
            digestPattern.test(w.release) &&
            Number.isSafeInteger(w.position) &&
            w.position >= 0 &&
            w.position <= current.steps.length &&
            validPaths(w.paths) &&
            reproduced(proof, w)
        ),
      'ARTIFACT_PROOF',
      'The writer prefix does not reproduce the qualified catalog.'
    )
  }
  for (const start of data.starts) {
    requireThat(
      Number.isSafeInteger(start.position) &&
        start.position >= 0 &&
        start.position <= current.steps.length &&
        digestPattern.test(start.release) &&
        (data.format === 1 ||
          (start.application &&
            digestPattern.test(start.application) &&
            start.evidence &&
            digestPattern.test(start.evidence))) &&
        validSources(start.checks),
      'ARTIFACT_PROOF',
      'Invalid retained release.'
    )
  }
  for (const source of [...data.checks, ...data.starts.flatMap((start) => start.checks)]) {
    const nodes = await statements(source)
    requireThat(
      nodes.length === 1 && nodes[0] && 'SelectStmt' in nodes[0],
      'INVALID_CHECK',
      'Invalid release assertion.'
    )
  }
  const managed = catalogScope(data)
  const plan: VerifiedPlan = {
    digest,
    earlierMinor: earlierMinor(data),
    scope: scopeIdentity(data.source.project, managed),
    emptyBaseline: data.emptyBaseline === true,
    bases,
    writers,
    ...managed,
    replayChanges: data.replayChanges,
    version: data.version,
    history: current,
    checks: data.checks,
    queries: data.queries,
    starts: data.starts,
    proof,
    catalogChanges: data.catalogChanges,
  }
  return { plan, data }
}

export function evidence({ data, plan }: Awaited<ReturnType<typeof open>>): RecordData {
  return {
    format: 'consumer/1',
    release: plan.digest,
    application: data.application,
    project: data.source.project,
    externalSchemas: plan.externalSchemas ?? [],
    externalExtensions: plan.externalExtensions?.length ? plan.externalExtensions : undefined,
    externalRoutines: plan.externalRoutines?.length ? plan.externalRoutines : undefined,
    history: plan.history.digest,
    position: plan.history.steps.length,
    proof: identity(plan.proof),
    paths: data.replays?.map((r) => identity([r.file, r.sql])),
    queries: data.queries,
    generatedFiles: data.generatedFiles,
    checks: data.checks,
    exercises: data.exercises,
    contracts: data.contracts,
  }
}

/** Keep this smaller value while an application can still run. Pin its own
 * digest at the trusted builder. It cannot run migrations. */
export async function retain(artifact: Artifact): Promise<Artifact> {
  return encode(evidence(await open(artifact, false)))
}

export async function consumer(artifact: Artifact): Promise<Consumer> {
  const decoded = decode(artifact)
  const { data, digest } = decoded
  if (data.format !== 'consumer/1') {
    const record = evidence(await verifyRelease(decoded, false))
    return { ...record, digest: encode(record).sha256 }
  }
  verifyRecord(data)
  return { ...data, digest }
}

function validPaths(paths?: readonly string[]) {
  return (
    paths === undefined ||
    (Array.isArray(paths) &&
      paths.every((s) => typeof s === 'string' && digestPattern.test(s)) &&
      new Set(paths).size === paths.length)
  )
}

function verifyRecord(data: RecordData) {
  verifyBehavior(data)
  requireThat(
    typeof data.project === 'string' && Array.isArray(data.externalSchemas),
    'ARTIFACT_PROOF',
    'Missing consumer project or schema scope.'
  )
  catalogScope(data)
  requireThat(validPaths(data.paths), 'ARTIFACT_PROOF', 'Invalid retained paths.')
  if (data.upgrade !== undefined) {
    const upgrade = data.upgrade
    const pin = (value: string) => typeof value === 'string' && digestPattern.test(value)
    requireThat(
      upgrade &&
        [upgrade.from, upgrade.to, upgrade.prior].every(pin) &&
        Array.isArray(upgrade.paths) &&
        upgrade.paths.length &&
        upgrade.paths.every((path) => path && pin(path.before) && pin(path.after)),
      'ARTIFACT_PROOF',
      'Missing environment upgrade evidence.'
    )
  }
  requireThat(
    [data.release, data.application, data.history, data.proof].every((id) => digestPattern.test(id)) &&
      Number.isSafeInteger(data.position) &&
      data.position >= 0 &&
      Array.isArray(data.queries) &&
      Array.isArray(data.checks),
    'ARTIFACT_PROOF',
    'Invalid consumer evidence.'
  )
}

export async function writeArtifact(path: string, artifact: Artifact) {
  const bytes = Buffer.from(artifact.bytes)
  const copy = { sha256: artifact.sha256, bytes }
  const decoded = decode(copy)
  if (decoded.data.format === 'consumer/1') verifyRecord(decoded.data)
  else await verifyRelease(decoded, true)
  const current = await optionalFile(resolve(path))
  if (!current) await writeFile(path, bytes, { flag: 'wx' })
  else
    requireThat(current.equals(bytes), 'ARTIFACT_EXISTS', 'Choose a new output path. Existing releases are immutable.')
  return copy.sha256
}
