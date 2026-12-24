import { types, type Client } from 'pg'
import {
  catalog,
  catalogDigest,
  indexState,
  requireIndex,
  type CatalogChanges,
  type CatalogScope,
  type Fact,
} from './catalog.js'
import { quote, withClient, type Scratch } from './database.js'
import { verifyProbes, type Probe } from './probes.js'
import { flow } from './flow.js'
import type { History, Step, Source } from './history.js'
import { hash, identity, MigrationError, reason, requireThat } from './io.js'
import {
  bindProject,
  currentTarget,
  initialize,
  lock,
  outcomeUnknown,
  prefix,
  projectBinding,
  record,
  transaction,
  verifyTarget,
  type Attempt,
} from './ledger.js'

export interface Boundary {
  readonly key: string
  readonly catalog: string
  readonly index?: string
}

export interface CatalogPath {
  readonly initial: string
  readonly boundaries: readonly Boundary[]
}

export interface Proof extends CatalogPath {
  readonly replays?: readonly (CatalogPath & { readonly source: string })[]
}

export function proofAt(proof: Proof, position: number): Proof {
  const prefix = (path: CatalogPath) => ({ initial: path.initial, boundaries: path.boundaries.slice(0, position) })
  return { ...prefix(proof), replays: proof.replays?.map((path) => ({ source: path.source, ...prefix(path) })) }
}

// New consumer records carry their ordered replay identities. Additional
// qualified paths must not change the evidence of an earlier reader.
export function reproduced(proof: Proof, item: { position: number; proof: string; paths?: readonly string[] }) {
  const prefix = proofAt(proof, item.position)
  if (item.paths === undefined) {
    // Legacy single-path releases carry no list. The complete digest must
    // still match the exact canonical prefix, or the entire prior set.
    return (
      identity(prefix) === item.proof ||
      identity({ initial: prefix.initial, boundaries: prefix.boundaries }) === item.proof
    )
  }
  const bySource = new Map(prefix.replays?.map((path) => [path.source, path]))
  const paths = item.paths.map((source) => bySource.get(source))
  return paths.every(Boolean) && identity({ ...prefix, replays: paths.length ? paths : undefined }) === item.proof
}

export function catalogAt(path: CatalogPath, position: number) {
  const expected = position === 0 ? path.initial : path.boundaries[position - 1]?.catalog
  requireThat(expected, 'ARTIFACT_PROOF', 'Missing catalog proof.')
  return expected
}

// Match whole paths. An observation can eliminate paths, never add them.
// A nearest difference helps explain a refusal and can never authorize SQL.
export function matchCatalog(plan: VerifiedPlan) {
  let paths = [plan.proof, ...(plan.proof.replays ?? [])].map((proof, i) => ({
    proof,
    changes: i ? plan.replayChanges?.[i - 1] : plan.catalogChanges,
  }))
  return (facts: Fact[], position: number, code = 'CATALOG_DRIFT') => {
    const actual = identity(facts)
    const matches = paths.filter(({ proof }) => catalogAt(proof, position) === actual)
    if (matches.length) {
      paths = matches
      return actual
    }
    let closest: MigrationError | undefined
    for (const { proof, changes } of paths) {
      try {
        catalogDigest(facts, position, changes, catalogAt(proof, position), code)
      } catch (error) {
        if (!(error instanceof MigrationError) || error.code !== code) throw error
        if (!closest || Number(error.details?.total) < Number(closest.details?.total)) closest = error
      }
    }
    throw closest ?? new MigrationError(code, 'No matching catalog.')
  }
}

export interface VerifiedPlan extends CatalogScope {
  readonly replayChanges?: readonly CatalogChanges[]
  readonly history: History
  readonly version: number
  readonly proof: Proof
  readonly catalogChanges?: CatalogChanges
  readonly digest: string
  readonly earlierMinor: (writer: string) => boolean
  readonly scope: string
  readonly emptyBaseline?: boolean
  /** Release IDs supplied by the host while its deployment fence is held. */
  readonly consumers?: () => Promise<readonly string[]>
  readonly bases: readonly number[]
  readonly writers: readonly { position: number; release: string }[]
  readonly queries: readonly Probe[]
  readonly starts: readonly {
    position: number
    release: string
    evidence?: string
    checks: readonly Source[]
  }[]
  readonly checks: readonly Source[]
}

