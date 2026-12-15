import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Buffer } from 'node:buffer'
import { fileURLToPath, URL } from 'node:url'
import { compilerPeer, publishSelected, selectedPackage, selectRelease } from './publish.mjs'

test('publication reconciles a lost response from the recorded archive and refuses different registry bytes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pts-registry-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const manifest = JSON.parse(
    await readFile(new URL('../../packages/postgres-typed-sql/package.json', import.meta.url))
  )
  const { name, version } = manifest
  const commit = 'b'.repeat(40)
  await mkdir(join(root, 'package'))
  await writeFile(join(root, 'package/package.json'), JSON.stringify({ name, version }))
  execFileSync('tar', ['-czf', 'compiler.tgz', 'package'], { cwd: root })
  execFileSync(process.execPath, [
    fileURLToPath(new URL('./package-receipt.mjs', import.meta.url)),
    'create',
    root,
    commit,
  ])
  const selection = selectedPackage(root, commit)
  let stored,
    count = 0
  const server = createServer(async (req, res) => {
    if (req.method === 'PUT') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      stored = Buffer.concat(chunks)
      count++
      // Close the transport after accepting the archive, before any acknowledgment.
      res.destroy()
      return
    }
    if (req.url !== '/' + name + '/' + version) {
      res.writeHead(400).end()
      return
    }
    if (!stored) {
      res.writeHead(404).end()
      return
    }
    const integrity = 'sha512-' + createHash('sha512').update(stored).digest('base64')
    res.end(JSON.stringify({ name, version, dist: { integrity } }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port + '/'
  const publish = () =>
    publishSelected(
      selection,
      async (path) => {
        await globalThis.fetch(base, {
          method: 'PUT',
          body: await readFile(path),
          signal: globalThis.AbortSignal.timeout(5000),
        })
      },
      base
    )
  assert.equal(await publish(), 'confirmed')
  assert.deepEqual(stored, await readFile(join(root, 'compiler.tgz')))
  assert.equal(await publish(), 'already present')
  stored = Buffer.from('other bytes')
  await assert.rejects(publish(), /different bytes/u)
  assert.equal(count, 1)
})

async function serveRegistry(t, respond) {
  const server = createServer(respond)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  return 'http://127.0.0.1:' + server.address().port + '/'
}

test('npm processing can outlast three minutes after an acknowledgment or a lost response', async (t) => {
  const selection = { name: 'example', version: '1.0.0', integrity: 'sha512-published' }
  let elapsed, writes
  const timer = {
    now: () => elapsed,
    wait: (ms) => {
      assert.ok(ms > 0 && ms <= 15000)
      elapsed += ms
    },
  }
  const base = await serveRegistry(t, (req, res) => {
    if (!writes || elapsed < 181000) return res.writeHead(404).end()
    res.end(JSON.stringify({ ...selection, dist: { integrity: selection.integrity } }))
  })
  for (const lost of [false, true]) {
    elapsed = 0
    writes = 0
    const publish = () =>
      publishSelected(
        selection,
        () => {
          writes++
          if (lost) throw new Error('Connection lost')
        },
        base,
        timer
      )
    assert.equal(await publish(), 'confirmed')
    assert.ok(elapsed >= 181000 && elapsed <= 196000)
    assert.equal(await publish(), 'already present')
    assert.equal(writes, 1)
  }
})

test('registry uncertainty stops at the deadline and never reissues a write', async (t) => {
  const selection = { name: 'example', version: '1.0.0', integrity: 'sha512-real' }
  let elapsed = 0,
    writes = 0,
    reads = 0
  const timer = {
    now: () => elapsed,
    wait: (ms) => {
      elapsed += ms
    },
  }
  const lost = new Error('Lost connection')
  const base = await serveRegistry(t, (_req, res) => {
    reads++
    elapsed += 250
    res.writeHead(404).end()
  })
  await assert.rejects(
    publishSelected(
      selection,
      () => {
        writes++
        throw lost
      },
      base,
      timer
    ),
    { message: /Reconcile the same receipt/u, cause: lost }
  )
  assert.equal(writes, 1)
  assert.ok(reads > 10 && reads < 40)
  assert.equal(elapsed, 360250) // the preflight GET precedes the deadline
})

test('a conflicting digest after submission stops polling immediately', async (t) => {
  const selection = { name: 'example', version: '1.0.0', integrity: 'sha512-real' }
  let writes = 0,
    reads = 0
  const base = await serveRegistry(t, (_req, res) => {
    reads++
    if (!writes) return res.writeHead(404).end()
    res.end(JSON.stringify({ ...selection, dist: { integrity: 'sha512-different' } }))
  })
  await assert.rejects(
    publishSelected(
      selection,
      () => {
        writes++
      },
      base
    ),
    /different bytes/u
  )
  assert.equal(writes, 1)
  assert.equal(reads, 2)
})

test('migration-only publication requires the exercised archives and never selects a compiler for upload', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pts-selection-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const commit = 'd'.repeat(40)
  const peer = compilerPeer()
  const folder = join(root, 'migrate')
  const manifest = JSON.parse(await readFile(new URL('../../packages/migrate/package.json', import.meta.url)))
  await mkdir(join(folder, 'package'), { recursive: true })
  await writeFile(
    join(folder, 'package/package.json'),
    JSON.stringify({ name: manifest.name, version: manifest.version, peerDependencies: { [peer.name]: peer.version } })
  )
  execFileSync('tar', ['-czf', 'migrate.tgz', 'package'], { cwd: folder })
  const receipt = fileURLToPath(new URL('./package-receipt.mjs', import.meta.url))
  execFileSync(process.execPath, [receipt, 'create', folder, commit, 'migrate'])
  const migration = selectedPackage(folder, commit, 'migrate')
  const proof = { compiler: 'sha512-verified', migration: migration.integrity }
  let visible = true
  const base = await serveRegistry(t, (req, res) => {
    if (!visible || req.url !== '/' + peer.name + '/' + peer.version) return res.writeHead(404).end()
    res.end(JSON.stringify({ ...peer, dist: { integrity: proof.compiler } }))
  })
  const choose = (checks) => selectRelease('migrate', root, commit, checks, base)
  assert.deepEqual(await choose(proof), [migration])
  await assert.rejects(choose({}), /peer check/u)
  await assert.rejects(choose({ ...proof, migration: 'other' }), /peer check/u)
  await assert.rejects(choose({ ...proof, compiler: 'other' }), /different bytes/u)
  visible = false
  await assert.rejects(choose(proof), /missing from npm/u)
  await assert.rejects(selectRelease('unknown', root, commit), /Unknown release/u)
  const fresh = join(root, 'postgres-typed-sql')
  await mkdir(join(fresh, 'package'), { recursive: true })
  await writeFile(join(fresh, 'package/package.json'), JSON.stringify(peer))
  execFileSync('tar', ['-czf', 'compiler.tgz', 'package'], { cwd: fresh })
  execFileSync(process.execPath, [receipt, 'create', fresh, commit])
  const compiler = selectedPackage(fresh, commit)
  assert.deepEqual(await selectRelease('compiler', root, commit), [compiler])
  assert.deepEqual(await selectRelease('both', root, commit), [compiler, migration])
})
