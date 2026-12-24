import { artifact, openArchive, type Archive, type Build, type ConsumerArchive, type Release } from './archive.js'
import { consumer, encode, evidence, open } from './artifact.js'
import { catalog } from './catalog.js'
import { verifyContracts } from './contracts.js'
import { provision, withClient, withCluster, type Scratch } from './database.js'
import { exercise } from './exercises.js'
import { exact, list } from './input.js'
import { hash, identity, requireThat } from './io.js'
import { currentTarget, prefix, projectBinding } from './ledger.js'
import { verifyProbes, verifyRoutines } from './probes.js'
import { callerChecks } from './release.js'
import { selectPath } from './rehearsal.js'
import { assertions, catalogAt, matchCatalog, rehearseThrough, type VerifiedPlan } from './runner.js'

export interface EnvironmentUpgrade {
  /** Include every still eligible application, including the original release if it can run. */
  readonly consumers: readonly Archive[]
  /** The host runs its pinned installer on each private, fully migrated database. */
  readonly upgrade: (db: { readonly url: string; readonly position: number; readonly replay?: string }) => Promise<void>
  readonly url?: never
  readonly target?: never
}

async function ledger(db: Scratch, plan: VerifiedPlan) {
  return withClient(db.url, async (client) => {
    const state = await prefix(client, plan.history)
    requireThat(
      state.count === plan.history.steps.length && !state.attempt && (await projectBinding(client, plan.scope)),
      'UPGRADE_DRIFT',
      'The upgrade must preserve the complete, bound migration ledger.'
    )
    const rows = await client.query('SELECT to_jsonb(a)::text FROM _pts_migrate.applied a ORDER BY position')
    return identity([await currentTarget(client), rows.rows])
  })
}

async function compatibility(db: Scratch, plan: VerifiedPlan, active: ReturnType<typeof callerChecks>, fresh: boolean) {
  const observed = await withClient(db.url, async (client) => {
    // No exclusions on scratch. The installer may not introduce unmanaged objects.
    const digest = matchCatalog(plan)(await catalog(client), plan.history.steps.length, 'UPGRADE_DRIFT')
    await verifyRoutines(client)
    await verifyProbes(client, [...active.programs.values()])
    await assertions(client, [...active.checks.values()])
    return digest
  })
  const schema = await db.dump()
  if (fresh) for (const contract of active.contracts.values()) await verifyContracts(contract, schema)
  await exercise(db, [...active.exercises.values()], 'the environment upgrade')
  return { catalog: observed, schema: hash(schema) }
}

/** Re-establish the same application identities at one completed SQL boundary.
 * Only the new, separately qualified catalogs can be observed after the upgrade.
 * A compact receipt has no authority to execute SQL or change a target. */
export async function rehearseUpgrade(from: Release, to: Build | Release, input: EnvironmentUpgrade) {
  exact(input, ['consumers', 'upgrade'], 'environment upgrade')
  const { upgrade } = input
  requireThat(
    Array.isArray(input.consumers) && typeof upgrade === 'function',
    'ARGUMENT',
    'Specify the retained callers and an installer.'
  )
  const original = artifact(from, 'release')
  const candidate = artifact(to, 'release', 'build')
  const records = list(input.consumers, 'retained consumers').map((value) =>
    artifact(value, 'consumer', 'release', 'historical')
  )
  const [old, next, callers] = await Promise.all([open(original), open(candidate), Promise.all(records.map(consumer))])
  const { position } = from
  requireThat(
    position &&
      position === to.position &&
      from.history === to.history &&
      old.plan.scope === next.plan.scope &&
      from.version === to.version,
    'UPGRADE_INPUTS',
    'Keep the SQL history, project scope and PostgreSQL minor fixed during an environment upgrade.'
  )
  for (const caller of callers) {
    requireThat(
      caller.release === from.release
        ? caller.digest === encode(evidence(old)).sha256
        : old.data.starts.some((s) => s.release === caller.release && s.evidence === caller.digest),
      'UNQUALIFIED_CONSUMER',
      'Retain only callers with exact evidence in the previous release.'
    )
  }
  const active = callerChecks(next.plan.queries)
  active.include(callers)
  const paths: { before: string; after: string }[] = []
  await withCluster(async (cluster) => {
    async function each(source: typeof old, work: (db: Scratch, plan: VerifiedPlan, replay?: string) => Promise<void>) {
      for (let index = -1; index < (source.data.replays?.length ?? 0); index++) {
        const replay = source.data.replays?.[index]
        const plan = selectPath(source.plan, index)
        const db = await cluster.database()
        try {
          await provision(db, plan.history, replay?.sql)
          await rehearseThrough(db, plan.history, plan)
          await work(db, plan, replay?.file)
        } finally {
          await db.dispose()
        }
      }
    }
    // Compile each distinct contract on the independent candidate. Require
    // both its catalog and full schema dump after running the installer.
    const expected = new Set<string>()
    await each(next, async (db, plan) => {
      expected.add(identity(await compatibility(db, plan, active, true)))
    })
    await each(old, async (db, plan, replay) => {
      const prior = await ledger(db, plan)
      await upgrade(Object.freeze({ url: db.url, position, replay }))
      requireThat(
        (await ledger(db, plan)) === prior,
        'UPGRADE_DRIFT',
        'The installer changed the database identity or application ledger.'
      )
      const result = await compatibility(db, next.plan, active, false)
      requireThat(
        expected.has(identity(result)),
        'UPGRADE_DRIFT',
        'The installer produced a different schema from the independent replay.'
      )
      paths.push({ before: catalogAt(plan.proof, position), after: result.catalog })
    })
  })
  const boundary = evidence(next)
  const consumers: ConsumerArchive[] = []
  for (const caller of callers) {
    const { digest, ...record } = caller
    const receipt = encode({
      ...record,
      position,
      history: to.history,
      proof: boundary.proof,
      paths: boundary.paths,
      upgrade: { from: from.sha256, to: to.sha256, prior: digest, paths },
    })
    const archive = await openArchive(receipt.sha256, receipt.bytes)
    requireThat(archive.kind === 'consumer', 'ARCHIVE_KIND', 'Expected rechecked caller evidence.')
    consumers.push(archive)
  }
  return Object.freeze({
    from: from.sha256,
    to: to.sha256,
    paths: Object.freeze(paths.map((p) => Object.freeze(p))),
    consumers: Object.freeze(consumers),
  })
}
