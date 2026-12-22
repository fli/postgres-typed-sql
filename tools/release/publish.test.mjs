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
import {
  compilerPeer,
  publishChannel,
  publishRelease,
  publishSelected,
  selectedPackage,
  selectRelease,
} from './publish.mjs'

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

test('a latest release verifies the archive first, reconciles both tags and makes retries read-only', async (t) => {
  const selection = { name: 'example', version: '1.0.0-beta.4', integrity: 'sha512-release', tarball: 'pkg.tgz' }
  const { version, integrity } = selection
  const old = '1.0.0-beta.3'
  let published = false
  const tags = { latest: old, beta: old }
  const time = { [old]: '2026-01-01', [version]: '2026-01-02' }
  const writes = []
  let waits = 0
  const timer = { now: () => 0, wait: () => waits++ }
  const base = await serveRegistry(t, (req, res) => {
    if (!published) return res.writeHead(404).end()
    if (req.url === '/example/' + version)
      return res.end(JSON.stringify({ name: selection.name, version, dist: { integrity } }))
    if (req.url !== '/example') return res.writeHead(400).end()
    res.end(JSON.stringify({ 'dist-tags': tags, time, versions: { [version]: { dist: { integrity } } } }))
  })
  const submit = (args) => {
    writes.push(args)
    if (args[0] === 'publish') {
      published = true
      tags[args[6]] = version
    } else {
      tags.beta = version
      throw new Error('Lost acknowledgement')
    }
  }
  const release = () => publishChannel(selection, 'latest', submit, base, timer)
  await assert.rejects(publishChannel(selection, 'other', submit, base, timer), /Unknown npm channel/u)
  assert.deepEqual(await release(), { result: 'confirmed', beta: true })
  assert.deepEqual(await release(), { result: 'already present', beta: true })
  assert.deepEqual(writes, [
    ['publish', 'pkg.tgz', '--access', 'public', '--provenance', '--tag', 'latest', '--registry', base],
    ['dist-tag', 'add', 'example@' + version, 'beta', '--registry', base],
  ])
  tags.beta = old
  let attempted = 0
  const refused = await publishChannel(
    selection,
    'latest',
    () => {
      attempted++
      throw new Error('Missing dist-tag permission')
    },
    base,
    timer
  )
  assert.deepEqual(refused, { result: 'already present', beta: false })
  assert.equal(attempted, 1)
  assert.ok(waits > 0)
  time[old] = '2026-01-03'
  await assert.rejects(release(), /newer or unknown beta/u)
  tags.latest = old
  await assert.rejects(release(), /Cannot verify latest/u)
  assert.equal(writes.length, 2)
  published = false
  assert.deepEqual(await publishChannel(selection, 'beta', submit, base, timer), { result: 'confirmed' })
  assert.equal(writes.length, 3)
  assert.equal(writes[2][6], 'beta')
})

test('primary tags must resolve to the selected bytes, including beta-only and stable releases', async (t) => {
  const timer = { wait: () => {} }
  const name = 'example'
  const integrity = 'sha512-release'
  const unexpected = () => assert.fail('an existing archive must not be resubmitted or retagged')
  let version, tags, bytes, reads
  const base = await serveRegistry(t, (req, res) => {
    if (req.url === '/' + name + '/' + version) return res.end(JSON.stringify({ name, version, dist: { integrity } }))
    reads++
    res.end(JSON.stringify({ 'dist-tags': tags, versions: { [version]: { dist: { integrity: bytes } } } }))
  })
  for (const channel of ['beta', 'latest']) {
    version = channel === 'beta' ? '1.0.0-beta.1' : '1.0.0'
    const publish = () => publishChannel({ name, version, integrity }, channel, unexpected, base, timer)
    tags = {}
    reads = 0
    bytes = integrity
    await assert.rejects(publish(), /Cannot verify/u)
    assert.ok(reads > 1)
    tags[channel] = '2.0.0'
    await assert.rejects(publish(), /Cannot verify/u)
    tags[channel] = version
    bytes = 'sha512-other'
    await assert.rejects(publish(), /Cannot verify/u)
    bytes = integrity
    assert.deepEqual(await publish(), { result: 'already present' })
  }
})

test('a partial paired release fails and retries only the missing tag on the original archive', async (t) => {
  const packages = ['compiler', 'migrate'].map((name, i) => ({
    name,
    version: '1.0.0-beta.' + (i + 1),
    integrity: 'sha512-' + name,
  }))
  const timer = { wait: () => {} }
  const tags = { compiler: {}, migrate: {} }
  for (const entry of packages) tags[entry.name].latest = entry.version
  const base = await serveRegistry(t, (req, res) => {
    const [, name, query] = req.url.split('/')
    const { version, integrity } = packages.find((entry) => entry.name === name)
    if (query === version) return res.end(JSON.stringify({ name, version, dist: { integrity } }))
    res.end(JSON.stringify({ 'dist-tags': tags[name], versions: { [version]: { dist: { integrity } } } }))
  })
  const attempts = []
  const lines = []
  const release = () =>
    publishRelease(
      packages,
      'latest',
      (args) => {
        attempts.push(args.slice(0, 4))
        if (attempts.length === 1) throw new Error('dist-tag denied')
        const [name, version] = args[2].split('@')
        tags[name].beta = version
      },
      (line) => lines.push(line),
      base,
      timer
    )
  await assert.rejects(release(), /Partial publication: beta not confirmed for compiler@1.0.0-beta.1\./u)
  assert.equal(lines.length, 2)
  assert.match(lines[1], /migrate.*verified under latest and beta/u)
  await release()
  await release()
  assert.deepEqual(
    attempts,
    [packages[0], packages[1], packages[0]].map(({ name, version }) => [
      'dist-tag',
      'add',
      name + '@' + version,
      'beta',
    ])
  )
})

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
