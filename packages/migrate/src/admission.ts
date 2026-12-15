import { randomUUID } from 'node:crypto'
import { relative } from 'node:path'
import { compatible, retainContracts, verifyContracts } from './contracts.js'
import { catalog } from './catalog.js'
import { withClient, withCluster, type Scratch } from './database.js'
import { compareEffects, writtenTables } from './effects.js'
import { exercise } from './exercises.js'
import { flow } from './flow.js'
import {
  ancestor,
  captureFile,
  git,
  location,
  materialize,
  mergeFiles,
  prefixFor,
  projectFiles,
  replaceProject,
  revision,
  snapshot,
  storeTree,
  type Files,
  type Snapshot,
} from './git.js'
import { classify, filename, migrations, readHistory, schema, suffix, type History, type Step } from './history.js'
import { identity, requireThat } from './io.js'
import { evaluate, generated, projectInputs, sources, type ProjectOptions, type Revision } from './project.js'
import { verifyProbes } from './probes.js'
import { assertions, replay } from './runner.js'

export interface Contribution {
  readonly id: string
  readonly project: string
  readonly base: string
  readonly source: string
  readonly digest: string
}

export interface Fixture {
  readonly seed?: string
  /** SQL evaluated after the exact contributed steps, independent of numbering. */
  readonly expect: string
}

export interface AdmissionOptions extends ProjectOptions {
  readonly head: string
  readonly fixture?: Fixture
  /** Positional SQL still used by the current main application. */
  readonly retainedPrograms?: ProjectOptions['programs']
}

export interface Candidate {
  readonly request: Contribution
  readonly parent: string
  readonly tree: string
  readonly revision?: string
  readonly assigned: readonly { original: string; file: string; sha256: string }[]
  readonly evidence: string
}

export async function capture(
  root: string,
  options: { base: string; source?: string; id?: string }
): Promise<Contribution> {
  const base = await revision(root, options.base)
  const source = await revision(root, options.source ?? 'HEAD')
  await ancestor(root, base, source)
  const id = options.id ?? randomUUID()
  requireThat(id.trim() && id.length <= 256, 'INVALID_REQUEST', 'Expected a nonempty submission ID.')
  const { project } = await location(root)
  return Object.freeze({ id, project, base, source, digest: identity([project, base, source]) })
}

function managed(path: string) {
  return path === schema || path.startsWith(migrations + '/') || generated(path)
}

function changed(base: Snapshot, source: Snapshot) {
  return [...new Set([...base.whole.keys(), ...source.whole.keys()])].filter((path) => {
    const a = base.whole.get(path),
      b = source.whole.get(path)
    return a?.mode !== b?.mode || a?.oid !== b?.oid
  })
}

function assign(files: Files, source: Snapshot, head: History, steps: readonly Step[]) {
  return steps.map((step, i) => {
    const blob = source.files.get(migrations + '/' + step.file)
    requireThat(blob, 'MISSING_FILE', 'Missing contributed SQL ' + step.file)
    const name = filename(head.steps.length + i + 1, step.file.slice(7, -4))
    const path = migrations + '/' + name
    requireThat(!files.has(path), 'HISTORY_ORDER', 'Assignment would overwrite ' + name)
    files.set(path, blob)
    return { original: step.file, file: name, sha256: step.sha256 }
  })
}

async function generatedOutputs(root: string, dir: string, files: Files) {
  for (const path of files.keys()) if (generated(path)) files.delete(path)
  for (const file of await sources(dir)) if (generated(file)) await captureFile(root, files, dir, relative(dir, file))
  await captureFile(root, files, dir, schema)
}

function queries(revision: Revision) {
  return revision.compilation?.analysis?.statements ?? []
}
async function retain(db: Scratch, revision: Revision) {
  await withClient(db.url, async (client) => {
    await verifyProbes(client, revision.probes)
    await assertions(client, revision.checks)
  })
  await exercise(db, revision.exercises)
}

