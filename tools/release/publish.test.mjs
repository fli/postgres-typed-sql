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
import { publishSelected, selectedPackage } from './publish.mjs'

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
