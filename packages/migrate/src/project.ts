import { readFile, readdir, realpath } from 'node:fs/promises'
import type { Files } from './git.js'
import { join, relative, resolve } from 'node:path'
import { compileProject, type Compilation } from 'postgres-typed-sql/project'
import { openImmutableProject } from 'postgres-typed-sql/reader'
import { probe, verifyRoutines, type Probe } from './probes.js'
import { stamp } from './catalog.js'
import { exercise } from './exercises.js'
import { withClient, type Scratch } from './database.js'
import { readHistory, schema, statements, type History, type Source } from './history.js'
import { atomicWrite, hash, identity, inBatches, missing, optionalFile, requireThat, utf8 } from './io.js'
import { assertions } from './runner.js'

export const configuration = 'postgres-typed-sql.config.mjs'

async function projectSql(root: string, kind: 'checks' | 'exercises') {
  const directory = join(root, 'db', kind)
  const names = await readdir(directory).catch((error) => {
    if (missing(error)) return []
    throw error
  })
  const result: Source[] = []
  for (const file of names.sort()) {
    const bytes = await optionalFile(join(directory, file))
    requireThat(
      file.endsWith('.sql') && bytes,
      kind === 'checks' ? 'INVALID_CHECK' : 'INVALID_EXERCISE',
      'Expected a regular SQL file in db/' + kind + ' at ' + file
    )
    result.push({ file, sql: utf8(bytes, file) })
  }
  return result
}

export async function checks(root: string) {
  const result = await projectSql(root, 'checks')
  for (const source of result) {
    const nodes = await statements(source)
    requireThat(
      nodes.length === 1 && nodes[0] && 'SelectStmt' in nodes[0],
      'INVALID_CHECK',
      source.file + ' must contain one SELECT.'
    )
  }
  return result
}

export function generated(path: string) {
  return path.endsWith('.typed-sql.ts') || /(^|\/)postgres-typed-sql\.types\.ts$/u.test(path)
}

// Without a project module no application code or unrelated assets can
// affect SQL analysis. Keep those blobs in Git without copying them to disk.
export function projectInputs(files: Files): Files {
  if (files.has(configuration)) return files
  return new Map(
    [...files].filter(([name]) => name.startsWith('db/') || name.endsWith('.typed.sql') || generated(name))
  )
}

async function discover(dir: string, files: string[]) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name)
    if (
      entry.isDirectory() &&
      !['.git', 'node_modules', 'dist', 'dist-test', '.next', 'coverage', '.turbo'].includes(entry.name)
    )
      await discover(file, files)
    if (entry.name.endsWith('.typed.sql') || generated(file)) {
      requireThat(entry.isFile(), 'INVALID_FILE', 'Expected a regular project input at ' + file)
      files.push(file)
    }
  }
}
export async function sources(dir: string) {
  const files: string[] = []
  await discover(dir, files)
  return files.sort()
}

export interface ProjectOptions {
  /** Require checked-in generated modules even when all previous outputs were removed. */
  readonly generatedFiles?: boolean
  /** Host-owned, positional SQL used outside the typed query inventory. */
  readonly programs?: readonly Source[]
}

export async function compile(root: string, schemaHash: string, write: boolean, options: ProjectOptions = {}) {
  const config = join(root, configuration)
  const managed = await optionalFile(config)
  const files = await sources(root)
  const generate = options.generatedFiles || files.some(generated)
  if (!managed && !generate && !files.length) return
  const result = await compileProject(managed ? config : { rootDir: root, schema, cache: { deterministic: true } }, {
    expectedGeneration: { rootDir: root, typesOutput: join(root, 'postgres-typed-sql.types.ts') },
    expectedSchema: [{ path: join(root, schema), sha256: schemaHash }],
    outputs: {
      analysis: true,
      provenance: true,
      catalog: generate,
      prepared: true,
      generate: generate ? (write ? true : 'check') : false,
    },
  })
  requireThat(
    result.provenance?.profile,
    'COMPILER_VERSION',
    'Install the compiler and migration archives from the same workspace build.'
  )
  requireThat(result.analysis && result.prepared, 'MISSING_ANALYSIS', 'Compiler did not produce a complete revision.')
  requireThat(result.analysis.rootDir === root, 'CONFIG_ROOT', 'Run migration tooling at the query project root.')
  // A custom include list may narrow analysis, but no SQL in this project
  // may silently escape verification.
  const included = new Set(result.prepared.sources)
  for (const file of files)
    if (file.endsWith('.typed.sql'))
      requireThat(
        included.has(file),
        'UNCHECKED_QUERY',
        relative(root, file) + ' was omitted by the compiler configuration.'
      )
  return result
}

// Bind the bytes the compiler actually produced, even if a second process
// replaces or creates outputs between generation and filesystem verification.
function expectedOutputs(root: string, compilation?: Compilation) {
  if (compilation?.catalog === undefined) return identity([])
  const entries = new Map<string, string>()
  entries.set('postgres-typed-sql.types.ts', hash(compilation.catalog))
  for (const query of compilation.analysis?.statements ?? []) {
    const path = relative(root, query.source).replace(/\.typed\.sql$/u, '.typed-sql.ts')
    entries.set(path, hash(query.moduleText))
  }
  return identity([...entries.keys()].sort().map((path) => [path, entries.get(path)]))
}

