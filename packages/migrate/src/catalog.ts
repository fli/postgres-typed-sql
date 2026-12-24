import type { Client } from 'pg'
import { hash, identity, MigrationError, requireThat } from './io.js'
import type { Execution } from './history.js'

const name = /^[a-z_][a-z0-9_]{0,62}$/u
export function scope(names: readonly string[] = []) {
  requireThat(
    Array.isArray(names) &&
      names.every(
        (n) =>
          typeof n === 'string' &&
          name.test(n) &&
          !n.startsWith('pg_') &&
          !['public', 'information_schema', '_pts_migrate'].includes(n)
      ) &&
      new Set(names).size === names.length,
    'EXTERNAL_SCHEMA',
    'Name each independently managed schema once. The public schema is always checked.'
  )
  return [...names].sort()
}

export interface CatalogScope {
  readonly externalSchemas?: readonly string[]
  readonly externalExtensions?: readonly string[]
  readonly externalRoutines?: readonly string[]
}

export function catalogScope(input: CatalogScope, defaults?: CatalogScope) {
  const extensions =
    input.externalExtensions === undefined ? (defaults?.externalExtensions ?? []) : input.externalExtensions
  const routines = input.externalRoutines === undefined ? (defaults?.externalRoutines ?? []) : input.externalRoutines
  requireThat(
    Array.isArray(extensions) &&
      extensions.every((n) => typeof n === 'string' && /^[a-z_][a-z_0-9-]{0,62}$/u.test(n) && n !== 'plpgsql') &&
      new Set(extensions).size === extensions.length,
    'EXTERNAL_EXTENSION',
    'Name each independently managed extension once.'
  )
  requireThat(
    Array.isArray(routines) &&
      routines.every((value) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)) &&
      new Set(routines).size === routines.length,
    'EXTERNAL_ROUTINE',
    'Pin each independent routine by its pg_get_functiondef SHA-256 once.'
  )
  return {
    externalSchemas: scope(input.externalSchemas === undefined ? defaults?.externalSchemas : input.externalSchemas),
    externalExtensions: [...extensions].sort(),
    externalRoutines: [...routines].sort(),
  }
}

// Preserve deployed bindings when an optional category is empty.
export function scopeIdentity(
  project: string,
  { externalSchemas, externalExtensions, externalRoutines }: ReturnType<typeof catalogScope>
) {
  return identity([
    project,
    externalSchemas,
    ...(externalExtensions.length || externalRoutines.length ? [externalExtensions] : []),
    ...(externalRoutines.length ? [externalRoutines] : []),
  ])
}

export type IndexOperation = Extract<Execution, { kind: 'concurrent-index' }>
export interface IndexState {
  definition: string
  valid: boolean
  ready: boolean
  live: boolean
  table: string
}

export async function indexState(client: Client, index: IndexOperation): Promise<IndexState | undefined> {
  const result = await client.query(
    `
    SELECT i.indisvalid AS valid, i.indisready AS ready, i.indislive AS live,
           t.relname AS "table", pg_catalog.pg_get_indexdef(i.indexrelid) AS definition
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      LEFT JOIN pg_catalog.pg_index i ON i.indexrelid=c.oid
      LEFT JOIN pg_catalog.pg_class t ON t.oid=i.indrelid
     WHERE n.nspname=$1 AND c.relname=$2`,
    [index.schema, index.index]
  )
  return result.rows[0]
}

export function requireIndex(state: IndexState | undefined, op: IndexOperation, expected?: string) {
  const name = op.schema + '.' + op.index
  requireThat(
    state?.definition && state.table === op.table && (!expected || expected === state.definition),
    'INDEX_CONFLICT',
    name + ' is missing or has a different definition. Inspect the object before recovery.'
  )
  requireThat(
    state.live && state.ready && state.valid,
    'INDEX_INVALID',
    name + ' is present but invalid or unfinished. Inspect and repair the index before retrying.'
  )
  return state.definition
}

export interface Fact {
  kind: string
  path: string[]
  definition: string
}

