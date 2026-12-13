import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { readPrepared } from './prepared-project.js'
import {
  matchesVerifiedInput,
  openQueryProject,
  QueryProjectError,
  type QueryProject,
  type QueryProjectOptions,
} from './query-project.js'

export type BuildSession = Pick<QueryProject, 'watchedFiles' | 'compile' | 'close'>

export async function openBuildSession(options: QueryProjectOptions, signal?: AbortSignal): Promise<BuildSession> {
  const project = await openQueryProject(options.config, { signal, configDependencies: options.configDependencies })
  if (!options.prepared) return project
  const file = resolve(dirname(options.config), options.prepared.file)
  const watchedFiles = [...project.watchedFiles, file]
  try {
    const prepared = await readPrepared(project, { file, sha256: options.prepared.sha256 })
    return {
      watchedFiles,
      async compile(path, text) {
        return prepared.compile(path, text)
      },
      close: () => project.close(),
    }
  } catch (error) {
    throw new QueryProjectError(error instanceof Error ? error.message : String(error), watchedFiles)
  } finally {
    await project.close()
  }
}

type WatchedFile = { path: string; hash: string }

async function scanWatchedFiles(project: BuildSession, previous?: WatchedFile[]) {
  const files = previous ?? []
  let changed = false
  let index = 0
  for (const path of project.watchedFiles) {
    const original = files[index++]
    const samePath = original?.path === path
    let hash: string
    try {
      const bytes = await readFile(path)
      const matches = samePath ? matchesVerifiedInput(project, original.hash, bytes) : undefined
      if (matches !== undefined) {
        if (!matches) changed = true
        continue
      }
      hash = createHash('sha256').update(bytes).digest('hex')
    } catch (error) {
      if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error
      hash = 'missing'
    }
    if (!previous) files.push({ path, hash })
    else if (!samePath || original.hash !== hash) changed = true
  }
  return { files, changed: changed || index !== files.length }
}

export class SqlBuildProject {
  readonly #options: QueryProjectOptions
  #active: { project: BuildSession; files: WatchedFile[] } | undefined
  #queue: Promise<void> = Promise.resolve()
  #watchedFiles: readonly string[]
  #closed = false

  constructor(options: QueryProjectOptions) {
    const config = resolve(options.config)
    this.#options = { ...options, config }
    this.#watchedFiles = [config, ...(options.configDependencies ?? []).map((file) => resolve(dirname(config), file))]
  }

  get watchedFiles(): readonly string[] {
    return this.#watchedFiles
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(operation)
    this.#queue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  async #discard(): Promise<void> {
    const active = this.#active
    this.#active = undefined
    await active?.project.close()
  }

  async compile(sourcePath: string, content: string): Promise<string> {
    return this.#enqueue(async () => {
      if (this.#closed) throw new Error('SQL build project is closed.')
      try {
        if (
          this.#active &&
          !this.#options.prepared &&
          (await scanWatchedFiles(this.#active.project, this.#active.files)).changed
        )
          await this.#discard()
        if (!this.#active) {
          const project = await openBuildSession(this.#options)
          this.#watchedFiles = project.watchedFiles
          try {
            this.#active = { project, files: this.#options.prepared ? [] : (await scanWatchedFiles(project)).files }
          } catch (error) {
            await project.close()
            throw error
          }
        }
        return await this.#active.project.compile(sourcePath, content)
      } catch (error) {
        if (error instanceof QueryProjectError) this.#watchedFiles = error.watchedFiles
        await this.#discard()
        throw error
      }
    })
  }

  invalidate(): Promise<void> {
    return this.#enqueue(() => this.#discard())
  }

  close(): Promise<void> {
    this.#closed = true
    return this.invalidate()
  }
}
