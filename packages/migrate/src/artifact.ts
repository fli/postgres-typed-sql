import { readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scope, type CatalogChanges } from './catalog.js'
import { requirements, type Contracts } from './contracts.js'
import { history, statements, type Source } from './history.js'
import { hash, identity, optionalFile, requireThat, utf8 } from './io.js'
import type { Probe } from './probes.js'
import type { Proof, VerifiedPlan } from './runner.js'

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

export interface Payload extends Behavior {
  format: 1 | 2
  externalSchemas?: readonly string[]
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
interface RecordData extends Behavior {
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

// The ledger already pins *all* the bytes of the unfinished release. On
// a provider minor update, test whether changing just server_version_num
// reproduces that SHA-256. Never project caller IDs or normal upgrade bases.
// Called only after checking the actual server against the new qualification.
function earlierMinor(data: Payload) {
  const seen = new Set<string>()
  let version = data.version
  return (writer: string) => {
    if (seen.has(writer)) return true
    if (!digestPattern.test(writer)) return false
    while (version > 180000) {
      const id = encode({ ...data, version: --version }).sha256
      seen.add(id)
      if (id === writer) return true
    }
    return false
  }
}

function decode(artifact: Artifact) {
  // Copy before awaiting so a buffer retained by the caller cannot rewrite a
  // qualified command between its digest check and its execution.
  const bytes = Buffer.from(artifact.bytes)
  const digest = artifact.sha256
  requireThat(
    digestPattern.test(digest) && hash(bytes) === digest,
    'ARTIFACT_DIGEST',
    'Release bytes differ from the selected digest.'
  )
  const data: Payload | RecordData = JSON.parse(utf8(bytes, 'release'))
  return { data, digest }
}

export function open(artifact: Artifact, requireProducer = true) {
  return verifyRelease(decode(artifact), requireProducer)
}

async function verifyRelease({ data, digest }: ReturnType<typeof decode>, requireProducer: boolean) {
  requireThat(
    (data.format === 2 || (!requireProducer && data.format === 1)) &&
      digestPattern.test(data.application) &&
      (!requireProducer || data.producer === (await producer())),
    'ARTIFACT_VERSION',
    'Incompatible migration artifact or runner build.'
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
  const current = await history(data.files)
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
  const bases = data.bases ?? []
  requireThat(
    Array.isArray(bases) && bases.every((n) => Number.isSafeInteger(n) && n > 0 && n <= current.steps.length),
    'ARTIFACT_PROOF',
    'Invalid database starting position.'
  )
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
        Array.isArray(start.checks),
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
  const externalSchemas = scope(data.externalSchemas)
  const plan: VerifiedPlan = {
    digest,
    earlierMinor: earlierMinor(data),
    scope: identity([data.source.project, externalSchemas]),
    emptyBaseline: data.emptyBaseline === true,
    bases,
    externalSchemas,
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

function evidence({ data, plan }: Awaited<ReturnType<typeof open>>): RecordData {
  return {
    format: 'consumer/1',
    release: plan.digest,
    application: data.application,
    project: data.source.project,
    externalSchemas: plan.externalSchemas ?? [],
    history: plan.history.digest,
    position: plan.history.steps.length,
    proof: identity(plan.proof),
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

function verifyRecord(data: RecordData) {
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

export async function readArtifact(path: string, sha256: string): Promise<Artifact> {
  const artifact = { bytes: await readFile(path), sha256 }
  const decoded = decode(artifact)
  if (decoded.data.format === 'consumer/1') verifyRecord(decoded.data)
  else await verifyRelease(decoded, false)
  return artifact
}

export async function describeRelease(artifact: Artifact) {
  const { plan, data } = await open(artifact, false)
  return {
    digest: plan.digest,
    source: data.source,
    application: data.application,
    producer: data.producer,
    version: data.version,
    position: plan.history.steps.length,
    externalSchemas: data.externalSchemas,
    bases: data.bases ?? [],
    history: plan.history.digest,
    revision: data.revision,
    schema: data.schema,
    generatedFiles: data.generatedFiles,
    compatibility: identity([data.queries, data.checks, data.exercises ?? [], data.contracts]),
    starts: data.starts.map(({ position, release, application, evidence }) => ({
      position,
      release,
      application,
      evidence,
    })),
  }
}

/** Query SQL after parameter rewriting. Works for both full and compact
 * archives. Freezing the copy keeps host role tests independent of the plan. */
export async function releaseQueries(artifact: Artifact) {
  const { queries } = await consumer(artifact)
  return Object.freeze(queries.map(({ file, sql, signature }) => Object.freeze({ file, sql, signature })))
}
