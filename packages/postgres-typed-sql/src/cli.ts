#!/usr/bin/env node

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

import { requiresTransaction } from './database-execution.js'
import { portablePath, pruneCache } from './artifact-io.js'
import { resolveConfig, type PostgresTypedSqlConfig } from './config.js'
import { publishProject, requestPreparation, serveProject } from './compiler-server.js'
import { openQueryProject } from './query-project.js'
import { generateTypedSql } from './generator.js'

const usage = `Postgres Typed SQL

Usage:
  postgres-typed-sql generate [--check] [options]
  postgres-typed-sql operations [--check <snapshot>] [--config <file>] [--root <directory>]
  postgres-typed-sql check-results [--project <tsconfig>] [--include <path>] [--handler <file#export>] [--runExternalCode]
  postgres-typed-sql prune --older-than-days <days> [--config <file>] [--root <directory>]
  postgres-typed-sql prepare --output <file> [--socket <path>] [--config <file>] [--root <directory>]
  postgres-typed-sql serve --output <file> --socket <path> [--watch] [--prewarm] [--config <file>] [--root <directory>]

Options:
  --check                Fail if generated files or the specified operation snapshot would change
  --config <file>       JavaScript configuration module
  --root <directory>    Project root
  --schema <file>       Schema SQL file; repeat for ordered files
  --include <directory> Directory to scan; repeat as needed
  --project <tsconfig>  TypeScript project for check-results (default tsconfig.json)
  --handler <file#export> Require forwarding or one of these handlers; repeat as needed
  --runExternalCode     Allow tsrs to run trusted content mappers for check-results
  --extension <name>    Supported PostgreSQL extension; repeat as needed
  --types-output <file> Generated catalog types path
  --output <file>        Prepared artifact path
  --watch                Track local development changes using filesystem events
  --prewarm              Start the database before the first request
  --socket <path>       Persistent compiler Unix socket
  --help                Show this help
`

async function loadConfig(path: string): Promise<PostgresTypedSqlConfig> {
  const module = (await import(pathToFileURL(path).href)) as {
    readonly default?: unknown
  }
  if (!module.default || typeof module.default !== 'object') {
    throw new Error(`${path}: configuration module must default-export an object.`)
  }
  return module.default as PostgresTypedSqlConfig
}

