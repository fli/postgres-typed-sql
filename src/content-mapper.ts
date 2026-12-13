#!/usr/bin/env node

import { dirname, isAbsolute, resolve } from 'node:path'
import { createHash } from 'node:crypto'

import { openQueryProject, QueryProjectError, type QueryProject } from './query-project.js'
import { immutableSession } from './build-project.js'
import { readPrepared } from './prepared-project.js'
import type { PreparedProject } from './project-facts.js'
import { requestCompilation } from './compiler-client.js'
import { requestPreparation } from './compiler-server.js'
import { sqlMappings, diagnosticRange } from './mapper-spans.js'

interface MapperOutput {
  declarations?: boolean
  sourceMappings?: boolean
  prepared?: PreparedProject
  preparedPath?: string
  liveFallback?: boolean
  latestOnly?: boolean
}

interface ProjectGeneration {
  readonly pending: Map<string, { content: string; promise: Promise<string>; superseded?: boolean }>
  readonly spans: Map<string, ReturnType<typeof sqlMappings>>
  readonly output: MapperOutput
  readonly controller: AbortController
  readonly project: Promise<
    Pick<QueryProject, 'watchedFiles' | 'configIdentity' | 'compile' | 'declarations' | 'close'>
  >
}

const projects = new Map<string, ProjectGeneration>()
const retiring = new Set<Promise<void>>()
let shutdownPromise: Promise<void> | undefined
let buffer = Buffer.alloc(0)

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object.')
  return value as Record<string, unknown>
}

function string(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Expected a string.')
  return value
}

