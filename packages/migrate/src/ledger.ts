import { setTimeout as delay } from 'node:timers/promises'
import type { Client } from 'pg'
import type { History, Step } from './history.js'
import { identity, requireThat } from './io.js'
import { serverVersion, withClient } from './database.js'

export interface Target {
  readonly key: string
  readonly database: string
  readonly role: string
  readonly version: number
}

export async function currentTarget(client: Client): Promise<Target> {
  const {
    rows: [row],
  } = await client.query(`
    SELECT current_database() AS database, current_user AS role,d.oid::text AS id,
           (pg_catalog.pg_control_system()).system_identifier::text AS system
    FROM pg_catalog.pg_database d WHERE d.datname=current_database()`)
  const { database, role, system, id } = row
  return { key: identity([system, id, database, role]), database, role, version: await serverVersion(client) }
}

export function inspectTarget(url: string) {
  return withClient(url, currentTarget)
}

// One history per database. The lock deliberately does not include a release,
// a path, a connection URL or the ordinal to be applied.
export async function lock(client: Client) {
  // Waiting inside pg_advisory_lock can hold a snapshot needed by the
  // current owner's CREATE INDEX CONCURRENTLY. Wait outside PostgreSQL.
  const deadline = Date.now() + 30000
  for (let ms = 20; ; ms = Math.min(ms * 2, 500)) {
    const result = await client.query('SELECT pg_catalog.pg_try_advisory_lock(1685353319,1) AS acquired')
    if (result.rows[0].acquired) return
    requireThat(Date.now() < deadline, 'TARGET_BUSY', 'Another migration is running. Retry with the same release.')
    await delay(ms)
  }
}

export async function transaction<T>(client: Client, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN')
  try {
    const result = await work()
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  }
}

export async function initialize(client: Client) {
  await transaction(client, () => createLedger(client))
}

export async function createLedger(client: Client) {
  await client.query(`
    CREATE SCHEMA _pts_migrate;
    CREATE TABLE _pts_migrate.applied (
      position integer PRIMARY KEY CHECK(position>0),
      filename text UNIQUE NOT NULL,
      sha256 text NOT NULL,
      execution text NOT NULL,
      step_key text NOT NULL,
      release text NOT NULL,
      completed_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE TABLE _pts_migrate.attempt (
      singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
      position integer NOT NULL,
      step_key text NOT NULL,
      definition text NOT NULL,
      release text NOT NULL,
      processed bigint NOT NULL DEFAULT 0,
      batch integer NOT NULL DEFAULT 0,
      started_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE PROCEDURE _pts_migrate.backfill_default(ns text, rel text, col text)
    LANGUAGE plpgsql SET search_path=pg_catalog AS $proc$
    DECLARE
      changed integer;
      qualified text := format('%I.%I',ns,rel);
    BEGIN
      EXECUTE format('LOCK TABLE ONLY %s IN ROW EXCLUSIVE MODE',qualified);
      IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_class t
        JOIN pg_catalog.pg_attribute a ON a.attrelid=t.oid
        JOIN pg_catalog.pg_constraint c ON c.conrelid=t.oid
        WHERE t.oid=qualified::regclass AND t.relkind='r' AND NOT t.relrowsecurity
          AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits WHERE inhparent=t.oid OR inhrelid=t.oid)
          AND a.attname=col AND a.atthasdef AND NOT a.attisdropped AND a.attgenerated=''
          AND c.contype='c' AND c.conenforced AND pg_get_expr(c.conbin,c.conrelid)=format('(%I IS NOT NULL)',col)
      ) THEN
        RAISE EXCEPTION 'Backfill requires a default and an enforced CHECK (column IS NOT NULL) on an ordinary table without inheritance or RLS';
      END IF;
      EXECUTE format('WITH selected AS (SELECT ctid FROM %s WHERE %I IS NULL LIMIT 1000 FOR UPDATE)
          UPDATE %s t SET %I=DEFAULT FROM selected WHERE t.ctid=selected.ctid',qualified,col,qualified,col);
      GET DIAGNOSTICS changed=ROW_COUNT;
      UPDATE _pts_migrate.attempt SET processed=processed+changed,batch=changed WHERE definition='backfill-default';
      IF NOT FOUND THEN RAISE EXCEPTION 'Backfill requires a migration attempt'; END IF;
    END
    $proc$;`)
}

export interface Attempt {
  position: number
  step_key: string
  release: string
  definition: string
  processed: string
  batch: number
}

export async function prefix(client: Client, history: History) {
  const {
    rows: [row],
  } = await client.query("SELECT to_regnamespace('_pts_migrate') IS NOT NULL AS initialized")
  if (!row.initialized) return { initialized: false, count: 0, attempt: undefined, lastRelease: undefined }
  const { rows } = await client.query(
    'SELECT position,filename,sha256,execution,step_key,release FROM _pts_migrate.applied ORDER BY position'
  )
  for (const [i, applied] of rows.entries()) {
    const step = history.steps[i]
    requireThat(
      step &&
        applied.position === step.position &&
        applied.filename === step.file &&
        applied.sha256 === step.sha256 &&
        (applied.execution === step.execution.kind ||
          (i === 0 && step.execution.kind === 'transaction' && applied.execution === 'enrollment')) &&
        applied.step_key === step.key,
      'DIVERGENT_HISTORY',
      `The target ledger differs at position ${i + 1}. Refusing to skip, reorder or overwrite a step.`
    )
  }
  const enrollment =
    rows[0]?.execution === 'enrollment'
      ? (
          await client.query<{ source: string; observed: string; release: string }>(
            `SELECT e.source,e.observed,a.release FROM _pts_migrate.enrollment e JOIN _pts_migrate.applied a USING(position) WHERE position=1`
          )
        ).rows[0]
      : undefined
  requireThat(
    rows[0]?.execution !== 'enrollment' ||
      (enrollment && /^[0-9a-f]{64}$/.test(enrollment.source) && /^[0-9a-f]{64}$/.test(enrollment.observed)),
    'DIVERGENT_HISTORY',
    'The enrollment evidence is missing or invalid.'
  )
  const attempts = await client.query<Attempt>(
    'SELECT position,step_key,definition,release,processed,batch FROM _pts_migrate.attempt'
  )
  const attempt = attempts.rows[0]
  if (attempt) {
    const next = history.steps[rows.length]
    requireThat(
      attempts.rowCount === 1 &&
        next &&
        attempt.position === next.position &&
        (next.execution.kind === 'concurrent-index' ||
          (next.execution.kind === 'backfill-default' && attempt.definition === 'backfill-default')) &&
        attempt.step_key === next.key,
      'ATTEMPT_CONFLICT',
      'An unresolved operation belongs to a different migration.'
    )
  }
  return {
    initialized: true,
    enrollment,
    count: rows.length,
    attempt,
    lastRelease: rows.at(-1)?.release as string | undefined,
  }
}

export async function record(client: Client, step: Step, release: string) {
  await client.query(
    `INSERT INTO _pts_migrate.applied(position,filename,sha256,execution,step_key,release)
    VALUES($1,$2,$3,$4,$5,$6)`,
    [step.position, step.file, step.sha256, step.execution.kind, step.key, release]
  )
}