export async function verifyConsumers(plan: VerifiedPlan, position: number) {
  requireThat(
    typeof plan.consumers === 'function',
    'UNKNOWN_CONSUMERS',
    'Supply a live release inventory under the rollout lock. Missing inventory cannot establish an empty target.'
  )
  let active: readonly string[]
  try {
    active = await plan.consumers()
  } catch (cause) {
    if (cause instanceof MigrationError) throw cause
    throw new MigrationError(
      'UNKNOWN_CONSUMERS',
      'Could not observe the running, resumable and rollback releases.',
      cause,
      { position }
    )
  }
  requireThat(
    Array.isArray(active) && Array.from(active).every((id) => typeof id === 'string' && /^[0-9a-f]{64}$/u.test(id)),
    'UNKNOWN_CONSUMERS',
    'Expected an observed list of release digests.',
    { position }
  )
  const retained = new Set(plan.starts.filter((s) => s.position <= position).map((s) => s.release))
  // A minor-only requalification proves the very same application and
  // query contracts. They are eligible only at their complete boundary.
  const complete = position === plan.history.steps.length
  const supported = (id: string) => retained.has(id) || (complete && (id === plan.digest || plan.earlierMinor(id)))
  requireThat(
    active.every(supported),
    'UNQUALIFIED_CONSUMER',
    'A running or resumable consumer was not rehearsed at this position. Refresh the inventory and requalify.',
    { position, missing: active.filter((id) => !supported(id)) }
  )
}

type Checkpoint = (client: Client, step: Step) => Promise<void>
interface Capture extends CatalogScope {
  readonly capture?: (facts: Fact[]) => void
}
type Mode =
  | { kind: 'preview'; checkpoint?: Checkpoint }
  | ({ kind: 'qualify'; checkpoint?: Checkpoint } & Capture)
  | { kind: 'status' | 'apply' | 'rehearsal'; plan: VerifiedPlan; target: string }

export async function checkReadOnly(client: Client, checks: readonly Source[]) {
  await client.query('SET LOCAL transaction_read_only = on')
  for (const { file, sql } of checks) {
    const command = { text: sql, rowMode: 'array' as const, queryMode: 'extended' }
    const result = await client.query(command)
    requireThat(
      result.rowCount === 1 &&
        result.fields.length === 1 &&
        result.fields[0]?.dataTypeID === types.builtins.BOOL &&
        result.rows[0]?.[0] === true,
      'ASSERTION_FAILED',
      file + ' must return one row with one true boolean.'
    )
  }
}

export async function assertions(client: Client, checks: readonly Source[]) {
  if (checks.length) await transaction(client, () => checkReadOnly(client, checks))
}

// The consumers explicitly retained by the builder must keep working from
// their supported position onwards. The new app starts at the final step.
export function checksAt(plan: VerifiedPlan, position: number) {
  const checks = new Map<string, Source>()
  for (const start of plan.starts)
    if (start.position <= position) for (const check of start.checks) checks.set(check.sql, check)
  if (position === plan.history.steps.length) for (const check of plan.checks) checks.set(check.sql, check)
  return [...checks.values()]
}

interface Execution {
  readonly release: string
  readonly expected?: Boundary
  readonly measure: (code: string) => Promise<string>
  readonly attempt?: Attempt
  readonly plan?: VerifiedPlan
}

// Last operation in the write transaction. PostgreSQL sees our uncommitted
// changes, including deferred triggers, but forbids writes by the checks.
// A refusal rolls back this transaction, including the ledger update.
async function beforeCommit(client: Client, plan: VerifiedPlan | undefined, position: number) {
  if (!plan) return
  const checks = checksAt(plan, position)
  if (!checks.length) return
  await client.query('SET CONSTRAINTS ALL IMMEDIATE')
  await checkReadOnly(client, checks)
}

