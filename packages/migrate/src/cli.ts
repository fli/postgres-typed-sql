#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  apply,
  enroll,
  capture,
  check,
  cleanup,
  describeRelease,
  diff,
  inspectCleanup,
  inspectTarget,
  legacyInventory,
  legacySelection,
  legacyStatus,
  newMigration,
  prepare,
  qualify,
  readArtifact,
  readHistory,
  show,
  status,
  verifyCandidate,
  withPreview,
  writeArtifact,
  writeReader,
  type Contribution,
  type LegacyFormat,
  type LegacyRow,
  type Revision,
} from './index.js'
import { hash, MigrationError, reason, requireThat } from './io.js'

const help = `pts-migrate <command> [--root project] [--json]

  new <slug>                         Allocate a provisional SQL file
  history                            Show ordered SQL digests and execution modes
  refresh [--reader path]            Replay drafts and refresh schema and typed outputs
  check [--base ref]                 Verify accepted prefix, generated files and queries
  dev -- <executable> [args...]      Run with an isolated DATABASE_URL and verified reader
  show <table> [--at ref]            Read a table from a schema snapshot
  diff <table> --from ref [--to ref] Compare snapshots
  cleanup [--target key]             Report catalog suggestions
  capture --base ref --out path [--source ref] [--id request]
  prepare --request path --head ref
  admit --request path --head ref --candidate ref
  qualify --app path --out path [--at ref] [--from archive --from-sha256 digest]
  target                             Identify the database at PTS_MIGRATE_URL
  status <archive> --sha256 digest --target key
  enroll <archive> --sha256 digest --target key
  apply  <archive> --sha256 digest --target key
  legacy <directory> --format dbmate|versioned [--ledger path] [--boundary n] [--selection path]

Only apply and enroll mutate a shared database. Capture and prepare never publish a Git ref.
A pending status exits with 2. A refused or failed operation exits with 1.`

const argv = process.argv.slice(2)
const split = argv.indexOf('--')
const childArgs = split < 0 ? [] : argv.slice(split + 1)
const flags: Record<string, string[]> = {
  new: [],
  history: [],
  refresh: ['reader'],
  check: ['base'],
  dev: [],
  show: ['at'],
  diff: ['from', 'to'],
  cleanup: ['target'],
  capture: ['base', 'out', 'source', 'id'],
  prepare: ['request', 'head'],
  admit: ['request', 'head', 'candidate'],
  qualify: ['app', 'out', 'at', 'from', 'from-sha256'],
  target: [],
  enroll: ['sha256', 'target'],
  apply: ['sha256', 'target'],
  status: ['sha256', 'target'],
  legacy: ['ledger', 'boundary', 'format', 'selection'],
}
const one = new Set(['new', 'show', 'diff', 'enroll', 'apply', 'status', 'legacy'])
const text = (value: unknown) => {
  requireThat(typeof value === 'string' && value.trim(), 'ARGUMENT', 'Expected a nonempty argument.')
  return value
}
const json = async <T>(path: string): Promise<T> => JSON.parse(await readFile(resolve(path), 'utf8'))
function database() {
  const url = process.env.PTS_MIGRATE_URL
  requireThat(url, 'NO_TARGET', 'Set PTS_MIGRATE_URL to a dedicated PostgreSQL session URL.')
  return url
}

function summary(result: Revision) {
  return {
    revision: result.revision,
    history: result.history.digest,
    position: result.history.steps.length,
    schema: result.schema,
    queries: result.compilation?.analysis?.statements.length ?? 0,
    checks: result.checks.length,
    exercises: result.exercises.length,
  }
}

