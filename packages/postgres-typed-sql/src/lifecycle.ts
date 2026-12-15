import { channel } from 'node:diagnostics_channel'

const transitions = channel('postgres-typed-sql.lifecycle')

type Graph = Record<string, Record<string, string>>
type Events<G extends Graph> = { [K in keyof G]: keyof G[K] }[keyof G] & string

// The same lookup that admits an operation chooses its next state. Subscribers
// receive only the edge that ran, never SQL, paths, worker data or credentials.
export function lifecycle<const G extends Graph>(
  owner: string,
  graph: G & { [K in keyof G]: Record<keyof G[K], keyof G> },
  initial: keyof G & string
) {
  let state = initial
  return {
    get state() {
      return state
    },
    allows(event: Events<G>) {
      return Object.hasOwn(graph[state] ?? {}, event)
    },
    step(event: Events<G>) {
      const from = state
      const to = graph[from]?.[event]
      if (!to || !Object.hasOwn(graph, to)) throw new Error(`Invalid ${owner} transition ${from}.${event}`)
      state = to
      if (transitions.hasSubscribers)
        transitions.publish({
          version: 1,
          owner,
          from,
          event,
          to,
          id: `${owner}.${from}.${event}.${to}`,
        })
    },
  }
}

const jobs = {
  idle: { enqueue: 'queued', close: 'releasing' },
  queued: { enqueue: 'queued', start: 'running', close: 'draining' },
  running: { enqueue: 'running', next: 'queued', done: 'idle', failed: 'idle', close: 'draining' },
  draining: { start: 'draining', next: 'draining', done: 'releasing', failed: 'releasing', refuse: 'draining' },
  releasing: { released: 'closed', error: 'failed', refuse: 'releasing' },
  closed: { refuse: 'closed' },
  failed: { refuse: 'failed' },
} as const

/** Stop admission synchronously, settle accepted work in order, release exactly once. */
export function serialSession(owner: string, closedMessage: string) {
  const life = lifecycle(owner, jobs, 'idle')
  let tail = Promise.resolve()
  let pending = 0
  let closing: Promise<void> | undefined

  function enqueue<T>(run: () => Promise<T>, onFailure?: () => void): Promise<T> {
    if (!life.allows('enqueue')) {
      life.step('refuse')
      return Promise.reject(new Error(closedMessage))
    }
    pending++
    life.step('enqueue')
    const result = tail.then(async () => {
      life.step('start')
      try {
        const value = await run()
        life.step(--pending ? 'next' : 'done')
        return value
      } catch (error) {
        life.step(--pending ? 'next' : 'failed')
        onFailure?.()
        throw error
      }
    })
    tail = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  function close(release: () => Promise<void>) {
    if (closing) return closing
    life.step('close')
    closing = tail.then(async () => {
      try {
        await release()
        life.step('released')
      } catch (error) {
        life.step('error')
        throw error
      }
    })
    return closing
  }

  return {
    enqueue,
    close,
    get stopping() {
      return !life.allows('enqueue')
    },
  }
}
