import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'

export function portablePath(root: string, file: string): string {
  return relative(root, file).split(sep).join('/')
}

export function digest(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

export async function publish(path: string, bytes: Uint8Array | readonly Uint8Array[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

// One replaceable slot per config and payload kind. A concurrent producer
// can evict a result but readers only see a complete old or new generation.
export function cacheSlot(
  directory: string,
  scope: string,
  identity: string,
  kind:
    | 'schema'
    | 'queries'
    | 'modules'
    | 'catalog'
    | 'validated'
    | 'facts'
    | 'outputs'
    | 'relations'
    | 'block'
    | 'costs'
) {
  const path = join(directory, `${digest(scope)}.${kind}`)
  const prefix = Buffer.from(`pts-1 ${identity} `)
  return {
    async read() {
      try {
        const file = await readFile(path)
        if (!file.subarray(0, prefix.length).equals(prefix)) return
        const payload = file.subarray(prefix.length + 65)
        if (
          file[prefix.length + 64] === 10 &&
          digest(payload) === file.toString('ascii', prefix.length, prefix.length + 64)
        )
          return payload
      } catch {
        // A local cache is disposable. Normal compilation remains available.
      }
      return
    },
    async write(payload: Uint8Array, header?: Uint8Array) {
      try {
        // A checkpoint can be hundreds of MiB. Hash and write the existing
        // parts directly, retaining the same atomic, checksummed file format.
        const hash = createHash('sha256')
        if (header) hash.update(header)
        const checksum = Buffer.from(hash.update(payload).digest('hex') + '\n')
        const parts = header ? [prefix, checksum, header, payload] : [prefix, checksum, payload]
        await publish(path, payload.byteLength >= 1024 * 1024 ? parts : Buffer.concat(parts))
      } catch {
        // Read-only installations and full disks must still be able to analyze.
      }
    },
  }
}

export type CacheSlot = ReturnType<typeof cacheSlot>

/** Only remove recognized cache entries under the configured trusted cache root. */
export async function pruneCache(directory: string, olderThanDays: number) {
  if (!Number.isSafeInteger(olderThanDays) || olderThanDays < 1) throw new Error('Expected a positive number of days.')
  const cutoff = Date.now() - olderThanDays * 86400000
  let files = 0,
    bytes = 0
  async function visit(current: string, depth: number): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const entry of entries) {
      const path = join(current, entry.name)
      if (
        entry.isDirectory() &&
        ((depth === 0 && (entry.name === 'statements' || entry.name === 'blocks')) ||
          (depth === 1 && /^[0-9a-f]{2}$/u.test(entry.name)))
      ) {
        await visit(path, depth + 1)
      }
      if (
        !entry.isFile() ||
        !/^[0-9a-f]{64}\.(?:queries|schema|modules|catalog|validated|facts|outputs|relations|block|journal|costs)$/u.test(
          entry.name
        )
      )
        continue
      const handle = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return undefined
      })
      if (!handle) continue
      try {
        const info = await handle.stat()
        if (info.mtimeMs >= cutoff) continue
        const header = Buffer.alloc(136)
        await handle.read(header, 0, header.length, 0)
        if (!/^pts-1 [0-9a-f]{64} [0-9a-f]{64}\n$/u.test(header.toString('ascii'))) continue
        await rm(path, { force: true })
        files++
        bytes += info.size
      } finally {
        await handle.close()
      }
    }
  }
  await visit(directory, 0)
  return { files, bytes }
}
