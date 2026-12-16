import { open } from './artifact.js'
import { artifact, type Build, type Release, type Start } from './archive.js'
import { exact } from './input.js'
import { prepared } from './release.js'
import type { SQL } from './revision.js'
import { withCluster } from './database.js'
import { flow } from './flow.js'
import { history, through } from './history.js'
import { requireThat } from './io.js'
import { rehearseThrough } from './runner.js'

export interface RehearsalDatabase {
  readonly url: string
  readonly position: number
  readonly file?: string
  readonly release: string
}

export interface FinalDatabase extends RehearsalDatabase {
  readonly queries: Release['queries']
  readonly sql?: SQL
}

export type Rehearsal = {
  readonly atBoundary?: (db: RehearsalDatabase) => Promise<void>
  readonly url?: never
  readonly target?: never
} & (
  | { readonly from?: never; readonly populate?: never }
  | { readonly from: Start; readonly populate?: (db: RehearsalDatabase) => Promise<void> }
)

/** A clean install has no from key. Upgrade starts are owned by one verified build. */
export async function rehearse<T>(to: Build | Release, input: Rehearsal, final: (db: FinalDatabase) => Promise<T>) {
  const state = flow('Rehearsal', 'selected', {
    selected: { start: 'preparing', fail: 'held' },
    preparing: { populated: 'ready', fail: 'held' },
    ready: { advance: 'running', verify: 'testing', fail: 'held' },
    running: { committed: 'ready', fail: 'held' },
    testing: { done: 'passed', fail: 'held' },
    passed: {},
    held: {},
  })
  try {
    const raw = artifact(to, 'build', 'release')
    exact(input, ['from', 'populate', 'atBoundary'], 'rehearsal')
    const { from, populate, atBoundary } = input
    requireThat(
      !Object.hasOwn(input, 'from') || (from && to.starts.includes(from)),
      'UNQUALIFIED_START',
      'Select a start from this exact release. Omit from for a fresh installation.'
    )
    requireThat(
      !Object.hasOwn(input, 'populate') || (from && typeof populate === 'function'),
      'UNQUALIFIED_START',
      'Population requires a qualified starting point.'
    )
    requireThat(
      typeof final === 'function' && (atBoundary === undefined || typeof atBoundary === 'function'),
      'ARGUMENT',
      'Expected a rehearsal callback.'
    )
    const { plan } = await open(raw)
    const start = from?.position ?? 0
    state.go('start')
    const result = await withCluster(async (cluster) => {
      const db = await cluster.database()
      const end = plan.history.steps.length
      const source = async (position: number) => {
        const step = plan.history.steps[position - 1]
        return step ? through(plan.history, step) : history([])
      }
      const describe = (position: number, url: string): RehearsalDatabase =>
        Object.freeze({
          url,
          position,
          file: plan.history.steps[position - 1]?.file,
          release: plan.digest,
        })
      const observe = async (position: number) => {
        if (!atBoundary) return
        const copy = await db.clone()
        try {
          await atBoundary(describe(position, copy.url))
        } finally {
          await copy.dispose()
        }
      }
      if (from !== undefined) {
        const prefix = await source(start)
        await rehearseThrough(db, prefix, plan)
        if (populate) {
          await populate(describe(start, db.url))
          await rehearseThrough(db, prefix, plan)
        }
        await observe(start)
      }
      state.go('populated')
      if (start < end || from === undefined) {
        // The common final-only case stays on one session. Only pause
        // between commits when the application requests boundary clones.
        for (let position = atBoundary && end ? start + 1 : end; position <= end; position++) {
          state.go('advance')
          await rehearseThrough(db, await source(position), plan)
          state.go('committed')
          await observe(position)
        }
      }
      state.go('verify')
      return final(Object.freeze({ ...describe(end, db.url), queries: to.queries, sql: prepared.get(raw) }))
    })
    state.go('done')
    return result
  } catch (error) {
    state.go('fail')
    throw error
  }
}
