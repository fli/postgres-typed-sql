import { cacheSlot, digest } from './artifact-io.js'
import type { QuerySourceAnalyzerContext } from './generator.js'

// Only permit proofs about ordinary heap tables without inheritance or RLS.
// Include overload candidates and implicit casts, even ones not selected before.
// Unknown queries use the complete schema key unless an independent append
// proof establishes that the old schema is still an exact executable prefix.
const relations = `
 select n.nspname as namespace,c.relname as name,pg_table_is_visible(c.oid) as visible,
    c.oid::text as id, c.relkind as kind,
    array(select json_build_array(a.attname,a.attnum,a.atttypid,a.atttypmod,
      a.attnotnull,a.attcollation,a.attidentity,a.attgenerated)::text
      from pg_attribute a where a.attrelid=c.oid and a.attnum>0 and not a.attisdropped order by a.attnum) as columns,
    array(select pg_get_indexdef(i.indexrelid) from pg_index i where i.indrelid=c.oid order by 1)::text as indexes,
    array(select pg_get_constraintdef(k.oid) from pg_constraint k where k.conrelid=c.oid and k.contype<>'n' order by 1)::text as constraints
 from pg_class c join pg_namespace n on n.oid=c.relnamespace
 where c.relkind='r' and not c.relhassubclass and not c.relispartition and not c.relrowsecurity
   and not c.relhasrules and not c.relhastriggers
   and n.nspname not in ('pg_catalog','information_schema') and n.nspname not like 'pg_%'
 order by n.nspname,c.relname`
const resolution = `
 select json_build_array(
  current_schemas(true),current_user,
  (select count(*) from pg_event_trigger),
  (select json_agg(e order by e.oid) from pg_extension e),
  (select json_agg(p order by p.oid) from pg_proc p where p.oid>=16384 and p.pronamespace<>pg_my_temp_schema()),
  (select json_agg(o order by o.oid) from pg_operator o where o.oid>=16384),
  (select json_agg(t order by t.oid) from pg_type t where t.oid>=16384 and t.typtype<>'c' and t.typelem=0),
  (select json_agg(e order by e.oid) from pg_enum e where e.oid>=16384),
  (select json_agg(d order by d.oid) from pg_constraint d where d.contypid<>0),
  (select json_agg(k order by k.oid) from pg_cast k where k.oid>=16384),
  (select json_agg(r order by r.oid) from pg_rewrite r where r.oid>=16384)
 )::text as environment`

interface Table {
  namespace: string
  name: string
  visible: boolean
  id: string
  kind: string
  columns: string[]
  indexes: string
  constraints: string
}
interface Catalog {
  schema: string
  environment: string
  tables: Table[]
  lengths: number[]
  hashes: string[]
  ancestor?: { schema: string; name: string }
}
interface Inputs {
  compiler: string
  schema: string
  directory: string
  schemas: ReadonlyMap<string, string>
  projections: ReadonlyMap<string, string>
}

// No expressions, dependencies on user types, indexes, defaults, or triggers.
// The new table cannot change the binding of an identifier absent from a query.
function appended(previous: Catalog, now: Catalog, files: string[]) {
  if (previous.environment !== now.environment || files.length !== previous.lengths.length || previous.ancestor) return
  const last = files.length - 1
  for (const [i, file] of files.entries()) {
    if (previous.hashes[i] !== digest(i === last ? file.slice(0, previous.lengths[i]) : file)) return
  }
  const text = files[last]?.slice(previous.lengths[last])
  if (!text || text.length > 8192 || Buffer.byteLength(text) !== text.length) return
  const ddl = /^\s+create\s+table\s+public\.([a-z_]\w{0,60})\s*\(([^()]+)\)\s*;\s*$/iu.exec(text)
  if (
    !ddl?.[1] ||
    !ddl[2]
      ?.split(',')
      .every((c) =>
        /^\s*[a-z_]\w{0,62}\s+(?:int|integer|int4|bigint|text|bool|boolean|uuid|date)(?:\s+not\s+null)?\s*$/iu.test(c)
      )
  )
    return
  const name = ddl[1].toLowerCase()
  const other = now.tables.filter((t) => t.name !== name || t.namespace !== 'public')
  if (other.length + 1 !== now.tables.length || JSON.stringify(other) !== JSON.stringify(previous.tables)) return
  return { schema: previous.schema, name }
}

