import type { Client } from 'pg'
import { artifact, type Archive, type Release, type Writer } from './archive.js'
import { digestPattern } from './artifact.js'
import {
  cleanup,
  cleanupSubject,
  inspectCleanup as suggestions,
  reconcileCleanup as reconcile,
  type Obligation,
} from './cleanup.js'
import { withClient } from './database.js'
import { flow } from './flow.js'
import { exact, list, nonempty } from './input.js'
import { requireThat } from './io.js'
import { currentTarget, inspectInstallation, type Installation, type Target as Identity } from './ledger.js'
import {
  activate as switchTraffic,
  adopt as recordBaseline,
  apply as execute,
  status as observe,
  type Controller,
  type Deployment,
  type Serving,
} from './release.js'

export interface Rollout {
  /** Independently selected by the host. Null permits advisory inspection only. */
  readonly selected: Serving | null
  /** All running, paused, resumable and rollback callers, including workers. */
  readonly consumers: readonly string[]
}

export interface Target {
  readonly key: string
  readonly url: string
  readonly observe: () => Promise<Rollout>
  readonly root?: never
  readonly artifact?: never
}

export function inspect(connection: string | Client): Promise<Identity & { installation: Installation }>
export function inspect(connection: string | Client, mode: 'identity'): Promise<Identity>
export async function inspect(connection: string | Client, mode?: 'identity') {
  requireThat(mode === undefined || mode === 'identity', 'ARGUMENT', 'Use identity for provisioning or omit the mode.')
  const read = async (client: Client) => {
    const id = await currentTarget(client)
    if (mode === 'identity') return id
    return { ...id, installation: await inspectInstallation(client) }
  }
  if (typeof connection === 'string') return withClient(nonempty(connection, 'connection URL'), read)
  requireThat(
    connection && typeof connection.query === 'function',
    'ARGUMENT',
    'Use a direct database URL or a dedicated PostgreSQL client.'
  )
  return read(connection)
}

function selection(value: Serving) {
  exact(value, ['generation', 'release', 'application'], 'rollout selection')
  requireThat(
    Number.isSafeInteger(value.generation) && value.generation > 0,
    'INVALID_GENERATION',
    'Observe a positive generation.'
  )
  requireThat(
    [value.release, value.application].every((id) => typeof id === 'string' && digestPattern.test(id)),
    'INVALID_SELECTION',
    'Observe the selected release and application SHA-256 digests.'
  )
  return Object.freeze({ ...value })
}

// Capture the generation under the same PostgreSQL lock as the first
// observation. The host owns the rollout fence beyond the database.
function deployment(target: Target, release: Release, intent: 'status' | 'selected', application?: string) {
  const raw = artifact(release, 'release')
  exact(target, ['url', 'key', 'observe'], 'deployment target')
  const { url, key, observe } = target
  nonempty(url, 'connection URL')
  requireThat(typeof key === 'string' && digestPattern.test(key), 'WRONG_TARGET', 'Pin the key returned by inspect.')
  requireThat(
    typeof observe === 'function',
    'UNKNOWN_CONSUMERS',
    'Supply the live rollout observation under the deployment fence.'
  )
  const life = flow('Rollout', 'unobserved', {
    unobserved: { inspect: 'advisory', select: 'selected', reject: 'held' },
    advisory: { inspect: 'advisory', reject: 'held' },
    selected: { confirm: 'selected', reject: 'held' },
    held: {},
  })
  let generation: number | undefined
  const input: Deployment = {
    url,
    target: key,
    artifact: raw,
    async consumers() {
      try {
        const rollout = await observe()
        exact(rollout, ['selected', 'consumers'], 'rollout observation')
        const selected = rollout.selected === null ? null : selection(rollout.selected)
        const { consumers } = rollout
        requireThat(
          Array.isArray(consumers),
          'UNKNOWN_CONSUMERS',
          'Observe the full caller inventory, including an explicitly empty list.'
        )
        const ids = Array.from(consumers)
        if (intent === 'status') life.go('inspect')
        else {
          requireThat(
            selected &&
              selected.release === raw.sha256 &&
              selected.application === (application ?? release.application),
            'NOT_SELECTED',
            'The observed selection must name the exact release and application.'
          )
          if (life.state === 'unobserved') {
            generation = selected.generation
            life.go('select')
          } else {
            requireThat(
              generation === selected.generation,
              'SUPERSEDED',
              'The selected generation changed during deployment.'
            )
            life.go('confirm')
          }
        }
        return ids
      } catch (error) {
        life.go('reject')
        throw error
      }
    },
  }
  return {
    input,
    generation() {
      requireThat(generation !== undefined, 'NOT_SELECTED', 'Observe the exact rollout before activation.')
      return generation
    },
  }
}

