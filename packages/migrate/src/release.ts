import { join } from 'node:path'
import {
  consumer,
  digestPattern,
  encode,
  open,
  producer,
  type Artifact,
  type Consumer,
  type Payload,
} from './artifact.js'
import { serverVersion, withClient, withCluster, type Cluster } from './database.js'
import { verifyProbes, verifyRoutines, type Probe } from './probes.js'
import { retainContracts, verifyContracts, type Contracts } from './contracts.js'
import { exercise } from './exercises.js'
import { adoptBaseline, emptyBaseline } from './adoption.js'
import { flow } from './flow.js'
import { historyAt, materialize, snapshot } from './git.js'
import { classify, history, readHistory, suffix, through, type History, type Source, type Step } from './history.js'
import { identity, MigrationError, optionalFile, requireThat, utf8 } from './io.js'
import { scope, stamp } from './catalog.js'
import { evaluate, projectInputs, type ProjectOptions } from './project.js'
import { assertions, reconcile, replay, withReconciled, type Proof } from './runner.js'
import type { Client } from 'pg'

export { describeRelease, readArtifact, retain, writeArtifact, type Artifact } from './artifact.js'

export interface Qualification extends ProjectOptions {
  /** Independently administered schemas absent from every application boundary. */
  readonly externalSchemas?: readonly string[]
  /** Rehearse SQL from committed database prefixes, independent of any running apps. */
  readonly base?: string | readonly string[]
  /** The application artifact selected by the release builder. */
  readonly application: string
  readonly ref?: string
  readonly from?: readonly Artifact[]
}

interface Group {
  history: History
  consumers: Consumer[]
}

async function retainedGroups(
  starts: readonly History[],
  retained: readonly Consumer[],
  current: History,
  project: string,
  externalSchemas: readonly string[]
) {
  const groups = new Map<number, Group>()
  const bases = new Set<number>()
  for (const base of starts) {
    suffix(base, current)
    const position = base.steps.length
    requireThat(position, 'UNQUALIFIED_START', 'The selected base has no migrations for this project.')
    bases.add(position)
    groups.set(position, { history: base, consumers: [] })
  }
  const seen = new Map<string, string>()
  for (const item of retained) {
    requireThat(
      item.project === project,
      'PROJECT_SCOPE',
      'Retained release ' + item.release + ' belongs to a different database project.'
    )
    requireThat(
      identity(scope(item.externalSchemas)) === identity(externalSchemas),
      'EXTERNAL_SCHEMA',
      'The retained release has a different application scope.'
    )
    const duplicate = seen.get(item.release)
    requireThat(
      !duplicate || duplicate === item.digest,
      'ARTIFACT_PROOF',
      'Different consumer evidence for one release.'
    )
    if (duplicate) continue
    seen.set(item.release, item.digest)
    const { position } = item
    let group = groups.get(position)
    if (!group) {
      const step = current.steps[position - 1]
      requireThat(step || !position, 'HISTORY_CHANGED', 'The retained history is longer than the candidate.')
      group = { history: step ? through(current, step) : await history([]), consumers: [] }
      groups.set(position, group)
    }
    requireThat(
      group.history.digest === item.history,
      'HISTORY_CHANGED',
      'The retained SQL is not a prefix of the candidate.'
    )
    group.consumers.push(item)
  }
  const ordered = [...groups.values()].sort((a, b) => a.history.steps.length - b.history.steps.length)
  for (const group of ordered) group.consumers.sort((a, b) => (a.release < b.release ? -1 : 1))
  return { groups: ordered, bases: [...bases].sort((a, b) => a - b) }
}