async function dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
  if (shutdownPromise) throw new Error('SQL content mapper is shutting down.')
  if (method === 'initialize') return { positionEncoding: 'utf-16', diagnosticSource: 'postgres-typed-sql' }
  const handle = string(params.projectHandle)
  if (method === 'closeProject') {
    const previous = projects.get(handle)
    projects.delete(handle)
    await retireProject(previous)
    return null
  }
  if (method === 'openProject') {
    const previous = projects.get(handle)
    projects.delete(handle)
    const previousClosed = retireProject(previous)
    let configPath: string | undefined
    const controller = new AbortController()
    const output: MapperOutput = {}
    const generation: ProjectGeneration = {
      output,
      pending: new Map(),
      spans: new Map(),
      controller,
      project: (async () => {
        await previousClosed
        const configFileName = string(params.configFileName)
        if (!isAbsolute(configFileName)) throw new Error('The content mapper requires an absolute tsconfig path.')
        const options = params.options === undefined ? {} : object(params.options)
        const config = options.config === undefined ? 'postgres-typed-sql.config.mjs' : string(options.config)
        configPath = resolve(dirname(configFileName), config)
        const configDependencies = options.configDependencies === undefined ? [] : options.configDependencies
        if (
          !Array.isArray(configDependencies) ||
          !configDependencies.every((path: unknown) => typeof path === 'string')
        )
          throw new Error('configDependencies must be an array of file paths.')
        const noEmit = params.compilerOptions !== undefined && object(params.compilerOptions).noEmit === true
        if (options.declarations !== undefined && typeof options.declarations !== 'boolean')
          throw new Error('declarations must be a boolean.')
        if (options.declarations && !noEmit) throw new Error('Declaration-only SQL requires noEmit.')
        output.declarations = noEmit && options.declarations !== false
        if (options.sourceMappings !== undefined && typeof options.sourceMappings !== 'boolean')
          throw new Error('sourceMappings must be a boolean.')
        output.sourceMappings =
          options.sourceMappings === undefined
            ? options.prepared === undefined && options.immutable === undefined
            : options.sourceMappings
        let artifact = options.prepared
        if (options.latestOnly !== undefined && typeof options.latestOnly !== 'boolean')
          throw new Error('latestOnly must be a boolean.')
        output.latestOnly = options.latestOnly === true
        if (options.immutable !== undefined) {
          if (
            options.compiler !== undefined ||
            artifact !== undefined ||
            options.config !== undefined ||
            options.configDependencies !== undefined
          )
            throw new Error('An immutable SQL receipt cannot be combined with live or prepared options.')
          const receipt = object(options.immutable)
          const rootDir = resolve(dirname(configFileName), string(receipt.rootDir))
          return immutableSession({
            rootDir,
            file: resolve(rootDir, string(receipt.file)),
            configIdentity: string(receipt.configIdentity),
            sha256: string(receipt.sha256),
          })
        }
        if (options.compiler !== undefined) {
          if (artifact !== undefined) throw new Error('Use one of compiler and prepared.')
          const compiler = object(options.compiler)
          const dir = dirname(configFileName)
          const socket = resolve(dir, string(compiler.socket))
          const destination = resolve(dir, string(compiler.output))
          const path = configPath
          if (!configDependencies.length) {
            try {
              const info = await requestCompilation(socket, path, destination, { operation: 'info' }, controller.signal)
              const query = async (file: string, content: string, mode: 'runtime' | 'declarations') => {
                const result = await requestCompilation(
                  socket,
                  path,
                  destination,
                  { operation: 'query', path: file, content, output: mode, configIdentity: info.configIdentity },
                  controller.signal
                )
                if (result.text === undefined) throw new Error('Missing SQL compiler transform.')
                return result.text
              }
              return {
                watchedFiles: [...info.watchedFiles, destination],
                configIdentity: info.configIdentity,
                compile: (file: string, content: string) => query(file, content, 'runtime'),
                declarations: (file: string, content: string) => query(file, content, 'declarations'),
                async close() {
                  controller.abort()
                },
              }
            } catch (error) {
              if (!(error instanceof Error) || error.message !== 'Direct requests require a watch compiler.')
                throw error
            }
          }
          artifact = await requestPreparation(socket, path, destination)
          output.liveFallback = true
        }
        const project = await openQueryProject(configPath, { signal: controller.signal, configDependencies })
        if (artifact !== undefined) {
          try {
            const prepared = object(artifact)
            output.preparedPath = resolve(dirname(configFileName), string(prepared.file))
            output.prepared = await readPrepared(project, {
              file: output.preparedPath,
              sha256: string(prepared.sha256),
            })
          } catch (error) {
            throw new QueryProjectError(
              error instanceof Error ? error.message : String(error),
              output.preparedPath ? [...project.watchedFiles, output.preparedPath] : project.watchedFiles
            )
          } finally {
            // Once admitted, the immutable artifact owns every transform.
            if (!output.prepared || !output.liveFallback) await project.close()
          }
        }
        return project
      })(),
    }
    projects.set(handle, generation)
    try {
      const project = await generation.project
      if (projects.get(handle) !== generation) {
        await project.close()
        throw new Error('Project configuration changed.')
      }
      const watchedFiles = generation.output.preparedPath
        ? [...project.watchedFiles, generation.output.preparedPath]
        : project.watchedFiles
      const configIdentity = createHash('sha256')
        .update(JSON.stringify([project.configIdentity, generation.output.declarations, params.options]))
        .digest('hex')
      return { configIdentity, watchedFiles }
    } catch (error) {
      return {
        configIdentity: createHash('sha256').update(String(error)).digest('hex'),
        watchedFiles: error instanceof QueryProjectError ? error.watchedFiles : configPath ? [configPath] : [],
        optionDiagnostics: [
          {
            path: [
              output.preparedPath
                ? 'prepared'
                : (params.options as { immutable?: unknown })?.immutable
                  ? 'immutable'
                  : 'config',
            ],
            code: 1,
            messageText: error instanceof Error ? error.message : String(error),
          },
        ],
      }
    }
  }
  if (method === 'transform') {
    try {
      const sourcePath = string(params.fileName)
      const content = string(params.content)
      const generation = projects.get(handle)
      if (!generation) throw new Error('SQL project configuration is unavailable.')
      const project = await generation.project
      const { output, pending, spans } = generation
      const transform = async () => {
        if (output.prepared) {
          try {
            return output.declarations
              ? output.prepared.declarations(sourcePath, content)
              : output.prepared.compile(sourcePath, content)
          } catch (error) {
            if (!output.liveFallback) throw error
          }
        }
        return output.declarations ? project.declarations(sourcePath, content) : project.compile(sourcePath, content)
      }
      let active = pending.get(sourcePath)
      if (!active || active.content !== content) {
        if (active) active.superseded = true
        active = { content, promise: transform() }
        pending.set(sourcePath, active)
      }
      let text: string
      try {
        text = await active.promise
        if (output.latestOnly && active.superseded) throw new Error('SQL transform superseded.')
      } finally {
        if (pending.get(sourcePath) === active) pending.delete(sourcePath)
      }
      let mappings
      if (output.sourceMappings) {
        const key = createHash('sha256')
          .update(JSON.stringify([content, text]))
          .digest('hex')
        mappings = spans.get(key)
        if (!mappings) {
          mappings = sqlMappings(content, text)
          if (spans.size >= 256) spans.delete(spans.keys().next().value ?? '')
          spans.set(key, mappings)
        }
      }
      if (projects.get(handle) !== generation) throw new Error('SQL project configuration changed during analysis.')
      return {
        text,
        extension: '.mts',
        ...(mappings ? { mappings } : {}),
      }
    } catch (error) {
      return {
        text: 'export {}',
        extension: '.mts',
        diagnostics: [
          {
            ...diagnosticRange(typeof params.content === 'string' ? params.content : '', String(error)),
            code: 1,
            messageText: error instanceof Error ? error.message : String(error),
          },
        ],
      }
    }
  }
  throw new Error(`Unsupported mapper method ${method}.`)
}

