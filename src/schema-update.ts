import { digest, type CacheSlot } from './artifact-io.js'

// A saved prefix must end at a transaction boundary that the caller has
// declared restartable. Accept only simple, fully qualified additive DDL.
// PostgreSQL still executes every new statement before any fact can be used.
export function additiveDDL(text: string) {
  if (!text || text.length > 65536 || Buffer.byteLength(text) !== text.length || !/^\s/u.test(text)) return
  const statements = text.trim().split(';')
  if (statements.pop() !== '' || !statements.length || statements.length > 64) return
  const created: string[] = []
  const changed: string[] = []
  const column = /^\s*[a-z_]\w{0,62}\s+(?:int|integer|int4|bigint|text|bool|boolean|uuid|date)(?:\s+not\s+null)?\s*$/iu
  for (const statement of statements) {
    const create = /^\s*create\s+table\s+public\.([a-z_]\w{0,60})\s*\(([^()]+)\)\s*$/iu.exec(statement)
    if (create?.[1] && create[2]?.split(',').every((c) => column.test(c))) {
      created.push(create[1].toLowerCase())
      continue
    }
    const add = /^\s*alter\s+table\s+public\.([a-z_]\w{0,62})\s+add\s+column\s+([^(),]+)$/iu.exec(statement)
    if (add?.[1] && add[2] && column.test(add[2])) {
      changed.push(add[1].toLowerCase())
      continue
    }
    const index =
      /^\s*create\s+(?:unique\s+)?index\s+[a-z_]\w{0,62}\s+on\s+public\.([a-z_]\w{0,62})\s*\(\s*[a-z_]\w{0,62}(?:\s*,\s*[a-z_]\w{0,62})*\s*\)\s*$/iu.exec(
        statement
      )
    if (!index?.[1]) return
    changed.push(index[1].toLowerCase())
  }
  return { created, changed }
}

export function incrementalImage(slot: CacheSlot, sql: string) {
  return {
    async read() {
      const data = await slot.read()
      if (!data || data.length <= 68) return
      const length = data.readUInt32LE(0)
      if (!length || length > sql.length) return
      const before = sql.slice(0, length)
      if (digest(before) !== data.toString('ascii', 4, 68)) return
      const image = data.subarray(68)
      if (length === sql.length) return image
      const tail = sql.slice(length)
      const end = before.trimEnd()
      // The final semicolon could be part of a line comment, or a psql
      // directive removed by executableSchema. Neither proves a SQL boundary.
      const line = end.slice(Math.max(end.lastIndexOf('\n'), end.lastIndexOf('\r')) + 1)
      if (!end.endsWith(';') || line.includes('--') || line.startsWith('\\') || !additiveDDL(tail)) return
      return { image, tail }
    },
    async write(image: Uint8Array) {
      const header = Buffer.alloc(68)
      header.writeUInt32LE(sql.length)
      header.write(digest(sql), 4, 'ascii')
      await slot.write(image, header)
    },
  }
}