async function rehearse(
  cluster: Cluster,
  group: Group,
  callers: ReadonlyMap<number, Consumer[]>,
  root: string,
  current: History,
  proof: Proof,
  options: ProjectOptions
) {
  const { history: base, consumers } = group
  const checks = new Map<string, Source>()
  const exercises = new Map<string, Source>()
  const programs = new Map<string, Probe>()
  const contracts = new Map<string, Contracts>()
  // A later populated start must still exercise earlier workers. A worker
  // introduced later is checked as soon as its own boundary is reached.
  function include(consumers: Consumer[]) {
    for (const data of consumers) {
      for (const check of data.checks) checks.set(check.sql, check)
      for (const writer of data.exercises ?? []) exercises.set(writer.sql, writer)
      for (const query of data.queries) programs.set(identity([query.sql, query.signature]), query)
      if (data.contracts) contracts.set(identity(data.contracts), data.contracts)
    }
  }
  let hasExercises = false
  for (const [position, items] of callers) {
    if (position <= base.steps.length) include(items)
    if (items.some((item) => item.exercises?.length)) hasExercises = true
  }
  const database = await cluster.database()
  try {
    const start = await replay(database, base, 'qualify')
    const reproduced = identity(start.proof)
    requireThat(
      reproduced === identity({ initial: proof.initial, boundaries: proof.boundaries.slice(0, base.steps.length) }) &&
        consumers.every((previous) => reproduced === previous.proof),
      'START_DRIFT',
      'The retained release no longer reproduces its qualified start.'
    )
    const seed = await optionalFile(join(root, 'db/upgrade/seed.sql'))
    if (seed) {
      const source = { sql: utf8(seed, 'seed.sql'), file: 'db/upgrade/seed.sql' }
      requireThat((await classify(source)).kind === 'transaction', 'INVALID_SEED', 'Use transactional fixture SQL.')
      await withClient(database.url, (c) => c.query(source.sql))
    }
    const compatibility = async (client: Client) => {
      await verifyProbes(client, [...programs.values()])
      await assertions(client, [...checks.values()])
    }
    await withClient(database.url, async (client) => {
      requireThat(
        (await stamp(client)) === (proof.boundaries[base.steps.length - 1]?.catalog ?? proof.initial),
        'START_DRIFT',
        'The upgrade fixture changed the starting schema.'
      )
      await compatibility(client)
    })
    let lastCatalog = proof.boundaries[base.steps.length - 1]?.catalog ?? proof.initial
    const checkpoint = async (client: Client, step: Step) => {
      const catalog = await stamp(client)
      requireThat(
        catalog === proof.boundaries[step.position - 1]?.catalog,
        'UPGRADE_DRIFT',
        step.file + ' produced a different schema during populated upgrade.'
      )
      include(callers.get(step.position) ?? [])
      await compatibility(client)
      if (lastCatalog !== catalog) {
        await verifyRoutines(client)
        if (contracts.size) {
          const schema = await database.dump()
          for (const contract of contracts.values()) await verifyContracts(contract, schema)
        }
      }
      lastCatalog = catalog
    }
    if (!hasExercises) await replay(database, current, 'preview', checkpoint)
    else {
      // CREATE DATABASE ... TEMPLATE needs a disconnected source. Keep
      // the common path on one session. Only pause for retained writers.
      await exercise(database, [...exercises.values()], 'the populated starting state')
      for (const step of suffix(base, current)) {
        await replay(database, through(current, step), 'preview', checkpoint)
        await exercise(database, [...exercises.values()], step.file)
      }
    }
    const result = await evaluate(root, database, current, 'check', options)
    requireThat(
      result.catalog === (proof.boundaries.at(-1)?.catalog ?? proof.initial),
      'UPGRADE_DRIFT',
      'Populated upgrade and clean replay differ.'
    )
    return consumers.map((item) => ({
      position: item.position,
      release: item.release,
      application: item.application,
      checks: item.checks,
      evidence: item.digest,
    }))
  } finally {
    await database.dispose()
  }
}

