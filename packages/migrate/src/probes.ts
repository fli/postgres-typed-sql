import { Query, type Client, type FieldDef } from 'pg'
import { checkWriters } from './effects.js'
import type { Source } from './history.js'
import { identity, MigrationError, reason, requireThat } from './io.js'

export interface Probe extends Source {
  readonly signature: string
  readonly description?: { parameters: string; results: string | null; columns: [string, number][] }
}

// Ask PostgreSQL to Parse and Describe the statement, without Bind or
// Execute. A SELECT * rename preserves the type list but changes the names
// returned by the driver. Object IDs vary across otherwise identical databases.
function describe(client: Client, name: string, text: string) {
  return new Promise<FieldDef[]>((resolve, reject) => {
    const request = new Query('')
    request.submit = (connection) => {
      connection.parse({ name, text, types: [] }, true)
      connection.describe({ type: 'S', name }, true)
      connection.sync()
    }
    request.on('end', (result) => resolve(result.fields))
    request.on('error', reject)
    client.query(request)
  })
}

export async function probe(client: Client, queries: readonly Source[]): Promise<Probe[]> {
  if (!queries.length) return []
  const prepared: Probe[] = []
  const descriptions = new Map<string, [string, number][]>()
  for (const [i, { file, sql }] of queries.entries()) {
    const name = 'pts_probe_' + i
    try {
      const fields = await describe(client, name, sql)
      descriptions.set(
        name,
        fields.map((field) => [field.name, field.dataTypeModifier])
      )
    } catch (error) {
      throw new MigrationError('NATIVE_QUERY', file + ' failed native preparation — ' + reason(error), error, {
        file,
        statement: identity(sql),
      })
    }
  }
  const signatures = await client.query(
    `SELECT name,parameter_types::text,result_types::text FROM pg_catalog.pg_prepared_statements WHERE name LIKE 'pts_probe_%'`
  )
  const found = new Map(
    signatures.rows.map((row) => [
      row.name,
      { parameters: row.parameter_types, results: row.result_types, columns: descriptions.get(row.name) ?? [] },
    ])
  )
  await client.query('DEALLOCATE ALL')
  for (const [i, query] of queries.entries()) {
    const description = found.get('pts_probe_' + i)
    requireThat(description, 'NATIVE_QUERY', query.file + ' was not prepared.')
    const signature = identity([description.parameters, description.results, description.columns])
    prepared.push({ ...query, signature, description })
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
      query.file + ' changed its native parameters, result names, types or modifiers.',
      {
        file: query.file,
        statement: identity(query.sql),
        expected: query.description ?? query.signature,
        actual: observed[i]?.description,
      }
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
