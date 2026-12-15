import { execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { bindTypedSqlPostgresAnalyzer } from './analyzer-ir.js'
import type { NativePostgresOptions } from './config.js'
import {
  executableSchema,
  postgresVersionNum,
  supportedExtensions,
  type AnalysisDatabase,
  type CreateAnalysisDatabaseOptions,
} from './analysis-schema.js'

const run = promisify(execFile)

export async function nativeInputs(native: NativePostgresOptions) {
  const bin = (await run(native.pgConfig, ['--bindir'])).stdout.trim()
  const server = join(bin, 'postgres')
  if (!/\b18\.3\b/u.test((await run(server, ['--version'])).stdout))
    throw new Error('Native analysis requires PostgreSQL 18.3.')
  return [native.pgConfig, native.library, server, join(bin, 'initdb')] as const
}

// Never accept a connection string. A schema must only run in a new private cluster.
export async function createNativeDatabase(
  options: CreateAnalysisDatabaseOptions,
  native: NativePostgresOptions
): Promise<AnalysisDatabase> {
  if (process.platform === 'win32' || process.getuid?.() === 0)
    throw new Error('Native analysis requires a non-root Unix user.')
  const { Client } = await import('pg')
  const inputs = await nativeInputs(native)
  const root = await mkdtemp('/tmp/typed-sql-')
  const data = join(root, 'data')
  const client = new Client({
    host: root,
    port: 5432,
    user: 'typed_sql',
    database: 'postgres',
    ssl: false,
    connectionTimeoutMillis: 5000,
  })
  let stop: (() => Promise<void>) | undefined
  let connected = false
  async function close() {
    try {
      if (connected) await client.end()
    } finally {
      try {
        await stop?.()
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  }
  try {
    await run(inputs[3], ['-D', data, '-U', 'typed_sql', '--encoding=UTF8', '--locale=C', '--no-sync'])
    const server = spawn(inputs[2], ['-D', data, '-k', root, '-p', '5432', '-c', 'listen_addresses='], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let log = ''
    server.stderr.on('data', (chunk) => {
      log = (log + String(chunk)).slice(-4096)
    })
    let exited = false
    const done = new Promise<void>((accept) => {
      server.once('error', (error) => {
        log += error.message
      })
      server.once('close', () => {
        exited = true
        accept()
      })
    })
    const terminate = () => {
      if (!exited) server.kill('SIGINT')
    }
    process.once('exit', terminate)
    stop = async () => {
      terminate()
      await done
      process.off('exit', terminate)
    }
    const deadline = Date.now() + 20000
    while (true) {
      if (exited || Date.now() >= deadline) throw new Error('PostgreSQL startup failed. ' + log)
      const pid = await readFile(join(data, 'postmaster.pid'), 'utf8').catch(() => '')
      if (pid.split('\n')[7]?.trim() === 'ready') break
      await delay(20)
    }
    await client.connect()
    connected = true
    const version = (await client.query('show server_version_num')).rows[0]?.server_version_num
    if (Number(version) !== postgresVersionNum) throw new Error('Unexpected native PostgreSQL version.')
    for (const extension of options.extensions ?? []) {
      if (!supportedExtensions.includes(extension)) throw new Error(`Unsupported PostgreSQL extension: ${extension}`)
      if (extension !== 'plpgsql') await client.query(`create extension if not exists "${extension}"`)
    }
    for (const path of options.schemaFiles) {
      const source = options.readSchemaFile ? await options.readSchemaFile(path) : await readFile(path, 'utf8')
      await client.query(executableSchema(source, path))
      await client.query('reset all')
    }
    const database: AnalysisDatabase = {
      postgresVersionNum,
      close,
      async query<Row>(text: string, params?: readonly unknown[]) {
        const result = await client.query(text, params ? [...params] : undefined)
        return { rows: result.rows as Row[] }
      },
    }
    const library = native.library.replaceAll("'", "''")
    await bindTypedSqlPostgresAnalyzer({
      query: (sql) => database.query(sql.replace('$libdir/postgres_typed_sql_analyzer', () => library)),
    })
    return database
  } catch (error) {
    await close()
    throw error
  }
}
