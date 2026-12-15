import { readFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { digest, portablePath, publish } from './artifact-io.js'
import { encodeLeaf, decodeLeaf } from './analysis-index.js'
import { createPrepared } from './prepared-project.js'
import { mapInBatches } from './verify-inputs.js'
import type { PreparedFile, PreparedOutput, QueryAnalysis } from './project-facts.js'

export interface AnalysisRevision {
  readonly revision: string
  readonly configIdentity: string
  readonly sources: readonly string[]
  /** Read the immutable analysis at this revision. */
  analysis(absolutePath: string): QueryAnalysis
  compile(absolutePath: string, content: string): string
  declarations(absolutePath: string, content: string): string
  /** Export a portable pack, including the complete inventory. */
  write(file: string, output?: PreparedOutput): Promise<PreparedFile>
  /** Publish immutable nodes first, then the root. Retain the digest separately. */
  archive(directory: string, options?: { appendOnly?: boolean }): Promise<string>
}

const published = new WeakMap<object, string>()
interface Leaf {
  query: QueryAnalysis
  hash: string
}
interface Bucket {
  entries: Map<string, Leaf>
  hash: string
  bytes: Uint8Array
}
interface Tree {
  buckets: (Bucket | undefined)[]
  snapshot: AnalysisRevision
}

function objectPath(directory: string, hash: string) {
  if (!/^[0-9a-f]{64}$/u.test(hash)) throw new Error('Invalid SQL object digest.')
  return join(directory, hash.slice(0, 2), hash + '.ptsobj')
}
async function readObject(directory: string, hash: string) {
  const bytes = await readFile(objectPath(directory, hash))
  if (digest(bytes) !== hash) throw new Error('SQL revision digest mismatch.')
  return bytes
}
async function load(directory: string, hash: string) {
  return JSON.parse((await readObject(directory, hash)).toString('utf8'))
}
function partition(key: string) {
  return Number.parseInt(digest(key).slice(0, 2), 16)
}
function makeBucket(entries: Map<string, Leaf>) {
  const bytes = Buffer.from(JSON.stringify([...entries.keys()].sort().map((k) => [k, entries.get(k)?.hash])))
  return { entries, bytes, hash: digest(bytes) }
}

// A write copies only the buckets containing changed sources. Nothing reachable
// from an earlier snapshot is mutated. The root always has 256 slots.
export function revise(
  root: string,
  identity: string,
  previous: Tree | undefined,
  changes: readonly QueryAnalysis[],
  removed: readonly string[]
): Tree {
  const buckets = previous?.buckets.slice() ?? Array<Bucket | undefined>(256).fill(undefined)
  const dirty = new Map<number, Map<string, Leaf>>()
  const pathKey = (source: string) => {
    if (!isAbsolute(source) || resolve(source) !== source) throw new Error('Expected a normalized absolute SQL path.')
    return portablePath(root, source)
  }
  function edit(key: string) {
    const index = partition(key)
    let entries = dirty.get(index)
    if (!entries) {
      entries = new Map(buckets[index]?.entries)
      dirty.set(index, entries)
    }
    return entries
  }
  for (const source of removed) {
    const key = pathKey(source)
    edit(key).delete(key)
  }
  for (const query of changes) {
    const key = pathKey(query.source)
    if (previous?.buckets[partition(key)]?.entries.get(key)?.query.sourceSha256 === query.sourceSha256) continue
    edit(key).set(key, { query, hash: encodeLeaf(root, query).hash })
  }
  if (previous && !dirty.size) return previous
  for (const [index, entries] of dirty) buckets[index] = entries.size ? makeBucket(entries) : undefined
  const rootBytes = Buffer.from(JSON.stringify([1, identity, buckets.map((b) => b?.hash ?? null)]))
  const revision = digest(rootBytes)
  let inventory: readonly string[] | undefined
  function lookup(source: string, text?: string) {
    const key = pathKey(source)
    const q = buckets[partition(key)]?.entries.get(key)?.query
    if (!q || (text !== undefined && q.sourceSha256 !== digest(text)))
      throw new Error('SQL revision source does not match: ' + source)
    return q
  }
  const snapshot: AnalysisRevision = Object.freeze({
    revision,
    configIdentity: identity,
    get sources() {
      return (inventory ??= Object.freeze(
        buckets.flatMap((b) => (b ? [...b.entries.values()].map((l) => l.query.source) : [])).sort()
      ))
    },
    analysis: (source: string) => lookup(source),
    compile: (path: string, content: string) => lookup(path, content).moduleText,
    declarations(path: string, content: string) {
      const value = lookup(path, content).declarationText
      if (!value) throw new Error('Missing SQL declarations.')
      return value
    },
    async write(file: string, output?: PreparedOutput) {
      const { prepared } = await createPrepared(
        {
          configIdentity: identity,
          rootDir: root,
          statements: snapshot.sources.map((source) => lookup(source)),
        },
        undefined,
        output
      )
      return prepared.write(file)
    },
    async archive(directory: string, options?: { appendOnly?: boolean }) {
      directory = resolve(directory)
      // Immutable archive directories are append-only. Another process can
      // consume a root as soon as it appears, even during concurrent updates.
      const save = async (hash: string, bytes: () => Uint8Array) => {
        const file = objectPath(directory, hash)
        const saved = await readFile(file).catch(() => undefined)
        if (!saved || digest(saved) !== hash) await publish(file, bytes())
      }
      const known = (node: object) => options?.appendOnly && published.get(node) === directory
      const nodes = buckets.filter((b) => b !== undefined).filter((b) => !known(b))
      await mapInBatches(
        nodes.flatMap((b) => [...b.entries.values()]).filter((leaf) => !known(leaf)),
        async (leaf) => {
          await save(leaf.hash, () => encodeLeaf(root, leaf.query).bytes())
          published.set(leaf, directory)
        }
      )
      await mapInBatches(nodes, async (b) => {
        await save(b.hash, () => b.bytes)
        published.set(b, directory)
      })
      await save(revision, () => rootBytes)
      return revision
    },
  })
  return { buckets, snapshot }
}

/** Access by trusted revision, independent of live files and database state. */
export async function openAnalysisSnapshot(directory: string, revision: string, rootDir: string) {
  const root = resolve(rootDir)
  directory = resolve(directory)
  const [version, configIdentity, buckets] = (await load(directory, revision)) as [number, string, (string | null)[]]
  if (version !== 1 || !Array.isArray(buckets) || buckets.length !== 256 || !/^[a-f0-9]{64}$/u.test(configIdentity))
    throw new Error('Invalid SQL revision.')
  const loaded = new Map<string, Map<string, string>>()
  const decoded = new Map<string, QueryAnalysis>()
  return Object.freeze({
    revision,
    configIdentity,
    async analysis(source: string): Promise<QueryAnalysis> {
      if (!isAbsolute(source) || resolve(source) !== source) throw new Error('Expected a normalized absolute SQL path.')
      const hit = decoded.get(source)
      if (hit) return hit
      const key = portablePath(root, source)
      const bucket = buckets[partition(key)]
      if (!bucket) throw new Error('Unknown SQL revision source: ' + source)
      let index = loaded.get(bucket)
      if (!index) {
        index = new Map((await load(directory, bucket)) as [string, string][])
        loaded.set(bucket, index)
      }
      const leaf = index.get(key)
      if (!leaf) throw new Error('Unknown SQL revision source: ' + source)
      const query = decodeLeaf(root, await readObject(directory, leaf))
      if (query.source !== source) throw new Error('Incorrect SQL revision path.')
      decoded.set(source, query)
      return query
    },
  })
}
