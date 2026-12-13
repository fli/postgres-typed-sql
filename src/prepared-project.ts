import { isUtf8 } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute, resolve } from 'node:path'
import { digest, portablePath, publish, type CacheSlot } from './artifact-io.js'
import { verifyInBatches } from './verify-inputs.js'
import type { ProjectAnalysis, PreparedProject, PreparedFile, QueryAnalysis } from './project-facts.js'
import type { QueryProject } from './query-project.js'

type Entry = [path: string, hash: string, runtimeBytes: number, declarationBytes: number]
interface Header {
  version: 2
  configIdentity: string
  files: Entry[]
}

export type PreparedSnapshot = ReturnType<typeof decode>

export async function createPrepared(analysis: ProjectAnalysis, slot: CacheSlot): Promise<PreparedSnapshot> {
  const chunks: Buffer[] = []
  const files = analysis.statements.map((s) => appendEntry(analysis.rootDir, s, chunks))
  const header: Header = { version: 2, configIdentity: analysis.configIdentity, files }
  const bytes = Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), ...chunks])
  const snapshot = decode(bytes, analysis.configIdentity, analysis.rootDir)
  await slot.write(bytes)
  return snapshot
}

interface Reader {
  paths(): string[]
  verify(index: number, content: Uint8Array): void
  read(index: number, content: string, declarations: boolean): string
}

function openReader(bytes: Buffer, identity: string): Reader {
  const addon = process.env.POSTGRES_TYPED_SQL_READER
  if (addon) {
    if (!isAbsolute(addon) || !addon.endsWith('.node'))
      throw new Error('POSTGRES_TYPED_SQL_READER requires an absolute .node path.')
    const binding: { Reader: new (bytes: Buffer, identity: string) => Reader } = createRequire(import.meta.url)(addon)
    return new binding.Reader(bytes, identity)
  }
  const end = bytes.indexOf(10)
  if (end < 0) throw new Error('Invalid prepared SQL header.')
  const header: Header = JSON.parse(bytes.toString('utf8', 0, end))
  if (header.version !== 2 || header.configIdentity !== identity || !Array.isArray(header.files))
    throw new Error('Prepared SQL project identity changed.')
  const entries = [] as { hash: string; start: number; middle: number; end: number }[]
  let offset = end + 1
  for (const [path, hash, runtime, types] of header.files) {
    if (
      typeof path !== 'string' ||
      typeof hash !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(hash) ||
      !Number.isSafeInteger(runtime) ||
      runtime <= 0 ||
      !Number.isSafeInteger(types) ||
      types <= 0
    )
      throw new Error('Invalid prepared SQL index.')
    const start = offset
    offset += runtime + types
    entries.push({ hash, start, middle: start + runtime, end: offset })
  }
  if (offset !== bytes.length) throw new Error('Invalid prepared SQL payload size.')
  function lookup(index: number, content: string | Uint8Array) {
    const entry = entries[index]
    if (!entry || digest(content) !== entry.hash) throw new Error('Prepared SQL source does not match.')
    return entry
  }

  return {
    paths: () => header.files.map(([path]) => path),
    verify: lookup,
    read(index, content, declarations) {
      const { start, middle, end } = lookup(index, content)
      return declarations ? bytes.toString('utf8', middle, end) : bytes.toString('utf8', start, middle)
    },
  }
}

function decode(bytes: Buffer, identity: string, root: string) {
  const reader = openReader(bytes, identity)
  const entries = new Map<string, number>()
  for (const [index, path] of reader.paths().entries()) {
    const source = resolve(root, path)
    if (portablePath(root, source) !== path || entries.has(source)) throw new Error('Invalid prepared SQL index.')
    entries.set(source, index)
  }
  function indexOf(source: string) {
    const index = entries.get(source)
    if (index === undefined) throw new Error(`Prepared SQL source does not match: ${source}`)
    return index
  }
  let sha256: string | undefined
  const prepared: PreparedProject = Object.freeze({
    configIdentity: identity,
    sources: Object.freeze([...entries.keys()]),
    compile(source: string, content: string) {
      return reader.read(indexOf(source), content, false)
    },
    declarations(source: string, content: string) {
      return reader.read(indexOf(source), content, true)
    },
    async write(file: string) {
      const path = resolve(file)
      await publish(path, bytes)
      sha256 ??= digest(bytes)
      return { file: path, sha256 }
    },
  })
  return { prepared, bytes, lookup: (source: string, content: Uint8Array) => reader.verify(indexOf(source), content) }
}