/** Freeze the selected Git tree. Untracked and dirty checkout files never supply release SQL. */
export async function qualify(root: string, options: Qualification): Promise<Artifact> {
  const state = flow('Qualification', 'selected', {
    selected: { freeze: 'replay', reject: 'held' },
    replay: { replayed: 'checking', reject: 'held' },
    checking: { checked: 'upgrades', reject: 'held' },
    upgrades: { freeze: 'qualified', reject: 'held' },
    qualified: {},
    held: {},
  })
  const { application } = options
  requireThat(
    digestPattern.test(application),
    'APPLICATION_DIGEST',
    'Supply the SHA-256 of the selected application artifact.'
  )
  const externalSchemas = scope(options.externalSchemas)
  requireThat(
    !('enrollment' in options),
    'REMOVED_ENROLLMENT',
    'Use beta.3 to finish an existing enrollment or adopt a schema-only first migration.'
  )
  // Resolve the candidate and each distinct starting ref once. A moving
  // branch or caller-owned buffer must not change inputs during replay.
  const ref = options.ref ?? 'HEAD'
  const refs = typeof options.base === 'string' ? [options.base] : (options.base ?? [])
  const project = { generatedFiles: options.generatedFiles, programs: options.programs?.map((p) => ({ ...p })) }
  const candidate = snapshot(root, ref)
  const [source, starting, retained] = await Promise.all([
    candidate,
    Promise.all(
      [...new Set(refs)].map(async (name) => historyAt(root, await (name === ref ? candidate : snapshot(root, name))))
    ),
    Promise.all((options.from ?? []).map(consumer)),
  ])
  const directory = await materialize(root, projectInputs(source.files))
  try {
    const current = await readHistory(directory.dir)
    const { groups, bases } = await retainedGroups(starting, retained, current, source.project, externalSchemas)
    return await withCluster(async (cluster) => {
      state.go('freeze')
      const db = await cluster.database()
      let schemaOnly = false
      const first = current.steps[0]
      const inspect = async (client: Client, step: Step) => {
        if (step === first && step.execution.kind === 'transaction') schemaOnly = await emptyBaseline(client)
      }
      const { proof } = await replay(db, current, 'qualify', inspect, externalSchemas)
      requireThat(proof, 'ARTIFACT_PROOF', 'Missing clean replay proof.')
      state.go('replayed')
      const revision = await evaluate(directory.dir, db, current, 'check', project)
      const version = await withClient(db.url, serverVersion)
      state.go('checked')
      // With no older release or committed base, use the adopted boundary
      // for a populated fixture. This does not authorize other ledgers.
      if (schemaOnly && first && current.steps.length > 1 && !groups.length && source.files.has('db/upgrade/seed.sql'))
        groups.push({ history: through(current, first), consumers: [] })
      const starts: Payload['starts'] = []
      const callers = new Map(groups.map((group) => [group.history.steps.length, group.consumers]))
      for (const group of groups)
        starts.push(...(await rehearse(cluster, group, callers, directory.dir, current, proof, project)))
      const payload: Payload = {
        format: 2,
        externalSchemas: externalSchemas.length ? externalSchemas : undefined,
        bases,
        emptyBaseline: schemaOnly || undefined,
        producer: await producer(),
        source: { commit: source.commit, tree: source.tree, project: source.project },
        application,
        version,
        schema: revision.schema,
        revision: revision.revision,
        files: current.steps.map(({ file, sql }) => ({ file, sql })),
        contracts: await retainContracts(revision.compilation),
        queries: [...revision.probes],
        checks: [...revision.checks],
        exercises: revision.exercises.length ? [...revision.exercises] : undefined,
        proof,
        starts,
      }
      const artifact = encode(payload)
      await open(artifact)
      state.go('freeze')
      return artifact
    })
  } catch (error) {
    state.go('reject')
    throw error
  } finally {
    await directory.close()
  }
}

export interface Deployment {
  readonly url: string
  readonly target: string
  readonly artifact: Artifact
  /** Observe running and resumable release IDs under the host's rollout fence. */
  readonly consumers?: () => Promise<readonly string[]>
}

async function run({ url, target, artifact, consumers }: Deployment, mode: 'apply' | 'status') {
  const { plan } = await open(artifact)
  return reconcile(url, target, { ...plan, consumers }, mode)
}

/** Record only the verified schema boundary. Use apply for any pending suffix. */
export async function adopt({ url, target, artifact, consumers }: Deployment) {
  const { plan } = await open(artifact)
  return adoptBaseline(url, target, { ...plan, consumers })
}

export function status(input: Deployment) {
  return run(input, 'status')
}
export function apply(input: Deployment) {
  return run(input, 'apply')
}

