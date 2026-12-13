import assert from 'node:assert/strict'
import test from 'node:test'
import { createAnalysisDatabase } from '../src/engine.js'
import { cacheSlot, digest } from '../src/artifact-io.js'
import { incrementalImage } from '../src/schema-update.js'
import { captureSchema, mountSchema, type DatabaseModule } from '../src/schema-image.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('on-demand database files are isolated, restartable and recover from incomplete images', async () => {
  const images: (Uint8Array | undefined)[] = []
  const slots = [0, 1].map((i) => ({
    read: async () => images[i],
    write: async (data: Uint8Array) => {
      images[i] = data
    },
  }))
  const reads: string[] = []
  const open = async (files: string[]) =>
    createAnalysisDatabase({
      schemaFiles: files,
      schemaCache: slots,
      readSchemaFile: async (path) => {
        reads.push(path)
        return path === 'base'
          ? "create table widget(id int primary key, title text); insert into widget values(1,'first')"
          : "insert into widget values(2,'second')"
      },
    })
  const check = async (files: string[], expected: number, mutate = false) => {
    const db = await open(files)
    try {
      const rows = await db.query<{ n: number }>('select count(*)::int as n from widget')
      assert.equal(rows.rows[0]?.n, expected)
      if (mutate) await db.query('delete from widget')
    } finally {
      await db.close()
    }
  }
  await check(['base'], 1)
  assert.ok(images[0])
  const original = digest(images[0])
  reads.length = 0
  await check(['base'], 1, true)
  await check(['base'], 1)
  assert.deepEqual(reads, [])
  assert.equal(digest(images[0]), original)
  await check(['base', 'more'], 2)
  assert.deepEqual(reads, ['more'])
  assert.ok(images[1])
  reads.length = 0
  await check(['base', 'more'], 2, true)
  assert.deepEqual(reads, [])
  images[1] = images[1].subarray(0, images[1].length - 1)
  await check(['base', 'more'], 2)
  assert.deepEqual(reads, ['more'])
  images[0] = Buffer.from('malformed')
  await check(['base'], 1)
  assert.deepEqual(reads, ['more', 'base'])
})

test('incremental images execute only a verified, restartable suffix and replay on other changes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pts-image-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const slot = cacheSlot(root, 'test', digest('test'), 'schema')
  async function check(sql: string, expectReplay: boolean, expected: string[]) {
    let reads = 0
    const db = await createAnalysisDatabase({
      schemaFiles: ['schema.sql'],
      schemaCache: [incrementalImage(slot, sql)],
      readSchemaFile: async () => {
        reads++
        return sql
      },
    })
    try {
      const { rows } = await db.query<{ name: string }>(
        "select column_name as name from information_schema.columns where table_schema='public' and table_name='widget' order by ordinal_position"
      )
      assert.deepEqual(
        rows.map((row) => row.name),
        expected
      )
      assert.equal(reads, expectReplay ? 1 : 0)
    } finally {
      await db.close()
    }
  }
  const base = 'create table public.widget(id int);'
  await check(base, true, ['id'])
  const grown =
    base + '\nalter table public.widget add column name text; create index widget_name on public.widget(name);'
  await check(grown, false, ['id', 'name'])
  await check(grown, false, ['id', 'name'])
  await check(grown + '\nalter table public.widget drop column id;', true, ['name'])
  await check(base.replace('id int', 'title text'), true, ['title'])
  await check(base, true, ['id'])
  for (const suffix of [
    'create table public.x(id int);',
    '\ncreate table x(id int);',
    '\nbegin;',
    '\ncreate table public.x(id int default 1);',
    '\ncreate table public.x(id int); drop table public.widget;',
  ]) {
    assert.equal(await incrementalImage(slot, base + suffix).read(), undefined)
  }
  const commented = base + ' -- ignored;'
  await incrementalImage(slot, commented).write(Buffer.from('ignored'))
  assert.equal(await incrementalImage(slot, commented + ' create table public.shadow(id int);').read(), undefined)
})

test('saving a second checkpoint keeps untouched sparse files lazy and captures private writes', () => {
  type Fs = DatabaseModule['FS']
  const files = new Map<string, ReturnType<Fs['create']>>()
  const fs: Fs = {
    readdir: () => [...files.keys()].map((path) => path.slice(path.lastIndexOf('/') + 1)),
    lookupPath(path) {
      const node = files.get(path)
      assert.ok(node)
      return { node }
    },
    create(path, mode) {
      const node = { mode, mtime: 0, usedBytes: 0, contents: null }
      files.set(path, node)
      return node
    },
    mkdir: () => ({ mode: 0o40700, mtime: 0, usedBytes: 0, contents: null }),
    isDir: (mode) => !!(mode & 0o40000),
    isFile: (mode) => !!(mode & 0o100000),
    quit() {},
  }
  const path = '/pglite/data/PG_VERSION'
  const length = 2 * 65536 + 1
  const initial = fs.create(path, 0o100600)
  initial.usedBytes = length
  initial.contents = new Uint8Array(length)
  initial.contents[65536] = 17
  initial.contents[length - 1] = 1
  const old = captureSchema(fs)
  assert.ok(old.length < length)
  mountSchema(fs, old)
  const node = fs.lookupPath(path).node
  assert.deepEqual(captureSchema(fs), old)
  assert.ok(Object.getOwnPropertyDescriptor(node, 'contents')?.get)
  assert.ok(node.contents)
  assert.equal(node.contents[65536], 17)
  assert.equal(node.contents[0], 0)
  node.contents[0] = 37
  const edited = captureSchema(fs)
  mountSchema(fs, edited)
  assert.equal(fs.lookupPath(path).node.contents?.[0], 37)
  mountSchema(fs, old)
  assert.equal(fs.lookupPath(path).node.contents?.[0], 0)
})