export function factKey(fact: Fact) {
  return JSON.stringify([fact.kind, ...fact.path])
}

// Facts use names, deparsed definitions and logical column order. Never
// compare OIDs, physical file numbers, counters or planner statistics.
export async function catalog(
  client: Client,
  ignoreIndex?: IndexOperation,
  { externalSchemas = [], externalExtensions = [], externalRoutines = [] }: CatalogScope = {}
): Promise<Fact[]> {
  const { rows } = await client.query<Fact>(
    `
    WITH ns AS (
      SELECT oid, nspname::text AS name FROM pg_catalog.pg_namespace
      WHERE nspname !~ '^pg_' AND nspname NOT IN ('information_schema','_pts_migrate') AND nspname <> ALL($1::text[])
    ), external_members AS (
      SELECT d.classid, d.objid FROM pg_catalog.pg_depend d
      JOIN pg_catalog.pg_extension e ON e.oid=d.refobjid
      WHERE d.refclassid='pg_catalog.pg_extension'::regclass AND d.deptype='e'
        AND d.objsubid=0 AND e.extname=ANY($2::text[])
    ), rel AS (
      SELECT c.*, n.name AS schema_name, ARRAY[n.name,c.relname::text] AS path
      FROM pg_catalog.pg_class c JOIN ns n ON n.oid=c.relnamespace
      WHERE c.relkind IN ('r','p','v','m','f','S','c')
        AND NOT EXISTS (SELECT 1 FROM external_members WHERE classid='pg_catalog.pg_class'::regclass AND objid=c.oid)
    )
    SELECT 'schema' AS kind, ARRAY[name] AS path, '' AS definition FROM ns
    UNION ALL
    SELECT 'extension',ARRAY[e.extname::text],jsonb_build_array(n.name,e.extversion)::text
      FROM pg_catalog.pg_extension e JOIN ns n ON n.oid=e.extnamespace WHERE e.extname<>ALL($2::text[])
    UNION ALL
    SELECT 'relation',path,jsonb_build_array(relkind,relpersistence,relrowsecurity,relforcerowsecurity,
      relreplident,reloptions,pg_get_expr(relpartbound,oid),pg_get_partkeydef(oid))::text FROM rel
    UNION ALL
    SELECT 'column',r.path||a.attname::text,
      jsonb_build_array(format_type(a.atttypid,a.atttypmod),a.attnotnull,a.attgenerated,a.attidentity,
        a.attcollation::regcollation::text,pg_get_expr(d.adbin,d.adrelid))::text
      FROM rel r JOIN pg_catalog.pg_attribute a ON a.attrelid=r.oid
      LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=r.oid AND d.adnum=a.attnum
      WHERE a.attnum>0 AND NOT a.attisdropped
    UNION ALL
    SELECT 'order',r.path,jsonb_agg(a.attname ORDER BY a.attnum)::text
      FROM rel r JOIN pg_catalog.pg_attribute a ON a.attrelid=r.oid
      WHERE a.attnum>0 AND NOT a.attisdropped GROUP BY r.path
    UNION ALL
    SELECT 'view',path,pg_get_viewdef(oid,false) FROM rel WHERE relkind IN ('v','m')
    UNION ALL
    SELECT 'sequence',r.path,jsonb_build_array(format_type(s.seqtypid,null),s.seqstart,s.seqincrement,s.seqmax,s.seqmin,s.seqcache,s.seqcycle)::text
      FROM pg_catalog.pg_sequence s JOIN rel r ON s.seqrelid=r.oid
    UNION ALL
    SELECT 'constraint',r.path||c.conname::text,jsonb_build_array(pg_get_constraintdef(c.oid),c.convalidated,c.conenforced)::text
      FROM pg_catalog.pg_constraint c JOIN rel r ON c.conrelid=r.oid
    UNION ALL
    SELECT 'trigger',r.path||t.tgname::text,jsonb_build_array(pg_get_triggerdef(t.oid),t.tgenabled)::text
      FROM pg_catalog.pg_trigger t JOIN rel r ON t.tgrelid=r.oid WHERE NOT t.tgisinternal
    UNION ALL
    SELECT 'policy',r.path||p.polname::text,jsonb_build_array(p.polcmd,p.polpermissive,
      (SELECT jsonb_agg(role::regrole::text ORDER BY role::regrole::text) FROM unnest(p.polroles) role),
      pg_get_expr(p.polqual,p.polrelid),pg_get_expr(p.polwithcheck,p.polrelid))::text
      FROM pg_catalog.pg_policy p JOIN rel r ON p.polrelid=r.oid
    UNION ALL
    SELECT 'index',ARRAY[r.schema_name,k.relname::text],jsonb_build_array(pg_get_indexdef(k.oid),i.indisvalid,i.indisready,i.indislive,i.indisclustered,i.indisreplident)::text
      FROM pg_catalog.pg_index i JOIN rel r ON r.oid=i.indrelid JOIN pg_catalog.pg_class k ON k.oid=i.indexrelid
    UNION ALL
    SELECT 'routine',ARRAY[n.name,p.proname::text,oidvectortypes(p.proargtypes)],pg_get_functiondef(p.oid)
      FROM pg_catalog.pg_proc p JOIN ns n ON n.oid=p.pronamespace WHERE p.prokind IN ('f','p','w')
        AND NOT EXISTS (SELECT 1 FROM external_members WHERE classid='pg_catalog.pg_proc'::regclass AND objid=p.oid)
        AND CASE WHEN cardinality($3::text[])>0 AND p.prokind IN ('f','p','w') AND p.proowner<>current_user::regrole
          THEN encode(sha256(convert_to(pg_get_functiondef(p.oid),'UTF8')),'hex')<>ALL($3::text[])
          ELSE true END
    UNION ALL
    SELECT 'enum',ARRAY[n.name,t.typname::text],jsonb_agg(e.enumlabel ORDER BY e.enumsortorder)::text
      FROM pg_catalog.pg_type t JOIN ns n ON n.oid=t.typnamespace JOIN pg_catalog.pg_enum e ON e.enumtypid=t.oid
      WHERE NOT EXISTS (SELECT 1 FROM external_members WHERE classid='pg_catalog.pg_type'::regclass AND objid=t.oid)
      GROUP BY n.name,t.typname
    UNION ALL
    SELECT 'domain',ARRAY[n.name,t.typname::text],jsonb_build_array(format_type(t.typbasetype,t.typtypmod),t.typnotnull,t.typdefault,
      (SELECT jsonb_agg(pg_get_constraintdef(c.oid) ORDER BY c.conname) FROM pg_catalog.pg_constraint c WHERE c.contypid=t.oid))::text
      FROM pg_catalog.pg_type t JOIN ns n ON n.oid=t.typnamespace WHERE t.typtype='d'
        AND NOT EXISTS (SELECT 1 FROM external_members WHERE classid='pg_catalog.pg_type'::regclass AND objid=t.oid)`,
    [externalSchemas, externalExtensions, externalRoutines]
  )
  return rows
    .filter(
      (f) => !(ignoreIndex && f.kind === 'index' && f.path[0] === ignoreIndex.schema && f.path[1] === ignoreIndex.index)
    )
    .sort((a, b) => (factKey(a) < factKey(b) ? -1 : factKey(a) > factKey(b) ? 1 : 0))
}

