import { consumer, open, type Artifact } from './artifact.js'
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

export interface Rehearsal {
  readonly to: Artifact
  /** A retained release, qualified database position or schema-only baseline.
   * Omit for a clean installation. */
  readonly from?: Artifact | number
  /** Load representative data once. Close connections before returning. */
  readonly populate?: (start: RehearsalDatabase) => Promise<void>
  /** Each invocation receives its own writable clone of a committed position. */
  readonly atBoundary?: (database: RehearsalDatabase) => Promise<void>
}

/** Reuse the release executor on a private cluster. No URL, SQL override,
 * production selector or application test code is stored in the release. */
export async function withRehearsal<T>(input: Rehearsal, final: (database: RehearsalDatabase) => Promise<T>) {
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
    requireThat(
      !('url' in input) && !('target' in input),
      'REHEARSAL_TARGET',
      'Rehearsal creates its own private PostgreSQL cluster.'
    )
    const { to, from, populate, atBoundary } = input
    const [{ plan }, previous] = await Promise.all([
      open(to),
      typeof from === 'object' && from ? consumer(from) : undefined,
    ])
    const start = previous?.position ?? (typeof from === 'number' ? from : 0)
    const qualified = previous
      ? plan.starts.some(
          (s) => s.release === previous.release && s.position === start && s.evidence === previous.digest
        )
      : from === undefined ||
        (typeof from === 'number' && (plan.bases.includes(start) || (start === 1 && plan.emptyBaseline)))
    requireThat(
      qualified && Number.isSafeInteger(start) && start >= 0 && start <= plan.history.steps.length,
      'UNQUALIFIED_START',
      'Use a retained release, a qualified base or the schema-only first position.'
    )
    requireThat(
      !populate || from !== undefined,
      'UNQUALIFIED_START',
      'Select a starting position before populating an upgrade.'
    )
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
      return final(describe(end, db.url))
    })
    state.go('done')
    return result
  } catch (error) {
    state.go('fail')
    throw error
  }
}
