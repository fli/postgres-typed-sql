import { execFile, fork } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { findPackageJSON } from 'node:module'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { Client } from 'pg'
import { MigrationError, requireThat } from './io.js'

const run = promisify(execFile)

export function quote(name: string) {
  return '"' + name.replaceAll('"', '""') + '"'
}

// Package managers can accept an incompatible peer with only a warning.
// Resolve the modules Node actually loaded before opening a target session
// or creating a preview. A workspace build must use the sibling compiler.
let compilerVerified = false
function verifyCompiler() {
  if (compilerVerified) return
  const own = findPackageJSON(import.meta.url)
  const peer = findPackageJSON(import.meta.resolve('postgres-typed-sql/project'))
  const reader = findPackageJSON(import.meta.resolve('postgres-typed-sql/reader'))
  const message = 'Install the exact postgres-typed-sql version required by postgres-typed-sql-migrate.'
  requireThat(own && peer && peer === reader, 'COMPILER_VERSION', message)
  const expected = JSON.parse(readFileSync(own, 'utf8')).peerDependencies?.['postgres-typed-sql']
  const { name, version } = JSON.parse(readFileSync(peer, 'utf8'))
  const matches =
    expected === 'workspace:*'
      ? peer === join(dirname(own), '../postgres-typed-sql/package.json')
      : expected === version
  requireThat(
    name === 'postgres-typed-sql' && typeof version === 'string' && matches,
    'COMPILER_VERSION',
    message + ' Expected ' + expected + ', found ' + version + '.'
  )
  compilerVerified = true
}

export async function connect(url: string) {
  verifyCompiler()
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 10000, application_name: 'pts-migrate' })
  // A connection loss between statements must also reach the next query.
  // pg emits a separate error event when there is no pending request.
  client.on('error', () => {})
  await client.connect()
  try {
    await client.query(
      "SET search_path TO public; SET standard_conforming_strings TO on; SET timezone TO 'UTC'; SET lock_timeout TO '5s'; SET statement_timeout TO '5min'"
    )
    const version = await serverVersion(client)
    requireThat(Math.floor(version / 10000) === 18, 'SERVER_VERSION', 'Migration execution requires PostgreSQL 18.')
    return client
  } catch (error) {
    await client.end()
    throw error
  }
}

export async function serverVersion(client: Client) {
  return Number((await client.query('SHOW server_version_num')).rows[0].server_version_num)
}

export async function withClient<T>(url: string, work: (client: Client) => Promise<T>) {
  const client = await connect(url)
  try {
    return await work(client)
  } finally {
    await client.end()
  }
}

export interface Scratch {
  readonly url: string
  readonly dump: () => Promise<string>
  readonly clone: () => Promise<Scratch>
  readonly dispose: () => Promise<void>
}

export interface Cluster {
  readonly database: (template?: Scratch) => Promise<Scratch>
  readonly close: () => Promise<void>
}

// Strip the paired psql framing at the file boundaries, leaving routine bodies alone.
export function dumpBody(output: string) {
  const start =
    /^--\n-- PostgreSQL database dump\n--\n\n\\restrict (\w+)\n\n-- Dumped from database version [^\n]+\n-- Dumped by pg_dump version [^\n]+\n\n/u.exec(
      output
    )
  const end = /\n\\unrestrict (\w+)\n+$/u.exec(output)
  requireThat(start && end && start[1] === end[1], 'DUMP_FORMAT', 'Unexpected PostgreSQL 18 pg_dump framing.')
  return output.slice(start[0].length, end.index)
}