export async function stamp(client: Client, ignoreIndex?: IndexOperation, managed?: CatalogScope) {
  return identity(await catalog(client, ignoreIndex, managed))
}

// Store names and definition hashes once per change. A long history of
// data migrations must never duplicate the full catalog in the archive.
// Names and column definitions repeat heavily in a large application.
// Intern them in canonical catalog order so archives stay deterministic.
type Edit = [key: number[], digest: number | null]
export interface CatalogChanges {
  strings: string[]
  deltas: Edit[][]
}

export function trackCatalog() {
  const changes: CatalogChanges = { strings: [], deltas: [] }
  const indices = new Map<string, number>()
  function intern(value: string) {
    const present = indices.get(value)
    if (present !== undefined) return present
    const index = changes.strings.push(value) - 1
    indices.set(value, index)
    return index
  }
  let previous = new Map<string, string>()
  function capture(facts: Fact[]) {
    const delta: Edit[] = []
    const current = new Map<string, string>()
    for (const fact of facts) {
      const key = factKey(fact)
      current.set(key, fact.definition)
      if (previous.get(key) !== fact.definition)
        delta.push([[fact.kind, ...fact.path].map(intern), intern(hash(fact.definition))])
      previous.delete(key)
    }
    for (const key of previous.keys()) delta.push([JSON.parse(key).map(intern), null])
    changes.deltas.push(delta)
    previous = current
  }
  return { changes, capture }
}

