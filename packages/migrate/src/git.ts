import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { migrations, prerequisites, environment, readHistory } from './history.js'
import { MigrationError, reason, requireThat, utf8 } from './io.js'

export interface Blob {
  mode: string
  oid: string
}
export type Files = Map<string, Blob>
export interface Snapshot {
  commit: string
  tree: string
  repository: string
  project: string
  whole: Files
  files: Files
}

export async function git(root: string, args: string[], input?: Buffer | string, index?: string): Promise<Buffer> {
  const env = { ...process.env }
  for (const key of [
    'GIT_INDEX_FILE',
    'GIT_WORK_TREE',
    'GIT_DIR',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_PREFIX',
  ])
    delete env[key]
  if (index) env.GIT_INDEX_FILE = index
  return new Promise((accept, reject) => {
    const command = execFile(
      'git',
      ['-C', root, '--no-replace-objects', ...args],
      { env, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 },
      (error, out) => (error ? reject(error) : accept(out))
    )
    command.stdin?.on('error', reject)
    command.stdin?.end(input)
  })
}

export async function revision(root: string, ref: string, type: 'commit' | 'tree' = 'commit') {
  return (await git(root, ['rev-parse', '--verify', '--end-of-options', ref + '^{' + type + '}'])).toString().trim()
}

export async function ancestor(root: string, base: string, head: string) {
  try {
    await git(root, ['merge-base', '--is-ancestor', base, head])
  } catch (error) {
    throw new MigrationError(
      'LOST_BASE',
      'The recorded original base must be an ancestor of the submitted revision and current main.',
      error
    )
  }
}

export async function filesAt(root: string, tree: string) {
  const files: Files = new Map()
  for (const entry of utf8Tree(await git(root, ['ls-tree', '--full-tree', '-r', '-z', tree]))) {
    const split = entry.indexOf('\t')
    const [mode, type, oid] = entry.slice(0, split).split(' ')
    const file = entry.slice(split + 1)
    requireThat(
      type === 'blob' &&
        oid &&
        (mode === '100644' || mode === '100755') &&
        !file.split('/').some((s) => !s || ['.', '..', '.git', 'node_modules'].includes(s.toLowerCase())),
      'UNSUPPORTED_TREE',
      'Expected an ordinary tracked file at ' + file
    )
    files.set(file, { mode, oid })
  }
  return files
}

function utf8Tree(raw: Buffer) {
  const text = raw.toString('utf8')
  requireThat(raw.equals(Buffer.from(text)), 'INVALID_PATH', 'Git paths must be UTF-8.')
  return text.split('\0').filter(Boolean)
}

export async function location(root: string) {
  const repository = await realpath((await git(root, ['rev-parse', '--show-toplevel'])).toString().trimEnd())
  const project = relative(repository, await realpath(root)) || '.'
  requireThat(
    project !== '..' && !project.startsWith('../'),
    'GIT_ROOT',
    'The project must be inside the Git worktree.'
  )
  return { repository, project }
}

export function prefixFor(project: string) {
  return project === '.' ? '' : project + '/'
}

// Only this package's query inventory and generated files belong to the
// database tool. All outside blobs stay in the full Git candidate.
export function projectFiles(whole: Files, project: string) {
  const prefix = prefixFor(project)
  if (!prefix) return whole
  const files: Files = new Map()
  for (const [name, blob] of whole) if (name.startsWith(prefix)) files.set(name.slice(prefix.length), blob)
  return files
}

export function replaceProject(whole: Files, project: string, files: Files) {
  const prefix = prefixFor(project)
  if (!prefix) return files
  const result = new Map(whole)
  for (const path of result.keys()) if (path.startsWith(prefix)) result.delete(path)
  for (const [path, blob] of files) result.set(prefix + path, blob)
  return result
}

export async function snapshot(root: string, ref: string): Promise<Snapshot> {
  const { repository, project } = await location(root)
  const commit = await revision(root, ref)
  const tree = await revision(root, commit, 'tree')
  const whole = await filesAt(repository, tree)
  return { commit, tree, repository, project, whole, files: projectFiles(whole, project) }
}

/** Read only migration files at a committed base, including data-only steps. */
export async function historyAt(root: string, source: Snapshot) {
  const files = new Map(
    [...source.files].filter(
      ([path]) => path === prerequisites || path === environment || path.startsWith(migrations + '/')
    )
  )
  const copy = await materialize(root, files)
  try {
    return await readHistory(copy.dir)
  } finally {
    await copy.close()
  }
}

