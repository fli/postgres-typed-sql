import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { register } from 'node:module'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { MessageChannel, type MessagePort } from 'node:worker_threads'

import {
  checkOperationPaths,
  jsonbContractProjectionPaths,
  resolveConfig,
  type PostgresTypedSqlConfig,
  type ResolvedPostgresTypedSqlConfig,
} from './config.js'
import { trackConfigImports } from './config-loader-sync.js'
import { cacheSlot, digest, portablePath } from './artifact-io.js'
import { incrementalImage } from './schema-update.js'
import { blockImage } from './schema-blocks.js'
import { compatibility } from './compatibility.js'
import { statementCache } from './analysis-cache.js'
import { nativeReader } from './project-files.js'
import { nativeInputs } from './native-engine.js'
import { createAnalysisDatabase, postgresVersionNum } from './engine.js'
import {
  analyzeIndependentSources,
  analyzeTypedSqlSource,
  compileTypedSqlSource,
  analyzeTypedSqlSources,
  findTypedSqlFiles,
  ignoredDiscoveryDirectories,
  type QuerySourceAnalyzerContext,
} from './generator.js'
import { buildCatalogTypes } from './catalog-generator.js'
import { enableAnalysisCatalogReuse } from './analyzer-ir.js'
import { projectAnalysisVersion, type QueryAnalysis, type WorkerProjectReply } from './project-facts.js'
import { verifyInBatches } from './verify-inputs.js'

const watched = new Set<string>()
let dependencyPort: MessagePort | undefined
let syncHooks: ReturnType<typeof trackConfigImports>
let session: QuerySourceAnalyzerContext | undefined
let queue = Promise.resolve()

process.on('disconnect', () => {
  const timer = setTimeout(() => process.exit(1), 5000)
  void queue.finally(async () => {
    try {
      await session?.database.close()
    } finally {
      clearTimeout(timer)
      process.exit(0)
    }
  })
})
if (!process.connected) process.exit(0)

async function dependencySnapshot(): Promise<[string, string][]> {
  if (syncHooks) return syncHooks.snapshot()
  const port = dependencyPort
  if (!port) return []
  return new Promise((accept) => {
    port.once('message', accept)
    port.postMessage('snapshot')
  })
}

async function engineInputFiles(directory: string): Promise<string[]> {
  const files: string[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name)
    if (entry.isDirectory()) files.push(...(await engineInputFiles(path)))
    else if (entry.isFile()) files.push(path)
    else throw new Error(`Analysis engine input must be a regular file: ${path}`)
  }
  return files.toSorted()
}

