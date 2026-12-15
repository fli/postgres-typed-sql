import { lifecycle } from './lifecycle.js'
import { storedModules, storedDeclarations } from './analysis-index.js'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { digest, portablePath, publish, type CacheSlot } from './artifact-io.js'
import { nativeReader, sourceHashes, inventoryAt, type ScanBoundary, type Reader } from './project-files.js'
import type { ProjectAnalysis, PreparedProject, PreparedFile, PreparedOutput, QueryAnalysis } from './project-facts.js'
import type { QueryProject } from './query-project.js'

type Entry = [path: string, hash: string, runtimeBytes: number, declarationBytes: number]
interface Header {
  version: 2 | 3
  output?: Exclude<PreparedOutput, 'both'>
  configIdentity: string
  files: Entry[]
}

export type PreparedSnapshot = ReturnType<typeof decode>

export async function createPrepared(
  analysis: Pick<ProjectAnalysis, 'configIdentity' | 'rootDir' | 'statements'>,
  slot?: CacheSlot,
  output: PreparedOutput = 'both'
): Promise<PreparedSnapshot> {
  const chunks: Buffer[] = []
  const files = analysis.statements.map((s) => appendEntry(analysis.rootDir, s, chunks, output))
  const header: Header = {
    ...(output === 'both' ? { version: 2 as const } : { version: 3 as const, output }),
    configIdentity: analysis.configIdentity,
    files,
  }
  const bytes = Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), ...chunks])
  const snapshot = decode(bytes, analysis.configIdentity, analysis.rootDir)
  await slot?.write(bytes)
  return snapshot
}

function openReader(bytes: Buffer, identity: string, header: Header): Reader {
  if (
    header.version === 3
      ? header.output !== 'runtime' && header.output !== 'declarations'
      : header.version !== 2 || header.output !== undefined
  )
    throw new Error('Invalid prepared SQL header.')
  const binding = header.version === 2 && nativeReader()
  if (binding) return new binding.Reader(bytes, identity)
  const end = bytes.indexOf(10)
  if (end < 0) throw new Error('Invalid prepared SQL header.')
  if (header.configIdentity !== identity || !Array.isArray(header.files))
    throw new Error('Prepared SQL project identity changed.')
  const entries = [] as { hash: string; start: number; middle: number; end: number }[]
  let offset = end + 1
  for (const [path, hash, runtime, types] of header.files) {
    if (
      typeof path !== 'string' ||
      typeof hash !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(hash) ||
      !Number.isSafeInteger(runtime) ||
      (header.output === 'declarations' ? runtime !== 0 : runtime <= 0) ||
      !Number.isSafeInteger(types) ||
      (header.output === 'runtime' ? types !== 0 : types <= 0)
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
      if (declarations ? middle === end : start === middle)
        throw new Error('Requested output is absent from this SQL artifact.')
      return declarations ? bytes.toString('utf8', middle, end) : bytes.toString('utf8', start, middle)
    },
  }
}

function artifact(start: 'encoded' | 'received') {
  return lifecycle(
    'PreparedReader',
    {
      received: { verified: 'encoded', reject: 'refused' },
      encoded: { decoded: 'ready', reject: 'refused' },
      ready: {
        compile: 'ready',
        declarations: 'ready',
        mismatch: 'ready',
        publish: 'ready',
        written: 'ready',
        error: 'ready',
      },
      refused: {},
    },
    start
  )
}

function decode(bytes: Buffer, identity: string, root: string, life = artifact('encoded')) {
  try {
    return openSnapshot(bytes, identity, root, life)
  } catch (error) {
    life.step('reject')
    throw error
  }
}

