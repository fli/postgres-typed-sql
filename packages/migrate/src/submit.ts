import { prepare, type AdmissionOptions, type Candidate, type Contribution } from './admission.js'
import { flow } from './flow.js'
import { ancestor, git, location, revision, storeBlob } from './git.js'
import { hash, identity, MigrationError, requireThat } from './io.js'

export interface Landing {
  readonly id: string
  readonly input: string
  readonly parent: string
  readonly tree: string
  readonly commit: string
  readonly evidence: string
}

export interface LocalHost extends Omit<AdmissionOptions, 'head'> {
  /** The host owns the target ref and any required app checks and commit. */
  readonly ref: string
  readonly admit: (candidate: Candidate) => Promise<string>
}

function receiptRef(ref: string, id: string) {
  return 'refs/pts-migrate/accepted/' + hash(ref + '\0' + id)
}

export async function lookup(root: string, ref: string, request: Contribution): Promise<Landing | undefined> {
  const { project } = await location(root)
  requireThat(
    project === request.project && request.digest === identity([project, request.base, request.source]),
    'REQUEST_CHANGED',
    'Project, source or original base changed.'
  )
  const receipt = receiptRef(ref, request.id)
  const found = await git(root, ['for-each-ref', '--format=%(objectname)', receipt])
  if (!found.length) return
  const value: Landing = JSON.parse((await git(root, ['cat-file', 'blob', found.toString().trim()])).toString())
  requireThat(
    value.id === request.id && value.input === request.digest,
    'REQUEST_CONFLICT',
    'This submission ID already belongs to different input.'
  )
  await ancestor(root, value.commit, await revision(root, ref))
  requireThat(
    value.tree === (await revision(root, value.commit, 'tree')),
    'ACCEPTANCE_CHANGED',
    'The recorded landing tree differs from the accepted commit.'
  )
  return value
}

async function checkBranch(root: string, ref: string) {
  requireThat(ref.startsWith('refs/heads/'), 'INVALID_REF', 'Use a full local branch ref.')
  await git(root, ['check-ref-format', ref])
  const worktrees = (await git(root, ['worktree', 'list', '--porcelain', '-z'])).toString().split('\0')
  requireThat(
    !worktrees.includes('branch ' + ref),
    'CHECKED_OUT',
    'The submission branch is checked out. Use the protected host for publication.'
  )
}

/** Adapter for a local integration ref. The package creates no commits.
 * A hosted service must provide the equivalent atomic update at its own
 * authority. A local ref followed by an unconditional push is insufficient. */
export async function submitLocal(root: string, request: Contribution, host: LocalHost): Promise<Landing> {
  const state = flow('Submission', 'reconciling', {
    reconciling: {
      duplicate: 'accepted',
      confirmed: 'accepted',
      prepare: 'preparing',
      exhausted: 'held',
      reject: 'held',
    },
    preparing: { candidate: 'admitting', reject: 'held' },
    admitting: { authorized: 'publishing', reject: 'held' },
    publishing: { acknowledged: 'reconciling', unknown: 'reconciling' },
    accepted: {},
    held: {},
  })
  try {
    const ref = host.ref
    const input = Object.freeze({ ...request })
    await checkBranch(root, ref)
    let unknown: unknown
    for (let attempt = 0; attempt <= 3; attempt++) {
      // Observe the parent before looking up the receipt. If another retry
      // lands in this gap, we will see it or lose the parent comparison.
      const head = await revision(root, ref)
      const landed = await lookup(root, ref, input)
      if (landed) {
        state.go(attempt ? 'confirmed' : 'duplicate')
        return landed
      }
      if (attempt === 3) break
      state.go('prepare')
      const candidate = Object.freeze(await prepare(root, input, { ...host, head }))
      state.go('candidate')
      requireThat(
        candidate.tree !== (await revision(root, head, 'tree')),
        'EMPTY_SUBMISSION',
        'No change remains to land on this parent.'
      )
      const commit = await revision(root, await host.admit(candidate))
      const parents = (await git(root, ['show', '--no-patch', '--format=%P', commit])).toString().trim()
      requireThat(
        parents === head && (await revision(root, commit, 'tree')) === candidate.tree,
        'WRONG_CANDIDATE',
        'The host must supply the admitted tree with exactly its checked parent.'
      )
      const receipt: Landing = {
        id: input.id,
        input: input.digest,
        parent: head,
        tree: candidate.tree,
        commit,
        evidence: candidate.evidence,
      }
      const object = await storeBlob(root, JSON.stringify(receipt))
      await checkBranch(root, ref)
      state.go('authorized')
      try {
        await git(
          root,
          ['update-ref', '--stdin'],
          [
            'start',
            `update ${ref} ${commit} ${head}`,
            `create ${receiptRef(ref, input.id)} ${object.oid}`,
            'prepare',
            'commit',
            '',
          ].join('\n')
        )
        state.go('acknowledged')
      } catch (error) {
        state.go('unknown')
        unknown = error
        if ((await revision(root, ref)) === head && !(await lookup(root, ref, input))) break
      }
    }
    state.go('exhausted')
    throw new MigrationError(
      'LANDING_HELD',
      'The branch moved repeatedly or publication failed. Retry with the original request.',
      unknown
    )
  } catch (error) {
    if (state.state !== 'held') state.go('reject')
    throw error
  }
}
