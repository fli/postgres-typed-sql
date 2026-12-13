import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { appendFile, readFile, stat } from 'node:fs/promises'
import { cacheSlot, digest, portablePath, publish } from './artifact-io.js'
import type { ProjectAnalysis, QueryAnalysis } from './project-facts.js'

// Byte lengths index the concatenated UTF-8 payload. The same sections back
// the whole-project index and each independently addressable archive object.
export const storedModules = new WeakMap<QueryAnalysis, Buffer>()
export const storedDeclarations = new WeakMap<QueryAnalysis, Buffer>()
const records = new WeakMap<QueryAnalysis, { entry: Entry; bytes: Buffer }>()
const fields = [
  'exports',
  'sqlSha256',
  'descriptor',
  'accessEvidence',
  'parameters',
  'moduleText',
  'declarationText',
] as const
type Entry = [relative: string, sha: string, ...lengths: number[]]
type Metadata = Pick<ProjectAnalysis, 'producer' | 'extensions' | 'postgresVersionNum' | 'version'>
type Header = Metadata & { format: 1; entries: Entry[] }

export function deepFreeze(value: unknown): void {
  if (!value || typeof value !== 'object') return
  for (const child of Object.values(value)) deepFreeze(child)
  Object.freeze(value)
}

function record(root: string, q: QueryAnalysis) {
  const saved = records.get(q)
  if (saved) return saved
  const entry: Entry = [portablePath(root, q.source), q.sourceSha256]
  const chunks: Buffer[] = []
  for (const field of fields) {
    const value = field === 'moduleText' || field === 'declarationText' ? q[field] : JSON.stringify(q[field])
    if (!value) throw new Error('Incomplete SQL analysis record.')
    const bytes = Buffer.from(value)
    entry.push(bytes.length)
    chunks.push(bytes)
  }
  const result = { entry, bytes: Buffer.concat(chunks) }
  records.set(q, result)
  return result
}

export function encodeLeaf(root: string, q: QueryAnalysis) {
  const { entry, bytes } = record(root, q)
  const header = Buffer.from(JSON.stringify(entry) + '\n')
  return {
    hash: createHash('sha256').update(header).update(bytes).digest('hex'),
    bytes: () => Buffer.concat([header, bytes]),
  }
}

function decodeRecord(root: string, entry: Entry, bytes: Buffer, offset: number) {
  const [path, sourceSha256, ...sizes] = entry
  const source = resolve(root, path)
  if (portablePath(root, source) !== path || sizes.length !== fields.length || !/^[0-9a-f]{64}$/u.test(sourceSha256))
    throw new Error('Invalid SQL analysis index.')
  const first = offset
  const query = { source, sourceSha256 } as QueryAnalysis
  for (const [i, field] of fields.entries()) {
    const length = sizes[i]
    if (!length || !Number.isSafeInteger(length) || length < 0 || offset + length > bytes.length)
      throw new Error('Invalid SQL analysis range.')
    const start = offset
    offset += length
    if (field === 'moduleText') storedModules.set(query, bytes.subarray(start, offset))
    if (field === 'declarationText') storedDeclarations.set(query, bytes.subarray(start, offset))
    let value: unknown
    Object.defineProperty(query, field, {
      enumerable: true,
      get() {
        if (value === undefined) {
          const text = bytes.toString('utf8', start, start + length)
          value = field === 'moduleText' || field === 'declarationText' ? text : JSON.parse(text)
          deepFreeze(value)
        }
        return value
      },
    })
  }
  records.set(query, { entry, bytes: bytes.subarray(first, offset) })
  return { query: Object.freeze(query), offset }
}

export function decodeLeaf(root: string, bytes: Buffer) {
  const end = bytes.indexOf(10)
  if (end < 0) throw new Error('Missing SQL record header.')
  const { query, offset } = decodeRecord(root, JSON.parse(bytes.toString('utf8', 0, end)), bytes, end + 1)
  if (offset !== bytes.length) throw new Error('Unexpected SQL record length.')
  return query
}

// Each append is independently framed and checksummed. A racing compactor can
// discard a hint, but inventory and source validation always run on restoration.
const maxJournal = 4 * 1024 * 1024
const maxFrames = 64
export function analysisIndex(directory: string, identity: string) {
  return {
    slot: cacheSlot(directory, identity, identity, 'facts'),
    journal: join(directory, digest(identity) + '.journal'),
    base: '',
    size: 0,
    frames: 0,
  }
}
type Index = ReturnType<typeof analysisIndex>

