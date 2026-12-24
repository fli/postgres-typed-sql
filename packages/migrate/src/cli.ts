#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process'
import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import {
  apply,
  adopt,
  baseline,
  admit,
  check,
  openArchive,
  requalify,
  type Rollout,
  type DatabaseStart,
  diff,
  inspectCleanup,
  inspect,
  retain,
  newMigration,
  prepare,
  qualify,
  readHistory,
  show,
  status,
  refresh,
} from './index.js'
import { writeArtifact } from './artifact.js'
import { hash, MigrationError, reason, requireThat, utf8 } from './io.js'

const help = `pts-migrate <command> [--root project] [--json]

  baseline <schema-dump>             Create a first draft from a plain schema-only pg_dump
  new <slug>                         Allocate a provisional SQL file
  history                            Show ordered SQL digests and execution modes
  refresh [--reader path] [-- program args...]  Update schema and typed outputs
  check   [--reader path] [-- program args...]  Verify files without repairing them
  show <table> [--at ref]            Read a table from a schema snapshot
  diff <table> --from ref [--to ref] Compare snapshots
  cleanup [--target key]             Report catalog suggestions
  prepare --parent commit --base commit --source commit
  admit --parent commit --direct commit
  admit --parent commit --base commit --source commit (--merge commit | --squash commit)
  qualify --commit id --app path --out path [--base commit]
          [--external-schemas names] [--external-extensions names] [--external-routines digests]
          [--writer path --writer-sha256 digest] [--consumer path --consumer-sha256 digest]
  requalify <archive> --sha256 digest --out path [--evidence-dir directory]
  retain <archive> --sha256 digest --out path
  inspect                            Identify the database and installation at PTS_MIGRATE_URL
  status <archive> --sha256 digest --target key
  adopt  <archive> --sha256 digest --target key
  apply  <archive> --sha256 digest --target key

Shared status, adopt and apply require PTS_MIGRATE_ROLLOUT, an absolute executable path.\nIt receives the target key and returns JSON with selected and consumers.
Only apply and adopt mutate a shared database. Preparation and admission never publish a Git ref.
A pending status or adoption exits with 2. A refused or failed operation exits with 1.`

const argv = process.argv.slice(2)
const split = argv.indexOf('--')
const childArgs = split < 0 ? [] : argv.slice(split + 1)
const args = split < 0 ? argv : argv.slice(0, split)
const flags: Record<string, string[]> = {
  baseline: [],
  new: [],
  history: [],
  refresh: ['reader'],
  check: ['reader'],
  show: ['at'],
  diff: ['from', 'to'],
  cleanup: ['target'],
  prepare: ['parent', 'base', 'source'],
  admit: ['parent', 'base', 'source', 'direct', 'merge', 'squash'],
  qualify: [
    'commit',
    'app',
    'out',
    'base',
    'writer',
    'writer-sha256',
    'consumer',
    'consumer-sha256',
    'external-schemas',
    'external-extensions',
    'external-routines',
  ],
  requalify: ['sha256', 'out', 'evidence-dir'],
  retain: ['sha256', 'out'],
  inspect: [],
  adopt: ['sha256', 'target'],
  apply: ['sha256', 'target'],
  status: ['sha256', 'target'],
}
const one = new Set(['baseline', 'new', 'show', 'diff', 'adopt', 'apply', 'status', 'retain', 'requalify'])
const text = (value: unknown) => {
  requireThat(typeof value === 'string' && value.trim(), 'ARGUMENT', 'Expected a nonempty argument.')
  return value
}
function database() {
  const url = process.env.PTS_MIGRATE_URL
  requireThat(url, 'NO_TARGET', 'Set PTS_MIGRATE_URL to a dedicated PostgreSQL session URL.')
  return url
}

