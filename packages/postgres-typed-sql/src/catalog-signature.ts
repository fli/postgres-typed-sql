import { catalogBindings, castBindings, expressionBindings, type Bindings } from './catalog-bindings.js'
import { additiveDDL } from './schema-update.js'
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
  (select json_agg(json_build_array(k,p) order by k.oid)
      from pg_cast k left join pg_proc p on p.oid=k.castfunc where k.oid>=16384),
  (select json_agg(r order by r.oid) from pg_rewrite r where r.oid>=16384)
 )::text as environment,
 (select n.oid::int from pg_namespace n where n.nspname='public') as namespace,
 (select json_agg(json_build_object('oid',t.oid,'name', t.typname,'visible',pg_type_is_visible(t.oid),
     'definition',case
       when t.typtype='e' then json_build_array(t,(select json_agg(e order by e.enumsortorder) from pg_enum e where e.enumtypid=t.oid))
       when t.typtype='d' and t.typbasetype in (16,20,21,23,25,1082,2950)
          and not exists (select from pg_constraint c where c.contypid=t.oid)
         then json_build_array(t)
       end))
   from pg_type t join pg_namespace n on t.typnamespace=n.oid where n.nspname='public')::text as types`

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
  scalarEnvironment?: string
  bindings?: Bindings
  casts?: [string, string][]
  ancestors?: { schema: string; names: string[] }[]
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
  if (previous.environment !== now.environment || files.length !== previous.lengths.length) return
  const last = files.length - 1
  for (const [i, file] of files.entries()) {
    if (previous.hashes[i] !== digest(i === last ? file.slice(0, previous.lengths[i]) : file)) return
  }
  const text = files[last]?.slice(previous.lengths[last])
  const delta = text && additiveDDL(text)
  if (!delta || delta.changed.length || !delta.created.length) return
  const added = new Set(delta.created)
  const other = now.tables.filter((t) => t.namespace !== 'public' || !added.has(t.name))
  if (other.length + added.size !== now.tables.length || JSON.stringify(other) !== JSON.stringify(previous.tables))
    return
  // Keep short chains so a migration can build on another verified append
  // without copying all statement records into every intermediate schema.
  return [{ schema: previous.schema, names: delta.created }, ...(previous.ancestors ?? []).slice(0, 7)]
}

export function catalogSignature(inputs: Inputs) {
  const id = digest(JSON.stringify(['catalog-signature', inputs.compiler, inputs.schema]))
  const slot = cacheSlot(inputs.directory, id, id, 'relations')
  const last = digest(JSON.stringify(['last-catalog', inputs.compiler]))
  const recent = cacheSlot(inputs.directory, last, last, 'relations')
  let catalog: Catalog | undefined
  const tables = new Map<string, { table: Table; columns: Map<string, string>; base: string }>()
  let expressions: ReturnType<typeof expressionBindings> | undefined
  let projectionBinding: string | undefined
  const eligible: NonNullable<Catalog['ancestors']> = []
  function mentions(text: string, name: string) {
    // Escaped identifiers, catalog lookups and dynamic name resolution are opaque.
    return (
      text.toLowerCase().includes(name) ||
      /\\|u&|\b(?:(?:to_)?reg(?:class|procedure|proc|type|role|namespace|config|dictionary|operator|oper|collation)|pg_\w+|information_schema)\b/iu.test(
        text
      )
    )
  }
  function tableFingerprint(text: string) {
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
    if (!facts.length || !facts.every((c) => c && [16, 20, 21, 23, 25, 1082, 2950].includes(Number(JSON.parse(c)[2]))))
      return
    return digest(JSON.stringify([item.base, facts]))
  }
  return {
    async load(getSession: () => Promise<QuerySourceAnalyzerContext>) {
      if (catalog) return
      const saved = await slot.read()
      if (saved) catalog = JSON.parse(saved.toString('utf8')) as Catalog
      else {
        const { database } = await getSession()
        const row = (
          await database.query<{ environment: string; namespace: number | null; types: string | null }>(resolution)
        ).rows[0]
        if (!row?.environment) throw new Error('Missing PostgreSQL catalog signature.')
        const env = row.environment
        const rows = await database.query<Table>(relations)
        const files = [...inputs.schemas.values()]
        catalog = {
          schema: inputs.schema,
          environment: digest(env),
          tables: [...rows.rows],
          lengths: files.map((f) => f.length),
          hashes: files.map((f) => digest(f)),
        }
        const [searchPath, user, triggers, extensions, procedures, operators, , , , casts] = JSON.parse(env)
        // A direct read of built-in scalar attributes on a plain heap
        // cannot invoke an unrelated user function or a domain conversion.
        // Fall back to the full environment if operator lookup is shadowable.
        if (
          triggers === 0 &&
          Array.isArray(searchPath) &&
          searchPath.filter((name: string) => !/^pg_temp_[0-9]+$/u.test(name))[0] === 'pg_catalog'
        ) {
          const conversions = castBindings(casts ?? [])
          catalog.casts = [...conversions]
          if (row.namespace)
            catalog.bindings = catalogBindings(
              row.namespace,
              JSON.parse(row.types ?? '[]'),
              procedures ?? [],
              conversions
            )
          catalog.scalarEnvironment = digest(JSON.stringify([searchPath, user, extensions, operators]))
        }
        const previous = await recent.read()
        if (previous && triggers === 0)
          catalog.ancestors = appended(JSON.parse(previous.toString('utf8')), catalog, files)
        const bytes = Buffer.from(JSON.stringify(catalog))
        await Promise.all([slot.write(bytes), recent.write(bytes)])
      }
      for (const proof of catalog.ancestors ?? []) {
        if ([...inputs.projections.values()].some((text) => proof.names.some((name) => mentions(text, name)))) break
        eligible.push(proof)
      }
      const conversions = new Map(catalog.casts)
      for (const table of catalog.tables) {
        const { columns, ...header } = table
        const scalar = table.indexes === '{}' && table.constraints === '{}' ? catalog.scalarEnvironment : undefined
        const item = {
          table,
          columns: new Map<string, string>(),
          base: digest(JSON.stringify([scalar ?? catalog.environment, header])),
        }
        for (const column of columns) {
          const definition = JSON.parse(column)
          const conversion = conversions.get(String(definition[2]))
          if (conversion) definition.push(conversion)
          item.columns.set(definition[0], conversion ? JSON.stringify(definition) : column)
        }
        tables.set(table.namespace + '.' + table.name, item)
        if (table.visible) tables.set(table.name, item)
      }
      if (catalog.scalarEnvironment && catalog.bindings) {
        expressions = expressionBindings(catalog.bindings, catalog.scalarEnvironment)
        // Function contracts may point at other contracts. Check the entire
        // projection set against this schema before accepting a JSON result.
        const keys = []
        for (const sql of inputs.projections.values()) {
          if (sql.length !== Buffer.byteLength(sql)) return
          const key = expressions(sql)?.hash ?? tableFingerprint(sql)
          if (!key) return
          keys.push(key)
        }
        projectionBinding = digest(JSON.stringify(keys))
      }
    },
    *predecessors(text: string) {
      for (const proof of eligible) {
        if (proof.names.some((name) => mentions(text, name))) break
        yield proof.schema
      }
    },
    fingerprint(text: string) {
      if (!catalog || Buffer.byteLength(text) !== text.length) return
      const binding = expressions?.(text)
      if (!binding) return tableFingerprint(text)
      if (!binding.json) return binding.hash
      if (projectionBinding) return digest(JSON.stringify([binding.hash, projectionBinding]))
    },
  }
}
