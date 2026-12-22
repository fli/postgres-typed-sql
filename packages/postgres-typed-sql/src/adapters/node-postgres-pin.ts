import { isTransactionIsolation, type OperationPlan } from '../database-execution.js'
import { interruption, type DatabaseScope } from '../database-scope.js'
import { confirmedTags, localTimeouts, maxMs, needsSetup, setupConfirmed } from './node-postgres-timeouts.js'

const settings = ['transaction_timeout', 'statement_timeout', 'lock_timeout', 'transaction_isolation']
const show = settings.map((name) => `SHOW ${name}`).join('; ')
const units = { ms: 1, s: 1000, min: 60_000, h: 3_600_000, d: 86_400_000 } as const

function milliseconds(value: string) {
  if (value === '0') return 0
  const match = /^([1-9][0-9]*)(ms|s|min|h|d)$/u.exec(value)
  if (match) {
    const ms = Number(match[1]) * units[match[2] as keyof typeof units]
    if (ms <= maxMs) return ms
  }
  throw new Error('Invalid PostgreSQL timeout setting.')
}

function readPin(replies: unknown, expected: OperationPlan['isolation']) {
  if (!Array.isArray(replies) || !confirmedTags(replies, ['BEGIN', 'SHOW', 'SHOW', 'SHOW', 'SHOW']))
    throw new Error('PostgreSQL did not confirm the pinned transaction.')
  const setting = (index: number): string => {
    const { fields, rows } = replies[index + 1]
    if (
      !Array.isArray(fields) ||
      fields.length !== 1 ||
      fields[0]?.format !== 'text' ||
      fields[0]?.name !== settings[index] ||
      !Array.isArray(rows) ||
      rows.length !== 1 ||
      !Array.isArray(rows[0]) ||
      rows[0].length !== 1 ||
      typeof rows[0][0] !== 'string'
    )
      throw new Error('Missing or invalid PostgreSQL transaction setting.')
    return rows[0][0]
  }
  const isolation = setting(3)
  if (
    (!isTransactionIsolation(isolation) && isolation !== 'read uncommitted') ||
    (expected !== 'default' && isolation !== expected)
  )
    throw new Error('PostgreSQL did not confirm the expected isolation.')
  const profile = {
    transaction: milliseconds(setting(0)),
    statement: milliseconds(setting(1)),
    lock: milliseconds(setting(2)),
  }
  return { profile, isolation }
}

function remaining(scope: DatabaseScope) {
  const stopped = interruption(scope)
  if (stopped !== undefined) throw stopped
  return Math.min(maxMs, Math.floor(scope.deadlineAt - performance.now()))
}

// The first reply proves backend assignment. No application SQL has been sent.
// SHOW does not take the operation's snapshot, even under stronger isolation.
export async function pinTransaction(
  scope: DatabaseScope,
  begin: string,
  isolation: OperationPlan['isolation'],
  control: (sql: string) => Promise<unknown>
): Promise<{ readonly budget?: number }> {
  const sent = performance.now()
  const replies = await control(`${begin}; ${show}`)
  const budget = remaining(scope)
  const pin = readPin(replies, isolation)
  if (!needsSetup(scope, pin.profile)) return {}
  if (pin.isolation === 'read committed') return { budget }

  // A SELECT or DO here could establish the snapshot too early. Deliver all
  // SETs in one simple-query message, including the reset and rearm. Charge
  // even time waiting for a backend against a positive inherited limit.
  const deadlineAt = pin.profile.transaction
    ? Math.min(scope.deadlineAt, sent + pin.profile.transaction)
    : scope.deadlineAt
  const bounded = { deadlineAt, signal: scope.signal }
  const limits = localTimeouts(bounded, pin.profile)
  if (!setupConfirmed(await control(limits.sql), false))
    throw new Error('PostgreSQL did not confirm the transaction limits.')
  if (remaining(bounded) < limits.transaction)
    throw new DOMException('Insufficient time after PostgreSQL transaction setup.', 'TimeoutError')
  return {}
}

// Bind a value separately to keep the anonymous block and its statement identity
// fixed. An ERROR suppresses every later portal until Sync. Never leave the
// transaction timer disabled while waiting for another frontend message.
export const bindBudget = "SELECT pg_catalog.set_config('postgres_typed_sql.budget_ms', $1::text, true)"
export const applyBudget = `DO $pts$
DECLARE
  budget_ms integer := pg_catalog.current_setting('postgres_typed_sql.budget_ms')::integer;
  old_tx integer := (extract(epoch from pg_catalog.current_setting('transaction_timeout')::interval) * 1000)::integer;
  old_st integer := (extract(epoch from pg_catalog.current_setting('statement_timeout')::interval) * 1000)::integer;
  old_lk integer := (extract(epoch from pg_catalog.current_setting('lock_timeout')::interval) * 1000)::integer;
  age_ms bigint;
  target bigint;
  tx integer;
  st integer;
  lk integer;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' OR pg_catalog.pg_is_in_recovery() THEN
    RAISE EXCEPTION USING ERRCODE = 'PZ002', MESSAGE = 'Unsupported PostgreSQL transaction profile';
  END IF;
  age_ms := pg_catalog.ceil(extract(epoch from pg_catalog.clock_timestamp() - pg_catalog.transaction_timestamp()) * 1000)::bigint;
  IF age_ms < 0 OR budget_ms IS NULL OR budget_ms <= age_ms THEN
    RAISE EXCEPTION USING ERRCODE = 'PZ001', MESSAGE = 'Insufficient time for PostgreSQL execution';
  END IF;
  target := (budget_ms - age_ms) * 9 / 10;
  tx := least(target, nullif(old_tx, 0) - age_ms)::integer;
  IF tx < 2 THEN
    RAISE EXCEPTION USING ERRCODE = 'PZ001', MESSAGE = 'Insufficient PostgreSQL transaction time';
  END IF;
  st := least(nullif(old_st, 0), tx::bigint * 8 / 10)::integer;
  lk := least(nullif(old_lk, 0), greatest(1, st::bigint * 8 / 10))::integer;
  IF old_tx = 0 OR old_tx - age_ms > target THEN
    IF old_tx <> 0 THEN PERFORM pg_catalog.set_config('transaction_timeout', '0', true); END IF;
    PERFORM pg_catalog.set_config('transaction_timeout', tx::text, true);
  END IF;
  PERFORM pg_catalog.set_config('statement_timeout', st::text, true);
  PERFORM pg_catalog.set_config('lock_timeout', lk::text, true);
END
$pts$ LANGUAGE plpgsql`
