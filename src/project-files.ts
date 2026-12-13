import { isUtf8 } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import type { QueryProject } from './query-project.js'
import { digest } from './artifact-io.js'
import { verifyInBatches } from './verify-inputs.js'

// Pair the inventory reads around a single scan. Standalone sources() still
// verifies configuration on both sides of the worker call.
export type ScanBoundary = 'start' | 'end'
export const inventoryReaders = new WeakMap<QueryProject, (phase: ScanBoundary) => Promise<readonly string[]>>()
export function inventoryAt(project: QueryProject, phase: ScanBoundary) {
  return inventoryReaders.get(project)?.(phase) ?? project.sources()
}

export interface Reader {
  paths(): string[]
  verify(index: number, content: Uint8Array): void
  read(index: number, content: string, declarations: boolean): string
}
interface Binding {
  Reader: new (bytes: Buffer, identity: string) => Reader
  inventory?(roots: readonly string[], ignored: string[]): string[]
  hashSources?(paths: readonly string[]): Promise<string[]>
}

export function nativeReader(): Binding | undefined {
  const addon = process.env.POSTGRES_TYPED_SQL_READER
  if (!addon) return
  if (!isAbsolute(addon) || !addon.endsWith('.node'))
    throw new Error('POSTGRES_TYPED_SQL_READER requires an absolute .node path.')
  return createRequire(import.meta.url)(addon)
}

// The native path is optional. On filesystem errors use the same ordered
// diagnostics as the portable path, including for invalid text and directories.
export async function sourceHashes(paths: readonly string[]) {
  const hash = nativeReader()?.hashSources
  if (hash && paths.length >= 32) {
    const hashes = await hash(paths).catch(() => undefined)
    if (hashes?.length === paths.length && hashes.every((h) => /^[0-9a-f]{64}$/u.test(h)))
      return new Map(paths.map((p, i) => [p, hashes[i] ?? '']))
  }
  const hashes = new Map<string, string>()
  await verifyInBatches(paths, async (path) => {
    const bytes = await readFile(path)
    if (!isUtf8(bytes)) throw new Error('Invalid UTF-8 SQL input: ' + path)
    hashes.set(path, digest(bytes))
  })
  return hashes
}
