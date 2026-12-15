import { stamp } from './catalog.js'
import { dumpBody, withClient, type Scratch } from './database.js'
import { flow } from './flow.js'
import { classify, draft, parsed } from './history.js'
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
import { checkReadOnly, checksAt, verifyConsumers, type VerifiedPlan } from './runner.js'

// Import a plain, schema-only PostgreSQL dump as an editable *first* migration.
// Use the parser's byte offsets so that SETs in function bodies stay intact.
export async function baseline(root: string, dump: string) {
  const sql = dumpBody(dump)
  const bytes = Buffer.from(sql)
  const file = '000001_baseline.sql'
  const parts: string[] = []
  let start = 0
  for (const { node, offset, length } of await parsed({ file, sql })) {
    if (
      'InsertStmt' in node ||
      'UpdateStmt' in node ||
      'DeleteStmt' in node ||
      'MergeStmt' in node ||
      'CopyStmt' in node
    )
      throw new MigrationError('DUMP_FORMAT', 'Use a schema-only dump. Add required reference rows deliberately.')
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

// A function, writable CTE or CREATE TABLE AS can seed a table without
// a top-level INSERT. Inspect actual replay contents, including partitions.
// Keep this out of previews and multi-step qualifications.
export async function emptyBaseline(database: Scratch) {
  return withClient(database.url, async (client) => {
    const { rows } = await client.query<{ name: string }>(`
      SELECT format('%I.%I',n.nspname,c.relname) AS name
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE c.relkind='r' AND n.nspname !~ '^pg_'
        AND n.nspname NOT IN ('_pts_migrate','information_schema')
      ORDER BY 1`)
    for (let i = 0; i < rows.length; i += 64) {
      const tests = rows.slice(i, i + 64).map(({ name }) => 'EXISTS(SELECT FROM ONLY ' + name + ')')
      const result = await client.query('SELECT ' + tests.join(' OR ') + ' AS populated')
      if (result.rows[0].populated) return false
    }
    return true
  })
}

// A dedicated first release gives us the exact checks, probes and catalog for
// the boundary being adopted. Never infer those from a later application.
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
      step?.execution.kind === 'transaction' &&
        plan.history.steps.length === 1 &&
        boundary &&
        boundary.catalog !== plan.proof.initial,
      'INVALID_BASELINE',
      'Adopt a release with exactly one transactional migration that creates the application schema.'
    )
    const checks = checksAt(plan, 1)
    requireThat(
      plan.emptyBaseline || plan.checks.length,
      'BASELINE_CHECKS',
      'Include db/checks assertions for data required by the baseline.'
    )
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
            (before.baseline && before.lastRelease === plan.digest && (await projectBinding(client, plan.scope))),
          'ADOPTION_CONFLICT',
          'This database already has a different migration origin.'
        )
        await verifyConsumers(plan, before.count)
        const observed = await stamp(client, undefined, plan.externalSchemas)
        requireThat(
          observed === boundary.catalog,
          'CATALOG_DRIFT',
          'The application catalog differs from the qualified baseline.'
        )
        await verifyProbes(client, plan.queries)
        if (!before.initialized) {
          state.go('match')
          await createLedger(client)
          await bindProject(client, plan.scope)
          await record(client, step, plan.digest, 'baseline')
          state.go('recorded')
        } else state.go('retry')
        await checkReadOnly(client, checks)
        state.go('commit')
        return {
          target,
          release: plan.digest,
          history: plan.history.digest,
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
