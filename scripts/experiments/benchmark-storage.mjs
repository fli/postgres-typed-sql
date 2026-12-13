// Compare full, independently checksummed admission and a checked lookup.
// The SQLite copy is disposable and never becomes a compiler cache.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { relative, resolve, join, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { openImmutableProject } from '../../dist/reader.js'

const [rootArg, file, expected, configIdentity, addon] = process.argv.slice(2)
assert(rootArg && file && expected && configIdentity)
const root = resolve(rootArg)
const key = (path) => relative(root, path).split(sep).join('/')
const hash = (data) => createHash('sha256').update(data).digest('hex')
const receipt = { file, sha256: expected, configIdentity }
delete process.env.POSTGRES_TYPED_SQL_READER
const project = await openImmutableProject(root, receipt)
const first = project.sources[0]
assert(first)
const sql = await readFile(first, 'utf8')
const expectedText = project.declarations(first, sql)
const dir = await mkdtemp(join(tmpdir(), 'pts-storage-'))
const sqlite = join(dir, 'project.db')
try {
  const writer = new DatabaseSync(sqlite)
  try {
    writer.exec(
      'CREATE TABLE entries(path TEXT PRIMARY KEY, sha TEXT NOT NULL, types TEXT NOT NULL, runtime TEXT NOT NULL) WITHOUT ROWID; CREATE TABLE identity(id TEXT); BEGIN'
    )
    writer.prepare('INSERT INTO identity VALUES(?)').run(configIdentity)
    const insert = writer.prepare('INSERT INTO entries VALUES(?,?,?,?)')
    for (const path of project.sources) {
      const text = await readFile(path, 'utf8')
      insert.run(key(path), hash(text), project.declarations(path, text), project.compile(path, text))
    }
    writer.exec('COMMIT')
  } finally {
    writer.close()
  }
  const dbHash = hash(await readFile(sqlite))
  const samples = { pack: [], sqlite: [], sqliteIndex: [], ...(addon ? { rust: [] } : {}) }
  for (let i = 0; i < 20; i++) {
    const order = Object.keys(samples)
    for (const name of order.slice(i % order.length).concat(order.slice(0, i % order.length))) {
      delete process.env.POSTGRES_TYPED_SQL_READER
      if (name === 'rust') process.env.POSTGRES_TYPED_SQL_READER = resolve(addon)
      const start = performance.now()
      let result
      if (name.startsWith('sqlite')) {
        assert.equal(hash(await readFile(sqlite)), dbHash)
        const reader = new DatabaseSync(sqlite, { readOnly: true })
        try {
          assert.equal(reader.prepare('select id from identity').get().id, configIdentity)
          if (name === 'sqliteIndex') {
            const entries = reader
              .prepare(
                'select path,sha,length(cast(types as blob)) as declBytes,length(cast(runtime as blob)) as runtimeBytes from entries'
              )
              .all()
            const paths = new Set()
            for (const row of entries) {
              const absolute = resolve(root, row.path)
              assert.equal(key(absolute), row.path)
              assert.match(row.sha, /^[a-f0-9]{64}$/u)
              assert(row.declBytes > 0 && row.runtimeBytes > 0)
              paths.add(absolute)
            }
            assert.equal(paths.size, project.sources.length)
          }
          result = reader.prepare('select types from entries where path=? AND sha=?').get(key(first), hash(sql)).types
        } finally {
          reader.close()
        }
      } else result = (await openImmutableProject(root, receipt)).declarations(first, sql)
      samples[name].push(performance.now() - start)
      assert.equal(result, expectedText)
    }
  }
  for (const [name, times] of Object.entries(samples)) {
    times.sort((a, b) => a - b)
    process.stdout.write(
      JSON.stringify({
        name,
        count: project.sources.length,
        bytes: (await stat(name.startsWith('sqlite') ? sqlite : file)).size,
        n: times.length,
        p50: times[9],
        p95: times[18],
      }) + '\n'
    )
  }
} finally {
  await rm(dir, { recursive: true, force: true })
}
