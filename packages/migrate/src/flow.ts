import { channel } from 'node:diagnostics_channel'
import { requireThat } from './io.js'

const events = channel('postgres-typed-sql.lifecycle')

type States = Record<string, Record<string, string>>
type Event<G extends States> = { [State in keyof G]: keyof G[State] }[keyof G] & string

/** There is no independent diagram. A successful lookup chooses the actual
 * next state, then reports precisely that edge to trace subscribers. */
export function flow<const G extends States>(
  owner: string,
  initial: keyof G & string,
  transitions: G & { [K in keyof G]: Record<keyof G[K], keyof G> }
) {
  let state = initial
  function go(event: Event<G>) {
    const from = state
    const to = transitions[from]?.[event]
    requireThat(to && Object.hasOwn(transitions, to), 'INVALID_TRANSITION', `${owner} cannot ${event} from ${from}`)
    state = to
    if (events.hasSubscribers)
      events.publish({ version: 1, owner, from, event, to, id: [owner, from, event, to].join('.') })
  }
  return {
    get state() {
      return state
    },
    go,
  }
}
