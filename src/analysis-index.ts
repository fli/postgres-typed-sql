import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { portablePath, type CacheSlot } from './artifact-io.js'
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

export async function writeIndex(slot: CacheSlot, project: ProjectAnalysis) {
  const { producer, version, postgresVersionNum, extensions } = project
  const chunks: Buffer[] = []
  const header: Header = { format: 1, producer, version, postgresVersionNum, extensions, entries: [] }
  for (const q of project.statements) {
    if (!storedDeclarations.has(q) && !q.declarationText) return
    const { entry, bytes } = record(project.rootDir, q)
    header.entries.push(entry)
    chunks.push(bytes)
  }
  await slot.write(Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), ...chunks]))
}

export async function readIndex(slot: CacheSlot, rootDir: string, include: readonly string[]) {
  const bytes = await slot.read()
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
    return { ...metadata, rootDir, include: Object.freeze([...include]), statements }
  } catch {
    return
  }
}
