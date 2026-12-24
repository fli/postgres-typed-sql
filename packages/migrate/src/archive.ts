import {
  consumer,
  decode,
  digestPattern,
  encode,
  open,
  producer,
  retain as compact,
  type Artifact,
  type RecordData,
  evidence,
  type Payload,
} from './artifact.js'
import { flow } from './flow.js'
import { revision } from './git.js'
import { commitId, exact, list, nonempty, policy } from './input.js'
import { identity, MigrationError, requireThat } from './io.js'
import type { ProjectOptions } from './project.js'
import { qualify as buildRelease } from './release.js'

const provenance: unique symbol = Symbol('archive')
type Query = Readonly<{ file: string; sql: string; signature: string }>

/** A boundary belongs to one opened archive or build. Positions alone never select a rehearsal. */
export interface Start {
  readonly [provenance]: 'start'
  readonly position: number
  readonly baseline: boolean
  readonly commits: readonly string[]
  readonly writers: readonly string[]
  readonly consumers: readonly string[]
}

interface Evidence extends Artifact {
  readonly [provenance]: 'verified'
  readonly release: string
  readonly application: string
  readonly project: string
  readonly position: number
  readonly history: string
  readonly externalSchemas: readonly string[]
  readonly externalExtensions: readonly string[]
  readonly externalRoutines: readonly string[]
  readonly generatedFiles: boolean
  readonly queries: readonly Query[]
}

interface Full extends Evidence {
  readonly source: Readonly<Payload['source']>
  readonly version: number
  readonly producer: string
  readonly schema: string
  readonly revision: string
  readonly compatibility: string
  readonly replays: readonly string[]
  readonly starts: readonly Start[]
  readonly consumers: readonly Readonly<{
    release: string
    application?: string
    evidence?: string
    position: number
  }>[]
}

export type Build = Full & { readonly kind: 'build' }
export type Release = Full & { readonly kind: 'release' }
export type HistoricalRelease = Full & { readonly kind: 'historical' }
export type ConsumerArchive = Evidence & { readonly kind: 'consumer' }
export type Archive = Release | HistoricalRelease | ConsumerArchive
export type Writer = Release | HistoricalRelease

export type DatabaseStart =
  | { readonly commit: string; readonly writer?: never }
  | { readonly writer: Writer; readonly commit?: never }

export interface Qualification extends ProjectOptions {
  readonly root: string
  readonly commit: string
  readonly application: string
  readonly externalSchemas?: readonly string[]
  readonly externalExtensions?: readonly string[]
  readonly externalRoutines?: readonly string[]
  readonly starts?: readonly DatabaseStart[]
  readonly consumers?: readonly Archive[]
  readonly url?: never
  readonly target?: never
}

const verified = new WeakMap<object, Artifact>()

export function artifact(value: Archive | Build, ...kinds: (Archive | Build)['kind'][]) {
  const raw = verified.get(value)
  requireThat(
    raw && kinds.includes(value.kind),
    'ARCHIVE_KIND',
    'Expected a verified ' + kinds.join(' or ') + '. Open the independently pinned archive first.'
  )
  return raw
}

function seal<T extends object>(value: T, raw: Artifact) {
  const result = Object.freeze({
    ...value,
    [provenance]: 'verified' as const,
    sha256: raw.sha256,
    get bytes() {
      return Buffer.from(raw.bytes)
    },
  })
  verified.set(result, raw)
  return result
}

function boundaries(data: Payload): readonly Start[] {
  const positions = new Map<number, { commits: Set<string>; writers: Set<string>; consumers: Set<string> }>()
  function at(n: number) {
    let p = positions.get(n)
    if (!p) {
      p = { commits: new Set(), writers: new Set(), consumers: new Set() }
      positions.set(n, p)
    }
    return p
  }
  if (data.emptyBaseline) at(1)
  for (const n of data.bases ?? []) at(n)
  for (const item of data.baseCommits ?? []) at(item.position).commits.add(item.commit)
  for (const item of data.writers ?? []) at(item.position).writers.add(item.release)
  for (const item of data.starts) at(item.position).consumers.add(item.release)
  return Object.freeze(
    [...positions]
      .sort(([a], [b]) => a - b)
      .map(([position, entry]) => {
        const commits = Object.freeze([...entry.commits])
        return Object.freeze({
          [provenance]: 'start' as const,
          position,
          baseline: position === 1 && data.emptyBaseline === true,
          commits,
          writers: Object.freeze([...entry.writers]),
          consumers: Object.freeze([...entry.consumers]),
        })
      })
  )
}