async function outputDigest(root: string, files: string[]) {
  const digests = await inBatches(files.filter(generated), async (file) => {
    const bytes = await optionalFile(file)
    requireThat(bytes, 'STALE', 'Missing generated output ' + relative(root, file))
    return [relative(root, file), hash(bytes)]
  })
  return identity(digests)
}

export interface Revision {
  readonly outputs: string
  readonly probes: readonly Probe[]
  readonly history: History
  readonly schema: string
  readonly catalog: string
  readonly revision: string
  readonly compilation?: Compilation
  readonly checks: readonly Source[]
  readonly exercises: readonly Source[]
}

export async function verifyFiles(root: string, revision: Revision) {
  requireThat(
    (await readHistory(root)).digest === revision.history.digest,
    'STALE',
    'Migration history changed during preparation.'
  )
  requireThat(
    hash(await readFile(join(root, schema))) === revision.schema,
    'STALE',
    'The generated schema changed during preparation.'
  )
  requireThat(
    identity(await checks(root)) === identity(revision.checks),
    'STALE',
    'Database checks changed during preparation.'
  )
  requireThat(
    identity(await projectSql(root, 'exercises')) === identity(revision.exercises),
    'STALE',
    'Writer exercises changed during preparation.'
  )
  const analysis = revision.compilation?.analysis
  const files = await sources(root)
  requireThat(
    (await outputDigest(root, files)) === revision.outputs,
    'STALE',
    'Generated TypeScript outputs changed. Refresh the project.'
  )
  const current = files.filter((file) => file.endsWith('.typed.sql'))
  const managed = join(root, configuration)
  const configWasLoaded = analysis?.inputs.some((input) => input.path === managed) ?? false
  requireThat(!!(await optionalFile(managed)) === configWasLoaded, 'STALE', 'The query configuration changed.')
  requireThat(
    identity(current) === identity((analysis?.statements.map((q) => q.source) ?? []).sort()),
    'STALE',
    'The typed query inventory changed.'
  )
  await inBatches(analysis?.inputs ?? [], async (input) => {
    if (input.role === 'engine') return
    const bytes = await optionalFile(input.path)
    requireThat(bytes && hash(bytes) === input.sha256, 'STALE', 'Changed input ' + relative(root, input.path))
  })
}

export async function evaluate(
  root: string,
  database: Scratch,
  history: History,
  mode: 'refresh' | 'check',
  options: ProjectOptions = {},
  guard: () => void = () => {}
) {
  root = await realpath(root)
  const rendered = await database.dump()
  const expected = hash(rendered)
  const path = join(root, schema)
  const current = await optionalFile(path)
  if (!current || hash(current) !== expected) {
    requireThat(
      mode === 'refresh',
      'STALE_SCHEMA',
      schema + ' differs from PostgreSQL replay. Run pts-migrate refresh and include the generated change.'
    )
    requireThat((await readHistory(root)).digest === history.digest, 'STALE', 'Migration changed while rendering.')
    guard()
    // Publish the schema independently. A broken query must not make it
    // impossible to see the new database shape and fix that query.
    await atomicWrite(path, rendered)
  }
  const assertionsSql = await checks(root)
  const exercises = await projectSql(root, 'exercises')
  guard()
  const compilation = await compile(root, expected, mode === 'refresh', options)
  const { catalog, probes } = await withClient(database.url, async (client) => {
    await verifyRoutines(client)
    const queries =
      compilation?.analysis?.statements.map((q) => ({ file: relative(root, q.source), sql: q.descriptor.text })) ?? []
    const probes = await probe(client, [...queries, ...(options.programs ?? [])])
    await assertions(client, assertionsSql)
    return { catalog: await stamp(client), probes }
  })
  guard()
  await exercise(database, exercises)
  const outputs = expectedOutputs(root, compilation)
  const revision = identity([
    history.digest,
    expected,
    catalog,
    outputs,
    compilation?.revision,
    probes,
    assertionsSql,
    exercises,
  ])
  const result = {
    outputs,
    history,
    probes,
    schema: expected,
    catalog,
    revision,
    compilation,
    checks: assertionsSql,
    exercises,
  }
  await verifyFiles(root, result)
  guard()
  return result
}

export async function writeReader(root: string, revision: Revision, output: string) {
  const compiled = revision.compilation
  requireThat(compiled?.prepared, 'MISSING_ANALYSIS', 'No typed SQL project is present.')
  requireThat(output.endsWith('.pts'), 'INVALID_READER', 'Choose a .pts destination for the prepared reader.')
  await verifyFiles(await realpath(root), revision)
  const receipt = { ...(await compiled.prepared.write(resolve(output))), configIdentity: compiled.configIdentity }
  const reader = await openImmutableProject(await realpath(root), receipt)
  for (const source of reader.sources) {
    const sql = await readFile(source, 'utf8')
    requireThat(
      reader.compile(source, sql) === compiled.prepared.compile(source, sql),
      'STALE',
      'Reader bytes differ from the selected project.'
    )
  }
  await verifyFiles(root, revision)
  return receipt
}