function openSnapshot(bytes: Buffer, identity: string, root: string, life: ReturnType<typeof artifact>) {
  const end = bytes.indexOf(10)
  if (end < 0) throw new Error('Invalid prepared SQL header.')
  const header: Header = JSON.parse(bytes.toString('utf8', 0, end))
  const reader = openReader(bytes, identity, header)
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
  life.step('decoded')
  function read(source: string, content: string, output: 'compile' | 'declarations') {
    try {
      const value = reader.read(indexOf(source), content, output === 'declarations')
      life.step(output)
      return value
    } catch (error) {
      life.step('mismatch')
      throw error
    }
  }
  let sha256: string | undefined
  const prepared: PreparedProject = Object.freeze({
    configIdentity: identity,
    sources: Object.freeze([...entries.keys()]),
    compile(source: string, content: string) {
      return read(source, content, 'compile')
    },
    declarations(source: string, content: string) {
      return read(source, content, 'declarations')
    },
    async write(file: string) {
      const path = resolve(file)
      life.step('publish')
      try {
        await publish(path, bytes)
        life.step('written')
      } catch (error) {
        life.step('error')
        throw error
      }
      sha256 ??= digest(bytes)
      return { file: path, sha256 }
    },
  })
  return {
    prepared,
    bytes,
    header,
    matches: (source: string, hash: string) => {
      const index = entries.get(source)
      return index !== undefined && header.files[index]?.[1] === hash
    },
  }
}

export async function readPrepared(project: QueryProject, options: PreparedFile): Promise<PreparedProject> {
  const bytes = await readFile(options.file)
  if (digest(bytes) !== options.sha256) throw new Error('Prepared SQL artifact digest mismatch.')
  return (await validatePrepared(project, bytes)).prepared
}

async function validatePrepared(project: QueryProject, bytes: Buffer) {
  const snapshot = decode(bytes, project.configIdentity, project.rootDir)
  const { prepared, matches } = snapshot
  const expected = JSON.stringify(prepared.sources.toSorted())
  const verifyInventory = async (phase: ScanBoundary) => {
    if (JSON.stringify((await inventoryAt(project, phase)).toSorted()) !== expected)
      throw new Error('Prepared SQL inventory changed.')
  }
  await verifyInventory('start')
  const hashes = await sourceHashes(prepared.sources)
  for (const path of prepared.sources)
    if (!matches(path, hashes.get(path) ?? '')) throw new Error('Prepared SQL source does not match: ' + path)
  await verifyInventory('end')
  return snapshot
}

function appendEntry(root: string, s: QueryAnalysis, chunks: Buffer[], output: PreparedOutput = 'both'): Entry {
  const runtime = output === 'declarations' ? undefined : (storedModules.get(s) ?? Buffer.from(s.moduleText))
  const types =
    output === 'runtime'
      ? undefined
      : (storedDeclarations.get(s) ?? (s.declarationText && Buffer.from(s.declarationText)))
  if (output !== 'runtime' && !types) throw new Error('SQL analysis has no declarations.')
  if (runtime) chunks.push(runtime)
  if (types) chunks.push(types)
  return [portablePath(root, s.source), s.sourceSha256, runtime?.length ?? 0, types?.length ?? 0]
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
  if (existing.header.version !== 2) return
  const { bytes } = existing
  const paths = await inventoryAt(project, 'start')
  const changed = new Set<string>()
  const hashes = await sourceHashes(paths)
  for (const path of paths) if (!existing.matches(path, hashes.get(path) ?? '')) changed.add(path)
  if (!changed.size && paths.length === existing.prepared.sources.length) {
    if (JSON.stringify(paths) !== JSON.stringify(await inventoryAt(project, 'end')))
      throw new Error('Prepared SQL inventory changed.')
    return { snapshot: existing, misses: 0 }
  }
  const delta = changed.size ? await analyze(paths.filter((path) => changed.has(path))) : { statements: [], reused: 0 }
  const replacements = new Map(delta.statements.map((s) => [s.source, s]))
  const end = bytes.indexOf(10)
  const header = { ...existing.header }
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

/**
 * A build coordinator has already admitted this exact immutable revision.
 * Require its expected identity and digest independently of the payload.
 * This deliberately does not claim the working tree still matches.
 */
export async function openImmutableProject(
  rootDir: string,
  receipt: PreparedFile & { readonly configIdentity: string }
): Promise<PreparedProject> {
  const { file, configIdentity, sha256 } = receipt
  const life = artifact('received')
  let bytes: Buffer
  try {
    if (!/^[a-f0-9]{64}$/u.test(configIdentity))
      throw new Error('An immutable SQL project requires the expected config identity.')
    bytes = await readFile(file)
    if (digest(bytes) !== sha256) throw new Error('Prepared SQL artifact digest mismatch.')
    life.step('verified')
  } catch (error) {
    life.step('reject')
    throw error
  }
  return decode(bytes, configIdentity, resolve(rootDir), life).prepared
}
