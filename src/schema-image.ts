// Private format bound to the pinned PGlite / Emscripten implementation.
// A cache slot verifies the complete byte stream against its checksum
// before we touch the filesystem. A changed layout forces a fresh bootstrap.
const root = '/pglite/data'
const block = 64 * 1024
const zero = Buffer.alloc(block)
const version = 'pts-memfs-1'

interface Node {
  mode: number
  usedBytes: number
  mtime: number
  contents: Uint8Array | Int8Array | null
}
interface FileSystem {
  readdir(path: string): string[]
  lookupPath(path: string): { node: Node }
  create(path: string, mode: number): Node
  mkdir(path: string, mode: number): Node
  isDir(mode: number): boolean
  isFile(mode: number): boolean
  quit(): void
}
export interface DatabaseModule {
  readonly FS: FileSystem
}

type Entry = [path: string, mode: number, modified: number, length: number, blocks?: number[]]

// Re-checkpointing an appended schema must not fault every old file into
// writable storage. Both reads and writes retire this entry immediately.
const untouched = new WeakMap<Node, { length: number; pages: number[]; data: Uint8Array }>()

// The caller checkpoints PostgreSQL and holds exclusive access until all
// views have been copied into the snapshot. Avoid Blob and tar copies.
export function captureSchema(fs: FileSystem) {
  const entries: Entry[] = []
  const chunks: Uint8Array[] = []
  function visit(directory: string) {
    for (const name of fs.readdir(root + directory)) {
      if (name === '.' || name === '..') continue
      const path = directory + '/' + name
      const node = fs.lookupPath(root + path).node
      if (fs.isDir(node.mode)) {
        entries.push([path, node.mode, node.mtime, -1])
        visit(path)
        continue
      }
      const length = node.usedBytes
      const original = untouched.get(node)
      if (original && original.length === length && fs.isFile(node.mode)) {
        entries.push([path, node.mode, node.mtime, length, original.pages])
        chunks.push(original.data)
        continue
      }
      if (
        !fs.isFile(node.mode) ||
        !Number.isSafeInteger(length) ||
        length < 0 ||
        (length &&
          (!(node.contents instanceof Uint8Array || node.contents instanceof Int8Array) ||
            node.contents.byteLength < length))
      ) {
        throw new Error('Unsupported schema image entry.')
      }
      const data = node.contents && new Uint8Array(node.contents.buffer, node.contents.byteOffset, length)
      const pages: number[] = []
      entries.push([path, node.mode, node.mtime, length, pages])
      if (!data) continue
      for (let offset = 0; offset < length; offset += block) {
        const part = data.subarray(offset, Math.min(length, offset + block))
        if (part.length === block && zero.equals(part)) continue
        pages.push(offset)
        chunks.push(part)
      }
    }
  }
  visit('')
  return Buffer.concat([Buffer.from(JSON.stringify([version, entries]) + '\n'), ...chunks])
}

function invalid(): never {
  throw new Error('Invalid embedded database checkpoint.')
}

// Install the directory eagerly so normal PG stat and rename calls work.
// Materialize a private writable buffer only when a file is first touched.
// The backing image itself is never handed to a writable MEMFS operation.
export function mountSchema(fs: FileSystem, image: Uint8Array) {
  const end = image.indexOf(10)
  if (end < 0 || end > 64 * 1024 * 1024) invalid()
  const [v, entries]: [string, Entry[]] = JSON.parse(Buffer.from(image.subarray(0, end)).toString())
  if (v !== version || !Array.isArray(entries)) invalid()
  fs.mkdir(root, 0o700)
  let cursor = end + 1
  let foundVersion = false
  for (const [path, mode, mtime, length, pages] of entries) {
    if (
      typeof path !== 'string' ||
      !path.startsWith('/') ||
      path
        .slice(1)
        .split('/')
        .some((p) => !p || p === '.' || p === '..' || p.includes('\\') || p.includes('\0')) ||
      !Number.isInteger(mode) ||
      !Number.isFinite(mtime) ||
      !Number.isSafeInteger(length) ||
      length < -1 ||
      length > 2 ** 31 - 1
    )
      invalid()
    if (length === -1) {
      if (!fs.isDir(mode) || pages !== undefined) invalid()
      fs.mkdir(root + path, mode)
      continue
    }
    if (!fs.isFile(mode) || !Array.isArray(pages)) invalid()
    const start = cursor
    let previous = -1
    for (const offset of pages) {
      if (!Number.isSafeInteger(offset) || offset % block || offset <= previous || offset >= length) invalid()
      cursor += Math.min(block, length - offset)
      previous = offset
    }
    if (cursor > image.byteLength) invalid()
    const node = fs.create(root + path, mode)
    if (node.usedBytes !== 0 || node.contents !== null) invalid()
    node.usedBytes = length
    node.mtime = mtime
    if (path === '/PG_VERSION') foundVersion = true
    if (!length) continue
    untouched.set(node, { length, pages, data: image.subarray(start, cursor) })
    function install(value: Uint8Array | null) {
      untouched.delete(node)
      Object.defineProperty(node, 'contents', { value, configurable: true, writable: true, enumerable: true })
    }
    Object.defineProperty(node, 'contents', {
      configurable: true,
      enumerable: true,
      get() {
        const contents = new Uint8Array(length)
        let from = start
        for (const offset of pages) {
          const to = from + Math.min(block, length - offset)
          contents.set(image.subarray(from, to), offset)
          from = to
        }
        install(contents)
        return contents
      },
      set: install,
    })
  }
  if (!foundVersion || cursor !== image.byteLength) invalid()
}

export function schemaFilesystem(image: Uint8Array) {
  let database: { Module: DatabaseModule }
  return {
    async init(pg: typeof database, emscriptenOpts: unknown) {
      database = pg
      return { emscriptenOpts }
    },
    async initialSyncFs() {
      mountSchema(database.Module.FS, image)
    },
    async syncToFs() {},
    async closeFs() {
      database.Module.FS.quit()
    },
  }
}