export async function observeRelease<T>(
  { url, target, artifact, consumers }: Deployment,
  work: (client: Client, externalSchemas: readonly string[]) => Promise<T>,
  required?: Artifact
) {
  const [{ plan, data }, earlier] = await Promise.all([open(artifact), required ? open(required, false) : undefined])
  if (earlier) {
    // A later deployment can include the cleanup without ever serving the
    // intermediate application. Match the original SQL and catalog boundary.
    suffix(earlier.plan.history, plan.history)
    const count = earlier.plan.history.steps.length
    requireThat(
      count > 0 &&
        earlier.data.source.project === data.source.project &&
        identity(earlier.plan.externalSchemas) === identity(plan.externalSchemas) &&
        earlier.plan.proof.boundaries[count - 1]?.catalog === plan.proof.boundaries[count - 1]?.catalog,
      'WRONG_RELEASE',
      'The cleanup boundary differs from the accepted release.'
    )
  }
  return withReconciled(url, target, { ...plan, consumers }, (client) => work(client, plan.externalSchemas ?? []))
}

export interface Serving {
  readonly generation: number
  readonly release: string
  readonly application: string
}

export interface Controller {
  /** Compare the entire selection and switch atomically at the actual router. */
  activateIfSelected(request: Serving): Promise<void>
  serving(): Promise<Serving | undefined>
}

function matches(request: Serving, observed?: Serving) {
  return (
    request.generation === observed?.generation &&
    request.application === observed.application &&
    request.release === observed.release
  )
}

export async function activate(input: Deployment, generation: number, controller: Controller, rollback?: Artifact) {
  const life = flow('Activation', 'selected', {
    selected: { verified: 'reconciled', rollback: 'reconciled', reject: 'held' },
    reconciled: { alreadyActive: 'serving', activate: 'switching', superseded: 'held', reject: 'held' },
    switching: { acknowledged: 'observing', unknown: 'observing' },
    observing: { confirmed: 'serving', unconfirmed: 'held' },
    serving: {},
    held: {},
  })
  try {
    requireThat(
      Number.isSafeInteger(generation) && generation > 0,
      'INVALID_GENERATION',
      'Expected a positive controller generation.'
    )
    const { url, target, artifact, consumers } = input
    const [{ plan, data }, retained] = await Promise.all([open(artifact), rollback ? consumer(rollback) : undefined])
    if (retained)
      requireThat(
        data.starts.some((start) => start.release === retained.release && start.evidence === retained.digest),
        'UNQUALIFIED_ROLLBACK',
        'The requested application was not retained in this release qualification.'
      )
    const request = Object.freeze({
      generation,
      release: plan.digest,
      application: retained?.application ?? data.application,
    })
    return await withReconciled(url, target, { ...plan, consumers }, async (client) => {
      if (retained) {
        await verifyProbes(client, retained.queries)
        await assertions(client, retained.checks)
      }
      life.go(retained ? 'rollback' : 'verified')
      const current = await controller.serving()
      if (matches(request, current)) {
        life.go('alreadyActive')
        return request
      }
      if (current && current.generation >= generation) {
        life.go('superseded')
        throw new MigrationError('SUPERSEDED', 'The controller has already served a newer or different selection.')
      }
      // A verified SQL prefix says nothing about which build is serving.
      // A rollback may serve an older application under a newer release.
      if (current)
        requireThat(
          (current.release === plan.digest || data.starts.some((s) => s.release === current.release)) &&
            ((current.release === plan.digest && current.application === data.application) ||
              data.starts.some((s) => s.application === current.application)),
          'UNQUALIFIED_CONSUMER',
          'The observed serving application was not retained. Requalify before switching.'
        )
      life.go('activate')
      try {
        await controller.activateIfSelected(request)
        life.go('acknowledged')
      } catch {
        life.go('unknown')
      }
      const actual = await controller.serving()
      if (!matches(request, actual)) {
        life.go('unconfirmed')
        throw new MigrationError(
          'ACTIVATION_HELD',
          'The controller did not confirm the exact selected generation and application.'
        )
      }
      life.go('confirmed')
      return request
    })
  } catch (error) {
    if (life.state === 'observing') life.go('unconfirmed')
    else if (life.state === 'selected' || life.state === 'reconciled') life.go('reject')
    throw error
  }
}