export async function status(target: Target, release: Release) {
  const result = await observe(deployment(target, release, 'status').input)
  const { target: key, release: digest, count, decision, remaining } = result
  const facts = { target: key, release: digest, count }
  if (decision.kind === 'complete') return { ...facts, kind: decision.kind }
  return { ...facts, ...decision, remaining }
}

export async function apply(target: Target, release: Release) {
  const result = await execute(deployment(target, release, 'selected').input)
  requireThat(result.decision.kind === 'complete', 'INCOMPLETE', 'Apply stopped before the selected boundary.')
  return {
    kind: 'complete' as const,
    release: result.release,
    target: result.target,
    count: result.count,
    applied: result.applied,
  }
}

export async function adopt(target: Target, release: Release) {
  const {
    target: key,
    release: digest,
    history,
    catalog,
    position,
    created,
    remaining,
  } = await recordBaseline(deployment(target, release, 'selected').input)
  const receipt = { target: key, release: digest, history, catalog, position, created }
  return remaining.length
    ? { ...receipt, kind: 'apply' as const, remaining }
    : { ...receipt, kind: 'complete' as const }
}

export async function activate(target: Target, release: Release, controller: Controller, rollback?: Archive) {
  requireThat(
    controller && typeof controller.activateIfSelected === 'function' && typeof controller.serving === 'function',
    'ARGUMENT',
    'The deployment controller must support comparison at the actual switch and observation of the serving application.'
  )
  const previous = rollback === undefined ? undefined : artifact(rollback, 'release', 'historical', 'consumer')
  const { input, generation } = deployment(target, release, 'selected', rollback?.application)
  return switchTraffic(
    input,
    generation,
    {
      activateIfSelected: controller.activateIfSelected.bind(controller),
      async serving() {
        const observed = await controller.serving()
        return observed === undefined ? undefined : selection(observed)
      },
    },
    previous
  )
}

export interface Deployed {
  readonly target: Target
  readonly release: Release
}
type Local = { readonly root: string; url?: never; target?: never; key?: never }
type Existing = { readonly key: string; readonly url: string; root?: never; target?: never }
type Named = Deployed & {
  readonly subject: { readonly kind: string; readonly path: readonly string[] }
  root?: never
  url?: never
}

export function inspectCleanup(input: Local): ReturnType<typeof cleanup>
export function inspectCleanup(input: Existing): ReturnType<typeof suggestions>
export function inspectCleanup(input: Named): ReturnType<typeof cleanupSubject>
export async function inspectCleanup(input: Local | Existing | Named) {
  if (input?.root !== undefined) {
    exact(input, ['root'], 'local cleanup')
    return cleanup(nonempty(input.root, 'project root'))
  }
  if (input?.url !== undefined) {
    exact(input, ['url', 'key'], 'catalog inspection')
    return suggestions(nonempty(input.url, 'connection URL'), nonempty(input.key, 'target key'))
  }
  exact(input, ['target', 'release', 'subject'], 'cleanup subject')
  const { subject, target, release } = input
  exact(subject, ['kind', 'path'], 'subject')
  const path = list(subject.path, 'subject components').map((item) => nonempty(item, 'catalog name'))
  requireThat(path.length, 'MISSING_SUBJECT', 'Identify the exact catalog object.')
  return cleanupSubject(deployment(target, release, 'selected').input, nonempty(subject.kind, 'object kind'), ...path)
}

export async function reconcileCleanup(task: Obligation, targets: readonly Deployed[], accepted?: Writer) {
  exact(task, ['origin', 'owner', 'reason', 'subject', 'outcome', 'release', 'targets'], 'cleanup obligation')
  requireThat(['removed', 'validated'].includes(task.outcome), 'INVALID_OBLIGATION', 'Choose removal or validation.')
  const inputs = list(targets, 'targets').map((entry) => {
    exact(entry, ['target', 'release'], 'deployment')
    return deployment(entry.target, entry.release, 'selected').input
  })
  requireThat(
    new Set(inputs.map((i) => i.target)).size === inputs.length,
    'INVALID_OBLIGATION',
    'Supply one observation per target.'
  )
  return reconcile(
    structuredClone(task),
    inputs,
    accepted === undefined ? undefined : artifact(accepted, 'release', 'historical')
  )
}