async function main(): Promise<void> {
  const configPath = process.argv[2]
  if (!configPath) throw new Error('A configuration path is required.')
  const inline =
    process.argv[4] === 'inline'
      ? new Promise<ResolvedPostgresTypedSqlConfig>((accept) => process.once('message', accept))
      : undefined
  if (!inline) watched.add(configPath)
  const declared: unknown = JSON.parse(process.argv[3] ?? '[]')
  if (!Array.isArray(declared) || !declared.every((path: unknown) => typeof path === 'string'))
    throw new Error('Invalid configuration dependency paths.')
  const declaredPaths: string[] = declared
  for (const path of declaredPaths) watched.add(path)
  const declaredInputs: [string, string][] = await Promise.all(
    declaredPaths.map(async (path) => [
      path,
      createHash('sha256')
        .update(await readFile(path))
        .digest('hex'),
    ])
  )
  syncHooks = trackConfigImports()
  if (!syncHooks) {
    const { port1, port2 } = new MessageChannel()
    dependencyPort = port1
    register(new URL('./config-loader.js', import.meta.url), {
      parentURL: import.meta.url,
      data: { port: port2 },
      transferList: [port2],
    })
  }
  const config = inline
    ? await inline
    : await (async () => {
        const module: { default?: PostgresTypedSqlConfig } = await import(pathToFileURL(configPath).href)
        if (!module.default || typeof module.default !== 'object')
          throw new Error('Configuration must default-export an object.')
        return resolveConfig({
          ...module.default,
          rootDir: resolve(dirname(configPath), module.default.rootDir ?? '.'),
        })
      })()
  const dependencies = await dependencySnapshot()
  syncHooks?.seal()
  for (const [path] of dependencies) watched.add(path)
  for (const path of config.schemaFiles) watched.add(path)
  const projectionPaths = jsonbContractProjectionPaths(config.jsonbFunctionContracts).map((path) =>
    resolve(config.rootDir, path)
  )
  for (const path of projectionPaths) watched.add(path)
  const projectionContents = new Map(
    await Promise.all(projectionPaths.map(async (path) => [path, await readFile(path, 'utf8')] as const))
  )
  const schemas = await Promise.all(
    config.schemaFiles.map(async (path) => [path, await readFile(path, 'utf8')] as const)
  )
  const schemaContents = new Map(schemas)
  const toolDirectory = fileURLToPath(new URL('./', import.meta.url))
  const inputs: [string, string][] = [...declaredInputs]
  for (const [path, hash] of dependencies) {
    if (hash) {
      inputs.push([path, hash])
      continue
    }
    const toolRelativePath = relative(toolDirectory, path)
    if (!isAbsolute(toolRelativePath) && toolRelativePath !== '..' && !toolRelativePath.startsWith(`..${sep}`)) continue
    throw new Error(`SQL configuration source was not observed. Restart without preloading this module: ${path}`)
  }
  const configInputs = inputs.slice()
  for (const [path, content] of schemas) inputs.push([path, createHash('sha256').update(content).digest('hex')])
  for (const [path, content] of projectionContents)
    inputs.push([path, createHash('sha256').update(content).digest('hex')])
  inputs.sort(([left], [right]) => left.localeCompare(right))
  const enginePaths = await engineInputFiles(fileURLToPath(new URL('./vendor/', import.meta.url)))
  if (config.native) {
    enginePaths.push(...(await nativeInputs(config.native)))
  }
  for (const path of enginePaths) {
    inputs.push([
      path,
      createHash('sha256')
        .update(await readFile(path))
        .digest('hex'),
    ])
  }
  const producer = await readFile(new URL('../package.json', import.meta.url), 'utf8')
  const packageInfo: { version: string } = JSON.parse(producer)
  const root = config.rootDir
  const local = (path: string) => portablePath(root, path)
  const key = (items: unknown) => digest(JSON.stringify(items))
  let configIdentity = key({ config, inputs, producer })
  let compiler = ''
  let schemaCompiler = ''
  let catalogCompiler = ''
  const schema = key(schemas.map(([path, text]) => [local(path), digest(text)]))
  // Strip only leading SQL whitespace and complete line comments. Never
  // touch strings, function bodies, psql commands or token boundaries.
  const semanticSchemas = new Map(
    schemas.map(([path, text]) => [path, text.replace(/^(?:(?:[ \t\r\n]+)|--[^\r\n]*(?:\r\n?|\n|$))+/u, '')])
  )
  const statementSchema = key([...semanticSchemas].map(([path, text]) => [local(path), digest(text)]))
  if (config.cache) {
    if (!syncHooks) throw new Error('Persistent SQL analysis requires Node.js 22.15 or newer.')
    const files = (await readdir(toolDirectory)).filter((name) => name.endsWith('.js')).sort()
    const code = await Promise.all(
      files.map(async (name) => [name, digest(await readFile(resolve(toolDirectory, name)))] as const)
    )
    const assets = new Map(inputs)
    const engine = enginePaths.map((path) => [portablePath(toolDirectory, path), assets.get(path)])
    const configSources = configInputs
      .map(([path, hash]) => {
        const tool = portablePath(toolDirectory, path)
        return [tool.startsWith('../') ? 'project/' + local(path) : 'compiler/' + tool, hash] as const
      })
      .sort(([a], [b]) => (a < b ? -1 : a === b ? 0 : 1))
    const normalized = {
      ...config,
      rootDir: '.',
      include: config.include.map(local),
      operations: config.operations?.map(local),
      schemaFiles: config.schemaFiles.map(local),
      typesOutput: local(config.typesOutput),
      cache: true,
    }
    const ids = compatibility(code, engine, config.extensions, config.native, projectAnalysisVersion)
    schemaCompiler = ids.engine
    compiler = key([ids.analysis, normalized, configSources])
    catalogCompiler = key([ids.catalog, normalized, configSources])
    configIdentity = key([
      compiler,
      ids.runtime,
      ids.declarations,
      ids.catalog,
      configSources,
      schema,
      [...projectionContents].map(([path, text]) => [local(path), digest(text)]),
    ])
  }
  const cache =
    config.cache &&
    statementCache({
      root,
      directory: config.cache.directory,
      compiler,
      schema: statementSchema,
      identity: configIdentity,
      schemas: semanticSchemas,
      projections: projectionContents,
      config,
      plain: !config.extensions.length && !config.jsonbFunctionContracts.length && !config.native,
    })
  const catalogKey = key([catalogCompiler, schema])
  const catalogSlot = config.cache && cacheSlot(config.cache.directory, catalogKey, catalogKey, 'catalog')
  let prefix = schemaCompiler
  const store = config.cache
  const schemaCache = store?.schema
    ? schemas.map(([path, sql], index) => {
        const previous = prefix
        prefix = key([prefix, local(path), digest(sql)])
        // Bound the number of retained checkpoints for long migration sequences.
        if (index !== schemas.length - 1 && (index + 1) % Math.ceil(schemas.length / 4) !== 0) return
        const slot = cacheSlot(
          store.directory,
          key([schemaCompiler, local(config.schemaFiles[0] ?? root), index, store.schema]),
          store.schema === 'incremental' ? key([previous, local(path)]) : prefix,
          'schema'
        )
        if (store.schema === 'incremental') return incrementalImage(slot, sql)
        return store.schema === 'blocks' ? blockImage(store.directory, slot) : slot
      })
    : undefined
  const work = { databaseStarts: 0, databaseQueries: 0, catalogBuilds: 0, inventoryScans: 0, analyzedStatements: 0 }
  let prior: { id: number; statements: Map<string, QueryAnalysis> } | undefined
  async function getSession() {
    if (!session) {
      const database = await createAnalysisDatabase({
        extensions: config.extensions,
        native: config.native,
        schemaFiles: config.schemaFiles,
        schemaCache,
        readOnlyCheckpoints: process.argv[5] === 'helper',
        readSchemaFile: async (path) => {
          const content = schemaContents.get(path)
          if (content === undefined) throw new Error(`Missing schema snapshot ${path}.`)
          return content
        },
      })
      work.databaseStarts++
      const query = database.query.bind(database)
      database.query = (sql, params) => {
        work.databaseQueries++
        return query(sql, params)
      }
      session = {
        database,
        config,
        projectionContents,
        sharedProjections: config.assumeRepeatableProjectionAnalysis || cache ? {} : undefined,
        previousStatements: config.assumeRepeatableStatementAnalysis && !cache ? new Map() : undefined,
      }
      if (config.assumeStableAnalysisCatalog || cache) {
        enableAnalysisCatalogReuse(database, {
          reuseIndexAnalysis: !!cache || config.assumeRepeatableStatementAnalysis === true,
        })
      }
    }
    return session
  }
  const watchedFiles = [...watched].sort()
  dependencyPort?.close()
  dependencyPort = undefined
  process.on(
    'message',
    (message: {
      id: number
      previousSnapshotId?: number
      measure?: boolean
      paths: string[]
      operation:
        | 'overlay'
        | 'prewarm'
        | 'changes'
        | 'compile'
        | 'declarations'
        | 'analyze'
        | 'project'
        | 'inventory'
        | 'catalog'
      sourcePath: string
      content: string
    }) => {
      queue = queue.then(async () => {
        try {
          syncHooks?.assertNoLateImports()
          if (!syncHooks && message.operation !== 'compile' && message.operation !== 'declarations')
            throw new Error('Project analysis requires Node.js 22.15 or newer to track configuration imports safely.')
          const inventory = async () => {
            work.inventoryScans++
            const scan = nativeReader()?.inventory
            let paths: string[] | undefined
            if (scan && process.platform !== 'win32') {
              try {
                paths = scan(config.include, [...ignoredDiscoveryDirectories]).sort()
              } catch {
                /* Use the ordered portable diagnostics. */
              }
            }
            paths ??= (await findTypedSqlFiles(config, ['.typed.sql'])).toSorted()
            checkOperationPaths(config, paths)
            return paths
          }
          let result: unknown
          let hit: boolean | undefined
          if (message.operation === 'prewarm') {
            const warm = await getSession()
            if (cache && config.jsonbFunctionContracts.length && !warm.sharedProjections?.contracts)
              await analyzeIndependentSources(warm, [])
            result = null
          } else if (message.operation === 'inventory') {
            result = await inventory()
          } else if (message.operation === 'catalog') {
            const saved = await catalogSlot?.read()
            if (saved) result = saved.toString('utf8')
            else {
              work.catalogBuilds++
              const text = await buildCatalogTypes((await getSession()).database, config)
              syncHooks?.assertNoLateImports()
              await catalogSlot?.write(Buffer.from(text))
              result = text
            }
          } else if (message.operation === 'overlay' && cache) {
            // An unsaved buffer belongs to one pinned revision and never goes
            // into the on-disk cache, even if a save races this request.
            const reused = await cache.overlay(message.sourcePath, message.content)
            result =
              reused ?? (await analyzeTypedSqlSource({ ...message, ...(await getSession()), declarations: true }))
            if (!reused) work.analyzedStatements++
          } else if (message.operation === 'changes' && cache) {
            const costs: [string, number][] | undefined = message.measure ? [] : undefined
            const { statements, reused, commit } = await cache.project(message.paths, getSession, true, costs)
            syncHooks?.assertNoLateImports()
            await commit()
            work.analyzedStatements += statements.length - reused
            result = { statements, reused, costs }
          } else if (message.operation === 'project') {
            const paths = await inventory()
            const cached = await cache?.project(paths, getSession)
            const statements =
              cached?.statements ?? (await analyzeTypedSqlSources({ ...(await getSession()), sourcePaths: paths }))
            if (JSON.stringify(paths) !== JSON.stringify(await inventory()))
              throw new Error('SQL inventory changed during analysis.')
            await verifyInBatches(statements, async (statement) => {
              const content = await readFile(statement.source)
              if (createHash('sha256').update(content).digest('hex') !== statement.sourceSha256)
                throw new Error(`SQL input changed during analysis: ${statement.source}`)
            })
            syncHooks?.assertNoLateImports()
            work.analyzedStatements += statements.length - (cached?.reused ?? 0)
            await cached?.commit()
            const previous = prior && message.previousSnapshotId === prior.id ? prior.statements : undefined
            const payload = previous
              ? statements.map((statement) =>
                  previous.get(statement.source) === statement ? statement.source : statement
                )
              : statements
            if (cache || session?.previousStatements) {
              const map = new Map(statements.map((statement) => [statement.source, statement]))
              if (session?.previousStatements) session = { ...session, previousStatements: map }
              prior = { id: message.id, statements: map }
            }
            result = {
              version: projectAnalysisVersion,
              producer: { name: 'postgres-typed-sql', version: packageInfo.version },
              postgresVersionNum: session?.database.postgresVersionNum ?? postgresVersionNum,
              rootDir: config.rootDir,
              include: config.include,
              extensions: config.extensions,
              statements: payload,
              snapshotId: prior?.id,
              ...(cached
                ? {
                    reuse: {
                      hits: cached.reused,
                      misses: statements.length - cached.reused,
                      databaseOpened: !!session,
                    },
                  }
                : {}),
            } satisfies WorkerProjectReply
          } else {
            const declarations = message.operation === 'declarations'
            if (cache) {
              const saved = await cache.lookup(message.sourcePath, message.content, getSession)
              hit = !!saved
              if (!saved) work.analyzedStatements++
              const query =
                saved ?? (await analyzeTypedSqlSource({ ...message, ...(await getSession()), declarations: true }))
              syncHooks?.assertNoLateImports()
              if (!saved) await cache.remember(query, message.content)
              result = message.operation === 'analyze' ? query : declarations ? query.declarationText : query.moduleText
            } else if (message.operation === 'analyze') {
              result = await analyzeTypedSqlSource({ ...message, ...(await getSession()) })
            } else result = await compileTypedSqlSource({ ...message, ...(await getSession()) }, declarations)
          }
          syncHooks?.assertNoLateImports()
          if (!cache && ['compile', 'analyze', 'declarations'].includes(message.operation)) work.analyzedStatements++
          const usage = process.resourceUsage()
          process.send?.({
            work: {
              ...work,
              workerCpuMs: (usage.userCPUTime + usage.systemCPUTime) / 1000,
              workerPeakRssKiB: usage.maxRSS,
            },
            id: message.id,
            databaseOpened: !!session,
            ...(hit !== undefined
              ? { reuse: { hits: hit ? 1 : 0, misses: hit ? 0 : 1, databaseOpened: !!session } }
              : {}),
            result,
          })
        } catch (error) {
          try {
            await session?.database.close()
          } finally {
            session = undefined
            prior = undefined
          }
          process.send?.({ id: message.id, error: error instanceof Error ? error.message : String(error) })
        }
      })
    }
  )
  process.send?.({
    configIdentity,
    cacheDirectory: config.cache?.directory,
    resolvedConfig: config.cache ? config : undefined,
    projectMetadata: {
      version: projectAnalysisVersion,
      producer: { name: 'postgres-typed-sql', version: packageInfo.version },
      postgresVersionNum,
      extensions: config.extensions,
    },
    watchedFiles,
    rootDir: config.rootDir,
    include: config.include,
    inputs,
    schemaFiles: config.schemaFiles,
    projectionPaths,
    enginePaths,
  })
}

main().catch(async (error: unknown) => {
  for (const [path] of await dependencySnapshot()) watched.add(path)
  dependencyPort?.close()
  process.send?.({ error: error instanceof Error ? error.message : String(error), watchedFiles: [...watched] })
  process.exitCode = 1
  process.disconnect?.()
})