async function executeAtomic(client: Client, step: Step, { release, measure, plan }: Execution) {
  return transaction(client, async () => {
    await client.query(step.sql)
    await client.query('SET LOCAL search_path TO public')
    const catalog = await measure('UNEXPECTED_EFFECT')
    await record(client, step, release)
    await beforeCommit(client, plan, step.position)
    return { key: step.key, catalog }
  })
}

async function executeIndex(client: Client, step: Step, { release, expected, measure, attempt, plan }: Execution) {
  const op = step.execution
  requireThat(op.kind === 'concurrent-index', 'INDEX_SHAPE', 'Expected an index')
  const state = flow('ConcurrentIndex', 'observed', {
    observed: { claim: 'claimed', resume: 'claimed', inspectRequired: 'held' },
    claimed: { create: 'building', reconcile: 'checking', inspectRequired: 'held' },
    building: { inspect: 'checking', inspectRequired: 'held' },
    checking: { commit: 'recorded', inspectRequired: 'held' },
    recorded: {},
    held: {},
  })
  try {
    const found = await indexState(client, op)
    if (attempt) {
      requireThat(
        expected?.index && attempt.definition === expected.index,
        'ATTEMPT_CONFLICT',
        'Index attempt definition differs from this release.',
        { position: step.position, writer: attempt.release }
      )
      state.go('resume')
    } else {
      requireThat(!found, 'INDEX_CONFLICT', step.file + ' found an index without a matching durable attempt.')
      await client.query('INSERT INTO _pts_migrate.attempt(position,step_key,definition,release) VALUES($1,$2,$3,$4)', [
        step.position,
        step.key,
        expected?.index ?? '',
        release,
      ])
      state.go('claim')
    }
    if (!found) {
      if (plan) await verifyConsumers(plan, step.position - 1)
      state.go('create')
      await client.query(step.sql)
      state.go('inspect')
    } else state.go('reconcile')
    const boundary = await transaction(client, async () => {
      const index = requireIndex(await indexState(client, op), op, expected?.index)
      const catalog = await measure('UNEXPECTED_EFFECT')
      const cleared = await client.query('DELETE FROM _pts_migrate.attempt WHERE position=$1 AND step_key=$2', [
        step.position,
        step.key,
      ])
      requireThat(cleared.rowCount === 1, 'ATTEMPT_CONFLICT', 'Index attempt changed.')
      await record(client, step, release)
      await beforeCommit(client, plan, step.position)
      return { key: step.key, catalog, index }
    })
    state.go('commit')
    return boundary
  } catch (error) {
    state.go('inspectRequired')
    throw error
  }
}

async function executeBackfill(client: Client, step: Step, { release, measure, attempt, plan }: Execution) {
  const op = step.execution
  requireThat(op.kind === 'backfill-default', 'BACKFILL_SHAPE', 'Expected a default backfill.')
  const state = flow('Backfill', 'new', {
    new: { begin: 'ready', resume: 'ready', stop: 'held' },
    ready: { run: 'working', stop: 'held' },
    working: { batch: 'ready', verified: 'completed', stop: 'held' },
    completed: {},
    held: {},
  })
  try {
    if (!attempt)
      await client.query(
        "INSERT INTO _pts_migrate.attempt(position,step_key,definition,release) VALUES($1,$2,'backfill-default',$3)",
        [step.position, step.key, release]
      )
    state.go(attempt ? 'resume' : 'begin')
    for (;;) {
      if (plan) await verifyConsumers(plan, step.position - 1)
      state.go('run')
      const boundary = await transaction(client, async () => {
        await client.query(step.sql)
        const {
          rows: [progress],
        } = await client.query('SELECT batch FROM _pts_migrate.attempt WHERE step_key=$1', [step.key])
        requireThat(progress, 'ATTEMPT_CONFLICT', 'Batch ownership changed.')
        if (progress.batch > 0) {
          await beforeCommit(client, plan, step.position - 1)
          return
        }
        const remaining = await client.query(
          `SELECT 1 FROM ${quote(op.schema)}.${quote(op.table)} WHERE ${quote(op.column)} IS NULL LIMIT 1`
        )
        requireThat(!remaining.rowCount, 'BACKFILL_STALLED', 'Rows remain but the batch made no progress.')
        const catalog = await measure('CATALOG_DRIFT')
        await client.query('DELETE FROM _pts_migrate.attempt WHERE step_key=$1', [step.key])
        await record(client, step, release)
        await beforeCommit(client, plan, step.position)
        return { key: step.key, catalog }
      })
      if (boundary) {
        state.go('verified')
        return boundary
      }
      state.go('batch')
    }
  } catch (error) {
    state.go('stop')
    throw error
  }
}