/** A private Unix socket, no TCP listener and no ambient connection defaults. */
export async function startCluster(): Promise<Cluster> {
  verifyCompiler()
  requireThat(
    process.platform !== 'win32' && process.getuid?.() !== 0,
    'POSTGRES_USER',
    'Run the local cluster as a non-root Unix user.'
  )
  const bin = process.env.PTS_PG_BIN ?? (await run(process.env.PG_CONFIG ?? 'pg_config', ['--bindir'])).stdout.trim()
  const executable = (tool: string) => join(bin, tool)
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) =>
          !name.startsWith('PG') && !name.startsWith('PTS_MIGRATE_') && !['DATABASE_URL', 'NODE_OPTIONS'].includes(name)
      )
    ),
    LC_ALL: 'C',
    TZ: 'UTC',
  }
  for (const tool of ['postgres', 'pg_dump']) {
    const version = (await run(executable(tool), ['--version'], { env })).stdout
    requireThat(
      /\b18\.\d+/u.test(version),
      'TOOL_VERSION',
      `Expected PostgreSQL 18, found ${version.trim()}. Set PG_CONFIG to the matching pg_config executable.`
    )
  }
  // The guardian owns the directory and the postmaster. IPC closes even
  // when the caller is killed without a chance to run JS cleanup handlers.
  const child = fork(new URL('./postmaster.js', import.meta.url), [bin], {
    env,
    execArgv: [],
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  let dead = false
  let reason = 'PostgreSQL exited before becoming ready.'
  const exited = new Promise<void>((resolve) => {
    // With IPC and no output streams Node may emit exit without close.
    child.once('error', (error) => {
      reason = error.message
      if (!child.pid) {
        dead = true
        resolve()
      }
    })
    child.once('exit', () => {
      dead = true
      resolve()
    })
  })
  let closing: Promise<void> | undefined
  function close() {
    if (!closing) {
      if (child.connected) child.disconnect()
      closing = exited
    }
    return closing
  }
  try {
    const root = await new Promise<string>((resolve, reject) => {
      child.once('message', (reply: { root?: string; error?: string }) => {
        if (reply.root) resolve(reply.root)
        else reject(new MigrationError('CLUSTER_START', reply.error ?? reason))
      })
      void exited.then(() => reject(new MigrationError('CLUSTER_START', reason)))
    })
    // pg also consults the caller's environment for omitted URL fields.
    // Scope these overrides to this private socket, never to deployment URLs.
    const options = 'sslmode=disable&sslnegotiation=postgres&options=-ctimezone%3DUTC&client_encoding=UTF8'
    const url = (database: string) =>
      `postgresql://pts@preview.invalid:5432/${database}?host=${encodeURIComponent(root)}&${options}`
    let sequence = 0
    const owned = new WeakMap<Scratch, string>()
    async function database(template?: Scratch): Promise<Scratch> {
      const name = 'preview_' + ++sequence
      const source = template ? owned.get(template) : 'template0'
      requireThat(source && !closing && !dead, 'CLUSTER_CLOSED', 'Expected a live database in this cluster.')
      await withClient(url('postgres'), (c) => c.query(`CREATE DATABASE ${quote(name)} TEMPLATE ${quote(source)}`))
      const db: Scratch = {
        url: url(name),
        clone: () => database(db),
        async dump() {
          const { stdout } = await run(
            executable('pg_dump'),
            [
              '-h',
              root,
              '-p',
              '5432',
              '-U',
              'pts',
              '-d',
              name,
              '--schema-only',
              '--no-owner',
              '--no-acl',
              '--no-tablespaces',
              '--exclude-schema=_pts_migrate',
            ],
            { env, maxBuffer: 128 * 1024 * 1024 }
          )
          return '-- Generated by pts-migrate using PostgreSQL 18. Edit db/migrations instead.\n\n' + dumpBody(stdout)
        },
        async dispose() {
          if (!owned.delete(db) || closing || dead) return
          await withClient(url('postgres'), (c) => c.query(`DROP DATABASE ${quote(name)} WITH (FORCE)`))
        },
      }
      owned.set(db, name)
      return db
    }
    return { database, close }
  } catch (error) {
    await close()
    throw error
  }
}

export async function withCluster<T>(work: (cluster: Cluster) => Promise<T>) {
  const cluster = await startCluster()
  try {
    return await work(cluster)
  } finally {
    await cluster.close()
  }
}
