import type { DatabaseScope } from '../runtime.js'

export const profileQuery = `SELECT name, setting FROM pg_catalog.pg_settings
WHERE name IN ('transaction_timeout', 'statement_timeout', 'lock_timeout') AND unit = 'ms'`

const maxMs = 2_147_483_647
export interface Timeouts {
  readonly transaction: number
  readonly statement: number
  readonly lock: number
}

export function readTimeouts(rows: readonly (readonly (string | null)[])[]): Timeouts {
  function limit(name: string) {
    const value = rows.find(([key]) => key === name)?.[1]
    if (!value || !/^\d+$/u.test(value) || Number(value) > maxMs)
      throw new Error('Scoped execution requires PostgreSQL 17+ with accessible millisecond timeout settings.')
    return Number(value)
  }
  return {
    transaction: limit('transaction_timeout'),
    statement: limit('statement_timeout'),
    lock: limit('lock_timeout'),
  }
}

// Leave room for transport and cleanup. No host timer can recall a COMMIT.
function available(scope: DatabaseScope) {
  return Math.min(maxMs, Math.floor((scope.deadlineAt - performance.now()) * 0.9))
}

export function needsSetup(scope: DatabaseScope, profile: Timeouts) {
  return !profile.transaction || profile.transaction > available(scope)
}

export function localTimeouts(scope: DatabaseScope, profile: Timeouts) {
  const transaction = Math.min(profile.transaction || maxMs, available(scope))
  // A lock or statement ERROR can be rolled back. A transaction timeout kills the session.
  const statement = Math.min(profile.statement || maxMs, Math.floor(transaction * 0.8))
  const lock = Math.min(profile.lock || maxMs, Math.max(1, Math.floor(statement * 0.8)))
  if (statement < 1) throw new DOMException('Insufficient PostgreSQL execution time.', 'TimeoutError')
  // A positive-to-positive change does not rearm PostgreSQL's running transaction timer.
  // Only validated integer millisecond counts are interpolated into this simple query.
  return `; SET LOCAL transaction_timeout = 0; SET LOCAL transaction_timeout = ${transaction}; SET LOCAL statement_timeout = ${statement}; SET LOCAL lock_timeout = ${lock}`
}

export function setupConfirmed(replies: unknown): boolean {
  const tags = ['BEGIN', 'SET', 'SET', 'SET', 'SET']
  return (
    Array.isArray(replies) &&
    replies.length === tags.length &&
    replies.every(
      (reply: unknown, i) =>
        typeof reply === 'object' && reply !== null && 'command' in reply && reply.command === tags[i]
    )
  )
}