async function compareQueries(prior: Revision, after: Revision, db: Scratch) {
  const key = (revision: Revision, file: string) => relative(revision.compilation?.analysis?.rootDir ?? '', file)
  const installed = new Map(queries(after).map((q) => [key(after, q.source), q]))
  for (const q of queries(prior)) {
    const file = key(prior, q.source)
    const match = installed.get(file)
    if (!match || match.sourceSha256 !== q.sourceSha256) {
      const retained = await retainContracts(prior.compilation)
      if (retained) await verifyContracts(retained, await db.dump())
      return
    }
    compatible(file, q.descriptor, match.descriptor)
  }
}

async function transitionFixture(database: Scratch, fixture: Fixture, history: History, steps: readonly Step[]) {
  if (fixture.seed) {
    const source = { file: 'fixture seed', sql: fixture.seed }
    requireThat((await classify(source)).kind === 'transaction', 'INVALID_SEED', 'Use transactional fixture SQL.')
    await withClient(database.url, (c) => c.query(source.sql))
  }
  const result = await replay(database, history)
  requireThat(
    identity(result.applied) === identity(steps.map((s) => s.file)),
    'FIXTURE_SCOPE',
    'The tested steps differ from this contribution.'
  )
  await withClient(database.url, (c) => assertions(c, [{ file: 'transition fixture', sql: fixture.expect }]))
}