async function run(client: Client, history: History, mode: Mode) {
  const state = flow('Target', 'new', {
    new: { lock: 'waiting' },
    waiting: { locked: 'observing', stop: 'held' },
    observing: { missing: 'pending', setup: 'binding', apply: 'executing', reconcile: 'verifying', stop: 'held' },
    binding: { bound: 'verifying', lost: 'uncertain', stop: 'held' },
    executing: { committed: 'verifying', lost: 'uncertain', stop: 'held' },
    verifying: { setup: 'binding', apply: 'executing', reconcile: 'verifying', verified: 'complete', stop: 'held' },
    complete: {},
    pending: {},
    uncertain: {},
    held: {},
  })
  const qualified = 'plan' in mode ? mode.plan : undefined
  const inspecting = mode.kind === 'qualify'
  const applied: string[] = []
  const boundaries: Boundary[] = []
  let active: Step | undefined
  try {
    state.go('lock')
    await lock(client)
    state.go('locked')
    if ('plan' in mode) await verifyTarget(client, mode.target, mode.plan.version)
    const before = await prefix(client, history)
    if (inspecting) requireThat(!before.count, 'NONEMPTY_START', 'Qualification requires clean replay.')
    if (qualified && before.attempt)
      requireThat(
        before.attempt.release === qualified.digest || qualified.earlierMinor(before.attempt.release),
        'ATTEMPT_CONFLICT',
        'Resume with the original release. After a PostgreSQL minor update, requalify the identical inputs.',
        { writer: before.attempt.release, position: before.attempt.position }
      )
    const next = history.steps[before.count]
    const ignore = before.attempt && next?.execution.kind === 'concurrent-index' ? next.execution : undefined
    if (qualified && before.attempt && next?.execution.kind === 'concurrent-index') {
      const expected = qualified.proof.boundaries[before.count]
      requireThat(
        expected?.index && before.attempt.definition === expected.index && ignore,
        'ATTEMPT_CONFLICT',
        'Unrecognized partial index operation.'
      )
      const found = await indexState(client, ignore)
      if (found) requireIndex(found, ignore, expected.index)
    }
    const match = qualified && matchCatalog(qualified)
    const measure = async (position: number, code = 'CATALOG_DRIFT') => {
      if (!qualified && !inspecting) return ''
      // Qualification inventories everything. Exclusions are target-only and
      // cannot hide objects created by the release itself.
      const facts = await catalog(client, position === before.count ? ignore : undefined, qualified)
      if (inspecting) {
        for (const { kind, path, definition } of facts) {
          if (kind === 'schema' && path[0])
            requireThat(
              !mode.externalSchemas?.includes(path[0]),
              'EXTERNAL_SCHEMA',
              'A release creates a schema reserved for external infrastructure.'
            )
          if (kind === 'routine' && mode.externalRoutines?.length)
            requireThat(
              !mode.externalRoutines.includes(hash(definition)),
              'EXTERNAL_ROUTINE',
              'A release defines a routine reserved for external infrastructure.'
            )
        }
        if (mode.externalExtensions?.length) {
          const result = await client.query(
            'SELECT extname FROM pg_catalog.pg_extension WHERE extname=ANY($1::text[])',
            [mode.externalExtensions]
          )
          requireThat(
            !result.rowCount,
            'EXTERNAL_EXTENSION',
            'A release installs an extension reserved for external infrastructure.'
          )
        }
        mode.capture?.(facts)
      }
      return match ? match(facts, position, code) : identity(facts)
    }
    const initial = await measure(before.count)
    // An exact SQL prefix and catalog select the rehearsed upgrade. The
    // release which wrote a row is useful for retries, not a list of callers.
    const unbound = qualified && before.initialized && !(await projectBinding(client, qualified.scope))
    if (qualified && before.count > 0 && before.lastRelease !== qualified.digest) {
      requireThat(
        qualified.bases.includes(before.count) ||
          qualified.starts.some((start) => start.position === before.count) ||
          qualified.writers.some((w) => w.position === before.count && w.release === before.lastRelease) ||
          (before.lastRelease && qualified.earlierMinor(before.lastRelease)),
        'UNQUALIFIED_START',
        'Qualify this database prefix with its original writer, starting commit or supported consumer.'
      )
    }
    if (unbound && before.count) {
      // Older native ledgers did not bind a project or exclusions. Verify
      // their actual writer once before attaching the missing scope.
      requireThat(
        qualified.writers.some((w) => w.position === before.count && w.release === before.lastRelease) ||
          qualified.starts.some((s) => s.position === before.count && s.release === before.lastRelease),
        'UNBOUND_PROJECT',
        'Include the last native writer when first upgrading a beta.3 target.'
      )
    }
    if (qualified) await verifyConsumers(qualified, before.count)
    if (qualified && next) await assertions(client, checksAt(qualified, before.count))
    if (unbound && before.attempt)
      throw new MigrationError(
        'UNBOUND_PROJECT',
        'Resume the outstanding operation with its original runner before binding the project.'
      )
    const decision = !before.initialized
      ? { kind: 'initialize' as const }
      : unbound
        ? { kind: 'bind' as const }
        : before.attempt
          ? {
              kind: 'recover' as const,
              attempt:
                next?.execution.kind === 'backfill-default'
                  ? {
                      kind: 'backfill-default' as const,
                      position: before.attempt.position,
                      writer: before.attempt.release,
                      processed: before.attempt.processed,
                    }
                  : {
                      kind: 'concurrent-index' as const,
                      position: before.attempt.position,
                      writer: before.attempt.release,
                    },
            }
          : next
            ? { kind: 'apply' as const }
            : { kind: 'complete' as const }
    if (mode.kind === 'status' && decision.kind !== 'complete') {
      state.go('missing')
      return {
        status: 'pending' as const,
        decision,
        required: decision.kind,
        count: before.count,
        applied,
        remaining: history.steps.slice(before.count).map((s) => s.file),
        attempt: before.attempt?.position,
        processed: next?.execution.kind === 'backfill-default' ? before.attempt?.processed : undefined,
        proof: undefined,
      }
    }
    const setup = async () => {
      state.go('setup')
      if (!before.initialized) await initialize(client, qualified?.scope)
      else if (qualified) await transaction(client, () => bindProject(client, qualified.scope))
      state.go('bound')
    }
    if (decision.kind === 'initialize' || (decision.kind === 'bind' && next)) await setup()
    for (const step of history.steps.slice(before.count)) {
      if (qualified && (step !== next || decision.kind === 'initialize' || decision.kind === 'bind'))
        await verifyConsumers(qualified, step.position - 1)
      active = step
      state.go('apply')
      const expected = qualified?.proof.boundaries[step.position - 1]
      requireThat(!qualified || expected?.key === step.key, 'UNQUALIFIED_STEP', 'No matching evidence for ' + step.file)
      const execution = {
        release: qualified?.digest ?? history.digest,
        expected,
        measure: (code: string) => measure(step.position, code),
        attempt: step === next ? before.attempt : undefined,
        plan: qualified,
      }
      const boundary =
        step.execution.kind === 'transaction'
          ? await executeAtomic(client, step, execution)
          : step.execution.kind === 'concurrent-index'
            ? await executeIndex(client, step, execution)
            : await executeBackfill(client, step, execution)
      state.go('committed')
      boundaries.push(boundary)
      if ('checkpoint' in mode) await mode.checkpoint?.(client, step)
      applied.push(step.file)
      active = undefined
    }
    state.go('reconcile')
    const after = await prefix(client, history)
    requireThat(
      after.count === history.steps.length && !after.attempt,
      'INCOMPLETE',
      'The ledger is incomplete after execution.'
    )
    if (qualified) {
      await measure(after.count)
      if (mode.kind !== 'rehearsal' || after.count === qualified.history.steps.length)
        await verifyProbes(client, qualified.queries)
      await assertions(client, checksAt(qualified, after.count))
      if (next) await verifyConsumers(qualified, after.count)
      if (decision.kind === 'bind' && !next) {
        await verifyConsumers(qualified, after.count)
        await setup()
      }
      requireThat(
        await projectBinding(client, qualified.scope),
        'UNBOUND_PROJECT',
        'The required project binding is missing.'
      )
    }
    state.go('verified')
    return {
      status: 'complete' as const,
      decision: { kind: 'complete' as const },
      required: undefined,
      count: after.count,
      applied,
      remaining: [],
      attempt: undefined,
      processed: undefined,
      proof: inspecting ? { initial, boundaries } : undefined,
    }
  } catch (error) {
    const message = reason(error)
    const unknown = (state.state === 'executing' || state.state === 'binding') && outcomeUnknown(error)
    state.go(unknown ? 'lost' : 'stop')
    if (error instanceof MigrationError) throw error
    throw new MigrationError(
      unknown ? 'OUTCOME_UNKNOWN' : 'POSTGRES',
      (active ? active.file + ' — ' : '') +
        message +
        (unknown ? ' Reconnect with the same artifact to reconcile committed work.' : ''),
      error
    )
  }
}

