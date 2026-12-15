import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export class MigrationError extends Error {
  readonly code: string
  readonly details?: Readonly<Record<string, unknown>>
  constructor(code: string, message: string, cause?: unknown, details?: Readonly<Record<string, unknown>>) {
    super(message, { cause })
    this.name = 'MigrationError'
    this.code = code
    this.details = details
  }
}

export function requireThat(
  ok: unknown,
  code: string,
  message: string,
  details?: Readonly<Record<string, unknown>>
): asserts ok {
  if (!ok) throw new MigrationError(code, message, undefined, details)
}

export function reason(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export function hash(value: string | Uint8Array) {
  return createHash('sha256').update(value).digest('hex')
}

export function identity(value: unknown) {
  return hash(JSON.stringify(value))
}

export function utf8(bytes: Buffer, file: string) {
  const sql = bytes.toString('utf8')
  requireThat(
    Buffer.from(sql).equals(bytes) && !sql.includes('\0') && !sql.startsWith('\uFEFF'),
    'INVALID_TEXT',
    `${file} requires UTF-8 SQL without a BOM or null bytes`
  )
  return sql
}

export function missing(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

export async function optionalFile(path: string) {
  try {
    requireThat((await lstat(path)).isFile(), 'INVALID_FILE', `Expected a regular file at ${path}`)
    return await readFile(path)
  } catch (error) {
    if (missing(error)) return undefined
    throw error
  }
}

export async function atomicWrite(file: string, bytes: string | Buffer) {
  const dir = dirname(file)
  await mkdir(dir, { recursive: true })
  const temp = join(dir, '.' + randomUUID() + '.tmp')
  try {
    await writeFile(temp, bytes, { flag: 'wx' })
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
}

/** Bound outstanding file descriptors while preserving the ordered input. */
export async function inBatches<T, U>(values: readonly T[], work: (value: T) => Promise<U>) {
  const results: U[] = []
  for (let i = 0; i < values.length; i += 32) results.push(...(await Promise.all(values.slice(i, i + 32).map(work))))
  return results
}
