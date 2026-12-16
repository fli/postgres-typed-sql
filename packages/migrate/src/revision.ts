import { join, resolve } from 'node:path'
import type { PreparedFile, PreparedProject } from 'postgres-typed-sql/project'
import type { Scratch } from './database.js'
import { flow } from './flow.js'
import { readHistory, type History } from './history.js'
import { exact, guard, nonempty, policy } from './input.js'
import { identity, MigrationError, optionalFile, requireThat } from './io.js'
import {
  configuration,
  evaluate,
  verifyFiles,
  writeReader,
  type ProjectOptions,
  type Revision as Evaluation,
} from './project.js'
import { inWorkspace, publish, scope, type Context } from './resources.js'

export interface Project extends Context, ProjectOptions {
  readonly base?: never
  readonly commit?: never
}

export interface Receipt {
  readonly revision: string
  readonly history: string
  readonly position: number
  readonly schema: string
  readonly outputs: string
  readonly queries: number
}

export type SQL = Omit<PreparedProject, 'write'>
export function reader(prepared?: PreparedProject): SQL | undefined {
  return (
    prepared &&
    Object.freeze({
      sources: prepared.sources,
      configIdentity: prepared.configIdentity,
      compile: prepared.compile,
      declarations: prepared.declarations,
    })
  )
}

export interface Database {
  readonly url: string
  readonly revision: string
  readonly sql?: SQL
}

export interface Revision {
  readonly revision: string
  readonly history: History
  readonly schema: string
  readonly sql?: SQL
  withDatabase<T>(work: (database: Database) => Promise<T>): Promise<T>
  writeReader(file: string): Promise<PreparedFile & { readonly configIdentity: string }>
}

export interface GitRevision extends Revision {
  read(path: string): Promise<string>
}

export function receipt(result: Evaluation): Receipt {
  return Object.freeze({
    revision: result.revision,
    history: result.history.digest,
    position: result.history.steps.length,
    schema: result.schema,
    outputs: result.outputs,
    queries: result.compilation?.analysis?.statements.length ?? 0,
  })
}

export async function consume<T>(
  root: string,
  result: Evaluation,
  copy: () => Promise<Scratch>,
  signal: AbortSignal | undefined,
  work?: (revision: Revision) => Promise<T>
): Promise<T | undefined> {
  guard(signal)
  if (!work) return
  const life = scope('Revision')
  const { revision, history, schema } = result
  const sql = reader(result.compilation?.prepared)
  const current: Revision = Object.freeze({
    revision,
    history,
    schema,
    sql,
    withDatabase<U>(borrow: (db: Database) => Promise<U>) {
      return life.run(async () => {
        requireThat(typeof borrow === 'function', 'ARGUMENT', 'Provide a database callback.')
        guard(signal)
        const lease = flow('Borrow', 'waiting', {
          waiting: { copy: 'ready', reject: 'held' },
          ready: { start: 'active', reject: 'held' },
          active: { finish: 'returning', reject: 'held' },
          returning: { drop: 'closed' },
          held: { drop: 'closed' },
          closed: {},
        })
        let db: Scratch | undefined
        try {
          db = await copy()
          lease.go('copy')
          guard(signal)
          lease.go('start')
          const value = await borrow(Object.freeze({ url: db.url, revision, sql }))
          guard(signal)
          lease.go('finish')
          return value
        } catch (error) {
          lease.go('reject')
          throw error
        } finally {
          await db?.dispose()
          lease.go('drop')
        }
      })
    },
    writeReader(file: string) {
      return life.run(async () => {
        guard(signal)
        requireThat(typeof file === 'string' && file.endsWith('.pts'), 'INVALID_READER', 'Choose a .pts path.')
        const destination = resolve(file)
        return publish(destination, async () => {
          guard(signal)
          return Object.freeze(await writeReader(root, result, destination, () => guard(signal)))
        })
      })
    },
  })
  const value = await life.finish(() => work(current))
  guard(signal)
  return value
}

async function local<T>(mode: 'check' | 'refresh', input: Project, work?: (revision: Revision) => Promise<T>) {
  exact(input, ['root', 'resources', 'signal', 'generatedFiles', 'programs'], mode)
  nonempty(input.root, 'project root')
  requireThat(work === undefined || typeof work === 'function', 'ARGUMENT', 'Expected a revision callback.')
  const { signal } = input
  const options = policy(input)
  const key = identity(options)
  return inWorkspace(input, 'local', (pool, root) =>
    pool.use(
      async (get) => {
        const run = async () => {
          guard(signal)
          const history = await readHistory(root)
          const template = await get(history)
          guard(signal)
          // Executable configuration may read additional inputs. Always invoke it.
          const cacheable = !(await optionalFile(join(root, configuration)))
          if (cacheable && template.verified?.key === key) {
            const value = template.verified.result
            try {
              await verifyFiles(root, value)
              return { template, value }
            } catch (error) {
              if (!(error instanceof MigrationError && error.code === 'STALE')) throw error
            }
          }
          const value = await evaluate(root, template.db, history, mode, options, () => guard(signal))
          if (cacheable) template.verified = { key, result: value }
          return { template, value }
        }
        return mode === 'refresh' ? publish(root, run) : run()
      },
      async (result, copy) => {
        const value = await consume(root, result, copy, signal, work)
        return { receipt: receipt(result), value }
      }
    )
  )
}

/** Verify the project without changing tracked projections. */
export function check(project: Project): Promise<{ receipt: Receipt; value: undefined }>
export function check<T>(
  project: Project,
  use: (revision: Revision) => Promise<T>
): Promise<{ receipt: Receipt; value: T }>
export function check<T>(project: Project, use?: (revision: Revision) => Promise<T>) {
  return local('check', project, use)
}

/** Update generated projections and optionally use the exact prepared revision. */
export function refresh(project: Project): Promise<{ receipt: Receipt; value: undefined }>
export function refresh<T>(
  project: Project,
  use: (revision: Revision) => Promise<T>
): Promise<{ receipt: Receipt; value: T }>
export function refresh<T>(project: Project, use?: (revision: Revision) => Promise<T>) {
  return local('refresh', project, use)
}
