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
import { emptyBaseline, provision, serverVersion, withClient, withCluster, type Cluster } from './database.js'
import { verifyProbes, verifyRoutines, type Probe } from './probes.js'
import { retainContracts, verifyContracts, type Contracts } from './contracts.js'
import { exercise } from './exercises.js'
import { adoptBaseline } from './adoption.js'
import { flow } from './flow.js'
import { historyAt, materialize, readText, snapshot, type Snapshot } from './git.js'
import { classify, history, readHistory, suffix, through, type History, type Source, type Step } from './history.js'
import { hash, identity, MigrationError, requireThat } from './io.js'
import { catalogScope, stamp, trackCatalog, type CatalogScope, type CatalogChanges } from './catalog.js'
import { evaluate, generated, projectInputs, verifyLayout, type ProjectOptions } from './project.js'
import {
  assertions,
  proofAt,
  reproduced,
  reconcile,
  replay,
  withReconciled,
  type CatalogPath,
  type Proof,
} from './runner.js'
import type { Client } from 'pg'
import { reader, type SQL } from './revision.js'
export const prepared = new WeakMap<Artifact, SQL>()

export { retain, writeArtifact, type Artifact } from './artifact.js'

export interface Qualification extends ProjectOptions, CatalogScope {
  /** Rehearse SQL from committed database prefixes, independent of any running apps. */
  readonly base?: string | readonly string[]
  /** The application artifact selected by the release builder. */
  readonly application: string
  readonly ref?: string
  readonly from?: readonly Artifact[]
  readonly writers?: readonly Artifact[]
}

interface Group {
  history: History
  consumers: Consumer[]
}

