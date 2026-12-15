import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse } from 'libpg-query'
import { readText, snapshot } from './git.js'
import { schema } from './history.js'
import { hash, requireThat, utf8 } from './io.js'

function references(node: unknown, name: string): boolean {
  if (!node || typeof node !== 'object') return false
  if ('relname' in node && typeof node.relname === 'string') {
    const namespace = 'schemaname' in node ? node.schemaname : 'public'
    return namespace + '.' + node.relname === name
  }
  return Object.values(node).some((child) => references(child, name))
}

// Plain pg_dump output can have a random psql key. Dbmate also appends
// ledger SQL after the trailer. Only remove a matched framing pair, never
// interpret other psql commands or rewrite arbitrary lines in a SQL body.
function dumpSql(sql: string) {
  const start = /^(?:(?:[ \t]*--[^\n]*)?[ \t]*\r?\n)*\\restrict ([a-zA-Z0-9_]+)\r?\n/u.exec(sql)
  if (!start) return sql
  const body = sql.slice(start[0].length)
  const ends = [...body.matchAll(/^\\unrestrict ([a-zA-Z0-9_]+)\r?$/gmu)].filter((match) => match[1] === start[1])
  const end = ends[0]
  requireThat(ends.length === 1 && end, 'DUMP_FORMAT', 'Expected a single matching PostgreSQL dump trailer.')
  return body.slice(0, end.index) + body.slice(end.index + end[0].length)
}

/** Only read the snapshot. Never run SQL, JS configuration or build scripts
 * from the revision being inspected. Statement offsets are UTF-8 bytes. */
export async function show(root: string, table: string, at?: string) {
  const name = table.includes('.') ? table : 'public.' + table
  requireThat(name.split('.').length === 2 && name.split('.').every(Boolean), 'INVALID_TABLE', 'Expected schema.table')
  const source = at ? await snapshot(root, at) : undefined
  const sql = source ? await readText(root, source, schema) : utf8(await readFile(join(root, schema)), schema)
  const parsed = dumpSql(sql)
  const bytes = Buffer.from(parsed)
  const definitions: string[] = []
  for (const raw of (await parse(parsed)).stmts ?? []) {
    if (!references(raw.stmt, name)) continue
    const start = raw.stmt_location ?? 0
    const end = raw.stmt_len ? start + raw.stmt_len : bytes.length
    definitions.push(bytes.subarray(start, end).toString('utf8').trim().replace(/;$/u, '') + ';')
  }
  return { name, at: source?.commit ?? 'worktree', sha256: hash(sql), definitions }
}

export async function diff(root: string, table: string, from: string, to?: string) {
  const before = await show(root, table, from)
  const after = await show(root, table, to)
  return {
    name: after.name,
    from: before.at,
    to: after.at,
    removed: before.definitions.filter((sql) => !after.definitions.includes(sql)),
    added: after.definitions.filter((sql) => !before.definitions.includes(sql)),
  }
}
