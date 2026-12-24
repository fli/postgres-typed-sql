import type { Node } from 'libpg-query'
import { catalog } from './catalog.js'
import { dumpBody, withClient } from './database.js'
import { flow } from './flow.js'
import { classify, draft, parsed, statements, through } from './history.js'
import { MigrationError, requireThat } from './io.js'
import {
  bindProject,
  createLedger,
  lock,
  outcomeUnknown,
  prefix,
  projectBinding,
  record,
  transaction,
  verifyTarget,
} from './ledger.js'
import { verifyProbes } from './probes.js'
import { checkReadOnly, checksAt, matchCatalog, verifyConsumers, type VerifiedPlan } from './runner.js'

// A direct data change can affect an existing installation even if it
// affected zero rows during clean replay.
function writesRows(node: Node): boolean {
  if ('CreateTableAsStmt' in node && node.CreateTableAsStmt.query) return writesRows(node.CreateTableAsStmt.query)
  if ('SelectStmt' in node) {
    for (const item of node.SelectStmt.withClause?.ctes ?? []) {
      if ('CommonTableExpr' in item && item.CommonTableExpr.ctequery && writesRows(item.CommonTableExpr.ctequery))
        return true
    }
    return false
  }
  return (
    'InsertStmt' in node ||
    'UpdateStmt' in node ||
    'DeleteStmt' in node ||
    'MergeStmt' in node ||
    'CopyStmt' in node ||
    'TruncateStmt' in node
  )
}

// Import a plain, schema-only PostgreSQL dump as an editable *first* migration.
// Use the parser's byte offsets so that SETs in function bodies stay intact.
export async function baseline(root: string, dump: string) {
  const sql = dumpBody(dump)
  const bytes = Buffer.from(sql)
  const file = '000001_baseline.sql'
  const parts: string[] = []
  let start = 0
  for (const { node, offset, length } of await parsed({ file, sql })) {
    if (writesRows(node))
      throw new MigrationError('DUMP_FORMAT', 'Use a schema-only dump. Reconcile required rows in the next migration.')
    if (!('VariableSetStmt' in node || 'SelectStmt' in node)) continue
    const end = offset + length
    requireThat(length > 0 && bytes[end] === 59, 'DUMP_FORMAT', 'Unexpected session command in the dump.')
    const setting = bytes.toString('utf8', offset, end).trim()
    parts.push(bytes.toString('utf8', start, offset))
    if ('SelectStmt' in node) {
      requireThat(
        setting === "SELECT pg_catalog.set_config('search_path', '', false)",
        'DUMP_FORMAT',
        'Unexpected SELECT in schema-only dump.'
      )
      parts.push("\nSET LOCAL search_path TO '';")
    } else {
      requireThat(/^SET [a-z_]+ = /u.test(setting), 'DUMP_FORMAT', 'Unexpected SET in schema-only dump.')
      // The restore must not disable the runner's deadlines.
      if (!node.VariableSetStmt.name?.endsWith('_timeout')) parts.push('\nSET LOCAL ' + setting.slice(4) + ';')
    }
    start = end + 1
  }
  const body = parts.join('') + bytes.toString('utf8', start) + '\nSET LOCAL search_path TO public;\n'
  requireThat(
    (await classify({ file, sql: body })).kind === 'transaction',
    'INVALID_BASELINE',
    'The baseline must run in a single transaction.'
  )
  return draft(root, 'baseline', body)
}

// Only step one may be recorded without running its SQL. Never run the
// final application's queries against an earlier schema or certify the suffix.
export async function adoptBaseline(url: string, target: string, plan: VerifiedPlan) {
  const state = flow('Adoption', 'selected', {
    selected: { lock: 'waiting', reject: 'held' },
    waiting: { locked: 'observing', reject: 'held' },
    observing: { match: 'recording', retry: 'checking', reject: 'held' },
    recording: { recorded: 'checking', reject: 'held' },
    checking: { commit: 'committing', reject: 'held' },
    committing: { committed: 'adopted', lost: 'uncertain', reject: 'held' },
    uncertain: {},
    adopted: {},
    held: {},
  })
  try {
    const step = plan.history.steps[0]
    const boundary = plan.proof.boundaries[0]
    requireThat(
      step?.execution.kind === 'transaction' && boundary && boundary.catalog !== plan.proof.initial,
      'INVALID_BASELINE',
      'Adoption requires a transactional first migration that creates the application schema.'
    )
    requireThat(
      plan.emptyBaseline && !(await statements(step)).some(writesRows),
      'BASELINE_DATA',
      'Adopt a schema-only first migration. Initialize or reconcile data in the next migration on both paths.'
    )
    const checks = checksAt(plan, 1)
    const remaining = plan.history.steps.slice(1).map((s) => s.file)
    state.go('lock')
    const receipt = await withClient(url, async (client) => {
      await lock(client)
      state.go('locked')
      await verifyTarget(client, target, plan.version)
      return transaction(client, async () => {
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
        const before = await prefix(client, plan.history)
        requireThat(
          !before.initialized ||
            (before.baseline &&
              before.count === 1 &&
              !before.attempt &&
              before.lastRelease === plan.digest &&
              (await projectBinding(client, plan.scope))),
          'ADOPTION_CONFLICT',
          'Adoption requires an uninitialized target or an exact retry at the original boundary.'
        )
        // The installed schema is at position one even before we create the ledger.
        await verifyConsumers(plan, 1)
        const observed = matchCatalog(plan)(await catalog(client, undefined, plan), 1)
        if (!remaining.length) await verifyProbes(client, plan.queries)
        if (!before.initialized) {
          state.go('match')
          await createLedger(client)
          await bindProject(client, plan.scope)
          await record(client, step, plan.digest, 'baseline')
          state.go('recorded')
        } else state.go('retry')
        await checkReadOnly(client, checks)
        if (!before.initialized) await verifyConsumers(plan, 1)
        state.go('commit')
        return {
          target,
          release: plan.digest,
          history: through(plan.history, step).digest,
          status: remaining.length ? ('pending' as const) : ('complete' as const),
          remaining,
          catalog: observed,
          position: 1,
          created: !before.initialized,
        }
      })
    })
    state.go('committed')
    return receipt
  } catch (error) {
    if (state.state === 'committing' && outcomeUnknown(error)) {
      state.go('lost')
      throw new MigrationError(
        'OUTCOME_UNKNOWN',
        'Retry adoption with the same target and artifact to verify the baseline.',
        error
      )
    }
    state.go('reject')
    throw error
  }
}
