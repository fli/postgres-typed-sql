import { randomUUID } from 'node:crypto'
import { readFile, readdir, realpath, rename, rm } from 'node:fs/promises'
import type { Files } from './git.js'
import { dirname, join, relative, resolve } from 'node:path'
import { compileProject, type Compilation } from 'postgres-typed-sql/project'
import { openImmutableProject } from 'postgres-typed-sql/reader'
import { probe, verifyRoutines, type Probe } from './probes.js'
import { stamp } from './catalog.js'
import { withClient, type Scratch } from './database.js'
import { readHistory, sameInputs, schema, type History, type Source } from './history.js'
import { atomicWrite, hash, identity, inBatches, MigrationError, missing, optionalFile, requireThat } from './io.js'

export const configuration = 'postgres-typed-sql.config.mjs'

const retired = ['db/checks', 'db/exercises', 'db/upgrade']

export function retiredInput(name: string) {
  return retired.some((path) => name === path || name.startsWith(path + '/'))
}

function refuse(path: string): never {
  throw new MigrationError(
    'REMOVED_INPUT',
    path +
      ' is no longer executed. Move application tests and upgrade data to your test suite. Keep conversion guards in the migration transaction.',
    undefined,
    { path }
  )
}

// Check both Git (including admission's docs-only path) and the actual
// worktree. An empty directory left behind by Git carries no contract.
export function verifyLayout(files: Files) {
  for (const file of files.keys()) if (retiredInput(file)) refuse(file)
}

async function verifyLayoutOnDisk(root: string) {
  for (const path of retired) {
    const entries = await readdir(join(root, path)).catch((error) => {
      if (missing(error)) return []
      throw error
    })
    if (entries.length) refuse(path + '/' + entries.sort()[0])
  }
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
}

export async function verifyFiles(root: string, revision: Revision) {
  requireThat(
    sameInputs(await readHistory(root), revision.history),
    'STALE',
    'Migration history changed during preparation.'
  )
  requireThat(
    (await optionalFile(join(root, schema)).then((bytes) => bytes && hash(bytes))) === revision.schema,
    'STALE',
    'The generated schema changed during preparation.'
  )
  await verifyLayoutOnDisk(root)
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
  await verifyLayoutOnDisk(root)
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
    requireThat(sameInputs(await readHistory(root), history), 'STALE', 'Migration changed while rendering.')
    guard()
    // Publish the schema independently. A broken query must not make it
    // impossible to see the new database shape and fix that query.
    await atomicWrite(path, rendered)
  }
  guard()
  const compilation = await compile(root, expected, mode === 'refresh', options)
  const { catalog, probes } = await withClient(database.url, async (client) => {
    await verifyRoutines(client)
    const queries =
      compilation?.analysis?.statements.map((q) => ({ file: relative(root, q.source), sql: q.descriptor.text })) ?? []
    const probes = await probe(client, [...queries, ...(options.programs ?? [])])
    return { catalog: await stamp(client), probes }
  })
  guard()
  const outputs = expectedOutputs(root, compilation)
  const revision = identity([
    history.digest,
    ...(history.environment === undefined ? [] : [hash(history.environment)]),
    expected,
    catalog,
    outputs,
    compilation?.revision,
    probes,
  ])
  const result = {
    outputs,
    history,
    probes,
    schema: expected,
    catalog,
    revision,
    compilation,
  }
  await verifyFiles(root, result)
  guard()
  return result
}

export async function writeReader(root: string, revision: Revision, output: string, guard: () => void) {
  const compiled = revision.compilation
  requireThat(compiled?.prepared, 'MISSING_ANALYSIS', 'No typed SQL project is present.')
  requireThat(output.endsWith('.pts'), 'INVALID_READER', 'Choose a .pts destination for the prepared reader.')
  await verifyFiles(await realpath(root), revision)
  const file = resolve(output)
  const staged = join(dirname(file), '.' + randomUUID() + '.pts')
  try {
    const receipt = { ...(await compiled.prepared.write(staged)), configIdentity: compiled.configIdentity }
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
    guard()
    await rename(staged, file)
    return { ...receipt, file }
  } finally {
    await rm(staged, { force: true })
  }
}