function defaultConfigPath(root: string): string | undefined {
  for (const filename of ['postgres-typed-sql.config.mjs', 'postgres-typed-sql.config.js']) {
    const candidate = resolve(root, filename)
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return undefined
}

async function main(): Promise<void> {
  const [command = 'generate', ...args] = process.argv.slice(2)
  if (command === '--help' || command === '-h') {
    process.stdout.write(usage)
    return
  }
  if (command === 'check-results') {
    const { values } = parseArgs({
      args,
      options: {
        root: { type: 'string' },
        project: { type: 'string', short: 'p', default: 'tsconfig.json' },
        include: { type: 'string', multiple: true },
        handler: { type: 'string', multiple: true },
        runExternalCode: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    })
    if (values.help) {
      process.stdout.write(usage)
      return
    }
    try {
      import.meta.resolve('tsrs/sync')
    } catch {
      throw new Error('check-results requires tsrs 7.1. Install it as a development dependency.')
    }
    const { checkResults } = await import('./check-results.js')
    const { files, errors } = checkResults({
      root: resolve(values.root ?? process.cwd()),
      project: values.project,
      include: values.include ?? [],
      handlers: values.handler ?? [],
      runExternalCode: values.runExternalCode ?? false,
    })
    if (errors.length) {
      process.stderr.write(errors.join('\n') + '\n')
      process.exitCode = 1
    } else process.stdout.write(`Checked SQL results in ${files} source files.\n`)
    return
  }
  if (
    command !== 'operations' &&
    command !== 'generate' &&
    command !== 'prepare' &&
    command !== 'serve' &&
    command !== 'prune'
  ) {
    throw new Error(`Unknown command ${JSON.stringify(command)}.\n\n${usage}`)
  }

  const parsed = parseArgs({
    args,
    allowPositionals: false,
    options: {
      config: { type: 'string' },
      ...(command === 'generate' ? { check: { type: 'boolean' as const } } : {}),
      ...(command === 'operations' ? { check: { type: 'string' as const } } : {}),
      ...(command === 'serve' ? { watch: { type: 'boolean' as const }, prewarm: { type: 'boolean' as const } } : {}),
      ...(command === 'prune' ? { 'older-than-days': { type: 'string' as const } } : {}),
      ...(command === 'serve' || command === 'prepare'
        ? { socket: { type: 'string' as const }, output: { type: 'string' as const } }
        : {}),
      extension: { multiple: true, type: 'string' },
      help: { short: 'h', type: 'boolean' },
      include: { multiple: true, type: 'string' },
      root: { type: 'string' },
      schema: { multiple: true, type: 'string' },
      'types-output': { type: 'string' },
    },
    strict: true,
  })

  if (parsed.values.help) {
    process.stdout.write(usage)
    return
  }

  const rootDir = resolve(parsed.values.root ?? process.cwd())
  const configPath = parsed.values.config ? resolve(rootDir, parsed.values.config) : defaultConfigPath(rootDir)
  if (!configPath) {
    throw new Error('No configuration file was found. Create postgres-typed-sql.config.mjs or pass --config.')
  }
  if (command === 'operations') {
    if (Object.keys(parsed.values).some((key) => !['root', 'config', 'check'].includes(key)))
      throw new Error('operations accepts only --root, --config and --check <snapshot>.')
    const project = await openQueryProject(configPath)
    try {
      const snapshot = await project.analyzeProject()
      const operations = snapshot.statements
        .flatMap((entry) => {
          const { operation, name, access, command, columns, parameters, resultKind, rowBounds } = entry.descriptor
          if (!operation) return []
          if (!entry.declarationText) throw new Error(`Missing operation declarations for ${name}.`)
          return [
            {
              source: portablePath(snapshot.rootDir, entry.source),
              name,
              access,
              command,
              concerns: entry.accessEvidence.concerns,
              ...operation,
              requiresTransaction: requiresTransaction(operation),
              parameters: parameters.map(({ propertyName, type }, index) => ({
                propertyName,
                type,
                nullBinding: entry.parameters[index]?.nullBinding,
                nullAdmission: entry.parameters[index]?.nullAdmission,
              })),
              resultKind,
              rowBounds: { min: rowBounds.min, max: rowBounds.max },
              columns: columns.map(({ propertyName, type, nullable, jsonPlan }) => ({
                propertyName,
                type,
                nullable,
                jsonPlan,
              })),
              declarations: entry.declarationText.trimEnd().split('\n'),
              sqlSha256: entry.sqlSha256,
            },
          ]
        })
        .sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0))
      await project.verify(snapshot)
      const report = JSON.stringify({ version: 1, operations }, null, 2) + '\n'
      if (typeof parsed.values.check === 'string') {
        const path = resolve(rootDir, parsed.values.check)
        if ((await readFile(path, 'utf8')) !== report)
          throw new Error(
            `Operation contracts changed. Review the output of postgres-typed-sql operations against ${path}.`
          )
      } else process.stdout.write(report)
    } finally {
      await project.close()
    }
    return
  }
  if (command === 'prune') {
    const config = await loadConfig(configPath)
    const { cache } = resolveConfig({
      ...config,
      rootDir: parsed.values.root ? rootDir : resolve(dirname(configPath), config.rootDir ?? '.'),
    })
    if (!cache) throw new Error('prune requires a configured SQL cache.')
    const days = Number(parsed.values['older-than-days'])
    process.stdout.write(JSON.stringify(await pruneCache(cache.directory, days)) + '\n')
    return
  }
  if (command !== 'generate') {
    const { output, socket } = parsed.values
    if (
      typeof output !== 'string' ||
      !output ||
      Object.keys(parsed.values).some((k) => !['root', 'config', 'output', 'socket', 'watch', 'prewarm'].includes(k))
    )
      throw new Error(`${command} requires --output and accepts only --socket, --root and --config overrides.`)
    const file = resolve(rootDir, output)
    if (typeof socket === 'string' && socket) {
      const address = resolve(rootDir, socket)
      if (command === 'serve')
        return serveProject(address, configPath, file, {
          watch: parsed.values.watch === true,
          prewarm: parsed.values.prewarm === true,
        })
      process.stdout.write(JSON.stringify(await requestPreparation(address, configPath, file)) + '\n')
      return
    }
    if (command === 'serve') throw new Error('serve requires --socket.')
    const project = await openQueryProject(configPath)
    try {
      process.stdout.write(JSON.stringify(await publishProject(project, file)) + '\n')
    } finally {
      await project.close()
    }
    return
  }
  const fileConfig = await loadConfig(configPath)
  const schema = parsed.values.schema ?? fileConfig.schema
  if (!schema) {
    throw new Error('No schema was provided. Configure schema or pass --schema.')
  }

  const result = await generateTypedSql(
    {
      ...fileConfig,
      extensions:
        (parsed.values.extension as PostgresTypedSqlConfig['extensions'] | undefined) ?? fileConfig.extensions,
      include: parsed.values.include ?? fileConfig.include,
      rootDir:
        fileConfig.cache && !parsed.values.root ? resolve(dirname(configPath), fileConfig.rootDir ?? '.') : rootDir,
      schema,
      typesOutput: parsed.values['types-output'] ?? fileConfig.typesOutput,
    },
    { check: parsed.values.check === true }
  )
  if (parsed.values.check) {
    process.stdout.write(`Verified ${result.statementCount} typed SQL statements.\n`)
    return
  }

  const removed = result.removedFiles > 0 ? `; removed ${result.removedFiles} stale files` : ''
  process.stdout.write(`Generated ${result.statementCount} typed SQL statements${removed}.\n`)
}

main().catch((error: unknown) => {
  process.stderr.write(`Postgres Typed SQL failed: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
