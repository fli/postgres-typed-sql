import { lstat, mkdir, mkdtemp, readdir, realpath, rmdir } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { stamp } from './catalog.js'
import { provision, startCluster, withClient, type Cluster, type Scratch } from './database.js'
import { flow } from './flow.js'
import type { History } from './history.js'
import { guard } from './input.js'
import { hash, MigrationError, requireThat } from './io.js'
import { prefix } from './ledger.js'
import type { Revision } from './project.js'
import { replay } from './runner.js'

declare const resource: unique symbol
export interface Resources {
  readonly [resource]: true
}

/** Close admission synchronously before draining. Observe even floating rejections.
 * The owner may recover individual requests. A failed borrower invalidates its revision. */
export function scope(owner: string) {
  const life = flow(owner, 'open', {
    open: { admit: 'open', close: 'draining' },
    draining: { settled: 'closed' },
    closed: {},
  })
  const pending = new Set<Promise<unknown>>()
  const failed: unknown[] = []
  function run<T>(work: () => Promise<T>) {
    if (life.state !== 'open')
      return Promise.reject<T>(new MigrationError('CLOSED', owner + ' is no longer accepting work.'))
    life.go('admit')
    const result = Promise.resolve().then(work)
    pending.add(result)
    void result.then(
      () => pending.delete(result),
      (error) => {
        pending.delete(result)
        if (!failed.length) failed.push(error)
      }
    )
    return result
  }
  async function drain() {
    life.go('close')
    await Promise.allSettled(pending)
    life.go('settled')
    return failed
  }
  async function finish<T>(work: () => Promise<T>) {
    let value: T
    try {
      value = await work()
    } finally {
      await drain()
    }
    if (failed.length) throw failed[0]
    return value
  }
  return { run, drain, finish }
}

function serialize() {
  let tail = Promise.resolve()
  return function enqueue<T>(work: () => Promise<T>) {
    const result = tail.then(work)
    tail = result.then(
      () => {},
      () => {}
    )
    return result
  }
}

// Queue local writers. Reject a conflicting process before it can replace
// the destination. Read-only checks need no writable checkout.
const writers = new Map<string, { enqueue: ReturnType<typeof serialize>; pending: number }>()
export async function publish<T>(path: string, work: () => Promise<T>) {
  const parent = dirname(resolve(path))
  await mkdir(parent, { recursive: true })
  const canonical = join(await realpath(parent), basename(resolve(path)))
  const lock = hash(canonical)
  let queue = writers.get(lock)
  if (!queue) {
    queue = { enqueue: serialize(), pending: 0 }
    writers.set(lock, queue)
  }
  queue.pending++
  try {
    return await queue.enqueue(async () => {
      // Each contender announces itself before checking for peers. A later
      // entrant will see the earlier one's claim until publication ends.
      // Never unlink a shared lock based on a stale observation. Unique
      // names keep dead-owner cleanup from removing a successor's claim.
      const uid = process.getuid?.()
      const directory = '/tmp/pts-publish-' + uid
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const stat = await lstat(directory)
      requireThat(
        stat.isDirectory() && stat.uid === uid && (stat.mode & 0o077) === 0,
        'WRITER_BUSY',
        'Expected a private publication directory.'
      )
      const claim = await mkdtemp(join(directory, lock + '-' + process.pid + '-'))
      try {
        for (const peer of await readdir(directory)) {
          if (!peer.startsWith(lock + '-') || peer === basename(claim)) continue
          const pid = Number(peer.split('-')[1])
          requireThat(Number.isSafeInteger(pid) && pid > 0, 'WRITER_BUSY', 'Unrecognized publication claim.')
          try {
            process.kill(pid, 0)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
              await rmdir(join(directory, peer)).catch((error) => {
                if (error.code !== 'ENOENT') throw error
              })
              continue
            }
          }
          throw new MigrationError(
            'WRITER_BUSY',
            'Another process is publishing to this destination. Retry when it finishes.'
          )
        }
        return await work()
      } finally {
        await rmdir(claim)
      }
    })
  } finally {
    if (--queue.pending === 0) writers.delete(lock)
  }
}

export interface Template {
  readonly db: Scratch
  readonly history: History
  readonly catalog: string
  users: number
  verified?: { key: string; result: Revision }
}

