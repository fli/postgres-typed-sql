import { readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serverVersion, withClient, withCluster, type Cluster } from './database.js'
import { verifyProbes, verifyRoutines, type Probe } from './probes.js'
import { retainContracts, verifyContracts, type Contracts } from './contracts.js'
import { exercise } from './exercises.js'
import {
  type EnrollmentProof,
  type VersionedEnrollment,
  enrollmentProof,
  enrollVersioned,
  scope,
} from './enrollment.js'
import { flow } from './flow.js'
import { materialize, snapshot } from './git.js'
import {
  classify,
  history,
  readHistory,
  statements,
  suffix,
  through,
  type History,
  type Source,
  type Step,
} from './history.js'
import { hash, identity, MigrationError, optionalFile, requireThat, utf8 } from './io.js'
import { stamp } from './catalog.js'
import { evaluate, projectInputs, type ProjectOptions } from './project.js'
import { assertions, reconcile, replay, withReconciled, type Proof, type VerifiedPlan } from './runner.js'
import type { Client } from 'pg'

export interface Artifact {
  /** Expected digest supplied by the release builder, independently of bytes. */
  readonly sha256: string
  readonly bytes: Uint8Array
}

interface Payload {
  format: 1
  externalSchemas?: readonly string[]
  enrollment?: EnrollmentProof
  producer: string
  source: { commit: string; tree: string; project: string }
  application: string
  version: number
  schema: string
  revision: string
  files: Source[]
  checks: Source[]
  exercises?: Source[]
  contracts?: Contracts
  queries: Probe[]
  proof: Proof
  starts: { position: number; release: string; writers: string[]; checks: Source[] }[]
}

export interface Qualification extends ProjectOptions {
  /** Independently administered schemas absent from every application boundary. */
  readonly externalSchemas?: readonly string[]
  readonly enrollment?: VersionedEnrollment
  /** The application artifact selected by the release builder. */
  readonly application: string
  readonly ref?: string
  readonly from?: readonly Artifact[]
}

const digestPattern = /^[a-f0-9]{64}$/u

async function producer() {
  const names = (await readdir(import.meta.dirname)).filter((n) => n.endsWith('.js')).sort()
  const inputs = await Promise.all(
    names.map(async (name) => [name, hash(await readFile(join(import.meta.dirname, name)))])
  )
  for (const name of ['pg', 'libpg-query']) {
    const entry = fileURLToPath(import.meta.resolve(name))
    const root = dirname(dirname(entry))
    const paths = ['package.json']
    for (const directory of name === 'pg' ? ['lib', 'esm'] : ['wasm']) {
      for (const file of await readdir(join(root, directory), { recursive: true }))
        if (/\.(?:[mc]?js|wasm)$/u.test(file)) paths.push(join(directory, file))
    }
    for (const path of paths.sort()) inputs.push([name + '/' + path, hash(await readFile(join(root, path)))])
  }
  return identity(inputs)
}

async function open(artifact: Artifact, requireProducer = true) {
  // Copy before awaiting so a buffer retained by the caller cannot rewrite a
  // qualified command between its digest check and its execution.
  const bytes = Buffer.from(artifact.bytes)
  const digest = artifact.sha256
  requireThat(
    digestPattern.test(digest) && hash(bytes) === digest,
    'ARTIFACT_DIGEST',
    'Release bytes differ from the selected digest.'
  )
  const data: Payload = JSON.parse(utf8(bytes, 'release'))
  requireThat(
    data.format === 1 &&
      digestPattern.test(data.application) &&
      (!requireProducer || data.producer === (await producer())),
    'ARTIFACT_VERSION',
    'Incompatible migration artifact or runner build.'
  )
  const current = await history(data.files)
  const { proof } = data
  requireThat(
    digestPattern.test(proof.initial) &&
      current.steps.length === proof.boundaries.length &&
      current.steps.every((step, i) => {
        const item = proof.boundaries[i]
        return (
          item?.key === step.key &&
          digestPattern.test(item.catalog) &&
          (step.execution.kind === 'concurrent-index' ? !!item.index : !item.index)
        )
      }),
    'ARTIFACT_PROOF',
    'Missing or invalid migration proof.'
  )
  for (const start of data.starts) {
    requireThat(
      Number.isSafeInteger(start.position) &&
        start.position >= 0 &&
        start.position <= current.steps.length &&
        digestPattern.test(start.release) &&
        start.writers.includes(start.release) &&
        Array.isArray(start.checks),
      'ARTIFACT_PROOF',
      'Invalid retained release.'
    )
  }
  for (const source of [...data.checks, ...data.starts.flatMap((start) => start.checks)]) {
    const nodes = await statements(source)
    requireThat(
      nodes.length === 1 && nodes[0] && 'SelectStmt' in nodes[0],
      'INVALID_CHECK',
      'Invalid release assertion.'
    )
  }
  const plan: VerifiedPlan = {
    digest,
    externalSchemas: scope(data.externalSchemas),
    version: data.version,
    history: current,
    checks: data.checks,
    queries: data.queries,
    starts: data.starts,
    proof,
  }
  return { plan, data }
}