const cancellations = new Map<number | string, AbortController>()
function respond(request: unknown): void {
  const envelope = object(request)
  const id = envelope.id
  if (typeof id !== 'number' && typeof id !== 'string' && id !== undefined) throw new Error('Invalid JSON-RPC id.')
  const method = string(envelope.method)
  const params = object(envelope.params ?? {})
  if (method === '$/cancelRequest') {
    if (typeof params.id === 'number' || typeof params.id === 'string') cancellations.get(params.id)?.abort()
    return
  }
  const controller = new AbortController()
  if (id !== undefined && method === 'transform') cancellations.set(id, controller)
  const task = Promise.resolve()
    .then(() => {
      controller.signal.throwIfAborted()
      return dispatch(method, params)
    })
    .then((result) => {
      controller.signal.throwIfAborted()
      return result
    })
    .finally(() => {
      if (id !== undefined && cancellations.get(id) === controller) cancellations.delete(id)
    })
  void task.then(
    (result) => {
      if (id !== undefined) write({ jsonrpc: '2.0', id, result })
    },
    (error: unknown) => {
      if (id !== undefined)
        write({
          jsonrpc: '2.0',
          id,
          error: {
            code: controller.signal.aborted ? -32800 : -32603,
            message: error instanceof Error ? error.message : String(error),
          },
        })
    }
  )
}

function write(message: unknown): void {
  const body = JSON.stringify(message)
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
}

process.stdin.on('data', (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk])
  try {
    while (buffer.length > 0) {
      const end = buffer.indexOf('\r\n\r\n')
      if (end === -1) {
        if (buffer.length > 8192) throw new Error('Mapper header exceeds 8192 bytes.')
        return
      }
      if (end > 8192) throw new Error('Mapper header exceeds 8192 bytes.')
      const match = /(?:^|\r\n)Content-Length:\s*(\d+)(?:\r\n|$)/iu.exec(buffer.subarray(0, end).toString('ascii'))
      if (!match?.[1]) throw new Error('Missing Content-Length header.')
      const length = Number(match[1])
      if (!Number.isSafeInteger(length) || length > 64 * 1024 * 1024) throw new Error('Mapper message exceeds 64 MiB.')
      if (buffer.length < end + 4 + length) return
      const request: unknown = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString('utf8'))
      buffer = buffer.subarray(end + 4 + length)
      respond(request)
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.stdin.destroy()
    void closeAll().finally(() => {
      process.exitCode = 1
    })
  }
})

function retireProject(generation: ProjectGeneration | undefined): Promise<void> {
  if (!generation) return Promise.resolve()
  generation.controller.abort()
  const retirement = generation.project.then(
    (project) => project.close(),
    () => undefined
  )
  retiring.add(retirement)
  void retirement.finally(() => retiring.delete(retirement))
  return retirement
}

function closeAll(): Promise<void> {
  if (!shutdownPromise) {
    const previous = [...projects.values()]
    projects.clear()
    for (const generation of previous) void retireProject(generation)
    shutdownPromise = Promise.allSettled([...retiring]).then(() => undefined)
  }
  return shutdownPromise
}

function transportFailed(): void {
  process.stdin.destroy()
  void closeAll().finally(() => process.exit(1))
}

process.stdin.on('error', transportFailed)
process.stdout.on('error', transportFailed)
process.stderr.on('error', transportFailed)

process.stdin.on('end', () => {
  void closeAll()
})
process.on('SIGTERM', () => {
  void closeAll().finally(() => process.exit(0))
})