export async function replay(
  database: Scratch,
  history: History,
  mode: 'qualify' | 'preview' = 'preview',
  checkpoint?: Checkpoint,
  options?: Capture
) {
  return withClient(database.url, (client) =>
    run(client, history, mode === 'qualify' ? { kind: mode, checkpoint, ...options } : { kind: mode, checkpoint })
  )
}

// Only the disposable rehearsal module supplies a shorter history. There
// is deliberately no partial deployment operation on the public target API.
export async function rehearseThrough(database: Scratch, history: History, plan: VerifiedPlan) {
  return withClient(database.url, async (client) =>
    run(client, history, {
      kind: 'rehearsal',
      target: (await currentTarget(client)).key,
      plan: { ...plan, consumers: async () => [] },
    })
  )
}

export function reconcile(url: string, target: string, plan: VerifiedPlan, kind: 'status' | 'apply') {
  return withClient(url, async (client) => {
    const { status, required, count, applied, remaining, attempt, processed, decision } = await run(
      client,
      plan.history,
      {
        kind,
        target,
        plan,
      }
    )
    return { status, required, count, applied, remaining, attempt, processed, target, release: plan.digest, decision }
  })
}

/** Keep the migration lock through the observation or conditional handoff.
 * The traffic controller still owns the atomic generation comparison. */
export async function withReconciled<T>(
  url: string,
  target: string,
  plan: VerifiedPlan,
  work: (client: Client) => Promise<T>
) {
  return withClient(url, async (client) => {
    const result = await run(client, plan.history, { kind: 'status', target, plan })
    requireThat(result.status === 'complete', 'PENDING', 'Run apply to reconcile this target before activation.', {
      required: result.required,
    })
    return work(client)
  })
}