export function catalogDigest(
  facts: Fact[],
  position: number,
  changes?: CatalogChanges,
  expected?: string,
  code = 'CATALOG_DRIFT'
) {
  const actual = identity(facts)
  if (expected === undefined || actual === expected) return actual
  const expectedFacts = new Map<string, string>()
  const differences: { kind: string; path: string[]; change: 'unexpected' | 'changed' | 'missing' }[] = []
  if (changes) {
    function read(index: number) {
      const value = changes?.strings[index]
      requireThat(typeof value === 'string', 'ARTIFACT_PROOF', 'Invalid catalog diagnostic entry.')
      return value
    }
    for (const delta of changes.deltas.slice(0, position + 1))
      for (const [names, digest] of delta) {
        const key = JSON.stringify(names.map(read))
        if (digest === null) expectedFacts.delete(key)
        else expectedFacts.set(key, read(digest))
      }
    for (const { kind, path, definition } of facts) {
      const key = factKey({ kind, path, definition })
      const was = expectedFacts.get(key)
      if (was !== hash(definition))
        differences.push({ kind, path, change: was === undefined ? 'unexpected' : 'changed' })
      expectedFacts.delete(key)
    }
    for (const key of expectedFacts.keys()) {
      const [kind, ...path] = JSON.parse(key)
      differences.push({ kind, path, change: 'missing' })
    }
  }
  const first = differences[0]
  const hint = first ? ' First difference is ' + first.change + ' ' + first.kind + ' ' + first.path.join('.') + '.' : ''
  throw new MigrationError(
    code,
    'Observed catalog differs from qualified position ' +
      position +
      '.' +
      hint +
      ' Inspect the target before retrying.',
    undefined,
    { position, expected, actual, differences: differences.slice(0, 100), total: differences.length }
  )
}

export async function candidates(client: Client) {
  const result = await client.query<{
    kind: string
    schema: string
    relation: string
    name: string
    definition: string
  }>(`
    SELECT 'unvalidated' AS kind, n.nspname AS schema, t.relname AS relation,c.conname AS name, pg_get_constraintdef(c.oid) AS definition
    FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class t ON t.oid=c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace
    WHERE NOT c.convalidated AND c.conenforced AND n.nspname !~ '^pg_' AND n.nspname <> '_pts_migrate'
    UNION ALL
    SELECT 'invalid-index',n.nspname,t.relname,k.relname,pg_get_indexdef(k.oid)
    FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class k ON k.oid=i.indexrelid
    JOIN pg_catalog.pg_class t ON t.oid=i.indrelid JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace
    WHERE (NOT i.indisvalid OR NOT i.indisready OR NOT i.indislive) AND n.nspname !~ '^pg_' AND n.nspname <> '_pts_migrate'
    ORDER BY 1,2,3,4`)
  if (!result.rows.length) return []
  const facts = await catalog(client)
  return result.rows.map((row) => {
    const path = row.kind === 'unvalidated' ? [row.schema, row.relation, row.name] : [row.schema, row.name]
    const kind = row.kind === 'unvalidated' ? 'constraint' : 'index'
    const subject = facts.find((item) => item.kind === kind && JSON.stringify(item.path) === JSON.stringify(path))
    requireThat(subject, 'CATALOG_DRIFT', 'Cleanup candidate changed during observation.')
    return { ...row, subject }
  })
}