export function catalogSignature(inputs: Inputs) {
  const id = digest(JSON.stringify(['catalog-signature', inputs.compiler, inputs.schema]))
  const slot = cacheSlot(inputs.directory, id, id, 'relations')
  const last = digest(JSON.stringify(['last-catalog', inputs.compiler]))
  const recent = cacheSlot(inputs.directory, last, last, 'relations')
  let catalog: Catalog | undefined
  const tables = new Map<string, { table: Table; columns: Map<string, string>; base: string }>()
  let ancestor: Catalog['ancestor']
  function mentions(text: string, name: string) {
    // Escaped identifiers, catalog lookups and dynamic name resolution are opaque.
    return (
      text.toLowerCase().includes(name) ||
      /\\|u&|\b(?:(?:to_)?reg(?:class|procedure|proc|type|role|namespace|config|dictionary|operator|oper|collation)|pg_\w+|information_schema)\b/iu.test(
        text
      )
    )
  }
  return {
    async load(getSession: () => Promise<QuerySourceAnalyzerContext>) {
      if (catalog) return
      const saved = await slot.read()
      if (saved) catalog = JSON.parse(saved.toString('utf8')) as Catalog
      else {
        const { database } = await getSession()
        const env = (await database.query<{ environment: string }>(resolution)).rows[0]?.environment
        if (!env) throw new Error('Missing PostgreSQL catalog signature.')
        const rows = await database.query<Table>(relations)
        const files = [...inputs.schemas.values()]
        catalog = {
          schema: inputs.schema,
          environment: digest(env),
          tables: [...rows.rows],
          lengths: files.map((f) => f.length),
          hashes: files.map((f) => digest(f)),
        }
        const previous = await recent.read()
        if (previous && JSON.parse(env)[2] === 0)
          catalog.ancestor = appended(JSON.parse(previous.toString('utf8')), catalog, files)
        const bytes = Buffer.from(JSON.stringify(catalog))
        await Promise.all([slot.write(bytes), recent.write(bytes)])
      }
      const proof = catalog.ancestor
      if (proof && ![...inputs.projections.values()].some((text) => mentions(text, proof.name))) ancestor = proof
      for (const table of catalog.tables) {
        const { columns, ...header } = table
        const item = {
          table,
          columns: new Map<string, string>(),
          base: digest(JSON.stringify([catalog.environment, header])),
        }
        for (const column of columns) item.columns.set(JSON.parse(column)[0], column)
        tables.set(table.namespace + '.' + table.name, item)
        if (table.visible) tables.set(table.name, item)
      }
    },
    schemaFor(text: string) {
      return ancestor && !mentions(text, ancestor.name) ? ancestor.schema : inputs.schema
    },
    fingerprint(text: string) {
      if (!catalog || Buffer.byteLength(text) !== text.length) return
      const query =
        /^\s*select\s+(\*|[a-z_]\w*(?:\s*,\s*[a-z_]\w*)*)\s+from\s+((?:[a-z_]\w*\.)?[a-z_]\w*)(?:\s+where\s+([a-z_]\w*)\s*=\s*:[a-z_]\w*)?\s*;?\s*$/iu.exec(
          text
        )
      if (!query?.[1] || !query[2]) return
      const item = tables.get(query[2].toLowerCase())
      if (!item) return
      const columns = query[1] === '*' ? [...item.columns.keys()] : query[1].toLowerCase().split(/\s*,\s*/u)
      if (query[3]) columns.push(query[3].toLowerCase())
      const facts = columns.map((c) => item.columns.get(c))
      if (
        !facts.length ||
        !facts.every((c) => c && [16, 20, 21, 23, 25, 1082, 2950].includes(Number(JSON.parse(c)[2])))
      )
        return
      return digest(JSON.stringify([item.base, facts]))
    },
  }
}
