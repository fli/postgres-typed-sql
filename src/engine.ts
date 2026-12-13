import { readFile } from 'node:fs/promises'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'

import { captureSchema, schemaFilesystem } from './schema-image.js'
import { loadEmbedded } from './load-embedded.js'
import { createNativeDatabase } from './native-engine.js'
import { bindTypedSqlPostgresAnalyzer } from './analyzer-ir.js'
import type { PostgresQueryable } from './database.js'
import { supportedExtensions } from './supported-extensions.js'

declare const WebAssembly: { compile(bytes: Uint8Array): Promise<object> }

const gunzipAsync = promisify(gunzip)
const gunzipOptions = {
  chunkSize: 256 * 1024,
  maxOutputLength: 16 * 1024 * 1024,
  rejectGarbageAfterEnd: true,
}

export const postgresVersion = '18.3' as const
export const postgresVersionNum = 180003

export { supportedExtensions }

export type SupportedExtension = (typeof supportedExtensions)[number]

export interface CreateAnalysisDatabaseOptions {
  readonly extensions?: readonly SupportedExtension[]
  readonly native?: import('./config.js').NativePostgresOptions
  /** Internal hook to capture the same bytes used to construct the analysis schema. */
  readonly readSchemaFile?: (path: string) => Promise<string>
  readonly schemaFiles: readonly string[]
  readonly readOnlyCheckpoints?: boolean
  /** Optional local, restartable database image. The caller binds it to all inputs. */
  readonly schemaCache?: readonly (
    | {
        read(): Promise<Uint8Array | { image: Uint8Array; tail: string } | undefined>
        write(data: Uint8Array): Promise<void>
      }
    | undefined
  )[]
}

export interface AnalysisDatabase extends PostgresQueryable {
  readonly postgresVersionNum: number
  close(): Promise<void>
}

export function executableSchema(contents: string, path: string): string {
  const unsupportedMetaCommands: string[] = []
  const lines = contents.split(/\r?\n/u).filter((line) => {
    if (/^\\(?:un)?restrict(?:\s|$)/u.test(line)) {
      return false
    }
    if (/^\\/u.test(line)) {
      unsupportedMetaCommands.push(line)
    }
    return true
  })

  if (unsupportedMetaCommands.length > 0) {
    throw new Error(
      `${path}: schema contains unsupported psql command ${JSON.stringify(unsupportedMetaCommands[0])}. ` +
        'Provide plain PostgreSQL SQL, not a psql script.'
    )
  }

  return lines.join('\n')
}

function quotedIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`
}

async function loadPGliteAsset<T>(url: URL, decode: (bytes: Buffer) => T | Promise<T>): Promise<T> {
  const packed = await readFile(url)
  try {
    return await decode(await gunzipAsync(packed, gunzipOptions))
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    throw new Error(`Cannot load ${url.pathname}: ${message}`, { cause })
  }
}

let cachedAssets: ReturnType<typeof compileAssets> | undefined
export function loadPGliteAssets() {
  // A WebAssembly.Module and a Blob are immutable. Do not share a live database.
  return (cachedAssets ??= compileAssets().catch((error: unknown) => {
    cachedAssets = undefined
    throw error
  }))
}

async function compileAssets(): Promise<{
  fsBundle: { arrayBuffer(): Promise<ArrayBuffer> }
  pgliteWasmModule: object
}> {
  const [data, wasm] = await Promise.allSettled([
    loadPGliteAsset(new URL('./vendor/pglite/pglite.data.gz', import.meta.url), (bytes) => new Blob([bytes])),
    loadPGliteAsset(new URL('./vendor/pglite/pglite.wasm.gz', import.meta.url), (bytes) => WebAssembly.compile(bytes)),
  ])
  if (data.status === 'rejected') throw data.reason
  if (wasm.status === 'rejected') throw wasm.reason
  return { fsBundle: data.value, pgliteWasmModule: wasm.value }
}

async function preloadDataDir(archive: Uint8Array) {
  if (typeof CompressionStream !== 'function' || typeof DecompressionStream !== 'function') return

  try {
    const bytes = await gunzipAsync(archive, { ...gunzipOptions, maxOutputLength: 64 * 1024 * 1024 })
    const tar =
      bytes.buffer instanceof ArrayBuffer && bytes.buffer.byteLength === bytes.byteLength
        ? bytes.buffer
        : Uint8Array.from(bytes).buffer
    return {
      type: 'application/x-tar',
      async arrayBuffer() {
        // Let timers run between WebAssembly initialization and synchronous tar extraction.
        await setTimeout()
        return tar
      },
    }
  } catch {
    return undefined
  }
}

export async function createAnalysisDatabase(options: CreateAnalysisDatabaseOptions): Promise<AnalysisDatabase> {
  if (options.schemaFiles.length === 0) {
    throw new Error('At least one schema file is required.')
  }

  if (options.native) {
    return createNativeDatabase(options, options.native)
  }
  // Compile immutable assets while the image is being read and verified.
  async function checkpoint(count: number) {
    for (; count > 0; count--) {
      const saved = await options.schemaCache?.[count - 1]?.read()
      if (saved) return { count, ...(saved instanceof Uint8Array ? { image: saved, tail: undefined } : saved) }
    }
    const archive = await readFile(new URL('./vendor/pgdata.tar.gz', import.meta.url))
    return { count: 0, archive, loadDataDir: await preloadDataDir(archive) }
  }
  const [assets, embedded, initial] = await Promise.all([
    loadPGliteAssets(),
    loadEmbedded(),
    checkpoint(options.schemaCache ? options.schemaFiles.length : 0),
  ])
  let source = initial
  while ('image' in source) {
    try {
      return await initializeDatabase(
        options,
        assets,
        embedded,
        { fs: schemaFilesystem(source.image) },
        source.count,
        source.tail
      )
    } catch {
      // An unusable image falls back to a shorter prefix or clean bootstrap.
      source = await checkpoint(source.count - 1)
    }
  }
  return initializeDatabase(
    options,
    assets,
    embedded,
    {
      loadDataDir: source.loadDataDir ?? new Blob([source.archive], { type: 'application/gzip' }),
    },
    0
  )
}

async function initializeDatabase(
  options: CreateAnalysisDatabaseOptions,
  assets: Awaited<ReturnType<typeof loadPGliteAssets>>,
  { PGlite, extensionRegistry }: Awaited<ReturnType<typeof loadEmbedded>>,
  data:
    | { fs: ReturnType<typeof schemaFilesystem> }
    | { loadDataDir: NonNullable<Awaited<ReturnType<typeof preloadDataDir>>> | Blob },
  restore: number,
  tail?: string
): Promise<AnalysisDatabase> {
  const pg = new PGlite({
    ...assets,
    extensions: extensionRegistry,
    ...data,
  })
  try {
    await pg.waitReady

    if (!restore) {
      for (const extension of options.extensions ?? []) {
        if (!supportedExtensions.includes(extension)) {
          throw new Error(`Unsupported PostgreSQL extension: ${extension}`)
        }
        if (extension !== 'plpgsql') {
          await pg.exec(`create extension if not exists ${quotedIdentifier(extension)}`)
        }
      }
    }
    for (const [index, schemaFile] of options.schemaFiles.entries()) {
      const resume = tail !== undefined && index === restore - 1
      if (index < restore && !resume) continue
      const contents = resume
        ? tail
        : options.readSchemaFile
          ? await options.readSchemaFile(schemaFile)
          : await readFile(schemaFile, 'utf8')
      await pg.exec(executableSchema(contents, schemaFile))
      await pg.exec('reset all')
      const slot = options.schemaCache?.[index]
      if (slot && !options.readOnlyCheckpoints) {
        await pg.exec('checkpoint')
        try {
          await slot.write(captureSchema(pg.Module.FS))
        } catch {
          // Unsupported filesystem entries or a full cache cannot prevent compilation.
        }
      }
    }
    const versionResult = await pg.query<{ server_version_num: number }>(
      "select current_setting('server_version_num')::integer as server_version_num"
    )
    const serverVersion = Number(versionResult.rows[0]?.server_version_num)
    if (serverVersion !== postgresVersionNum) {
      throw new Error(
        `Expected embedded PostgreSQL ${postgresVersion} (${postgresVersionNum}), received ${serverVersion}.`
      )
    }

    await bindTypedSqlPostgresAnalyzer(pg)
    return {
      postgresVersionNum: serverVersion,
      close: () => pg.close(),
      query: (text, params) => pg.query(text, params),
    }
  } catch (error) {
    await pg.close()
    throw error
  }
}