async function run() {
  const args = split < 0 ? argv : argv.slice(0, split)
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
    positionals.length === (one.has(command) ? 2 : 1) && (command === 'dev' ? childArgs.length : split < 0),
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
  const root = await realpath(resolve(option('root') ?? '.'))
  const arg = () => text(positionals[1])
  switch (command) {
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
      return summary(await check(root, { base: option('base') }))
    case 'refresh':
      return withPreview(root, async (selection) => {
        const output = option('reader')
        return { ...summary(selection), reader: output ? await writeReader(root, selection, output) : undefined }
      })
    case 'dev':
      return withPreview(root, async (selection) => {
        const reader = selection.compilation
          ? await writeReader(
              root,
              selection,
              resolve(root, 'node_modules/.cache/pts-migrate', selection.revision + '.pts')
            )
          : undefined
        const preview = new URL(selection.url)
        const env = {
          ...Object.fromEntries(
            Object.entries(process.env).filter(([name]) => !name.startsWith('PG') && name !== 'PTS_MIGRATE_URL')
          ),
          PGHOST: text(preview.searchParams.get('host')),
          PGUSER: preview.username,
          PGPORT: preview.port,
          PGDATABASE: preview.pathname.slice(1),
          PGSSLMODE: 'disable',
          DATABASE_URL: selection.url,
          PTS_MIGRATE_REVISION: selection.revision,
          PTS_MIGRATE_READER: JSON.stringify(reader ?? null),
        }
        const child = spawn(text(childArgs[0]), childArgs.slice(1), { cwd: root, env, stdio: 'inherit' })
        const stop = () => child.kill('SIGTERM')
        process.once('SIGINT', stop)
        process.once('SIGTERM', stop)
        try {
          const code = await new Promise<number>((accept, reject) => {
            child.once('error', reject)
            child.once('close', (code) => accept(code ?? 1))
          })
          process.exitCode = code
        } finally {
          process.off('SIGINT', stop)
          process.off('SIGTERM', stop)
        }
      })
    case 'cleanup':
      return option('target') ? inspectCleanup(database(), required('target')) : cleanup(root)
    case 'capture': {
      const output = required('out')
      const request = await capture(root, { base: required('base'), source: option('source'), id: option('id') })
      await writeFile(output, JSON.stringify(request) + '\n', { flag: 'wx' })
      return request
    }
    case 'prepare':
    case 'admit': {
      const request = await json<Contribution>(required('request'))
      const options = { head: required('head') }
      return command === 'prepare'
        ? prepare(root, request, options)
        : verifyCandidate(root, request, options, required('candidate'))
    }
    case 'qualify': {
      const output = required('out')
      const app = required('app')
      const previous =
        option('from') || option('from-sha256') ? [await readArtifact(required('from'), required('from-sha256'))] : []
      const artifact = await qualify(root, {
        application: hash(await readFile(app)),
        ref: option('at'),
        from: previous,
      })
      await writeArtifact(output, artifact)
      return describeRelease(artifact)
    }
    case 'target':
      return inspectTarget(database())
    case 'enroll':
      return enroll({
        url: database(),
        target: required('target'),
        artifact: await readArtifact(arg(), required('sha256')),
      })
    case 'apply':
    case 'status': {
      const target = required('target')
      const artifact = await readArtifact(arg(), required('sha256'))
      const result = await (command === 'apply' ? apply : status)({ url: database(), target, artifact })
      if (result.status === 'pending') process.exitCode = 2
      return result
    }
    case 'legacy': {
      const boundary = option('boundary')
      const directory = resolve(root, arg())
      if (boundary) requireThat(/^\d+$/u.test(boundary), 'ARGUMENT', 'Expected integer phase boundary.')
      const inventory = await legacyInventory(directory, required('format') as LegacyFormat, {
        phaseBoundary: boundary ? Number(boundary) : undefined,
      })
      const selection = option('selection')
      const selected = selection
        ? legacySelection(inventory, (await json<{ deferredMigrations: string[] }>(selection)).deferredMigrations)
        : inventory
      const ledger = option('ledger')
      const report = ledger ? legacyStatus(selected, await json<LegacyRow[]>(ledger)) : undefined
      if (report && report.status !== 'complete') process.exitCode = 2
      return { files: inventory.files.length, selected: selected.files.length, digest: selected.digest, report }
    }
  }
}

try {
  const result = await run()
  if (result !== undefined) {
    if (typeof result === 'string') process.stdout.write(result + '\n')
    else if (!argv.includes('--json') && 'definitions' in result)
      process.stdout.write(result.definitions.join('\n\n') + '\n')
    else process.stdout.write(JSON.stringify(result, null, argv.includes('--json') ? undefined : 2) + '\n')
  }
} catch (error) {
  const code = error instanceof MigrationError ? error.code : 'FAILED'
  const message = reason(error)
  process.stderr.write((argv.includes('--json') ? JSON.stringify({ code, message }) : code + ' — ' + message) + '\n')
  process.exitCode = 1
}