async function launch(root: string, url: string, revision: string, reader: unknown) {
  const db = new URL(url)
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith('PG') && !name.startsWith('PTS_MIGRATE_'))
    ),
    PGHOST: text(db.searchParams.get('host')),
    PGUSER: db.username,
    PGPORT: db.port,
    PGDATABASE: db.pathname.slice(1),
    PGSSLMODE: 'disable',
    DATABASE_URL: url,
    PTS_MIGRATE_REVISION: revision,
    PTS_MIGRATE_READER: JSON.stringify(reader ?? null),
  }
  const child = spawn(text(childArgs[0]), childArgs.slice(1), { cwd: root, env, stdio: 'inherit', detached: true })
  function signal(name: NodeJS.Signals) {
    if (child.pid)
      try {
        process.kill(-child.pid, name)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
  }
  let timer: NodeJS.Timeout | undefined
  const stop = (name: NodeJS.Signals) => {
    signal(name)
    timer ??= setTimeout(() => signal('SIGKILL'), 5000)
  }
  const interrupt = () => stop('SIGINT')
  const terminate = () => stop('SIGTERM')
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', terminate)
  try {
    process.exitCode = await new Promise<number>((accept, reject) => {
      child.once('error', reject)
      child.once('close', (code, sig) => accept(code ?? (sig === 'SIGINT' ? 130 : sig === 'SIGTERM' ? 143 : 1)))
    })
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', terminate)
    if (timer) {
      clearTimeout(timer)
      signal('SIGKILL')
    }
  }
}

