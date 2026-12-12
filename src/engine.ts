import { readFile } from 'node:fs/promises'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'

import { PGlite } from './vendor/pglite/index.js'
import { btree_gin } from './vendor/pglite/contrib/btree_gin.js'
import { btree_gist } from './vendor/pglite/contrib/btree_gist.js'
import { citext } from './vendor/pglite/contrib/citext.js'
import { hstore } from './vendor/pglite/contrib/hstore.js'
import { pg_stat_statements } from './vendor/pglite/contrib/pg_stat_statements.js'
import { pg_trgm } from './vendor/pglite/contrib/pg_trgm.js'
import { pgcrypto } from './vendor/pglite/contrib/pgcrypto.js'
import { uuid_ossp } from './vendor/pglite/contrib/uuid_ossp.js'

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

export { supportedExtensions }

export type SupportedExtension = (typeof supportedExtensions)[number]

export interface CreateAnalysisDatabaseOptions {
  readonly extensions?: readonly SupportedExtension[]
  /** Internal hook to capture the same bytes used to construct the analysis schema. */
  readonly readSchemaFile?: (path: string) => Promise<string>
  readonly schemaFiles: readonly string[]
}

export interface AnalysisDatabase extends PostgresQueryable {
  readonly postgresVersionNum: number
  close(): Promise<void>
}

const analyzerExtension = {
  name: 'postgres_typed_sql_analyzer',
  async setup(_pg: unknown, emscriptenOpts: unknown) {
    return {
      emscriptenOpts,
      bundlePath: new URL('./vendor/postgres_typed_sql_analyzer.tar.gz', import.meta.url),
    }
  },
}

const extensionRegistry = {
  analyzer: analyzerExtension,
  btree_gin,
  btree_gist,
  citext,
  hstore,
  pg_stat_statements,
  pg_trgm,
  pgcrypto,
  uuid_ossp,
}

function executableSchema(contents: string, path: string): string {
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

export async function loadPGliteAssets(): Promise<{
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

async function preloadDataDir(archive: Buffer) {
  if (typeof CompressionStream !== 'function' || typeof DecompressionStream !== 'function') return

  try {
    const bytes = await gunzipAsync(archive, { ...gunzipOptions, maxOutputLength: 64 * 1024 * 1024 })
    const tar = bytes.buffer.byteLength === bytes.byteLength ? bytes.buffer : Uint8Array.from(bytes).buffer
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

  const archive = await readFile(new URL('./vendor/pgdata.tar.gz', import.meta.url))
  const [loadDataDir, assets] = await Promise.all([preloadDataDir(archive), loadPGliteAssets()])
  const pg = new PGlite({
    ...assets,
    extensions: extensionRegistry,
    loadDataDir: loadDataDir ?? new Blob([archive], { type: 'application/gzip' }),
  })
  try {
    await pg.waitReady

    for (const extension of options.extensions ?? []) {
      if (!supportedExtensions.includes(extension)) {
        throw new Error(`Unsupported PostgreSQL extension: ${extension}`)
      }
      if (extension !== 'plpgsql') {
        await pg.exec(`create extension if not exists ${quotedIdentifier(extension)}`)
      }
    }

    for (const schemaFile of options.schemaFiles) {
      const contents = options.readSchemaFile
        ? await options.readSchemaFile(schemaFile)
        : await readFile(schemaFile, 'utf8')
      await pg.exec(executableSchema(contents, schemaFile))
      await pg.exec('reset all')
    }

    const versionResult = await pg.query<{ server_version_num: number }>(
      "select current_setting('server_version_num')::integer as server_version_num"
    )
    const serverVersion = Number(versionResult.rows[0]?.server_version_num)
    if (serverVersion !== 180003) {
      throw new Error(`Expected embedded PostgreSQL 18.3 (180003), received ${serverVersion}.`)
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
