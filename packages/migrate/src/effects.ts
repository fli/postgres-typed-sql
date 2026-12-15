import type { Client } from 'pg'
import type { Node, RangeVar } from 'libpg-query'
import { factKey, type Fact } from './catalog.js'
import { statements, type Step, type Source } from './history.js'
import { identity, requireThat } from './io.js'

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

function queryStatement(node: Node) {
  if ('SelectStmt' in node && !node.SelectStmt.intoClause) return node.SelectStmt
  if ('InsertStmt' in node) return node.InsertStmt
  if ('UpdateStmt' in node) return node.UpdateStmt
  if ('DeleteStmt' in node) return node.DeleteStmt
  if ('MergeStmt' in node) return node.MergeStmt
}

interface Insert {
  table: RangeVar
  columns: Node[] | undefined
  values: Node[][]
}

// PREPARE accepts an INSERT omitting a required column. PostgreSQL checks
// that omission only when it tries to form a row. Inspect the actual target
// and each insert arm, including data-modifying common table expressions.
function* inserts(node: Node): Generator<Insert> {
  if ('InsertStmt' in node) {
    const { relation, cols, selectStmt } = node.InsertStmt
    const lists = selectStmt && 'SelectStmt' in selectStmt ? selectStmt.SelectStmt.valuesLists : undefined
    // Without columns the destination of an INSERT SELECT * depends on
    // expansion. A positional VALUES list has a known width.
    if (relation && (cols || lists || !selectStmt))
      yield {
        table: relation,
        columns: cols,
        values: lists?.map((row) => ('List' in row ? (row.List.items ?? []) : [])) ?? [],
      }
  }
  if ('MergeStmt' in node && node.MergeStmt.relation) {
    for (const item of node.MergeStmt.mergeWhenClauses ?? []) {
      if (!('MergeWhenClause' in item) || item.MergeWhenClause.commandType !== 'CMD_INSERT') continue
      const { targetList, values } = item.MergeWhenClause
      yield { table: node.MergeStmt.relation, columns: targetList, values: [values ?? []] }
    }
  }
  for (const cte of queryStatement(node)?.withClause?.ctes ?? []) {
    if ('CommonTableExpr' in cte && cte.CommonTableExpr.ctequery) yield* inserts(cte.CommonTableExpr.ctequery)
  }
}

interface Column {
  name: string
  required: boolean
}
async function columnsOf(client: Client, schema: string, table: string) {
  const { rows } = await client.query<Column>(
    `SELECT a.attname AS name, (a.attnotnull OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conrelid=t.oid AND c.contype='c'
        AND c.conenforced AND pg_get_expr(c.conbin,c.conrelid)=format('(%I IS NOT NULL)',a.attname)
      )) AND NOT a.atthasdef AND a.attidentity='' AND a.attgenerated='' AS required
      FROM pg_catalog.pg_attribute a
      JOIN pg_catalog.pg_class t ON t.oid=a.attrelid
      JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace
      WHERE n.nspname=$1 AND t.relname=$2 AND a.attnum>0 AND NOT a.attisdropped
      ORDER BY a.attnum`,
    [schema, table]
  )
  return rows
}

export async function checkWriters(client: Client, queries: readonly Source[]) {
  const tables = new Map<string, Column[]>()
  for (const query of queries) {
    const nodes = await statements(query)
    const node = nodes[0]
    requireThat(
      nodes.length === 1 && node && queryStatement(node),
      'NATIVE_QUERY',
      query.file + ' requires one query or data modification statement.'
    )
    for (const { table, columns, values } of inserts(node)) {
      const schema = table.schemaname ?? 'public'
      const name = table.relname
      requireThat(name, 'NATIVE_QUERY', query.file + ' has no insert target.')
      const key = JSON.stringify([schema, name])
      const attributes = tables.get(key) ?? (await columnsOf(client, schema, name))
      tables.set(key, attributes)
      const supplied =
        columns?.map((c) => ('ResTarget' in c ? c.ResTarget.name : undefined)) ??
        attributes.slice(0, values[0]?.length ?? 0).map((a) => a.name)
      const missing = attributes.find((column) => {
        if (!column.required) return false
        const index = supplied.indexOf(column.name)
        return (
          index < 0 ||
          values.some((row) => {
            const target = row[index]
            return target && 'SetToDefault' in target
          })
        )
      })
      requireThat(
        !missing,
        'MISSING_WRITE',
        `${query.file} omits required ${name}.${missing?.name} with no declared default. Verify the writer before tightening the column.`,
        { file: query.file, table: name, column: missing?.name, statement: identity(query.sql) }
      )
    }
  }
}