export async function appendIndex(
  index: Index,
  root: string,
  changes: readonly QueryAnalysis[],
  removed: readonly string[]
) {
  if (!index.base || index.frames >= maxFrames || changes.length + removed.length > 64) return false
  if (!changes.length && !removed.length) return true
  const rows = changes.map((q) => record(root, q))
  const payload = Buffer.concat([
    Buffer.from(JSON.stringify([rows.map((row) => row.entry), removed.map((path) => portablePath(root, path))]) + '\n'),
    ...rows.map((row) => row.bytes),
  ])
  const length = Buffer.alloc(4)
  length.writeUInt32LE(payload.length)
  const frame = Buffer.concat([Buffer.from('pts-1 ' + index.base + ' ' + digest(payload) + '\n'), length, payload])
  if (index.size + frame.length > maxJournal) return false
  try {
    await appendFile(index.journal, frame, { mode: 0o600 })
    index.size += frame.length
    index.frames++
    return true
  } catch {
    return false
  }
}

async function replay(index: Index, root: string, statements: QueryAnalysis[]) {
  const info = await stat(index.journal).catch(() => undefined)
  if (!info?.size) return statements
  index.size = info.size
  if (info.size > maxJournal) return statements
  const bytes = await readFile(index.journal)
  const results = new Map(statements.map((q) => [q.source, q]))
  let pos = 0
  try {
    while (pos < bytes.length) {
      if (++index.frames > maxFrames) break
      const prefix = bytes.toString('ascii', pos, pos + 136)
      const length = bytes.readUInt32LE(pos + 136)
      const payload = bytes.subarray(pos + 140, pos + 140 + length)
      if (length !== payload.length || prefix !== 'pts-1 ' + index.base + ' ' + digest(payload) + '\n')
        throw new Error('Invalid SQL journal.')
      const end = payload.indexOf(10)
      if (end < 0) throw new Error('Missing SQL journal header.')
      const [entries, removed]: [Entry[], string[]] = JSON.parse(payload.toString('utf8', 0, end))
      for (const path of removed) results.delete(resolve(root, path))
      let offset = end + 1
      for (const entry of entries) {
        const row = decodeRecord(root, entry, payload, offset)
        results.set(row.query.source, row.query)
        offset = row.offset
      }
      if (offset !== length) throw new Error('Invalid SQL journal size.')
      pos += 140 + length
    }
    return [...results.values()]
  } catch {
    index.frames = maxFrames
    return statements
  }
}

export async function writeIndex(index: Index, project: ProjectAnalysis) {
  const { producer, version, postgresVersionNum, extensions } = project
  const chunks: Buffer[] = []
  const header: Header = { format: 1, producer, version, postgresVersionNum, extensions, entries: [] }
  for (const q of project.statements) {
    if (!storedDeclarations.has(q) && !q.declarationText) return
    const { entry, bytes } = record(project.rootDir, q)
    header.entries.push(entry)
    chunks.push(bytes)
  }
  const bytes = Buffer.from(JSON.stringify(header))
  index.base = digest(bytes)
  index.size = index.frames = 0
  await index.slot.write(Buffer.concat([bytes, Buffer.from('\n'), ...chunks]))
  // Empty the old journal atomically. Stale frames from a different base are ignored.
  await publish(index.journal, Buffer.alloc(0)).catch(() => {})
}

export async function readIndex(index: Index, rootDir: string, include: readonly string[]) {
  const bytes = await index.slot.read()
  index.size = index.frames = 0
  if (!bytes) return
  try {
    const end = bytes.indexOf(10)
    if (end < 0) return
    const { entries, format, ...metadata }: Header = JSON.parse(bytes.toString('utf8', 0, end))
    if (format !== 1 || !Array.isArray(entries)) return
    deepFreeze(metadata)
    let offset = end + 1
    const statements: QueryAnalysis[] = []
    for (const entry of entries) {
      const result = decodeRecord(rootDir, entry, bytes, offset)
      statements.push(result.query)
      offset = result.offset
    }
    if (offset !== bytes.length) return
    index.base = digest(bytes.subarray(0, end))
    return {
      ...metadata,
      rootDir,
      include: Object.freeze([...include]),
      statements: await replay(index, rootDir, statements),
    }
  } catch {
    return
  }
}
