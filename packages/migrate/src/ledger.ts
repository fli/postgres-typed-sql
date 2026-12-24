import { setTimeout as delay } from 'node:timers/promises'
import type { Client } from 'pg'
import type { History, Step } from './history.js'
import { identity, MigrationError, requireThat } from './io.js'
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

export function inspectTarget(connection: string | Client) {
  return typeof connection === 'string' ? withClient(connection, currentTarget) : currentTarget(connection)
}

export interface Installation {
  readonly initialized: boolean
  readonly bound: boolean
  readonly scope?: string
  readonly count: number
  readonly lastRelease?: string
  readonly origin?: 'sql' | 'baseline' | 'enrollment'
  readonly attempt?: {
    readonly position: number
    readonly basePosition: number
    readonly release: string
    readonly kind: 'backfill-default' | 'concurrent-index'
    readonly processed: string
    readonly step: string
  }
}

/** An observation for host orchestration. Only reconciliation under the
 * runner lock authorizes a write. Leave caller sessions and locks intact. */
export async function inspectInstallation(connection: string | Client): Promise<Installation> {
  if (typeof connection === 'string') return withClient(connection, inspectInstallation)
  const info = await connection.query(`SELECT to_regnamespace('_pts_migrate') IS NOT NULL AS installed,
    to_regclass('_pts_migrate.project') IS NOT NULL AS bound`)
  const { installed, bound } = info.rows[0]
  if (!installed) return { initialized: false, bound: false, count: 0 }
  const {
    rows: [row],
  } = await connection.query(`SELECT
    ${bound ? '(SELECT scope FROM _pts_migrate.project)' : 'NULL'} AS scope,
    (SELECT count(*)::integer FROM _pts_migrate.applied) AS count,
    (SELECT execution FROM _pts_migrate.applied WHERE position=1) AS origin,
    (SELECT release FROM _pts_migrate.applied ORDER BY position DESC LIMIT 1) AS writer,
    (SELECT json_build_object('position',position,'release',release,'step',step_key,
      'basePosition', (SELECT coalesce(max(a.position),0) FROM _pts_migrate.applied a WHERE a.release <> pending.release),
      'kind',CASE WHEN definition='backfill-default' THEN definition ELSE 'concurrent-index' END,
      'processed',processed::text) FROM _pts_migrate.attempt pending) AS attempt`)
  requireThat(!bound || /^[0-9a-f]{64}$/u.test(row.scope), 'PROJECT_SCOPE', 'Missing or invalid project binding.')
  return {
    initialized: true,
    bound,
    count: row.count,
    scope: row.scope ?? undefined,
    lastRelease: row.writer ?? undefined,
    origin: !row.count ? undefined : ['baseline', 'enrollment'].includes(row.origin) ? row.origin : 'sql',
    attempt: row.attempt ?? undefined,
  }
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

// A normal SQLSTATE means PostgreSQL returned a definite failure. A
// disconnect or missing response cannot tell us which writes committed.
export function outcomeUnknown(error: unknown) {
  return (
    !(error instanceof MigrationError) &&
    (!error ||
      typeof error !== 'object' ||
      !('code' in error) ||
      !/^[0-9A-Z]{5}$/u.test(String(error.code)) ||
      /^(08|57P0)/u.test(String(error.code)))
  )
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

export async function verifyTarget(client: Client, target: string, version: number) {
  const actual = await currentTarget(client)
  requireThat(actual.key === target, 'WRONG_TARGET', 'The selected database or role changed.')
  requireThat(actual.version === version, 'SERVER_VERSION', 'The selected PostgreSQL version was not qualified.')
}

// Once bound, changing the project path or exclusions requires a separate
// reviewed transfer. Identical SQL alone cannot change the catalog scope.
export async function bindProject(client: Client, scope: string) {
  await client.query(`CREATE TABLE _pts_migrate.project (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    scope text NOT NULL CHECK (scope ~ '^[0-9a-f]{64}$')
  )`)
  await client.query('INSERT INTO _pts_migrate.project(scope) VALUES ($1)', [scope])
}

export async function projectBinding(client: Client, expected: string) {
  const { rows } = await client.query("SELECT to_regclass('_pts_migrate.project') IS NOT NULL AS bound")
  if (!rows[0].bound) return false
  const project = await client.query('SELECT scope FROM _pts_migrate.project')
  requireThat(
    project.rowCount === 1 && project.rows[0].scope === expected,
    'PROJECT_SCOPE',
    'The target belongs to a different project or application schema scope.'
  )
  return true
}

export async function initialize(client: Client, scope?: string) {
  await transaction(client, async () => {
    await createLedger(client)
    if (scope) await bindProject(client, scope)
  })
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
        /^[0-9a-f]{64}$/u.test(applied.release) &&
        applied.sha256 === step.sha256 &&
        (applied.execution === step.execution.kind ||
          (i === 0 &&
            step.execution.kind === 'transaction' &&
            ['baseline', 'enrollment'].includes(applied.execution))) &&
        applied.step_key === step.key,
      'DIVERGENT_HISTORY',
      `The target ledger differs at position ${i + 1}. Refusing to skip, reorder or overwrite a step.`
    )
  }
  // Native beta.3 targets already carry this one-time proof. Preserve it
  // without interpreting any of the application's previous migrations.
  const enrollment =
    rows[0]?.execution === 'enrollment'
      ? (
          await client.query<{ source: string; observed: string }>(
            'SELECT source,observed FROM _pts_migrate.enrollment WHERE position=1'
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
    baseline: rows[0]?.execution === 'baseline',
    count: rows.length,
    attempt,
    lastRelease: rows.at(-1)?.release as string | undefined,
  }
}

export async function record(
  client: Client,
  step: Step,
  release: string,
  origin: Step['execution']['kind'] | 'baseline' = step.execution.kind
) {
  await client.query(
    `INSERT INTO _pts_migrate.applied(position,filename,sha256,execution,step_key,release)
    VALUES($1,$2,$3,$4,$5,$6)`,
    [step.position, step.file, step.sha256, origin, step.key, release]
  )
}
