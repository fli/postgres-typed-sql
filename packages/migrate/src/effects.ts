import type { Client } from 'pg'
import type { RangeVar } from 'libpg-query'
import { factKey, type Fact } from './catalog.js'
import { statements, type Step, type Source } from './history.js'
import { requireThat } from './io.js'

export function compareEffects(base: Fact[], proposed: Fact[], head: Fact[], combined: Fact[]) {
  const index = (facts: Fact[]) => new Map(facts.map((fact) => [factKey(fact), fact.definition]))
  const before = index(base),
    wanted = index(proposed),
    current = index(head),
    actual = index(combined)
  for (const key of new Set([...before.keys(), ...wanted.keys(), ...current.keys(), ...actual.keys()])) {
    const [kind, ...path] = JSON.parse(key) as string[]
    // Two independent appended columns can change a table's physical
    // ordering. View signatures and typed projections still have to match.
    if (kind === 'order' && before.has(key)) continue
    const b = before.get(key),
      p = wanted.get(key),
      h = current.get(key),
      c = actual.get(key)
    const collision = p !== b && h !== b && p !== h
    const changed = p !== b ? p !== c : h !== c
    requireThat(
      !collision && !changed,
      'CHANGED_MEANING',
      `${kind} ${path.join('.')} changed during integration. Proposed ${p ?? '(absent)'}, main ${h ?? '(absent)'}, combined ${c ?? '(absent)'}. Reconcile the original SQL.`
    )
  }
}

export async function writtenTables(steps: readonly Step[]) {
  const names = new Set<string>()
  function add(table?: RangeVar) {
    if (table) names.add((table.schemaname ?? 'public') + '.' + table.relname)
  }
  function visit(node: unknown) {
    if (!node || typeof node !== 'object') return
    for (const [kind, object] of Object.entries(node)) {
      if (['InsertStmt', 'DeleteStmt', 'MergeStmt', 'UpdateStmt'].includes(kind)) add(object.relation)
      if (kind === 'TruncateStmt') for (const entry of object.relations ?? []) add(entry.RangeVar)
      if (kind === 'DoStmt') names.add('*')
      visit(object)
    }
  }
  for (const step of steps) {
    if (step.execution.kind === 'backfill-default') names.add(step.execution.schema + '.' + step.execution.table)
    else visit(await statements(step))
  }
  return names
}

/** Use parsed target names and the live catalog to catch an old INSERT
 * which still parses but omits a newly required column. */
export async function checkWriters(client: Client, queries: readonly Source[]) {
  for (const query of queries) {
    const nodes = await statements(query)
    const node = nodes[0]
    if (!node || !('InsertStmt' in node)) continue
    const { cols, relation, selectStmt } = node.InsertStmt
    if (!relation || (!cols?.length && selectStmt)) continue
    const supplied = cols?.map((col) => ('ResTarget' in col ? col.ResTarget.name : undefined)) ?? []
    const { rows } = await client.query(
      `
      SELECT a.attname FROM pg_catalog.pg_attribute a
      JOIN pg_catalog.pg_class t ON t.oid=a.attrelid
      JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace
      WHERE n.nspname=$1 AND t.relname=$2 AND a.attnum>0 AND NOT a.attisdropped AND a.attnotnull
        AND NOT a.atthasdef AND a.attidentity='' AND a.attgenerated='' AND NOT(a.attname=ANY($3::text[]))`,
      [relation.schemaname ?? 'public', relation.relname, supplied]
    )
    requireThat(
      !rows.length,
      'MISSING_WRITE',
      `${query.file} omits required ${relation.relname}.${rows[0]?.attname} with no declared default. Verify the writer before tightening the column.`
    )
  }
}