export async function readBlob(root: string, blob: Blob) {
  return git(root, ['cat-file', 'blob', blob.oid])
}

export async function readText(root: string, source: Snapshot, path: string) {
  const blob = source.files.get(path)
  requireThat(blob, 'MISSING_FILE', path + ' is absent from ' + source.commit)
  return utf8(await readBlob(root, blob), path)
}

export async function storeBlob(root: string, bytes: Buffer | string): Promise<Blob> {
  const oid = (await git(root, ['hash-object', '-w', '--stdin'], bytes)).toString().trim()
  return { oid, mode: '100644' }
}

// No ref, checkout, worktree or commit. Only a private index and Git objects.
export async function storeTree(root: string, files: Files) {
  const tmp = await mkdtemp('/tmp/pts-index-')
  const index = join(tmp, 'index')
  try {
    const entries = [...files].map(([name, b]) => `${b.mode} ${b.oid}\t${name}\0`).join('')
    await git(root, ['read-tree', '--empty'], undefined, index)
    await git(root, ['update-index', '-z', '--index-info'], entries, index)
    const tree = (await git(root, ['write-tree'], undefined, index)).toString().trim()
    const actual = await filesAt(root, tree)
    requireThat(
      actual.size === files.size && [...files].every(([file, b]) => same(b, actual.get(file))),
      'TREE_CHANGED',
      'Git could not preserve the exact prepared files.'
    )
    return tree
  } finally {
    await rm(tmp, { force: true, recursive: true })
  }
}

function same(a: Blob | undefined, b: Blob | undefined) {
  return a?.mode === b?.mode && a?.oid === b?.oid
}

export async function mergeFiles(
  root: string,
  base: Snapshot,
  source: Snapshot,
  head: Snapshot,
  managed: (path: string) => boolean
) {
  const files = new Map(head.whole)
  for (const path of new Set([...base.whole.keys(), ...source.whole.keys()])) {
    const original = base.whole.get(path),
      proposed = source.whole.get(path),
      current = head.whole.get(path)
    if (managed(path) || same(original, proposed) || same(current, proposed)) continue
    if (same(original, current)) {
      if (proposed) files.set(path, proposed)
      else files.delete(path)
      continue
    }
    requireThat(
      original && proposed && current && original.mode === proposed.mode && current.mode === original.mode,
      'SOURCE_CONFLICT',
      'Resolve the conflicting edits to ' + path + ' before submitting.'
    )
    try {
      const merged = await git(root, ['merge-file', '--object-id', '-p', current.oid, original.oid, proposed.oid])
      files.set(path, { ...(await storeBlob(root, merged)), mode: original.mode })
    } catch (error) {
      throw new MigrationError('SOURCE_CONFLICT', 'Conflicting edits to ' + path + ' — ' + reason(error), error)
    }
  }
  return files
}

// Read Git bytes directly. Archive attributes, smudge filters and unrelated
// local edits must not select a different candidate. Bound peak batch memory.
export async function materialize(root: string, files: Files) {
  const dir = await realpath(await mkdtemp('/tmp/pts-tree-'))
  const close = () => rm(dir, { recursive: true, force: true })
  try {
    const entries = [...files]
    for (let i = 0; i < entries.length; i += 64) {
      const batch = entries.slice(i, i + 64)
      const bytes = await git(root, ['cat-file', '--batch'], batch.map(([, b]) => b.oid + '\n').join(''))
      let offset = 0
      for (const [path, blob] of batch) {
        const end = bytes.indexOf(10, offset)
        const [oid, type, length] = bytes.toString('ascii', offset, end).split(' ')
        const size = Number(length)
        requireThat(
          oid === blob.oid &&
            type === 'blob' &&
            Number.isSafeInteger(size) &&
            end >= offset &&
            end + size + 1 < bytes.length,
          'GIT_BLOB',
          'Invalid blob for ' + path
        )
        const file = join(dir, path)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, bytes.subarray(end + 1, end + size + 1), { mode: parseInt(blob.mode, 8), flag: 'wx' })
        offset = end + size + 2
      }
    }
    await mkdir(join(dir, 'node_modules'), { recursive: true })
    const compiler = resolve(dirname(fileURLToPath(import.meta.resolve('postgres-typed-sql/project'))), '..')
    await symlink(compiler, join(dir, 'node_modules/postgres-typed-sql'), 'dir')
    return { dir, close }
  } catch (error) {
    await close()
    throw error
  }
}

export async function captureFile(root: string, files: Files, dir: string, path: string) {
  files.set(path, await storeBlob(root, await readFile(join(dir, path))))
}
