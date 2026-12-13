import { createHash } from 'node:crypto'
import { open, readFile } from 'node:fs/promises'
import { fork, type ChildProcess } from 'node:child_process'
import { dirname, isAbsolute, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import type {
  PreparedFile,
  PreparedProject,
  ProjectAnalysis,
  ProjectInput,
  ProjectReuse,
  QueryAnalysis,
  WorkerProjectReply,
} from './project-facts.js'
import type { ResolvedPostgresTypedSqlConfig } from './config.js'
import { cacheSlot } from './artifact-io.js'
import { readPrepared, refreshPrepared, createPrepared, type PreparedSnapshot } from './prepared-project.js'
import { verifyInBatches } from './verify-inputs.js'

export class QueryProjectError extends Error {
  readonly watchedFiles: string[]
  constructor(message: string, watchedFiles: string[]) {
    super(message)
    this.watchedFiles = watchedFiles
  }
}

export interface QueryProjectOptions {
  /** Optional immutable input for build adapters. File is relative to the SQL config. */
  readonly prepared?: PreparedFile
  readonly config: string
  /** Extra configuration input files, relative to the SQL configuration module's directory. */
  readonly configDependencies?: readonly string[]
}

export interface QueryProject {
  readonly configIdentity: string
  readonly watchedFiles: string[]
  readonly rootDir: string
  readonly include: readonly string[]
  compile(sourcePath: string, content: string): Promise<string>
  declarations(sourcePath: string, content: string): Promise<string>
  prepare(): Promise<PreparedProject>
  readonly lastReuse?: ProjectReuse
  analyze(sourcePath: string, content: string): Promise<QueryAnalysis>
  analyzeProject(): Promise<ProjectAnalysis>
  catalog(): Promise<string>
  sources(): Promise<readonly string[]>
  verify(analysis: ProjectAnalysis): Promise<void>
  close(): Promise<void>
}

const verifiedByProject = new WeakMap<Pick<QueryProject, 'watchedFiles'>, ReadonlyMap<string, Buffer>>()

export function matchesVerifiedInput(
  project: Pick<QueryProject, 'watchedFiles'>,
  hash: string,
  bytes: Uint8Array
): boolean | undefined {
  return verifiedByProject.get(project)?.get(hash)?.equals(bytes)
}

export async function openQueryProject(
  configPath: string,
  options: Pick<QueryProjectOptions, 'configDependencies'> & { readonly signal?: AbortSignal } = {}
): Promise<QueryProject> {
  return startProject(configPath, options)
}

/** Generation already has a resolved config. Pass it to an isolated worker over IPC. */
export function openGenerationProject(config: ResolvedPostgresTypedSqlConfig) {
  return startProject(resolve(config.rootDir, 'postgres-typed-sql.config.mjs'), {}, config)
}

async function startProject(
  configPath: string,
  options: Pick<QueryProjectOptions, 'configDependencies'> & { readonly signal?: AbortSignal },
  inline?: ResolvedPostgresTypedSqlConfig
): Promise<QueryProject> {
  const { signal } = options
  const config = resolve(configPath)
  const dependencies = (options.configDependencies ?? []).map((path) => resolve(dirname(config), path))
  const knownInputs = [config, ...dependencies]
  if (signal?.aborted) throw new QueryProjectError('SQL analysis project opening was canceled.', knownInputs)
  const child = fork(
    new URL('./query-worker.js', import.meta.url),
    [config, JSON.stringify(dependencies), inline ? 'inline' : 'module'],
    {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      execArgv: [],
    }
  )
  if (inline) child.send(inline)
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-8192)
  })
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
  const verifiedBytes = new Map<string, Buffer>()
  let remainingBytes = 32 * 1024 * 1024
  let preparedSnapshot: PreparedSnapshot | undefined
  let nextId = 0
  let closed = false
  const markClosed = () => {
    closed = true
    verifiedBytes.clear()
    preparedSnapshot = undefined
  }
  let databaseOpened = false
  let lastReuse: ProjectReuse | undefined
  let ready = false
  let closePromise: Promise<void> | undefined
  let openingFailure: Error | undefined
  let cleanupStartup: (() => void) | undefined
  const result = new Promise<QueryProject>((accept, reject) => {
    const fail = (error: Error): void => {
      reject(error)
      for (const request of pending.values()) request.reject(error)
      pending.clear()
    }
    const stopStartup = (error: Error): void => {
      if (ready || closed) return
      openingFailure = error
      closePromise ??= closeWorker(child, markClosed)
    }
    const cancel = () => stopStartup(new Error('SQL analysis project opening was canceled.'))
    const timeout = setTimeout(
      () => stopStartup(new Error('SQL analysis project opening timed out after 30 seconds.')),
      30000
    )
    signal?.addEventListener('abort', cancel, { once: true })
    cleanupStartup = () => {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', cancel)
    }
    child.on('error', fail)
    child.on('exit', (code) => {
      markClosed()
      fail(openingFailure ?? new Error(`SQL analysis worker exited (${code}). ${stderr}`))
    })
    child.on('message', (message: unknown) => {
      if (closed) return
      if (!message || typeof message !== 'object') return fail(new Error('Invalid SQL worker response.'))
      if ('id' in message && typeof message.id === 'number') {
        const request = pending.get(message.id)
        if (!request) return
        pending.delete(message.id)
        if ('databaseOpened' in message) databaseOpened = message.databaseOpened === true
        if ('reuse' in message && message.reuse) lastReuse = message.reuse as ProjectReuse
        if ('result' in message) request.resolve(message.result)
        else
          request.reject(
            new Error(
              'error' in message && typeof message.error === 'string' ? message.error : 'Invalid SQL worker result.'
            )
          )
      } else if (
        'configIdentity' in message &&
        typeof message.configIdentity === 'string' &&
        'watchedFiles' in message &&
        Array.isArray(message.watchedFiles) &&
        message.watchedFiles.every((path: unknown) => typeof path === 'string')
      ) {
        const inputs = parseInputs('inputs' in message ? message.inputs : undefined)
        if (!inputs) return fail(new Error('Invalid SQL worker inputs.'))
        const verifyInputs = (): Promise<void> =>
          verifyInBatches(inputs, async ([path, hash]) => {
            let matches: boolean
            try {
              const original = verifiedBytes.get(hash)
              if (original) {
                matches = await matchesVerifiedBytes(path, original)
              } else {
                const bytes = await readFile(path)
                matches = createHash('sha256').update(bytes).digest('hex') === hash
                const size = bytes.buffer.byteLength
                if (
                  matches &&
                  !closed &&
                  bytes.length >= 256 * 1024 &&
                  size <= remainingBytes &&
                  !verifiedBytes.has(hash)
                ) {
                  verifiedBytes.set(hash, bytes)
                  remainingBytes -= size
                }
              }
            } catch (error) {
              if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error
              matches = hash === 'missing'
            }
            if (!matches) throw new Error(`SQL configuration input changed. Refresh the project: ${path}`)
          })
        let activeScan = Promise.resolve()
        let queuedScan: Promise<void> | undefined
        const verify = (): Promise<void> => {
          queuedScan ??= (async () => {
            await setImmediate()
            await activeScan
            queuedScan = undefined
            const scan = verifyInputs()
            activeScan = scan.catch(() => {})
            await scan
          })()
          return queuedScan
        }
        if (
          !('rootDir' in message) ||
          typeof message.rootDir !== 'string' ||
          !('include' in message) ||
          !Array.isArray(message.include) ||
          !message.include.every((path: unknown) => typeof path === 'string')
        )
          return fail(new Error('Invalid SQL worker project paths.'))
        const rootDir = message.rootDir
        const include: string[] = message.include
        const schemaFiles =
          'schemaFiles' in message && Array.isArray(message.schemaFiles)
            ? message.schemaFiles.filter((path: unknown): path is string => typeof path === 'string')
            : []
        const enginePaths =
          'enginePaths' in message && Array.isArray(message.enginePaths)
            ? message.enginePaths.filter((path: unknown): path is string => typeof path === 'string')
            : []
        const projectionPaths =
          'projectionPaths' in message && Array.isArray(message.projectionPaths)
            ? message.projectionPaths.filter((path: unknown): path is string => typeof path === 'string')
            : []
        const identity = message.configIdentity
        const modules =
          'cacheDirectory' in message && typeof message.cacheDirectory === 'string'
            ? cacheSlot(message.cacheDirectory, identity, identity, 'modules')
            : undefined
        let lastSnapshot: { id: number; analysis: WeakRef<ProjectAnalysis> } | undefined
        const request = async (
          operation: string,
          input?:
            | { sourcePath: string; content: string }
            | { previousSnapshotId?: number }
            | { paths: readonly string[] }
        ): Promise<unknown> => {
          if (closed) throw new Error('SQL analysis project is closed.')
          await verify()
          if (closed) throw new Error('SQL analysis project is closed.')
          const id = nextId++
          const value = await new Promise<unknown>((resolve, reject) => {
            pending.set(id, { resolve, reject })
            child.send({ id, operation, ...input }, (error) => {
              if (error) {
                pending.delete(id)
                reject(error)
              }
            })
          })
          await verify()
          if (closed) throw new Error('SQL analysis project is closed.')
          return value
        }
        const hashes = new Map(inputs)
        const hashForPath = (path: string): string => {
          const hash = hashes.get(path)
          if (hash === undefined) throw new Error(`Missing SQL worker input: ${path}`)
          return hash
        }
        const sourceInputs: ProjectInput[] = [
          ...inputs
            .filter(
              ([path]) => !schemaFiles.includes(path) && !enginePaths.includes(path) && !projectionPaths.includes(path)
            )
            .map(([path, sha256]) => ({ path, sha256, role: 'config' as const })),
          ...projectionPaths.map((path) => ({ path, sha256: hashForPath(path), role: 'projection' as const })),
          ...schemaFiles.map((path) => ({
            path,
            sha256: hashForPath(path),
            role: 'schema' as const,
          })),
          ...enginePaths.map((path) => ({
            path,
            sha256: hashForPath(path),
            role: 'engine' as const,
          })),
        ]
        const snapshots = new WeakSet<ProjectAnalysis>()
        const verifySnapshot = async (analysis: ProjectAnalysis): Promise<void> => {
          if (!snapshots.has(analysis))
            throw new Error('SQL project analysis is not an unchanged snapshot from this session.')
          if (analysis.configIdentity !== identity) throw new Error('SQL project identity changed.')
          const paths = (await request('inventory')) as string[]
          const sqlInputs = analysis.inputs.filter((input) => input.role === 'sql')
          if (JSON.stringify(paths) !== JSON.stringify(sqlInputs.map((input) => input.path)))
            throw new Error('SQL inventory changed. Refresh the project analysis.')
          await verifyInBatches(sqlInputs, async (input) => {
            const current = createHash('sha256')
              .update(await readFile(input.path))
              .digest('hex')
            if (current !== input.sha256)
              throw new Error(`SQL input changed. Refresh the project analysis: ${input.path}`)
          })
          const finalPaths = (await request('inventory')) as string[]
          if (JSON.stringify(paths) !== JSON.stringify(finalPaths))
            throw new Error('SQL inventory changed. Refresh the project analysis.')
          await verify()
        }
        ready = true
        const project: QueryProject = {
          configIdentity: message.configIdentity,
          watchedFiles: message.watchedFiles,
          rootDir,
          include,
          get lastReuse() {
            return lastReuse
          },
          async prepare() {
            if (!modules) throw new Error('Preparing a SQL artifact requires cache.deterministic: true.')
            // Keep one immutable index in this session. Every refresh still checks
            // the live inventory, configuration and the bytes of every SQL input.
            const packed = preparedSnapshot ?? (await modules.read())
            if (packed) {
              const hit = await refreshPrepared(
                project,
                packed,
                modules,
                async (paths) =>
                  (await request('changes', { paths })) as { statements: QueryAnalysis[]; reused: number }
              )
              if (hit) {
                preparedSnapshot = hit.snapshot
                lastReuse = {
                  hits: hit.snapshot.prepared.sources.length - hit.misses,
                  misses: hit.misses,
                  databaseOpened,
                }
                return hit.snapshot.prepared
              }
            }
            preparedSnapshot = await createPrepared(await project.analyzeProject(), modules)
            return preparedSnapshot.prepared
          },
          async declarations(sourcePath, content) {
            if (!isAbsolute(sourcePath)) throw new Error('SQL source path must be absolute.')
            return (await request('declarations', { sourcePath, content })) as string
          },
          async compile(sourcePath, content) {
            if (!isAbsolute(sourcePath)) throw new Error('SQL source path must be absolute.')
            return (await request('compile', { sourcePath, content })) as string
          },
          async analyze(sourcePath, content) {
            if (!isAbsolute(sourcePath)) throw new Error('SQL source path must be absolute.')
            return (await request('analyze', { sourcePath, content })) as QueryAnalysis
          },
          async sources() {
            return (await request('inventory')) as string[]
          },
          async catalog() {
            return (await request('catalog')) as string
          },
          async analyzeProject() {
            const previous = lastSnapshot?.analysis.deref()
            const reply = (await request('project', {
              previousSnapshotId: previous && lastSnapshot?.id,
            })) as WorkerProjectReply
            deepFreeze(reply)
            const { snapshotId, reuse, statements: payload, ...snapshot } = reply
            const frozenStatementsBySource =
              previous && new Map(previous.statements.map((statement) => [statement.source, statement]))
            const statements = payload.map((statementOrSource) => {
              if (typeof statementOrSource !== 'string') return statementOrSource
              const restored = frozenStatementsBySource?.get(statementOrSource)
              if (!restored) throw new Error(`Missing previous SQL statement: ${statementOrSource}`)
              return restored
            })
            const analysis: ProjectAnalysis = {
              ...snapshot,
              statements,
              configIdentity: identity,
              inputs: [
                ...sourceInputs,
                ...statements.map((statement) => ({
                  path: statement.source,
                  sha256: statement.sourceSha256,
                  role: 'sql' as const,
                })),
              ],
            }
            deepFreeze(analysis.inputs)
            Object.freeze(analysis.statements)
            Object.freeze(analysis)
            snapshots.add(analysis)
            await verifySnapshot(analysis)
            if (snapshotId !== undefined && (!lastSnapshot || snapshotId > lastSnapshot.id))
              lastSnapshot = { id: snapshotId, analysis: new WeakRef(analysis) }
            lastReuse = reuse
            return analysis
          },
          verify: verifySnapshot,
          close() {
            closePromise ??= closeWorker(child, () => {
              markClosed()
              fail(new Error('SQL analysis project is closed.'))
            })
            return closePromise
          },
        }
        accept(project)
      } else if ('error' in message && typeof message.error === 'string') {
        const paths =
          'watchedFiles' in message && Array.isArray(message.watchedFiles)
            ? message.watchedFiles.filter((path: unknown): path is string => typeof path === 'string')
            : []
        fail(new QueryProjectError(message.error, paths))
      }
    })
  })
  try {
    const project = await result
    verifiedByProject.set(project, verifiedBytes)
    return project
  } catch (error) {
    await (closePromise ??= closeWorker(child, markClosed))
    throw new QueryProjectError(error instanceof Error ? error.message : String(error), [
      ...new Set([...knownInputs, ...(error instanceof QueryProjectError ? error.watchedFiles : [])]),
    ])
  } finally {
    cleanupStartup?.()
  }
}

