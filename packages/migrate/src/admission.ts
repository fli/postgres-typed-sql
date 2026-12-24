import { relative } from 'node:path'
import { compatible, retainContracts, verifyContracts } from './contracts.js'
import { catalog } from './catalog.js'
import { withClient, type Scratch } from './database.js'
import { compareEffects, writtenTables } from './effects.js'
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
  readBlob,
  revision,
  snapshot,
  storeTree,
  type Files,
  type Snapshot,
} from './git.js'
import { filename, migrations, readHistory, sameInputs, schema, suffix, type History, type Step } from './history.js'
import { identity, requireThat, utf8 } from './io.js'
import {
  evaluate,
  generated,
  projectInputs,
  retiredInput,
  sources,
  verifyLayout,
  type ProjectOptions,
  type Revision,
} from './project.js'
import { verifyProbes } from './probes.js'
import { commitId, exact, guard, nonempty, policy, programs } from './input.js'
import { inWorkspace, scope, type Context, type Workspace } from './resources.js'
import { consume, type GitRevision } from './revision.js'

export interface Contribution {
  readonly id: string
  readonly project: string
  readonly base: string
  readonly source: string
  readonly digest: string
}

interface Integration extends Context, ProjectOptions {
  readonly parent: string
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

export interface Change {
  readonly base: string
  readonly source: string
  readonly id?: string
}
export interface Preparation extends Integration {
  readonly change: Change
}
export type Admission = Integration &
  (
    | { readonly candidate: { readonly direct: string; merge?: never; squash?: never }; readonly change?: never }
    | {
        readonly candidate:
          | { readonly merge: string; direct?: never; squash?: never }
          | { readonly squash: string; direct?: never; merge?: never }
        readonly change: Change
      }
  )
export interface AdmissionReceipt extends Candidate {
  readonly commit: string
  readonly verification: 'inherited' | 'checked'
  readonly parents: readonly string[]
}

export function pinChange(input: Change) {
  exact(input, ['base', 'source', 'id'], 'change')
  const { base, source, id } = input
  requireThat(
    id === undefined || (typeof id === 'string' && id.trim() && id.length <= 256),
    'INVALID_REQUEST',
    'Expected a stable nonempty submission ID.'
  )
  return Object.freeze({ base: commitId(base), source: commitId(source), id })
}

export async function contribution(root: string, change: Change): Promise<Contribution> {
  const { base, source, id } = pinChange(change)
  const { project } = await location(root)
  const digest = identity([project, base, source])
  return Object.freeze({ id: id ?? digest, project, base, source, digest })
}

function pin(input: Integration) {
  const { root, parent, signal, resources } = input
  guard(signal)
  return {
    root: nonempty(root, 'project root'),
    parent: commitId(parent),
    resources,
    signal,
    ...policy(input),
    retainedPrograms: programs(input.retainedPrograms),
  }
}

const keys = ['root', 'parent', 'change', 'resources', 'signal', 'generatedFiles', 'programs', 'retainedPrograms']

export async function prepare(input: Preparation) {
  exact(input, keys, 'preparation')
  const change = pinChange(input.change)
  const options = pin(input)
  return inWorkspace(options, 'git', async (pool, root) => {
    const request = await contribution(root, change)
    return (await combine(pool, root, request, options)).receipt
  })
}

export async function checkedParents(root: string, commit: string, parents: readonly string[]) {
  // Read the raw object to avoid hiding a parent at a shallow boundary.
  requireThat(
    (await git(root, ['cat-file', '-t', commit])).toString().trim() === 'commit',
    'WRONG_CANDIDATE',
    'The selected object must be a commit, never a bare tree.'
  )
  const header = (await git(root, ['cat-file', 'commit', commit])).toString().split('\n\n', 1)[0] ?? ''
  const actual = header
    .split('\n')
    .filter((line) => line.startsWith('parent '))
    .map((line) => line.slice(7))
  requireThat(
    identity(actual) === identity(parents),
    'WRONG_CANDIDATE',
    'The ordered Git parents differ from the expected submission.'
  )
  return revision(root, commit, 'tree')
}

export function admit(input: Admission): Promise<{ receipt: AdmissionReceipt; value: undefined }>
export function admit<T>(
  input: Admission,
  work: (r: GitRevision) => Promise<T>
): Promise<{ receipt: AdmissionReceipt; value: T }>
export async function admit<T>(input: Admission, work?: (r: GitRevision) => Promise<T>) {
  exact(input, [...keys, 'candidate'], 'admission')
  requireThat(typeof work === 'function' || work === undefined, 'ARGUMENT', 'Provide a candidate callback.')
  const options = pin(input)
  const { candidate } = input
  exact(candidate, ['direct', 'merge', 'squash'], 'candidate')
  requireThat(
    Object.keys(candidate).length === 1,
    'WRONG_CANDIDATE',
    'Supply exactly one direct, merge or squash commit.'
  )
  const direct = Object.hasOwn(candidate, 'direct')
  requireThat(
    direct !== Object.hasOwn(input, 'change'),
    'WRONG_CANDIDATE',
    'Only merge and squash candidates require an original change.'
  )
  const commit = commitId((candidate.direct ?? candidate.merge ?? candidate.squash) as string)
  const change = direct ? { base: options.parent, source: commit } : pinChange(input.change as Change)
  const parents = Object.freeze(candidate.merge ? [options.parent, change.source] : [options.parent])
  return inWorkspace(options, 'git', async (pool, root) => {
    const tree = await checkedParents(root, commit, parents)
    const request = await contribution(root, change)
    const { receipt, value } = await combine(pool, root, request, options, tree, work)
    const result: AdmissionReceipt = Object.freeze({
      ...receipt,
      commit,
      parents,
      verification: receipt.revision ? 'checked' : 'inherited',
      evidence: identity([receipt.evidence, commit, parents]),
    })
    return { receipt: result, value }
  })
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
  await withClient(db.url, (client) => verifyProbes(client, revision.probes))
}

async function compareQueries(prior: Revision, after: Revision, db: Scratch) {
  const key = (revision: Revision, file: string) => relative(revision.compilation?.analysis?.rootDir ?? '', file)
  const installed = new Map(queries(after).map((q) => [key(after, q.source), q]))
  for (const q of queries(prior)) {
    const file = key(prior, q.source)
    const match = installed.get(file)
    // Selecting a file as a standalone operation can change its execution guarantees
    // without changing the SQL. Recompile the earlier consumer under its own profile.
    if (
      !match ||
      match.sourceSha256 !== q.sourceSha256 ||
      Boolean(match.descriptor.operation) !== Boolean(q.descriptor.operation)
    ) {
      const retained = await retainContracts(prior.compilation)
      if (retained) await verifyContracts(retained, await db.dump())
      return
    }
    compatible(file, q.descriptor, match.descriptor)
  }
}

// Only immutable Git object IDs escape. The caller owns publication and
// must advance its ref conditionally against the returned parent.
async function combine<T>(
  pool: Workspace,
  root: string,
  request: Contribution,
  options: ReturnType<typeof pin>,
  expected?: string,
  work?: (r: GitRevision) => Promise<T>
): Promise<{ receipt: Candidate; value?: T }> {
  const life = flow('Admission', 'received', {
    received: { combine: 'merging', reject: 'held' },
    merging: { inherit: 'prepared', materialize: 'replaying', reject: 'held' },
    replaying: { verify: 'checking', reject: 'held' },
    checking: { checked: 'prepared', reject: 'held' },
    prepared: { accept: 'accepted', reject: 'held' },
    accepted: {},
    held: {},
  })
  const { base, source, project } = request
  guard(options.signal)
  const original = await snapshot(root, base)
  const submitted = await snapshot(root, source)
  const latest = await snapshot(root, options.parent)
  requireThat(
    original.commit === base && submitted.commit === source && latest.commit === options.parent,
    'INVALID_COMMIT',
    'Use the actual commit object ID.'
  )
  await ancestor(root, base, source)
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
    verifyLayout(files)
    const parent = latest.commit
    async function candidate(assigned: Candidate['assigned'], selected?: Revision) {
      const tree = await storeTree(latest.repository, replaceProject(whole, project, files))
      const revision = selected?.revision
      guard(options.signal)
      requireThat(
        !expected || expected === tree,
        'WRONG_CANDIDATE',
        'The submitted tree differs from the independently prepared result.'
      )
      const evidence = identity([request, parent, tree, revision, assigned, options.retainedPrograms])
      life.go(selected ? 'checked' : 'inherit')
      return Object.freeze({
        request,
        parent,
        tree,
        revision,
        assigned: Object.freeze(assigned.map((item) => Object.freeze(item))),
        evidence,
      })
    }
    // The host can reuse the parent's database result for documentation.
    // Unknown files take the checked path.
    if (
      !work &&
      !files.has('postgres-typed-sql.config.mjs') &&
      (!options.generatedFiles || [...files.keys()].some(generated)) &&
      !options.programs?.length &&
      !options.retainedPrograms?.length &&
      edits.every((path) => /^(README\.md|docs\/.+\.md)$/u.test(path))
    ) {
      const receipt = await candidate([])
      life.go('accept')
      return { receipt }
    }
    // A first upgrading contribution can remove the prior layout. Retained
    // deployment assertions are read from the pinned release, never Git.
    const currentDir = await copy(new Map([...latest.files].filter(([path]) => !retiredInput(path))))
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
    if (mine.length && landed.length) {
      const own = await writtenTables(mine)
      const concurrent = await writtenTables(landed)
      const overlap = [...own].find(
        (name) => concurrent.has(name) || concurrent.has('*') || (name === '*' && concurrent.size > 0)
      )
      requireThat(
        !overlap,
        'OVERLAPPING_DATA',
        'Concurrent writes to ' +
          overlap +
          '. Review the landed transformations and revise the proposal against ' +
          parent +
          '.',
        {
          table: overlap,
          parent,
          base,
          proposed: mine.map(({ file, sha256 }) => ({ file, sha256 })),
          landed: landed.map(({ file, sha256 }) => ({ file, sha256 })),
        }
      )
    }
    life.go('materialize')
    const result = await pool.use(
      async (get) => {
        guard(options.signal)
        const start = await get(before)
        const head = sameInputs(before, current) ? start : await get(current)
        const after = sameInputs(current, integrated) ? head : await get(integrated)
        life.go('verify')
        let intended: Revision | undefined
        if (!sameInputs(before, current)) {
          const draft = sameInputs(before, proposed) ? start : await get(proposed)
          const facts = (db: Scratch) => withClient(db.url, (c) => catalog(c))
          if (!sameInputs(before, proposed))
            compareEffects(await facts(start.db), await facts(draft.db), await facts(head.db), await facts(after.db))
          intended = await evaluate(sourceDir, draft.db, proposed, 'refresh', options)
          await retain(after.db, intended)
        }
        const generatedFiles =
          options.generatedFiles || [...latest.files.keys(), ...submitted.files.keys()].some(generated)
        const selected = await evaluate(dir, after.db, integrated, 'refresh', {
          generatedFiles,
          programs: options.programs,
        })
        if (intended) await compareQueries(intended, selected, after.db)
        if (!sameInputs(current, integrated)) {
          const retained = await evaluate(currentDir, head.db, current, 'refresh', {
            ...options,
            programs: options.retainedPrograms,
          })
          await retain(after.db, retained)
          await compareQueries(retained, selected, after.db)
        }
        await generatedOutputs(root, dir, files)
        const receipt = await candidate(assigned, selected)
        return { template: after, value: { receipt, selected } }
      },
      async ({ receipt, selected }, copy) => {
        const value = await consume(
          dir,
          selected,
          copy,
          options.signal,
          work
            ? async (revision) => {
                const reads = scope('Source')
                return reads.finish(() =>
                  work(
                    Object.freeze({
                      ...revision,
                      read: (path: string) =>
                        reads.run(async () => {
                          const blob = files.get(nonempty(path, 'project-relative Git path'))
                          requireThat(blob, 'MISSING_FILE', 'Missing project file in the verified Git tree: ' + path)
                          return utf8(await readBlob(root, blob), path)
                        }),
                    })
                  )
                )
              }
            : undefined
        )
        return { receipt, value }
      }
    )
    life.go('accept')
    return result
  } catch (error) {
    life.go('reject')
    throw error
  } finally {
    await Promise.all(copies.map((c) => c.close()))
  }
}
