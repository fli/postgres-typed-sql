import { lstat, mkdir, readdir, readFile, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse, type Node } from 'libpg-query'
import { hash, identity, inBatches, MigrationError, missing, optionalFile, reason, requireThat, utf8 } from './io.js'

export const migrations = 'db/migrations'
export const prerequisites = 'db/prerequisites.sql'
export const environment = 'db/environment.sql'
export const schema = 'db/schema.sql'

export interface Source {
  readonly file: string
  readonly sql: string
}

export type Execution =
  | { readonly kind: 'transaction' }
  | { readonly kind: 'backfill-default'; readonly schema: string; readonly table: string; readonly column: string }
  | { readonly kind: 'concurrent-index'; readonly schema: string; readonly table: string; readonly index: string }

export interface Step extends Source {
  readonly position: number
  readonly sha256: string
  readonly execution: Execution
  readonly key: string
}

export interface History {
  /** Immutable legacy input sealed in the first step. */
  readonly prerequisites?: string
  /** Current scratch database definition. Independent of SQL step identity. */
  readonly environment?: string
  readonly steps: readonly Step[]
  readonly digest: string
}

const pattern = /^([0-9]{6})_([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\.sql$/u

export function filename(position: number, slug: string) {
  const file = String(position).padStart(6, '0') + '_' + slug + '.sql'
  requireThat(
    pattern.test(file) && file.length <= 240 && position >= 1,
    'INVALID_NAME',
    'Use a short lowercase slug such as add-tag-ordering.'
  )
  return file
}

export async function parsed({ sql, file }: Source) {
  try {
    const result = await parse(sql)
    requireThat(Math.trunc((result.version ?? 0) / 10000) === 18, 'PARSER_VERSION', 'Expected PostgreSQL 18 grammar')
    return (result.stmts ?? []).map((record) => {
      requireThat(record.stmt, 'PARSE', 'Statement is missing')
      return { node: record.stmt, offset: record.stmt_location ?? 0, length: record.stmt_len ?? 0 }
    })
  } catch (error) {
    throw new MigrationError('PARSE', file + ' — ' + reason(error), error)
  }
}

export async function statements(source: Source): Promise<Node[]> {
  return (await parsed(source)).map(({ node }) => node)
}

// PostgreSQL returns byte offsets. A semicolon inside a quoted routine,
// comment or multibyte string must never split a writer from its assertion.
export async function splitExercise(source: Source) {
  const records = await parsed(source)
  const last = records.at(-1)
  const { file } = source
  requireThat(
    records.length > 1 && last && 'SelectStmt' in last.node && last.offset > 0,
    'INVALID_EXERCISE',
    file + ' needs transactional SQL followed by a SELECT assertion.'
  )
  const bytes = Buffer.from(source.sql)
  const writer = { file, sql: utf8(bytes.subarray(0, last.offset), file) }
  requireThat((await classify(writer)).kind === 'transaction', 'INVALID_EXERCISE', file + ' needs transactional SQL.')
  return { writer, expect: { file, sql: utf8(bytes.subarray(last.offset), file) } }
}

export async function classify(source: Source): Promise<Execution> {
  requireThat(source.sql.trim(), 'EMPTY', source.file + ' has no executable statements')
  const nodes = await statements(source)
  const file = source.file
  requireThat(nodes.length, 'EMPTY', file + ' has no executable statements')
  for (const node of nodes) {
    if ('CallStmt' in node) {
      const call = node.CallStmt.funccall
      const names = call?.funcname?.map((n) => ('String' in n ? n.String.sval : undefined))
      const args = call?.args?.map((n) => ('A_Const' in n ? n.A_Const.sval?.sval : undefined))
      if (
        nodes.length === 1 &&
        names?.length === 2 &&
        names[0] === '_pts_migrate' &&
        names[1] === 'backfill_default' &&
        args?.length === 3 &&
        args[0] &&
        args[1] &&
        args[2]
      )
        return { kind: 'backfill-default', schema: args[0], table: args[1], column: args[2] }
    }
    if ('IndexStmt' in node && node.IndexStmt.concurrent) {
      const { idxname, relation, if_not_exists } = node.IndexStmt
      requireThat(
        nodes.length === 1 && idxname && relation?.relname && !if_not_exists,
        'INDEX_SHAPE',
        file + ' requires a single named CREATE INDEX CONCURRENTLY without IF NOT EXISTS'
      )
      return {
        kind: 'concurrent-index',
        schema: relation.schemaname ?? 'public',
        table: relation.relname,
        index: idxname,
      }
    }
    const tag = Object.keys(node)[0] ?? ''
    // Never retry a failed file outside a transaction. PostgreSQL also
    // refuses commands that cannot run in our transaction block.
    requireThat(
      ![
        'TransactionStmt',
        'CreatedbStmt',
        'DropdbStmt',
        'CreateTableSpaceStmt',
        'DropTableSpaceStmt',
        'AlterSystemStmt',
        'DiscardStmt',
        'CopyStmt',
        'CallStmt',
        'CheckPointStmt',
        'ReindexStmt',
        'ClusterStmt',
        'CreateSubscriptionStmt',
        'DropSubscriptionStmt',
        'AlterSubscriptionStmt',
        'PrepareStmt',
        'ExecuteStmt',
      ].includes(tag) &&
        // PostgreSQL also parses standalone ANALYZE as VacuumStmt.
        !('VacuumStmt' in node && node.VacuumStmt.is_vacuumcmd) &&
        !('DropStmt' in node && node.DropStmt.concurrent) &&
        !('VariableSetStmt' in node && !node.VariableSetStmt.is_local),
      'UNSUPPORTED_SQL',
      `${file} contains unsupported ${tag}. The runner owns the transaction and session.`
    )
  }
  return { kind: 'transaction' }
}

// A long-lived preview still reads and hashes every file. A previously
// classified byte string never needs PostgreSQL to parse it twice.
const classified = new Map<string, Execution>()
export async function history(
  sources: readonly Source[],
  prerequisiteSql?: string,
  environmentSql?: string
): Promise<History> {
  for (const [file, sql] of [
    [prerequisites, prerequisiteSql],
    [environment, environmentSql],
  ] as const) {
    if (sql === undefined) continue
    requireThat(
      typeof sql === 'string' &&
        (file !== prerequisites || sources.length) &&
        (await classify({ file, sql })).kind === 'transaction',
      'INVALID_ENVIRONMENT',
      'Use transactional SQL in ' + file + ' and seal prerequisites with the first migration.'
    )
  }
  const steps: Step[] = []
  for (const { file, sql } of sources) {
    const position = steps.length + 1
    const match = pattern.exec(file)
    requireThat(
      match && Number(match[1]) === position,
      'HISTORY_ORDER',
      `Expected migration ${position}, received ${file}. Check for gaps, duplicates or edited history.`
    )
    utf8(Buffer.from(sql), file)
    const sha256 = hash(sql)
    let execution = classified.get(sha256)
    if (!execution) {
      execution = Object.freeze(await classify({ file, sql }))
      if (classified.size >= 4096) classified.clear()
      classified.set(sha256, execution)
    }
    const key =
      position === 1 && prerequisiteSql !== undefined
        ? identity(['pts/prerequisites/1', hash(prerequisiteSql), file, sha256, execution])
        : identity(['pts/1', file, sha256, execution])
    steps.push(Object.freeze({ position, file, sql, sha256, execution, key }))
  }
  return sealed(steps, prerequisiteSql, environmentSql)
}

function sealed(steps: readonly Step[], prerequisites?: string, environment?: string): History {
  return Object.freeze({
    ...(prerequisites === undefined ? {} : { prerequisites }),
    ...(environment === undefined ? {} : { environment }),
    steps: Object.freeze(steps),
    digest: identity(steps.map((step) => step.key)),
  })
}

/** A committed boundary to reproduce on an isolated database during qualification. */
export function through(history: History, step: Step) {
  requireThat(history.steps[step.position - 1] === step, 'HISTORY_ORDER', 'Missing rehearsal boundary.')
  return sealed(history.steps.slice(0, step.position), history.prerequisites, history.environment)
}

export function sameInputs(a: History, b: History) {
  return a.digest === b.digest && a.environment === b.environment
}

export function suffix(base: History, current: History) {
  for (const step of base.steps) {
    requireThat(
      step.key === current.steps[step.position - 1]?.key,
      'HISTORY_CHANGED',
      `${step.file} is accepted history. Restore it and append a new migration.`
    )
  }
  return current.steps.slice(base.steps.length)
}

export async function readHistory(root: string): Promise<History> {
  const dir = join(root, migrations)
  let files: string[]
  try {
    for (const path of [join(root, 'db'), dir])
      requireThat((await lstat(path)).isDirectory(), 'INVALID_DIRECTORY', 'Expected directory ' + path)
    files = (await readdir(dir)).sort()
  } catch (error) {
    if (missing(error)) return readInputs(root, [])
    throw error
  }
  const sources = await inBatches(files, async (file) => {
    const path = join(dir, file)
    requireThat(
      pattern.test(file) && (await lstat(path)).isFile(),
      'INVALID_FILE',
      'Unexpected migration entry ' + file
    )
    return { file, sql: utf8(await readFile(path), file) }
  })
  return readInputs(root, sources)
}

async function readInputs(root: string, sources: Source[]) {
  const input = async (file: string) => {
    const bytes = await optionalFile(join(root, file))
    return bytes && utf8(bytes, file)
  }
  return history(sources, sources.length ? await input(prerequisites) : undefined, await input(environment))
}

export function newMigration(root: string, slug: string) {
  return draft(root, slug)
}

export async function draft(root: string, slug: string, baseline?: string) {
  const dir = join(root, migrations)
  filename(1, slug)
  for (const path of [join(root, 'db'), dir]) {
    await mkdir(path, { recursive: true })
    requireThat((await lstat(path)).isDirectory(), 'INVALID_DIRECTORY', 'Expected a regular directory ' + path)
  }
  const lock = join(root, 'db/.allocate')
  try {
    await mkdir(lock)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')
      throw new MigrationError(
        'ALLOCATING',
        'Another migration is being allocated. Retry after it finishes. If it was interrupted, remove the empty db/.allocate directory.'
      )
    throw error
  }
  try {
    const current = await readHistory(root)
    requireThat(
      baseline === undefined || !current.steps.length,
      'HISTORY_EXISTS',
      'Create a baseline only in an empty migration history.'
    )
    const file = filename(current.steps.length + 1, slug)
    await writeFile(join(dir, file), baseline ?? '', { flag: 'wx' })
    return join(migrations, file)
  } finally {
    await rmdir(lock)
  }
}