export type Workspace = ReturnType<typeof workspace>
function workspace() {
  const queue = serialize()
  const templates: Template[] = []
  let cluster: Cluster | undefined
  async function evict() {
    // Keep the two most recently used prefixes plus every active revision.
    for (const saved of templates.slice(2))
      if (!saved.users) {
        templates.splice(templates.indexOf(saved), 1)
        await saved.db.dispose()
      }
  }
  async function get(history: History) {
    const life = flow('Template', 'requested', {
      requested: { validate: 'checking', build: 'building' },
      checking: { valid: 'ready', extend: 'building', reject: 'held' },
      building: { verified: 'ready', reject: 'held' },
      ready: {},
      held: {},
    })
    const best = templates
      .filter(
        (t) =>
          t.history.environment === history.environment &&
          t.history.prerequisites === history.prerequisites &&
          t.history.steps.every((s) => s.key === history.steps[s.position - 1]?.key)
      )
      .sort((a, b) => b.history.steps.length - a.history.steps.length)[0]
    if (best) {
      templates.splice(templates.indexOf(best), 1)
      templates.unshift(best)
      life.go('validate')
      try {
        await withClient(best.db.url, async (client) => {
          const ledger = await prefix(client, best.history)
          requireThat(
            ledger.count === best.history.steps.length && !ledger.attempt && (await stamp(client)) === best.catalog,
            'STALE',
            'The private database no longer matches its verified history.'
          )
        })
        if (best.history.digest === history.digest) {
          life.go('valid')
          return best
        }
      } catch (error) {
        life.go('reject')
        templates.shift()
        if (!best.users) await best.db.dispose()
        throw error
      }
    }
    life.go(best ? 'extend' : 'build')
    let db: Scratch | undefined
    try {
      cluster ??= await startCluster()
      db = await cluster.database(best?.db)
      if (!best) await provision(db, history)
      await replay(db, history)
      const item = { db, history, users: 0, catalog: await withClient(db.url, (c) => stamp(c)) }
      templates.unshift(item)
      life.go('verified')
      return item
    } catch (error) {
      life.go('reject')
      await db?.dispose()
      throw error
    }
  }
  // No client may read a database while PostgreSQL is copying it. Only
  // preparation and cloning use this queue. Application work is independent.
  async function use<T, U>(
    prepare: (get: (history: History) => Promise<Template>) => Promise<{ template: Template; value: T }>,
    consume: (value: T, copy: () => Promise<Scratch>) => Promise<U>
  ) {
    const { template, value } = await queue(async () => {
      try {
        const selected = await prepare(get)
        selected.template.users++
        return selected
      } finally {
        await evict()
      }
    })
    try {
      return await consume(value, () => queue(() => template.db.clone()))
    } finally {
      await queue(async () => {
        template.users--
        if (!template.users && !templates.includes(template)) await template.db.dispose()
        await evict()
      })
    }
  }
  return {
    use,
    close: async () => {
      await cluster?.close()
    },
  }
}

function resources() {
  const projects = new Map<string, ReturnType<typeof workspace>>()
  const life = scope('Resources')
  function use<T>(
    path: string,
    kind: 'git' | 'local',
    work: (pool: ReturnType<typeof workspace>, root: string) => Promise<T>
  ) {
    return life.run(async () => {
      const root = await realpath(path)
      const key = JSON.stringify([kind, root, process.env.PTS_PG_BIN, process.env.PG_CONFIG])
      let project = projects.get(key)
      if (!project) {
        project = workspace()
        projects.set(key, project)
      }
      return work(project, root)
    })
  }
  async function close() {
    await life.drain()
    const settled = await Promise.allSettled([...projects.values()].map((p) => p.close()))
    for (const item of settled) if (item.status === 'rejected') throw item.reason
  }
  return { use, close }
}
const live = new WeakMap<Resources, ReturnType<typeof resources>>()

export async function withResources<T>(work: (resources: Resources) => Promise<T>): Promise<T> {
  requireThat(typeof work === 'function', 'ARGUMENT', 'Provide a resource scope callback.')
  const owner = resources()
  const handle = Object.freeze({}) as Resources
  live.set(handle, owner)
  try {
    return await work(handle)
  } finally {
    live.delete(handle)
    await owner.close()
  }
}

export interface Context {
  readonly root: string
  readonly resources?: Resources
  readonly signal?: AbortSignal
  readonly url?: never
  readonly target?: never
}

export function inWorkspace<T>(
  { root, resources, signal }: Context,
  kind: 'git' | 'local',
  work: (pool: ReturnType<typeof workspace>, root: string) => Promise<T>
): Promise<T> {
  guard(signal)
  if (resources === undefined)
    return withResources((handle) => inWorkspace({ root, resources: handle, signal }, kind, work))
  const owner = live.get(resources)
  requireThat(owner, 'CLOSED', 'Use the resources supplied by the active withResources callback.')
  return owner.use(root, kind, work)
}
