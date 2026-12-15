import type { Client } from 'pg'
import { checkWriters } from './effects.js'
import type { Source } from './history.js'
import { identity, MigrationError, reason, requireThat } from './io.js'

export interface Probe extends Source {
  readonly signature: string
}

/** Prepare the actual program text. Use the native protocol to reject
 * trailing statements even when the query contains semicolons in literals. */
export async function probe(client: Client, queries: readonly Source[]): Promise<Probe[]> {
  if (!queries.length) return []
  const prepared: Probe[] = []
  for (const [i, { file, sql }] of queries.entries()) {
    try {
      const command = { text: 'PREPARE pts_probe_' + i + ' AS ' + sql, queryMode: 'extended' }
      await client.query(command)
    } catch (error) {
      throw new MigrationError('NATIVE_QUERY', file + ' failed native preparation — ' + reason(error), error)
    }
  }
  const signatures = await client.query(
    `SELECT name,parameter_types::text,result_types::text FROM pg_catalog.pg_prepared_statements WHERE name LIKE 'pts_probe_%'`
  )
  const found = new Map(signatures.rows.map((row) => [row.name, identity([row.parameter_types, row.result_types])]))
  await client.query('DEALLOCATE ALL')
  for (const [i, query] of queries.entries()) {
    const signature = found.get('pts_probe_' + i)
    requireThat(signature, 'NATIVE_QUERY', query.file + ' was not prepared.')
    prepared.push({ ...query, signature })
  }
  await checkWriters(client, queries)
  return prepared
}

export async function verifyProbes(client: Client, queries: readonly Probe[]) {
  const observed = await probe(client, queries)
  for (const [i, query] of queries.entries())
    requireThat(
      observed[i]?.signature === query.signature,
      'CHANGED_RESULT',
      query.file + ' changed its native parameter or result types.'
    )
}

/** Rebind quoted routine bodies in a private database. A successful DROP
 * RESTRICT or PREPARE of a caller alone does not validate these bodies. */
export async function verifyRoutines(client: Client) {
  const { rows } = await client.query<{ name: string; definition: string }>(`
    SELECT p.oid::regprocedure::text AS name,pg_catalog.pg_get_functiondef(p.oid) AS definition
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
      JOIN pg_catalog.pg_language lang ON lang.oid=p.prolang
     WHERE lang.lanname IN ('sql','plpgsql') AND p.prokind IN ('f','p','w')
       AND n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema','_pts_migrate')
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e')
     ORDER BY 1`)
  if (!rows.length) return
  await client.query('BEGIN')
  try {
    await client.query('SET LOCAL check_function_bodies=on')
    for (const row of rows) {
      try {
        await client.query({ text: row.definition, queryMode: 'extended' } as { text: string })
      } catch (error) {
        throw new MigrationError(
          'ROUTINE_INVALID',
          row.name + ' failed PostgreSQL body validation — ' + reason(error),
          error
        )
      }
    }
  } finally {
    await client.query('ROLLBACK')
  }
}
