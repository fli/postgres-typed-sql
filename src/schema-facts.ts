import { cacheSlot, digest } from './artifact-io.js'
import type { QuerySourceAnalyzerContext } from './generator.js'

// This gate deliberately limits name resolution to public tables, scalar
// builtins and simple btree indexes. Actual column facts come from PostgreSQL.
// Unknown syntax anywhere in a migration makes the entire schema indivisible.
function independent(schemas: ReadonlyMap<string, string>) {
  const column =
    /^\s*[a-z_]\w{0,62}\s+(?:smallint|int|int4|integer|bigint|text|boolean|bool|uuid|date)(?:\s+(?:not\s+null|primary\s+key|unique))*\s*$/iu
  for (const text of schemas.values()) {
    if (Buffer.byteLength(text) !== text.length) return false
    for (const sql of text.split(';')) {
      if (!sql.trim()) continue
      const create = /^\s*create\s+table\s+(?:public\.)?[a-z_]\w{0,62}\s*\(([^()]+)\)\s*$/iu.exec(sql)
      if (create?.[1] && create[1].split(',').every((c) => column.test(c))) continue
      const add = /^\s*alter\s+table\s+(?:public\.)?[a-z_]\w{0,62}\s+add\s+column\s+(.+)$/iu.exec(sql)
      if (add?.[1] && column.test(add[1])) continue
      if (
        /^\s*create\s+(?:unique\s+)?index\s+[a-z_]\w{0,62}\s+on\s+(?:public\.)?[a-z_]\w{0,62}\s*\(\s*[a-z_]\w*(?:\s*,\s*[a-z_]\w*)*\s*\)\s*$/iu.test(
          sql
        )
      )
        continue
      return false
    }
  }
  return true
}

interface Attribute {
  relation: string
  column_name: string
  position: number
  type_id: number
  typmod: number
  required: boolean
  collation_id: number
  indexes: string
}

export function schemaFacts(inputs: {
  plain: boolean
  schemas: ReadonlyMap<string, string>
  directory: string
  compiler: string
  schema: string
}) {
  if (!inputs.plain || !independent(inputs.schemas)) return
  const tables = new Map<string, Map<string, string>>()
  const key = digest(JSON.stringify([inputs.compiler, inputs.schema]))
  const slot = cacheSlot(inputs.directory, key, key, 'relations')
  let ready = false
  return {
    async load(getSession: () => Promise<QuerySourceAnalyzerContext>) {
      if (ready) return
      const saved = await slot.read()
      let rows: Attribute[]
      if (saved) rows = JSON.parse(saved.toString('utf8'))
      else {
        const { database } = await getSession()
        const result = await database.query<Attribute>(`
          select c.relname as relation, a.attname as column_name, a.attnum as position,
                 a.atttypid as type_id, a.atttypmod as typmod, a.attnotnull as required,
                 a.attcollation as collation_id,
                 array(select pg_get_indexdef(i.indexrelid) from pg_index i
                       where i.indrelid=c.oid order by 1)::text as indexes
          from pg_class c join pg_namespace n on n.oid=c.relnamespace
               join pg_attribute a on a.attrelid=c.oid
          where n.nspname='public' and c.relkind='r' and a.attnum>0 and not a.attisdropped
          order by c.relname,a.attnum
        `)
        rows = [...result.rows]
        await slot.write(Buffer.from(JSON.stringify(rows)))
      }
      for (const row of rows) {
        const columns = tables.get(row.relation) ?? new Map<string, string>()
        columns.set(row.column_name, digest(JSON.stringify(row)))
        tables.set(row.relation, columns)
      }
      ready = true
    },
    fingerprint(text: string) {
      if (!ready || Buffer.byteLength(text) !== text.length) return
      const match =
        /^\s*select\s+(\*|[a-z_]\w*(?:\s*,\s*[a-z_]\w*)*)\s+from\s+(?:public\.)?([a-z_]\w*)(?:\s+where\s+([a-z_]\w*)\s*=\s*:[a-z_]\w*)?\s*;?\s*$/iu.exec(
          text
        )
      if (!match?.[2] || !match[1]) return
      const table = tables.get(match[2].toLowerCase())
      if (!table) return
      const columns = match[1] === '*' ? [...table.keys()] : match[1].toLowerCase().split(/\s*,\s*/u)
      if (match[3]) columns.push(match[3].toLowerCase())
      if (!columns.every((c) => table.has(c))) return
      return digest(JSON.stringify(columns.map((c) => table.get(c))))
    },
  }
}