type Retained = Awaited<ReturnType<typeof open>>

// Applications with the same verified prefix share the populated replay.
// Their distinct query contracts, checks and permitted writers still matter.
async function retainedGroups(
  inputs: readonly Artifact[],
  current: History,
  project: string,
  externalSchemas: readonly string[]
) {
  const groups = new Map<string, Retained[]>()
  const seen = new Set<string>()
  for (const input of [...inputs].sort((a, b) => (a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0))) {
    // Verify even repeated digests before coalescing their work.
    const retained = await open(input, false)
    const { digest, history } = retained.plan
    requireThat(
      retained.data.source.project === project,
      'PROJECT_SCOPE',
      'Retained release ' + digest + ' belongs to a different database project.'
    )
    requireThat(
      identity(scope(retained.data.externalSchemas)) === identity(externalSchemas),
      'EXTERNAL_SCHEMA',
      'The retained release has a different application scope.'
    )
    if (seen.has(digest)) continue
    seen.add(digest)
    suffix(history, current)
    const group = groups.get(history.digest) ?? []
    group.push(retained)
    groups.set(history.digest, group)
  }
  return groups.values()
}

function support({ data, plan }: Retained) {
  const position = plan.history.steps.length
  // An application-only deployment does not rewrite the last migration
  // row. Keep its proven writer lineage without inferring by height.
  const writers = [
    ...new Set([plan.digest, ...data.starts.filter((start) => start.position === position).flatMap((s) => s.writers)]),
  ].sort()
  return { position, release: plan.digest, writers, checks: data.checks }
}