function summary(record: RecordData) {
  const { release, application, project, history, position } = record
  return {
    release,
    application,
    project,
    history,
    position,
    generatedFiles: record.generatedFiles === true,
    externalSchemas: Object.freeze([...record.externalSchemas]),
    externalExtensions: Object.freeze([...(record.externalExtensions ?? [])]),
    externalRoutines: Object.freeze([...(record.externalRoutines ?? [])]),
    queries: Object.freeze(record.queries.map(({ file, sql, signature }) => Object.freeze({ file, sql, signature }))),
  }
}

async function full<K extends 'build' | 'release' | 'historical'>(
  kind: K,
  raw: Artifact
): Promise<Full & { readonly kind: K }> {
  const checked = await open(raw, kind !== 'historical')
  const { data } = checked
  const { source, version, producer, schema, revision } = data
  const metadata = {
    ...summary(evidence(checked)),
    kind,
    source: Object.freeze({ ...source }),
    version,
    producer,
    schema,
    revision,
    compatibility: identity([data.queries, data.checks, data.exercises ?? [], data.contracts]),
    replays: Object.freeze((data.replays ?? []).map((r) => r.file)),
    starts: boundaries(data),
    consumers: Object.freeze(
      data.starts.map(({ release, position, application, evidence }) =>
        Object.freeze({ release, position, application, evidence })
      )
    ),
  }
  return seal(metadata, raw)
}

async function record(raw: Artifact): Promise<ConsumerArchive> {
  return seal({ ...summary(await consumer(raw)), kind: 'consumer' as const }, raw)
}

export async function openArchive(sha256: string, bytes: Uint8Array): Promise<Archive> {
  const state = flow('Archive', 'supplied', {
    supplied: { digest: 'verified', fail: 'rejected' },
    verified: { current: 'release', prior: 'historical', compact: 'consumer', fail: 'rejected' },
    rejected: {},
    release: {},
    historical: {},
    consumer: {},
  })
  try {
    requireThat(
      typeof sha256 === 'string' && digestPattern.test(sha256) && bytes instanceof Uint8Array,
      'ARTIFACT_DIGEST',
      'Supply an independent SHA-256 and archive bytes.'
    )
    const raw = { sha256, bytes: Buffer.from(bytes) }
    const { data } = decode(raw)
    state.go('digest')
    if (data.format === 'consumer/1') {
      const result = await record(raw)
      state.go('compact')
      return result
    }
    const current = data.format === 3 && data.producer === (await producer())
    const result = await full(current ? 'release' : 'historical', raw)
    state.go(current ? 'current' : 'prior')
    return result
  } catch (error) {
    state.go('fail')
    if (error instanceof TypeError) throw new MigrationError('ARTIFACT_PROOF', 'Malformed archive evidence.', error)
    throw error
  }
}

export async function retain(release: Writer | Build) {
  return record(await compact(artifact(release, 'release', 'historical', 'build')))
}