async function retainedGroups(
  starts: readonly History[],
  retained: readonly Consumer[],
  writers: readonly Consumer[],
  current: History,
  project: string,
  managed: ReturnType<typeof catalogScope>
) {
  const groups = new Map<number, Group>()
  const bases = new Set<number>()
  for (const base of starts) {
    suffix(base, current)
    const position = base.steps.length
    const step = current.steps[position - 1]
    requireThat(step, 'UNQUALIFIED_START', 'The selected base has no migrations for this project.')
    bases.add(position)
    groups.set(position, { history: through(current, step), consumers: [] })
  }
  const seen = new Map<string, string>()
  for (const item of [...retained, ...writers]) {
    requireThat(
      item.project === project,
      'PROJECT_SCOPE',
      'Retained release ' + item.release + ' belongs to a different database project.'
    )
    const prior = catalogScope(item)
    requireThat(
      identity(prior.externalExtensions) === identity(managed.externalExtensions),
      'EXTERNAL_EXTENSION',
      'The retained release has a different extension scope.'
    )
    requireThat(
      identity(prior.externalRoutines) === identity(managed.externalRoutines),
      'EXTERNAL_ROUTINE',
      'The retained release has different routine pins.'
    )
    requireThat(
      identity(prior.externalSchemas) === identity(managed.externalSchemas),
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
    if (retained.includes(item)) group.consumers.push(item)
  }
  const ordered = [...groups.values()].sort((a, b) => a.history.steps.length - b.history.steps.length)
  for (const group of ordered) group.consumers.sort((a, b) => (a.release < b.release ? -1 : 1))
  return { groups: ordered, bases: [...bases].sort((a, b) => a - b) }
}

interface Replay {
  input: Source
  proof: CatalogPath & { source: string }
  schema: string
  changes: CatalogChanges
}

// A nested input extends its named parent. Only immutable Git blobs can
// supply a release, including when the current working tree differs.
async function replayInputs(root: string, source: Snapshot) {
  const fixtures = new Map<string, string>()
  const result: Source[] = []
  for (const file of [...source.files.keys()].filter((f) => f.startsWith('db/replays/')).sort()) {
    const parent = file.slice(0, file.lastIndexOf('/'))
    const prefix = parent === 'db/replays' ? '' : fixtures.get(parent)
    requireThat(
      /^db\/replays\/(?:[a-z][a-z0-9-]*\/)*[a-z][a-z0-9-]*\.sql$/u.test(file) && prefix !== undefined,
      'INVALID_REPLAY',
      'Expected a named SQL replay with each parent present: ' + file
    )
    const body = await readText(root, source, file)
    requireThat(
      (await classify({ file, sql: body })).kind === 'transaction',
      'INVALID_REPLAY',
      'Expected a transactional replay.'
    )
    const sql = prefix ? prefix + '\n;\n' + body : body
    fixtures.set(file.slice(0, -4), sql)
    result.push({ file, sql })
  }
  return result
}

export function callerChecks(queries: readonly Probe[] = []) {
  const checks = new Map<string, Source>()
  const exercises = new Map<string, Source>()
  const programs = new Map(queries.map((q) => [identity([q.sql, q.signature]), q]))
  const contracts = new Map<string, Contracts>()
  // A later start must still exercise earlier workers. A worker
  // introduced later is checked as soon as its own boundary is reached.
  function include(consumers: Consumer[]) {
    for (const data of consumers) {
      for (const check of data.checks) checks.set(check.sql, check)
      for (const writer of data.exercises ?? []) exercises.set(writer.sql, writer)
      for (const query of data.queries) programs.set(identity([query.sql, query.signature]), query)
      if (data.contracts) contracts.set(identity(data.contracts), data.contracts)
    }
  }
  return { checks, exercises, programs, contracts, include }
}

async function rehearse(
  cluster: Cluster,
  groups: Group[],
  current: History,
  qualified: Proof,
  expectedSchema: string,
  variant?: Replay
) {
  const proof = variant?.proof ?? qualified
  const startGroup = groups[0]
  if (!startGroup) return []
  // Every start is a prefix of this same immutable history. Check every
  // receipt, then replay once, reopening the session at each supported start.
  const base = startGroup.history
  const callers = new Map<number, Consumer[]>()
  const consumers = groups.flatMap((group) => {
    const position = group.history.steps.length
    for (const item of group.consumers)
      requireThat(
        reproduced(qualified, item),
        'START_DRIFT',
        'The retained release no longer reproduces its qualified start.',
        { position, release: item.release }
      )
    callers.set(position, group.consumers)
    return group.consumers
  })
  const { checks, exercises, programs, contracts, include } = callerChecks()
  let hasExercises = false
  for (const [position, items] of callers) {
    if (position <= base.steps.length) include(items)
    if (items.some((item) => item.exercises?.length)) hasExercises = true
  }
  const database = await cluster.database()
  try {
    await provision(database, current, variant?.input.sql)
    const start = await replay(database, base, 'qualify')
    const observed = identity(start.proof)
    requireThat(
      observed === identity({ initial: proof.initial, boundaries: proof.boundaries.slice(0, base.steps.length) }),
      'START_DRIFT',
      'The retained release no longer reproduces its qualified start.'
    )
    let finalSchema: string | undefined
    const compatibility = async (client: Client, position: number, schemaChanged = false) => {
      try {
        await verifyProbes(client, [...programs.values()])
        await assertions(client, [...checks.values()])
        if (schemaChanged) {
          await verifyRoutines(client)
          if (contracts.size) {
            const schema = await database.dump()
            if (position === current.steps.length) finalSchema = hash(schema)
            for (const contract of contracts.values()) await verifyContracts(contract, schema)
          }
        }
      } catch (error) {
        if (!(error instanceof MigrationError)) throw error
        const file = error.details?.file
        const statement = error.details?.statement
        const releases = consumers
          .filter(
            (c) =>
              c.position <= position &&
              (statement
                ? c.queries.some((q) => identity(q.sql) === statement)
                : !file || c.queries.some((q) => q.file === file))
          )
          .map((c) => c.release)
        throw new MigrationError(error.code, error.message, error, {
          ...error.details,
          position,
          migration: current.steps[position - 1]?.file,
          releases,
        })
      }
    }
    await withClient(database.url, async (client) => {
      requireThat(
        (await stamp(client)) === (proof.boundaries[base.steps.length - 1]?.catalog ?? proof.initial),
        'START_DRIFT',
        'The upgrade start differs from clean replay.'
      )
      await compatibility(client, base.steps.length, !!variant || startGroup.consumers.some((item) => item.upgrade))
    })
    let lastCatalog = proof.boundaries[base.steps.length - 1]?.catalog ?? proof.initial
    const checkpoint = async (client: Client, step: Step) => {
      const catalog = await stamp(client)
      requireThat(
        catalog === proof.boundaries[step.position - 1]?.catalog,
        'UPGRADE_DRIFT',
        step.file + ' produced a different schema during upgrade replay.'
      )
      include(callers.get(step.position) ?? [])
      await compatibility(
        client,
        step.position,
        lastCatalog !== catalog || !!callers.get(step.position)?.some((item) => variant || item.upgrade)
      )
      lastCatalog = catalog
    }
    if (hasExercises) await exercise(database, [...exercises.values()], 'the starting state')
    for (const step of suffix(base, current)) {
      if (!hasExercises && step.position !== current.steps.length && !callers.has(step.position)) continue
      await replay(database, through(current, step), 'preview', checkpoint)
      if (hasExercises) await exercise(database, [...exercises.values()], step.file)
    }
    // pg_dump covers schema details outside the catalog fingerprint. Reuse
    // the last contract snapshot instead of recompiling the candidate.
    requireThat(
      (finalSchema ?? hash(await database.dump())) === expectedSchema,
      'UPGRADE_DRIFT',
      'The upgrade and clean replay produced different schema dumps.'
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
  const pinned = catalogScope(options)
  const explicit = {
    externalSchemas: options.externalSchemas === undefined ? undefined : pinned.externalSchemas,
    externalExtensions: options.externalExtensions === undefined ? undefined : pinned.externalExtensions,
    externalRoutines: options.externalRoutines === undefined ? undefined : pinned.externalRoutines,
  }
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
  const [source, starting, retained, writers] = await Promise.all([
    candidate,
    Promise.all(
      [...new Set(refs)].map(async (name) => {
        const accepted = await (name === ref ? candidate : snapshot(root, name))
        if ([...accepted.files.keys()].some(generated)) project.generatedFiles = true
        return { commit: accepted.commit, history: await historyAt(root, accepted) }
      })
    ),
    Promise.all((options.from ?? []).map(consumer)),
    Promise.all((options.writers ?? []).map(consumer)),
  ])
  verifyLayout(source.files)
  const managed = catalogScope(explicit, retained[0] ?? writers[0])
  const { externalSchemas, externalExtensions, externalRoutines } = managed
  if ([...retained, ...writers].some((item) => item.generatedFiles)) project.generatedFiles = true
  const directory = await materialize(root, projectInputs(source.files))
  try {
    const current = await readHistory(directory.dir)
    const { groups, bases } = await retainedGroups(
      starting.map((s) => s.history),
      retained,
      writers,
      current,
      source.project,
      managed
    )
    const baseCommits = [
      ...new Map(starting.map(({ commit, history }) => [commit, { commit, position: history.steps.length }])).values(),
    ].sort((a, b) => (a.commit < b.commit ? -1 : 1))
    const previous = [
      ...new Map(
        writers.map(({ release, position, proof, paths }) => [release, { release, position, proof, paths }])
      ).values(),
    ].sort((a, b) => (a.release < b.release ? -1 : 1))
    return await withCluster(async (cluster) => {
      state.go('freeze')
      const db = await cluster.database()
      await provision(db, current)
      let schemaOnly = false
      const first = current.steps[0]
      const inspect = async (client: Client, step: Step) => {
        if (step === first && step.execution.kind === 'transaction') schemaOnly = await emptyBaseline(client)
      }
      const catalog = trackCatalog()
      const { proof: clean } = await replay(db, current, 'qualify', inspect, { ...managed, capture: catalog.capture })
      requireThat(clean, 'ARTIFACT_PROOF', 'Missing clean replay proof.')
      state.go('replayed')
      const revision = await evaluate(directory.dir, db, current, 'check', project)
      const version = await withClient(db.url, serverVersion)
      const contracts = await retainContracts(revision.compilation)
      const variants: Replay[] = []
      for (const input of await replayInputs(root, source)) {
        requireThat(first, 'INVALID_REPLAY', 'Replays require a first migration.')
        const database = await cluster.database()
        try {
          await provision(database, current, input.sql)
          const tracker = trackCatalog()
          const verify = async (client: Client, step: Step) => {
            if (schemaOnly && step === first) schemaOnly = await emptyBaseline(client)
          }
          const { proof: branch } = await replay(database, current, 'qualify', verify, {
            ...managed,
            capture: tracker.capture,
          })
          requireThat(
            branch && branch.boundaries.every((b, i) => b.index === clean.boundaries[i]?.index),
            'ARTIFACT_PROOF',
            'Incompatible concurrent index in ' + input.file
          )
          if (branch.initial === branch.boundaries[0]?.catalog) schemaOnly = false
          await withClient(database.url, async (client) => {
            await verifyProbes(client, revision.probes)
            await verifyRoutines(client)
          })
          const schema = await database.dump()
          if (contracts) await verifyContracts(contracts, schema)
          variants.push({
            input,
            proof: { source: identity([input.file, input.sql]), ...branch },
            schema: hash(schema),
            changes: tracker.changes,
          })
        } finally {
          await database.dispose()
        }
      }
      const proof = variants.length ? { ...clean, replays: variants.map((v) => v.proof) } : clean
      for (const writer of previous)
        requireThat(
          reproduced(proof, writer),
          'START_DRIFT',
          'The previous database writer does not match the qualified prefix.'
        )
      state.go('checked')
      const starts = await rehearse(cluster, groups, current, proof, revision.schema)
      for (const variant of variants) await rehearse(cluster, groups, current, proof, variant.schema, variant)
      const payload: Payload = {
        format: 3,
        baseCommits,
        writers: previous,
        programs: project.programs?.length ? project.programs : undefined,
        externalSchemas: externalSchemas.length ? externalSchemas : undefined,
        externalExtensions: externalExtensions.length ? externalExtensions : undefined,
        externalRoutines: externalRoutines.length ? externalRoutines : undefined,
        bases,
        emptyBaseline: schemaOnly || undefined,
        producer: await producer(),
        source: { commit: source.commit, tree: source.tree, project: source.project },
        application,
        version,
        schema: revision.schema,
        revision: revision.revision,
        prerequisites: current.prerequisites,
        environment: current.environment,
        replays: variants.length ? variants.map((v) => v.input) : undefined,
        replayChanges: variants.length ? variants.map((v) => v.changes) : undefined,
        files: current.steps.map(({ file, sql }) => ({ file, sql })),
        contracts,
        queries: [...revision.probes],
        generatedFiles: revision.compilation?.catalog !== undefined || undefined,
        checks: [],
        catalogChanges: catalog.changes,
        proof,
        starts,
      }
      const artifact = encode(payload)
      await open(artifact)
      const sql = reader(revision.compilation?.prepared)
      if (sql) prepared.set(artifact, sql)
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
  readonly consumers: () => Promise<readonly string[]>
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
  work: (client: Client, scope: CatalogScope) => Promise<T>,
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
        earlier.plan.scope === plan.scope &&
        identity(proofAt(earlier.plan.proof, count)) === identity(proofAt(plan.proof, count)),
      'WRONG_RELEASE',
      'The cleanup boundary differs from the accepted release.'
    )
  }
  return withReconciled(url, target, { ...plan, consumers }, (client) => work(client, plan))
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

export async function activate(
  input: Deployment,
  selected: number | (() => number),
  controller: Controller,
  rollback?: Artifact
) {
  const life = flow('Activation', 'selected', {
    selected: { verified: 'reconciled', rollback: 'reconciled', reject: 'held' },
    reconciled: { alreadyActive: 'serving', activate: 'switching', superseded: 'held', reject: 'held' },
    switching: { acknowledged: 'observing', unknown: 'observing' },
    observing: { confirmed: 'serving', unconfirmed: 'held' },
    serving: {},
    held: {},
  })
  try {
    const { url, target, artifact, consumers } = input
    const [{ plan, data }, retained] = await Promise.all([open(artifact), rollback ? consumer(rollback) : undefined])
    if (retained)
      requireThat(
        data.starts.some((start) => start.release === retained.release && start.evidence === retained.digest),
        'UNQUALIFIED_ROLLBACK',
        'The requested application was not retained in this release qualification.'
      )
    return await withReconciled(url, target, { ...plan, consumers }, async (client) => {
      const generation = typeof selected === 'function' ? selected() : selected
      requireThat(
        Number.isSafeInteger(generation) && generation > 0,
        'INVALID_GENERATION',
        'Expected a positive controller generation.'
      )
      const request = Object.freeze({
        generation,
        release: plan.digest,
        application: retained?.application ?? data.application,
      })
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
          (current.release === plan.digest ||
            plan.earlierMinor(current.release) ||
            data.starts.some((s) => s.release === current.release)) &&
            (((current.release === plan.digest || plan.earlierMinor(current.release)) &&
              current.application === data.application) ||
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