async function rehearse(
  cluster: Cluster,
  group: Retained[],
  root: string,
  current: History,
  proof: Proof,
  options: ProjectOptions
) {
  const plan = group[0]?.plan
  requireThat(plan, 'ARTIFACT_PROOF', 'Missing retained starting point.')
  const checks = new Map<string, Source>()
  const exercises = new Map<string, Source>()
  const programs = new Map<string, Probe>()
  const contracts = new Map<string, Contracts>()
  for (const { data } of group) {
    for (const check of data.checks) checks.set(check.sql, check)
    for (const writer of data.exercises ?? []) exercises.set(writer.sql, writer)
    for (const query of data.queries) programs.set(identity([query.sql, query.signature]), query)
    if (data.contracts) contracts.set(identity(data.contracts), data.contracts)
  }
  const database = await cluster.database()
  try {
    const start = await replay(database, plan.history, 'qualify')
    requireThat(
      group.every((previous) => identity(start.proof) === identity(previous.plan.proof)),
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
        (await stamp(client)) === (proof.boundaries[plan.history.steps.length - 1]?.catalog ?? proof.initial),
        'START_DRIFT',
        'The upgrade fixture changed the starting schema.'
      )
      await compatibility(client)
    })
    let lastCatalog = plan.proof.boundaries.at(-1)?.catalog ?? plan.proof.initial
    const checkpoint = async (client: Client, step: Step) => {
      const catalog = await stamp(client)
      requireThat(
        catalog === proof.boundaries[step.position - 1]?.catalog,
        'UPGRADE_DRIFT',
        step.file + ' produced a different schema during populated upgrade.'
      )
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
    if (!exercises.size) await replay(database, current, 'preview', checkpoint)
    else {
      // CREATE DATABASE ... TEMPLATE needs a disconnected source. Keep
      // the common path on one session. Only pause for retained writers.
      const writers = [...exercises.values()]
      await exercise(database, writers, 'the populated starting state')
      for (const step of suffix(plan.history, current)) {
        await replay(database, through(current, step), 'preview', checkpoint)
        await exercise(database, writers, step.file)
      }
    }
    const result = await evaluate(root, database, current, 'check', options)
    requireThat(
      result.catalog === (proof.boundaries.at(-1)?.catalog ?? proof.initial),
      'UPGRADE_DRIFT',
      'Populated upgrade and clean replay differ.'
    )
    return group.map(support)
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
  const source = await snapshot(root, options.ref ?? 'HEAD')
  const externalSchemas = scope(options.externalSchemas)
  const request = options.enrollment && structuredClone(options.enrollment)
  const directory = await materialize(root, request ? source.files : projectInputs(source.files))
  try {
    return await withCluster(async (cluster) => {
      state.go('freeze')
      const db = await cluster.database()
      const current = await readHistory(directory.dir)
      const enrollment = request ? await enrollmentProof(directory.dir, request, externalSchemas) : undefined
      requireThat(
        !enrollment ||
          (current.steps[0]?.execution.kind === 'transaction' &&
            current.steps[0].sha256 === enrollment.request.baselineSha256),
        'ENROLLMENT_SOURCE',
        'Enrollment requires the reviewed transactional first migration.'
      )
      const { proof } = await replay(db, current, 'qualify', undefined, externalSchemas)
      requireThat(proof, 'ARTIFACT_PROOF', 'Missing clean replay proof.')
      state.go('replayed')
      const revision = await evaluate(directory.dir, db, current, 'check', options)
      const version = await withClient(db.url, serverVersion)
      state.go('checked')
      const starts: Payload['starts'] = []
      for (const group of await retainedGroups(options.from ?? [], current, source.project, externalSchemas))
        starts.push(...(await rehearse(cluster, group, directory.dir, current, proof, options)))
      const payload: Payload = {
        format: 1,
        externalSchemas: externalSchemas.length ? externalSchemas : undefined,
        enrollment,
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
      const bytes = Buffer.from(JSON.stringify(payload) + '\n')
      const artifact = { bytes, sha256: hash(bytes) }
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

export async function writeArtifact(path: string, artifact: Artifact) {
  const bytes = Buffer.from(artifact.bytes)
  await open({ sha256: artifact.sha256, bytes })
  const current = await optionalFile(resolve(path))
  if (!current) await writeFile(path, bytes, { flag: 'wx' })
  else
    requireThat(current.equals(bytes), 'ARTIFACT_EXISTS', 'Choose a new output path. Existing releases are immutable.')
  return artifact.sha256
}

export async function readArtifact(path: string, sha256: string): Promise<Artifact> {
  const artifact = { bytes: await readFile(path), sha256 }
  await open(artifact, false)
  return artifact
}

export async function describeRelease(artifact: Artifact) {
  const { plan, data } = await open(artifact, false)
  return {
    digest: plan.digest,
    source: data.source,
    application: data.application,
    producer: data.producer,
    version: data.version,
    position: plan.history.steps.length,
    externalSchemas: data.externalSchemas,
    enrollment: data.enrollment?.inventory.digest,
    history: plan.history.digest,
    revision: data.revision,
    schema: data.schema,
    starts: data.starts.map(({ position, release, writers }) => ({ position, release, writers })),
  }
}

export interface Deployment {
  readonly url: string
  readonly target: string
  readonly artifact: Artifact
}

async function run({ url, target, artifact }: Deployment, mode: 'apply' | 'status') {
  const { plan } = await open(artifact)
  return reconcile(url, target, plan, mode)
}

/** Explicit one-time adoption of a populated, independently verified target.
 * A normal apply never infers enrollment from the catalog. */
export async function enroll({ url, target, artifact }: Deployment) {
  const { plan, data } = await open(artifact)
  return enrollVersioned(url, target, plan, data.enrollment)
}

export function status(input: Deployment) {
  return run(input, 'status')
}
export function apply(input: Deployment) {
  return run(input, 'apply')
}

export async function observeRelease<T>(
  { url, target, artifact }: Deployment,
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
  return withReconciled(url, target, plan, (client) => work(client, plan.externalSchemas ?? []))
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
    const { url, target, artifact } = input
    const { plan, data } = await open(artifact)
    const retained = rollback ? await open(rollback, false) : undefined
    if (retained)
      requireThat(
        data.starts.some((start) => start.release === retained.plan.digest),
        'UNQUALIFIED_ROLLBACK',
        'The requested application was not retained in this release qualification.'
      )
    const request = Object.freeze({
      generation,
      release: plan.digest,
      application: retained?.data.application ?? data.application,
    })
    return await withReconciled(url, target, plan, async (client) => {
      if (retained) {
        await verifyProbes(client, retained.data.queries)
        await assertions(client, retained.data.checks)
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