async function run() {
  if (!args.length || args.includes('--help') || args.includes('-h')) return help
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    tokens: true,
    options: {
      ...Object.fromEntries(
        [...new Set(Object.values(flags).flat())].map((name) => [name, { type: 'string' as const }])
      ),
      root: { type: 'string' },
      json: { type: 'boolean' },
    },
  })
  const { positionals, tokens } = parsed
  const command = positionals[0] ?? ''
  requireThat(Object.hasOwn(flags, command), 'ARGUMENT', 'Unknown command. Use pts-migrate --help.')
  requireThat(
    positionals.length === (one.has(command) ? 2 : 1) &&
      (split < 0 || (['refresh', 'check'].includes(command) && childArgs.length > 0 && !parsed.values.json)),
    'ARGUMENT',
    'Invalid arguments for ' + command + '. Use pts-migrate --help.'
  )
  const seen = new Set<string>()
  for (const token of tokens)
    if (token.kind === 'option') {
      requireThat(
        !seen.has(token.name) && (['root', 'json'].includes(token.name) || flags[command]?.includes(token.name)),
        'ARGUMENT',
        'Unexpected or repeated --' + token.name
      )
      seen.add(token.name)
    }
  const values = parsed.values as Record<string, string | boolean | undefined>
  const option = (key: string) => (values[key] === undefined ? undefined : text(values[key]))
  const required = (key: string) => {
    const value = option(key)
    requireThat(value, 'ARGUMENT', 'Missing --' + key)
    return value
  }
  const detached =
    ['status', 'adopt', 'apply', 'inspect', 'retain'].includes(command) || (command === 'cleanup' && !!option('target'))
  requireThat(
    !detached || !option('root'),
    'ARGUMENT',
    'This operation takes a pinned archive or a target and no checkout.'
  )
  const root = detached ? '' : await realpath(resolve(option('root') ?? '.'))
  const load = async (file: string, digest: string) => openArchive(digest, await readFile(resolve(file)))
  const arg = () => text(positionals[1])
  switch (command) {
    case 'baseline':
      return { file: await baseline(root, utf8(await readFile(resolve(arg())), arg())) }
    case 'new':
      return { file: await newMigration(root, arg()) }
    case 'history': {
      const history = await readHistory(root)
      return {
        digest: history.digest,
        steps: history.steps.map(({ position, sha256, file, execution }) => ({ position, sha256, file, execution })),
      }
    }
    case 'show':
      return show(root, arg(), option('at'))
    case 'diff':
      return diff(root, arg(), required('from'), option('to'))
    case 'check':
    case 'refresh': {
      const operation = command === 'refresh' ? refresh : check
      const output = option('reader')
      const { receipt, value } = await operation({ root }, async (revision) => {
        if (!childArgs.length) return output ? revision.writeReader(output) : undefined
        await revision.withDatabase(async (db) => {
          // The same supervisor reclaims the private socket directory and its
          // transient compiler reader, even if the client process is killed.
          const scratch = text(new URL(db.url).searchParams.get('host'))
          const file = output ?? (revision.sql ? resolve(scratch, 'reader.pts') : undefined)
          await launch(root, db.url, db.revision, file ? await revision.writeReader(file) : undefined)
        })
      })
      return childArgs.length ? undefined : { ...receipt, reader: value }
    }
    case 'cleanup':
      return option('target') ? inspectCleanup({ url: database(), key: required('target') }) : inspectCleanup({ root })
    case 'prepare':
    case 'admit': {
      const parent = required('parent')
      if (command === 'admit' && option('direct')) {
        requireThat(
          !['base', 'source', 'merge', 'squash'].some((k) => seen.has(k)),
          'ARGUMENT',
          'A direct commit requires only its parent.'
        )
        return (await admit({ root, parent, candidate: { direct: required('direct') } })).receipt
      }
      const change = { base: required('base'), source: required('source') }
      if (command === 'prepare') return prepare({ root, parent, change })
      requireThat(seen.has('merge') !== seen.has('squash'), 'ARGUMENT', 'Select exactly one of --merge and --squash.')
      const candidate = seen.has('merge') ? { merge: required('merge') } : { squash: required('squash') }
      return (await admit({ root, parent, change, candidate })).receipt
    }
    case 'qualify': {
      const output = required('out')
      const commit = required('commit')
      const application = hash(await readFile(required('app')))
      const starts: DatabaseStart[] = []
      if (option('base')) starts.push({ commit: required('base') })
      if (option('writer') || option('writer-sha256')) {
        const writer = await load(required('writer'), required('writer-sha256'))
        requireThat(writer.kind !== 'consumer', 'ARCHIVE_KIND', 'Provide the original writer archive.')
        starts.push({ writer })
      }
      const consumers =
        option('consumer') || option('consumer-sha256')
          ? [await load(required('consumer'), required('consumer-sha256'))]
          : []
      const build = await qualify({
        root,
        commit,
        application,
        starts,
        consumers,
        externalSchemas: option('external-schemas')?.split(','),
        externalExtensions: option('external-extensions')?.split(','),
        externalRoutines: option('external-routines')?.split(','),
      })
      const sha256 = await writeArtifact(output, build)
      return {
        sha256,
        source: build.source,
        application,
        version: build.version,
        position: build.position,
        starts: build.starts,
      }
    }
    case 'inspect':
      return inspect(database())
    case 'retain': {
      const source = await load(arg(), required('sha256'))
      requireThat(source.kind !== 'consumer', 'ARCHIVE_KIND', 'Use the original full archive.')
      return { sha256: await writeArtifact(required('out'), await retain(source)) }
    }
    case 'requalify': {
      const output = required('out')
      const release = await load(arg(), required('sha256'))
      requireThat(release.kind === 'release', 'ARCHIVE_KIND', 'Requalify with the original runner.')
      const directory = option('evidence-dir')
      const build = await requalify({
        root,
        release,
        resolve: directory ? (digest) => readFile(resolve(directory, digest)) : undefined,
      })
      return { sha256: await writeArtifact(output, build), version: build.version, previous: release.sha256 }
    }
    case 'adopt':
    case 'apply':
    case 'status': {
      const key = required('target')
      const release = await load(arg(), required('sha256'))
      requireThat(release.kind === 'release', 'ARCHIVE_KIND', 'Use a selected current full release.')
      const provider = process.env.PTS_MIGRATE_ROLLOUT
      requireThat(
        provider && isAbsolute(provider),
        'UNKNOWN_CONSUMERS',
        'Set PTS_MIGRATE_ROLLOUT to the absolute path of the rollout observer.'
      )
      const observe = async (): Promise<Rollout> => {
        const { stdout } = await promisify(execFile)(provider, [key], { timeout: 10000, encoding: 'utf8' })
        return JSON.parse(stdout)
      }
      const result = await { adopt, apply, status }[command]({ url: database(), key, observe }, release)
      if (result.kind !== 'complete') process.exitCode = 2
      return result
    }
  }
}

try {
  const result = await run()
  if (result !== undefined) {
    if (typeof result === 'string') process.stdout.write(result + '\n')
    else if (!args.includes('--json') && 'definitions' in result)
      process.stdout.write(result.definitions.join('\n\n') + '\n')
    else process.stdout.write(JSON.stringify(result, null, args.includes('--json') ? undefined : 2) + '\n')
  }
} catch (error) {
  const code = error instanceof MigrationError ? error.code : 'FAILED'
  const message = reason(error)
  process.stderr.write(
    (args.includes('--json')
      ? JSON.stringify({ code, message, details: error instanceof MigrationError ? error.details : undefined })
      : code + ' — ' + message) + '\n'
  )
  process.exitCode = 1
}