// Only immutable Git object IDs escape. The caller owns publication and
// must advance its ref conditionally against the returned parent.
export async function prepare(root: string, request: Contribution, options: AdmissionOptions): Promise<Candidate> {
  const life = flow('Admission', 'received', {
    received: { combine: 'merging', reject: 'held' },
    merging: { inherit: 'prepared', materialize: 'replaying', reject: 'held' },
    replaying: { verify: 'checking', reject: 'held' },
    checking: { checked: 'prepared', reject: 'held' },
    prepared: {},
    held: {},
  })
  const { base, source, id, project, digest } = request
  const fixture = options.fixture ? { ...options.fixture } : undefined
  const checked = await capture(root, { base, source, id })
  requireThat(
    checked.digest === digest && checked.project === project && base === checked.base && source === checked.source,
    'REQUEST_CHANGED',
    'The original request was modified.'
  )
  const original = await snapshot(root, base)
  const submitted = await snapshot(root, source)
  const latest = await snapshot(root, options.head)
  await ancestor(root, base, latest.commit)
  const mergeBase = (await git(root, ['merge-base', '--all', source, latest.commit])).toString().trim()
  requireThat(
    mergeBase === base,
    'LOST_BASE',
    'The submitted and accepted histories already share work beyond the recorded base. Recover the original proposal before renumbering.'
  )
  const copies: Awaited<ReturnType<typeof materialize>>[] = []
  async function copy(files: Files) {
    const item = await materialize(root, projectInputs(files))
    copies.push(item)
    return item.dir
  }
  try {
    life.go('combine')
    const prefix = prefixFor(project)
    const edits = changed(original, submitted)
    for (const path of edits)
      requireThat(
        !/(^|\/)db\/migrations\//u.test(path) || path.startsWith(prefix + migrations + '/'),
        'PROJECT_SCOPE',
        path + ' belongs to a different migration directory. Select its project root.'
      )
    const whole = await mergeFiles(
      latest.repository,
      original,
      submitted,
      latest,
      (path) => path.startsWith(prefix) && managed(path.slice(prefix.length))
    )
    const files = projectFiles(whole, project)
    const parent = latest.commit
    async function candidate(assigned: Candidate['assigned'], selected?: Revision) {
      const tree = await storeTree(latest.repository, replaceProject(whole, project, files))
      const revision = selected?.revision
      const evidence = identity([checked, parent, tree, revision, assigned, fixture, options.retainedPrograms])
      life.go(selected ? 'checked' : 'inherit')
      return { request: checked, parent, tree, revision, assigned, evidence }
    }
    // The host can reuse the parent's database result for documentation.
    // Unknown files take the checked path.
    if (
      !fixture &&
      !options.programs?.length &&
      !options.retainedPrograms?.length &&
      edits.every((path) => /^(README\.md|docs\/.+\.md)$/u.test(path))
    )
      return await candidate([])
    const currentDir = await copy(latest.files)
    const sourceDir = await copy(submitted.files)
    const before = await readHistory(base === parent ? currentDir : await copy(original.files))
    const proposed = await readHistory(sourceDir)
    const current = await readHistory(currentDir)
    const mine = suffix(before, proposed)
    const landed = suffix(before, current)
    const assigned = assign(files, submitted, current, mine)
    const dir = await copy(files)
    const integrated = await readHistory(dir)
    const added = suffix(current, integrated)
    requireThat(
      added.length === assigned.length &&
        added.every((step, i) => step.sha256 === assigned[i]?.sha256 && step.file === assigned[i]?.file),
      'LOST_PROPOSAL',
      'The combined tree differs from the authored migration bytes.'
    )
    if (mine.length && landed.length && !fixture) {
      const own = await writtenTables(mine)
      const concurrent = await writtenTables(landed)
      const overlap = [...own].find(
        (name) => concurrent.has(name) || concurrent.has('*') || (name === '*' && concurrent.size > 0)
      )
      requireThat(
        !overlap,
        'OVERLAPPING_DATA',
        'Concurrent writes to ' + overlap + ' require a transition fixture or a revised proposal on the new base.'
      )
    }
    life.go('materialize')
    return await withCluster(async (cluster) => {
      const start = await cluster.database()
      await replay(start, before)
      const head = landed.length ? await cluster.database(start) : start
      if (landed.length) await replay(head, current)
      const after = await cluster.database(head)
      await replay(after, integrated)
      life.go('verify')
      if (fixture) await transitionFixture(await cluster.database(head), fixture, integrated, added)
      let intended: Revision | undefined
      if (landed.length) {
        const draft = mine.length ? await cluster.database(start) : start
        if (mine.length) await replay(draft, proposed)
        const facts = (db: Scratch) => withClient(db.url, (client) => catalog(client))
        if (mine.length) compareEffects(await facts(start), await facts(draft), await facts(head), await facts(after))
        intended = await evaluate(sourceDir, draft, proposed, 'refresh', options)
        await retain(after, intended)
      }
      const generatedFiles =
        options.generatedFiles || [...latest.files.keys(), ...submitted.files.keys()].some(generated)
      const result = await evaluate(dir, after, integrated, 'refresh', { generatedFiles, programs: options.programs })
      if (intended) await compareQueries(intended, result, after)
      if (mine.length) {
        const retained = await evaluate(currentDir, head, current, 'refresh', {
          ...options,
          programs: options.retainedPrograms,
        })
        await retain(after, retained)
        await compareQueries(retained, result, after)
      }
      await generatedOutputs(root, dir, files)
      return candidate(assigned, result)
    })
  } catch (error) {
    life.go('reject')
    throw error
  } finally {
    await Promise.all(copies.map((c) => c.close()))
  }
}

export async function verifyCandidate(
  root: string,
  request: Contribution,
  options: AdmissionOptions,
  candidateRef: string
) {
  const candidate = await prepare(root, request, options)
  // A candidate can be a moving branch. Pin it once so both its tree
  // and parent are verified against the same immutable Git object.
  const object = (await git(root, ['rev-parse', '--verify', '--end-of-options', candidateRef + '^{}']))
    .toString()
    .trim()
  const tree = await revision(root, object, 'tree')
  if (object !== tree) {
    const commit = await revision(root, object)
    const parents = (await git(root, ['show', '--no-patch', '--format=%P', commit])).toString().trim()
    requireThat(parents === candidate.parent, 'WRONG_CANDIDATE', 'The candidate does not have the checked parent.')
  }
  requireThat(tree === candidate.tree, 'WRONG_CANDIDATE', 'The submitted tree differs from the prepared result.')
  return candidate
}
