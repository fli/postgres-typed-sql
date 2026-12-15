import { types, type Client } from 'pg'
import { indexState, requireIndex, stamp } from './catalog.js'
import { quote, withClient, type Scratch } from './database.js'
import { verifyProbes, type Probe } from './probes.js'
import { flow } from './flow.js'
import type { History, Step, Source } from './history.js'
import { MigrationError, reason, requireThat } from './io.js'
import {
  bindProject,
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

export interface Proof {
  readonly initial: string
  readonly boundaries: readonly Boundary[]
}

export interface VerifiedPlan {
  readonly history: History
  readonly version: number
  readonly proof: Proof
  readonly digest: string
  readonly earlierMinor: (writer: string) => boolean
  readonly scope: string
  readonly emptyBaseline?: boolean
  /** Release IDs supplied by the host while its deployment fence is held. */
  readonly consumers?: () => Promise<readonly string[]>
  readonly bases: readonly number[]
  readonly externalSchemas?: readonly string[]
  readonly queries: readonly Probe[]
  readonly starts: readonly {
    position: number
    release: string
    checks: readonly Source[]
  }[]
  readonly checks: readonly Source[]
}

export async function verifyConsumers(plan: VerifiedPlan, position: number) {
  if (!plan.consumers) return
  const active = await plan.consumers()
  const retained = new Set(plan.starts.filter((s) => s.position <= position).map((s) => s.release))
  if (position === plan.history.steps.length) retained.add(plan.digest)
  requireThat(
    Array.isArray(active) && active.every((id) => retained.has(id)),
    'UNQUALIFIED_CONSUMER',
    'A running or resumable consumer was not rehearsed at this position. Refresh the inventory and requalify.'
  )
}

type Checkpoint = (client: Client, step: Step) => Promise<void>
type Mode =
  | { kind: 'preview'; checkpoint?: Checkpoint }
  | { kind: 'qualify'; checkpoint?: Checkpoint; externalSchemas?: readonly string[] }
  | { kind: 'status' | 'apply'; plan: VerifiedPlan; target: string }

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
  readonly inspect: boolean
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

async function executeAtomic(client: Client, step: Step, { release, expected, inspect, plan }: Execution) {
  return transaction(client, async () => {
    await client.query(step.sql)
    await client.query('SET LOCAL search_path TO public')
    const catalog = expected || inspect ? await stamp(client, undefined, plan?.externalSchemas) : ''
    requireThat(
      !expected || catalog === expected.catalog,
      'UNEXPECTED_EFFECT',
      step.file + ' produced a different catalog. Transaction rolled back.'
    )
    await record(client, step, release)
    await beforeCommit(client, plan, step.position)
    return { key: step.key, catalog }
  })
}

async function executeIndex(client: Client, step: Step, { release, expected, inspect, attempt, plan }: Execution) {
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
        'Index attempt definition differs from this release.'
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
      state.go('create')
      await client.query(step.sql)
      state.go('inspect')
    } else state.go('reconcile')
    const boundary = await transaction(client, async () => {
      const index = requireIndex(await indexState(client, op), op, expected?.index)
      const catalog = expected || inspect ? await stamp(client, undefined, plan?.externalSchemas) : ''
      requireThat(
        !expected || catalog === expected.catalog,
        'UNEXPECTED_EFFECT',
        step.file + ' produced a different catalog. Inspect the recorded attempt.'
      )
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

async function executeBackfill(client: Client, step: Step, { release, expected, inspect, attempt, plan }: Execution) {
  const op = step.execution
  requireThat(op.kind === 'backfill-default', 'BACKFILL_SHAPE', 'Expected a default backfill.')
  const state = flow('Backfill', 'new', {
    new: { begin: 'ready', resume: 'ready', stop: 'held' },
    ready: { run: 'working' },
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
        const catalog = expected || inspect ? await stamp(client, undefined, plan?.externalSchemas) : ''
        requireThat(
          !expected || catalog === expected.catalog,
          'CATALOG_DRIFT',
          'The schema changed during the backfill.'
        )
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
    observing: { missing: 'pending', apply: 'executing', reconcile: 'verifying', stop: 'held' },
    executing: { committed: 'verifying', lost: 'uncertain', stop: 'held' },
    verifying: { apply: 'executing', reconcile: 'verifying', verified: 'complete', stop: 'held' },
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
        'Resume with the original release. After a PostgreSQL minor update, requalify the identical inputs.'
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
    const initial = qualified || inspecting ? await stamp(client, ignore, qualified?.externalSchemas) : ''
    if (qualified) {
      const expected =
        before.count === 0 ? qualified.proof.initial : qualified.proof.boundaries[before.count - 1]?.catalog
      requireThat(
        initial === expected,
        'CATALOG_DRIFT',
        `Observed structure differs from qualified position ${before.count}. Inspect the target before retrying.`
      )
    }
    // An exact SQL prefix and catalog select the rehearsed upgrade. The
    // release which wrote a row is useful for retries, not a list of callers.
    const unbound = qualified && before.initialized && !(await projectBinding(client, qualified.scope))
    if (qualified && before.count > 0 && before.lastRelease !== qualified.digest) {
      requireThat(
        qualified.bases.includes(before.count) ||
          qualified.starts.some((start) => start.position === before.count) ||
          (next && before.lastRelease && qualified.earlierMinor(before.lastRelease)),
        'UNQUALIFIED_START',
        'Rehearse this database prefix with --base or retain a release at this position.'
      )
    }
    if (unbound && before.count) {
      // Older native ledgers did not bind a project or exclusions. Verify
      // their actual writer once before attaching the missing scope.
      requireThat(
        qualified.starts.some((s) => s.position === before.count && s.release === before.lastRelease),
        'UNBOUND_PROJECT',
        'Retain the last native writer when first upgrading a beta.3 target.'
      )
    }
    if (qualified) await verifyConsumers(qualified, before.count)
    if (qualified && next) await assertions(client, checksAt(qualified, before.count))
    if (mode.kind === 'status' && next) {
      state.go('missing')
      return {
        status: 'pending' as const,
        count: before.count,
        applied,
        remaining: history.steps.slice(before.count).map((s) => s.file),
        attempt: before.attempt?.position,
        processed: next.execution.kind === 'backfill-default' ? before.attempt?.processed : undefined,
        proof: undefined,
      }
    }
    if (!before.initialized && mode.kind !== 'status') await initialize(client, qualified?.scope)
    if (unbound && mode.kind === 'apply' && next) await transaction(client, () => bindProject(client, mode.plan.scope))
    for (const step of history.steps.slice(before.count)) {
      if (qualified && step !== next) await verifyConsumers(qualified, step.position - 1)
      active = step
      state.go('apply')
      const expected = qualified?.proof.boundaries[step.position - 1]
      requireThat(!qualified || expected?.key === step.key, 'UNQUALIFIED_STEP', 'No matching evidence for ' + step.file)
      const execution = {
        release: qualified?.digest ?? history.digest,
        expected,
        inspect: inspecting,
        attempt: step === next ? before.attempt : undefined,
        plan: qualified,
      }
      const boundary =
        step.execution.kind === 'transaction'
          ? await executeAtomic(client, step, execution)
          : step.execution.kind === 'concurrent-index'
            ? await executeIndex(client, step, execution)
            : await executeBackfill(client, step, execution)
      if (mode.kind === 'qualify' && mode.externalSchemas?.length) {
        const result = await client.query('SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname=ANY($1::text[])', [
          mode.externalSchemas,
        ])
        requireThat(
          result.rowCount === 0,
          'EXTERNAL_SCHEMA',
          'A migration creates a schema reserved for external infrastructure.'
        )
      }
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
      requireThat(
        (await stamp(client, undefined, qualified.externalSchemas)) ===
          (qualified.proof.boundaries.at(-1)?.catalog ?? qualified.proof.initial),
        'CATALOG_DRIFT',
        'Final catalog did not match.'
      )
      await verifyProbes(client, qualified.queries)
      await assertions(client, checksAt(qualified, after.count))
      if (unbound && mode.kind === 'apply' && !next)
        await transaction(client, () => bindProject(client, qualified.scope))
    }
    state.go('verified')
    return {
      status: 'complete' as const,
      count: after.count,
      applied,
      remaining: [],
      attempt: undefined,
      processed: undefined,
      proof: inspecting ? { initial, boundaries } : undefined,
    }
  } catch (error) {
    const message = reason(error)
    const unknown = state.state === 'executing' && outcomeUnknown(error)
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
  externalSchemas?: readonly string[]
) {
  return withClient(database.url, (client) =>
    run(client, history, mode === 'qualify' ? { kind: mode, checkpoint, externalSchemas } : { kind: mode, checkpoint })
  )
}

export function reconcile(url: string, target: string, plan: VerifiedPlan, kind: 'status' | 'apply') {
  return withClient(url, async (client) => {
    const { status, count, applied, remaining, attempt, processed } = await run(client, plan.history, {
      kind,
      target,
      plan,
    })
    return { status, count, applied, remaining, attempt, processed, target, release: plan.digest }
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
    requireThat(result.status === 'complete', 'PENDING', 'Required migrations have not reached this target.')
    return work(client)
  })
}
