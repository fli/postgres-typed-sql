import { candidates, catalog, factKey, type CatalogScope, type Fact } from './catalog.js'
import { provision, withClient, withCluster } from './database.js'
import { flow } from './flow.js'
import { readHistory } from './history.js'
import { identity, reason, requireThat } from './io.js'
import { currentTarget, lock } from './ledger.js'
import type { Client } from 'pg'
import { open } from './artifact.js'
import { observeRelease, type Artifact, type Deployment } from './release.js'
import { replay } from './runner.js'

/** A suggestion is a fresh catalog observation, never authorization to drop an object. */
export async function cleanup(root: string) {
  return withCluster(async (cluster) => {
    const db = await cluster.database()
    const history = await readHistory(root)
    await provision(db, history)
    await replay(db, history)
    return { history: history.digest, suggestions: await withClient(db.url, candidates) }
  })
}

export async function inspectCleanup(url: string, target: string) {
  return withClient(url, async (client) => {
    await lock(client)
    requireThat((await currentTarget(client)).key === target, 'WRONG_TARGET', 'The target identity changed.')
    return { target, suggestions: await candidates(client) }
  })
}

/** Capture a known temporary object without treating its existence as a reason to drop it. */
export async function cleanupSubject(deployment: Deployment, kind: string, ...path: string[]) {
  return observeRelease(deployment, async (client, managed) => {
    const subject = (await catalog(client, undefined, managed)).find(
      (item) => item.kind === kind && JSON.stringify(item.path) === JSON.stringify(path)
    )
    requireThat(subject, 'MISSING_SUBJECT', 'No such catalog object on the selected release.')
    return subject
  })
}

export interface Obligation {
  readonly origin: string
  readonly owner: string
  readonly reason: string
  readonly subject: Fact
  readonly outcome: 'removed' | 'validated'
  readonly targets: readonly string[]
  /** Identity of the accepted release carrying the actual cleanup. */
  readonly release?: string
}

// Tasks live in the application's durable work store. A later release with
// changed definitions or a returning consumer requires another evaluation.
export async function reconcileCleanup(task: Obligation, deployments: readonly Deployment[], accepted?: Artifact) {
  const { subject } = task
  requireThat(
    task.targets.length &&
      new Set(task.targets).size === task.targets.length &&
      task.origin &&
      task.owner &&
      task.reason,
    'INVALID_OBLIGATION',
    'Expected a durable origin, owner, reason and target set.'
  )
  const key = identity([task.origin, factKey(subject), task.outcome])
  const state = flow('Cleanup', 'known', {
    known: { reconcile: 'observing' },
    observing: { wait: 'blocked', review: 'proposed', confirmed: 'verified' },
    blocked: {},
    proposed: {},
    verified: {},
  })
  state.go('reconcile')
  const blockers: { target: string; reason: string }[] = []
  for (const target of task.targets) {
    try {
      const entry = deployments.find((d) => d.target === target)
      requireThat(entry, 'MISSING_TARGET', 'No current observation for this target.')
      const inspect = async (client: Client, managed: CatalogScope) => {
        requireThat(
          !managed.externalSchemas?.includes(subject.path[0] ?? ''),
          'EXTERNAL_SCHEMA',
          'A cleanup subject cannot belong to an external schema.'
        )
        const fact = (await catalog(client, undefined, managed)).find((f) => factKey(f) === factKey(subject))
        if (!task.release) {
          requireThat(
            fact?.definition === subject.definition,
            'OBLIGATION_CHANGED',
            'The original definition changed. Reassess the task.'
          )
          return
        }
        if (task.outcome === 'removed') requireThat(!fact, 'STILL_PRESENT', 'The object is still present.')
        else {
          requireThat(
            fact?.kind === 'constraint' && subject.kind === 'constraint',
            'REPLACED',
            'The constraint is missing.'
          )
          const [definition, valid, enforced] = JSON.parse(fact.definition)
          const [prior] = JSON.parse(subject.definition)
          requireThat(
            valid && enforced && definition === prior.replace(/ NOT VALID$/u, ''),
            'UNVALIDATED',
            'The original constraint was not validated.'
          )
        }
      }
      if (task.release) {
        const later = entry.artifact.sha256 !== task.release
        requireThat(
          !later || accepted?.sha256 === task.release,
          'WRONG_RELEASE',
          'Awaiting the accepted cleanup release.'
        )
        await observeRelease(entry, inspect, later ? accepted : undefined)
      } else
        await withClient(entry.url, async (client) => {
          await lock(client)
          requireThat((await currentTarget(client)).key === target, 'WRONG_TARGET', 'Target identity changed.')
          await inspect(client, (await open(entry.artifact)).plan)
        })
    } catch (error) {
      blockers.push({ target, reason: reason(error) })
    }
  }
  if (blockers.length) state.go('wait')
  else if (!task.release) state.go('review')
  else state.go('confirmed')
  return { key, owner: task.owner, phase: state.state, blockers }
}