async function matchesVerifiedBytes(path: string, original: Buffer): Promise<boolean> {
  const file = await open(path, 'r')
  let matches = true
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size !== original.length) {
      matches = original.equals(stat.isDirectory() ? await readFile(path) : await file.readFile())
    } else {
      const block = Buffer.allocUnsafe(Math.min(original.length, 1024 * 1024))
      const readLimitWithEofProbe = original.length + 1
      let offset = 0
      while (offset < readLimitWithEofProbe) {
        const { bytesRead } = await file.read(block, 0, Math.min(block.length, readLimitWithEofProbe - offset), null)
        if (bytesRead === 0) break
        const end = offset + bytesRead
        matches &&= end <= original.length && block.compare(original, offset, end, 0, bytesRead) === 0
        offset = end
      }
      matches &&= offset === original.length
    }
  } catch (error) {
    try {
      await file.close()
    } catch (closeError) {
      const readError = error as NodeJS.ErrnoException
      throw Object.assign(new AggregateError([error, closeError], readError.message), { code: readError.code })
    }
    throw error
  }
  await file.close()
  return matches
}

function closeWorker(child: ChildProcess, markClosed: () => void): Promise<void> {
  markClosed()
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((accept) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    child.once('exit', () => {
      clearTimeout(timer)
      accept()
    })
    if (child.connected) child.disconnect()
    else child.kill()
  })
}

function deepFreeze(value: unknown): void {
  if (!value || typeof value !== 'object') return
  for (const child of Object.values(value)) deepFreeze(child)
  Object.freeze(value)
}

function parseInputs(value: unknown): [string, string][] | undefined {
  if (!Array.isArray(value)) return undefined
  const result: [string, string][] = []
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || typeof entry[1] !== 'string')
      return undefined
    result.push([entry[0], entry[1]])
  }
  return result
}

/** Validate a trusted, immutable artifact in a fresh session without opening PostgreSQL. */
export async function openPreparedProject(
  configPath: string,
  options: PreparedFile & Pick<QueryProjectOptions, 'configDependencies'>
): Promise<PreparedProject> {
  const project = await openQueryProject(configPath, options)
  try {
    return await readPrepared(project, options)
  } finally {
    await project.close()
  }
}
