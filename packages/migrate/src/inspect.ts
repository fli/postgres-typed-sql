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

/** Only read the snapshot. Never run SQL, JS configuration or build scripts
 * from the revision being inspected. Statement offsets are UTF-8 bytes. */
export async function show(root: string, table: string, at?: string) {
  const name = table.includes('.') ? table : 'public.' + table
  requireThat(name.split('.').length === 2 && name.split('.').every(Boolean), 'INVALID_TABLE', 'Expected schema.table')
  const source = at ? await snapshot(root, at) : undefined
  const sql = source ? await readText(root, source, schema) : utf8(await readFile(join(root, schema)), schema)
  const bytes = Buffer.from(sql)
  const definitions: string[] = []
  for (const raw of (await parse(sql)).stmts ?? []) {
    if (!references(raw.stmt, name)) continue
    const start = raw.stmt_location ?? 0
    const end = raw.stmt_len ? start + raw.stmt_len : bytes.length
    definitions.push(bytes.subarray(start, end).toString('utf8').trim().replace(/;$/u, '') + ';')
  }
  return { name, at: source?.commit ?? 'worktree', sha256: hash(bytes), definitions }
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
