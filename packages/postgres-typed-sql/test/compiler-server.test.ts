import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { requestPreparation } from '../src/compiler-server.js'
import { openPreparedProject } from '../src/project.js'

test(
  'persistent preparation serializes callers, refreshes dependencies and recovers after invalid edits',
  { timeout: 60000, skip: process.platform === 'win32' },
  async (t) => {
    const root = await mkdtemp('/tmp/pts-compiler-')
    const socket = join(root, 'worker.sock')
    const output = join(root, 'saved.pts')
    const config = join(root, 'postgres-typed-sql.config.mjs')
    const source = join(root, 'get.typed.sql')
    const schema = join(root, 'schema.sql')
    const sql = 'select id from example'
    await writeFile(config, "export default {schema:'schema.sql',cache:{deterministic:true}}")
    await writeFile(schema, 'create table example(id int)')
    await writeFile(source, sql)
    const server = spawn(
      process.execPath,
      [
        fileURLToPath(new URL('../src/cli.js', import.meta.url)),
        'serve',
        '--root',
        root,
        '--socket',
        socket,
        '--output',
        output,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] }
    )
    const done = once(server, 'exit')
    t.after(async () => {
      if (server.exitCode === null) server.kill('SIGTERM')
      await done
      await rm(root, { recursive: true, force: true })
    })
    await Promise.race([
      once(server.stdout, 'data'),
      done.then(() => {
        throw new Error('Compiler server exited during startup.')
      }),
    ])
    const run = () => requestPreparation(socket, config, output)
    const [a, b] = await Promise.all([run(), run()])
    assert.equal(a.sha256, b.sha256)
    assert.equal(a.misses + b.misses, 1)
    await assert.rejects(requestPreparation(socket, config, join(root, 'elsewhere')), /does not match/u)
    const before = await openPreparedProject(config, a)
    await writeFile(schema, 'create table example(id text)')
    const c = await run()
    assert.notEqual(c.sha256, a.sha256)
    const after = await openPreparedProject(config, c)
    assert.notEqual(before.declarations(source, sql), after.declarations(source, sql))
    await writeFile(source, 'select missing from example')
    await assert.rejects(run(), /missing/u)
    await writeFile(source, sql)
    assert.equal((await run()).sha256, c.sha256)
  }
)