export async function readPrepared(project: QueryProject, options: PreparedFile): Promise<PreparedProject> {
  const bytes = await readFile(options.file)
  if (digest(bytes) !== options.sha256) throw new Error('Prepared SQL artifact digest mismatch.')
  return (await validatePrepared(project, bytes)).prepared
}

async function validatePrepared(project: QueryProject, bytes: Buffer) {
  const snapshot = decode(bytes, project.configIdentity, project.rootDir)
  const { prepared, lookup } = snapshot
  const verifyInventory = async () => {
    if (JSON.stringify((await project.sources()).toSorted()) !== JSON.stringify(prepared.sources.toSorted()))
      throw new Error('Prepared SQL inventory changed.')
  }
  await verifyInventory()
  await verifyInBatches(prepared.sources, async (path) => {
    const original = await readFile(path)
    if (!isUtf8(original)) throw new Error(`Invalid UTF-8 SQL input: ${path}`)
    lookup(path, original)
  })
  await verifyInventory()
  return snapshot
}

function appendEntry(root: string, s: QueryAnalysis, chunks: Buffer[]): Entry {
  if (!s.declarationText) throw new Error('SQL analysis has no declarations.')
  const runtime = Buffer.from(s.moduleText)
  const types = Buffer.from(s.declarationText)
  chunks.push(runtime, types)
  return [portablePath(root, s.source), s.sourceSha256, runtime.length, types.length]
}

// Refresh only a private cache, never a caller-supplied immutable artifact.
// Unchanged ranges stay binary so only changed analysis crosses the worker boundary.
export async function refreshPrepared(
  project: QueryProject,
  cached: PreparedSnapshot | Buffer,
  slot: CacheSlot,
  analyze: (paths: readonly string[]) => Promise<{ statements: QueryAnalysis[]; reused: number }>
) {
  let existing: PreparedSnapshot
  try {
    existing = Buffer.isBuffer(cached) ? decode(cached, project.configIdentity, project.rootDir) : cached
  } catch {
    return
  }
  const { bytes } = existing
  const paths = await project.sources()
  const changed = new Set<string>()
  await verifyInBatches(paths, async (path) => {
    const original = await readFile(path)
    if (!isUtf8(original)) throw new Error('Invalid UTF-8 SQL input: ' + path)
    try {
      existing.lookup(path, original)
    } catch {
      changed.add(path)
    }
  })
  if (!changed.size && paths.length === existing.prepared.sources.length) {
    if (JSON.stringify(paths) !== JSON.stringify(await project.sources()))
      throw new Error('Prepared SQL inventory changed.')
    return { snapshot: existing, misses: 0 }
  }
  const delta = changed.size ? await analyze(paths.filter((path) => changed.has(path))) : { statements: [], reused: 0 }
  const replacements = new Map(delta.statements.map((s) => [s.source, s]))
  const end = bytes.indexOf(10)
  const header: Header = JSON.parse(bytes.toString('utf8', 0, end))
  const original = new Map<string, { entry: Entry; bytes: Buffer }>()
  let offset = end + 1
  for (const entry of header.files) {
    const next = offset + entry[2] + entry[3]
    original.set(resolve(project.rootDir, entry[0]), { entry, bytes: bytes.subarray(offset, next) })
    offset = next
  }
  const parts: Buffer[] = []
  header.files = paths.map((path) => {
    const fresh = replacements.get(path)
    if (fresh) return appendEntry(project.rootDir, fresh, parts)
    const old = original.get(path)
    if (!old || changed.has(path)) throw new Error('Missing refreshed SQL source: ' + path)
    parts.push(old.bytes)
    return old.entry
  })
  const packed = Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), ...parts])
  const snapshot = await validatePrepared(project, packed)
  await slot.write(packed)
  return { snapshot, misses: changed.size - delta.reused }
}