export async function qualify(input: Qualification): Promise<Build> {
  exact(
    input,
    [
      'root',
      'commit',
      'application',
      'externalSchemas',
      'externalExtensions',
      'externalRoutines',
      'starts',
      'consumers',
      'generatedFiles',
      'programs',
    ],
    'qualification'
  )
  const root = nonempty(input.root, 'project root')
  const ref = commitId(input.commit)
  const application = input.application
  requireThat(
    typeof application === 'string' && digestPattern.test(application),
    'APPLICATION_DIGEST',
    'Pin the application artifact SHA-256.'
  )
  const options = policy(input)
  const externalSchemas =
    input.externalSchemas === undefined ? undefined : list(input.externalSchemas, 'external schema names')
  const externalExtensions =
    input.externalExtensions === undefined ? undefined : list(input.externalExtensions, 'external extension names')
  const externalRoutines =
    input.externalRoutines === undefined ? undefined : list(input.externalRoutines, 'external routine digests')
  const writers: Artifact[] = []
  const base: string[] = []
  for (const start of list(input.starts, 'database starts')) {
    exact(start, ['writer', 'commit'], 'database start')
    requireThat(
      Object.keys(start).length === 1,
      'UNQUALIFIED_START',
      'Choose a starting commit or the verified writer.'
    )
    if (start.writer !== undefined) writers.push(artifact(start.writer, 'release', 'historical'))
    else {
      requireThat(start.commit, 'UNQUALIFIED_START', 'Expected a starting commit.')
      base.push(commitId(start.commit))
    }
  }
  const from = list(input.consumers, 'retained consumers').map((item) =>
    artifact(item, 'consumer', 'historical', 'release')
  )
  for (const commit of new Set([ref, ...base]))
    requireThat((await revision(root, commit)) === commit, 'INVALID_COMMIT', 'Use an immutable commit, not a tag.')
  const raw = await buildRelease(root, {
    ref,
    application,
    base,
    writers,
    from,
    externalSchemas,
    externalExtensions,
    externalRoutines,
    ...options,
  })
  return full('build', raw)
}

// Resolve content by its original digest. No substitute commit, app,
// positional SQL, writer or serving inventory may be supplied here.
export interface Requalification {
  readonly root: string
  readonly release: Release
  readonly resolve?: (digest: string) => Promise<Uint8Array>
}

export async function requalify(input: Requalification): Promise<Build> {
  exact(input, ['root', 'release', 'resolve'], 'minor requalification')
  const { root, release, resolve } = input
  nonempty(root, 'project root')
  requireThat(resolve === undefined || typeof resolve === 'function', 'ARGUMENT', 'Expected an archive resolver.')
  const original = artifact(release, 'release')
  const { data } = await open(original)
  const restore = async (digest: string) => {
    requireThat(
      typeof resolve === 'function',
      'MISSING_EVIDENCE',
      'Provide a digest resolver for prior writer and consumer evidence.'
    )
    return openArchive(digest, await resolve(digest))
  }
  const starts: DatabaseStart[] = (data.baseCommits ?? []).map(({ commit }) => ({ commit }))
  for (const item of data.writers ?? []) {
    const writer = await restore(item.release)
    requireThat(writer.kind !== 'consumer', 'ARCHIVE_KIND', 'The database writer requires its full archive.')
    starts.push({ writer })
  }
  const consumers: Archive[] = []
  for (const item of data.starts) {
    requireThat(item.evidence, 'MISSING_EVIDENCE', 'Missing consumer archive digest.')
    consumers.push(await restore(item.evidence))
  }
  const rebuilt = await qualify({
    root,
    commit: data.source.commit,
    application: data.application,
    externalSchemas: data.externalSchemas,
    externalExtensions: data.externalExtensions,
    externalRoutines: data.externalRoutines,
    programs: data.programs,
    generatedFiles: data.generatedFiles,
    starts,
    consumers,
  })
  const fresh = artifact(rebuilt, 'build')
  requireThat(rebuilt.version >= data.version, 'SERVER_VERSION', 'A qualified minor cannot move backwards.')
  const expected = encode({ ...data, version: rebuilt.version, recovery: undefined })
  requireThat(
    fresh.sha256 === expected.sha256,
    'REQUALIFICATION_CHANGED',
    'The pinned inputs, producer, engine evidence or catalog boundaries changed.'
  )
  if (rebuilt.version === data.version) return full('build', original)
  const recovery = [...(data.recovery ?? []), { version: data.version, release: original.sha256 }]
  return full('build', encode({ ...data, version: rebuilt.version, recovery }))
}
