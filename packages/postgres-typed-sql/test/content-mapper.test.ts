import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { requestCompilation, openAnalysisSnapshot } from '../src/project.js'
import { requestPreparation } from '../src/compiler-server.js'
import { openImmutableProject } from '../src/reader.js'
import { workerMarker } from './worker-test-support.js'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openQueryProject } from '../src/project.js'

function mapper() {
  const process = spawn(globalThis.process.execPath, [new URL('../src/content-mapper.js', import.meta.url).pathname], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const exited = new Promise<void>((resolve) => process.once('exit', () => resolve()))
  let buffer = Buffer.alloc(0)
  let nextId = 0
  const pending = new Map<number, (value: unknown) => void>()
  process.stdout.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    while (true) {
      const end = buffer.indexOf('\r\n\r\n')
      if (end < 0) return
      const match = /Content-Length: (\d+)/iu.exec(buffer.subarray(0, end).toString())
      assert.ok(match?.[1])
      const size = Number(match[1])
      if (buffer.length < end + 4 + size) return
      const response = JSON.parse(buffer.subarray(end + 4, end + 4 + size).toString()) as {
        id: number
        result: unknown
        error?: unknown
      }
      buffer = buffer.subarray(end + 4 + size)
      if (response.error) assert.match(JSON.stringify(response.error), /"code":-32800/u)
      pending.get(response.id)?.(response.error ?? response.result)
      pending.delete(response.id)
    }
  })
  return {
    process,
    exited,
    request(method: string, params: unknown) {
      const id = nextId++
      const body = JSON.stringify({ jsonrpc: '2.0', id, method, params })
      const result = new Promise<unknown>((resolve) => pending.set(id, resolve))
      const header = `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n`
      process.stdin.write(header.slice(0, 7))
      process.stdin.write(header.slice(7) + body)
      return result
    },
    cancelTransform(params: unknown) {
      const id = nextId++
      const reply = new Promise<unknown>((resolve) => pending.set(id, resolve))
      const frame = (packet: unknown) => {
        const text = JSON.stringify(packet)
        return 'Content-Length: ' + Buffer.byteLength(text) + '\r\n\r\n' + text
      }
      process.stdin.write(
        frame({ jsonrpc: '2.0', id, method: 'transform', params }) +
          frame({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id } })
      )
      return reply
    },
    async close() {
      process.stdin.end()
      await exited
    },
  }
}

function result(value: unknown): { text: string; diagnostics?: unknown[] } {
  assert.ok(value && typeof value === 'object' && 'text' in value && typeof value.text === 'string')
  return value as { text: string; diagnostics?: unknown[] }
}

test(
  'real framed mapper uses unsaved buffers, reports recoverable diagnostics, refreshes schema, and closes projects',
  { timeout: 120000 },
  async () => {
    const client = mapper()
    const root = await mkdtemp(join(tmpdir(), 'typed-sql-mapper-'))
    const fileName = join(root, 'find.typed.sql')
    const schema = join(root, 'schema.sql')
    const config = join(root, 'postgres-typed-sql.config.mjs')
    const projectHandle = 'test-project'
    try {
      assert.deepEqual(await client.request('initialize', { positionEncodings: ['utf-16'] }), {
        positionEncoding: 'utf-16',
        diagnosticSource: 'postgres-typed-sql',
      })
      await writeFile(schema, 'create table widget (id integer primary key);')
      await writeFile(
        config,
        "export default {schema: ['schema.sql'], imports: {runtime:'postgres-typed-sql/adapters/node-postgres', scalars:'postgres-typed-sql/scalars'}}"
      )
      await writeFile(fileName, 'invalid saved text')
      const open = () =>
        client.request('openProject', {
          configFileName: join(root, 'tsconfig.json'),
          projectHandle,
          options: { config: './postgres-typed-sql.config.mjs' },
          compilerOptions: {},
        })
      await rm(schema)
      const failed = await open()
      assert.ok(failed && typeof failed === 'object' && 'configIdentity' in failed && failed.configIdentity)
      assert.ok('watchedFiles' in failed && Array.isArray(failed.watchedFiles) && failed.watchedFiles.includes(schema))
      const missing = result(
        await client.request('transform', { projectHandle, fileName, content: 'select id from widget' })
      )
      assert.ok(missing.diagnostics)
      assert.match(JSON.stringify(missing.diagnostics), /schema\.sql/u)
      await writeFile(schema, 'create table widget (id integer primary key);')
      const first = await open()
      const before = await readdir(root)
      const content = 'select id from widget where id = :id /* 雪 */'
      const transform = (content: string) => client.request('transform', { projectHandle, fileName, content })
      assert.match(result(await transform(content)).text, /resultKind: 'optional'/u)
      for (let index = 0; index < 7; index++)
        assert.equal(result(await transform('select from')).diagnostics?.length, 1)
      assert.equal(result(await transform(content)).diagnostics, undefined)
      assert.equal(await readFile(fileName, 'utf8'), 'invalid saved text')
      assert.deepEqual(await readdir(root), before)
      await writeFile(schema, 'create table widget (id integer);')
      const second = await open()
      assert.notDeepEqual(first, second)
      assert.match(result(await transform(content)).text, /resultKind: 'many'/u)
      const obsolete = transform(content)
      await client.request('closeProject', { projectHandle })
      assert.equal(result(await obsolete).diagnostics?.length, 1)
      assert.equal(result(await transform(content)).diagnostics?.length, 1)
    } finally {
      await client.close()
      await rm(root, { recursive: true, force: true })
    }
  }
)

for (const action of ['EOF then signal', 'close then signal', 'two signals', 'broken output'] as const) {
  test(`mapper waits for retiring workers during ${action}`, { timeout: 20000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'typed-sql-shutdown-'))
    const config = join(root, 'config.mjs')
    await writeFile(
      config,
      `import {writeFile,rename} from 'node:fs/promises';
process.removeAllListeners('disconnect'); process.on('SIGTERM',()=>{}); setInterval(()=>{},1000);
process.on('disconnect',()=>void writeFile(new URL('./retiring',import.meta.url),'yes'));
await writeFile(new URL('./pid.tmp',import.meta.url),String(process.pid));
await rename(new URL('./pid.tmp',import.meta.url),new URL('./started',import.meta.url));
await new Promise(()=>{}); export default {}`
    )
    const client = mapper()
    let pid: number | undefined
    try {
      await client.request('initialize', {})
      void client.request('openProject', {
        projectHandle: 'pending',
        configFileName: join(root, 'tsconfig.json'),
        options: { config },
      })
      pid = Number(await workerMarker(root, 'started'))
      assert.ok(Number.isSafeInteger(pid) && pid > 0)
      if (action === 'EOF then signal') client.process.stdin.end()
      else if (action === 'close then signal') void client.request('closeProject', { projectHandle: 'pending' })
      else if (action === 'two signals') client.process.kill('SIGTERM')
      else {
        client.process.stdout.destroy()
        void client.request('initialize', {})
      }
      await workerMarker(root, 'retiring')
      if (action !== 'broken output') client.process.kill('SIGTERM')
      await client.exited
      const workerPid = pid
      assert.throws(() => process.kill(workerPid, 0), /ESRCH/u)
    } finally {
      client.process.kill('SIGKILL')
      if (pid) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch (error) {
          assert.ok(error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH')
        }
      }
      await rm(root, { recursive: true, force: true })
    }
  })
}

test('noEmit exposes declarations with SQL ranges and live error recovery', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sql-mapper-declarations-'))
  const client = mapper()
  t.after(async () => {
    await client.close()
    await rm(root, { recursive: true, force: true })
  })
  await writeFile(join(root, 'postgres-typed-sql.config.mjs'), "export default {schema:'schema.sql'}")
  await writeFile(join(root, 'schema.sql'), 'create table widget(id integer primary key)')
  const projectHandle = 'types'
  const base = { projectHandle, configFileName: join(root, 'tsconfig.json') }
  const invalid = await client.request('openProject', {
    ...base,
    compilerOptions: { noEmit: false },
    options: { declarations: true },
  })
  assert.match(JSON.stringify(invalid), /requires noEmit/u)
  await client.request('openProject', { ...base, compilerOptions: { noEmit: true } })
  const transform = (content: string) =>
    client.request('transform', { projectHandle, fileName: join(root, 'get.typed.sql'), content })
  const error = result(await transform('select missing from widget'))
  assert.deepEqual((error.diagnostics?.[0] as { start: number })?.start, 7)
  const sql = 'select id as widget_id from widget where id=:widget_id'
  const out = result(await transform(sql)) as { text: string; mappings: number[][] }
  assert.match(out.text, /export declare const get/u)
  assert.doesNotMatch(out.text, /rowBounds:/u)
  assert.ok(out.mappings.some((span) => span[2] === sql.lastIndexOf('widget_id')))
})

test('prepared mapper watches the artifact, rejects stale buffers and reopens in emit mode', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sql-mapper-prepared-'))
  const client = mapper()
  t.after(async () => {
    await client.close()
    await rm(root, { recursive: true, force: true })
  })
  const config = join(root, 'postgres-typed-sql.config.mjs')
  const fileName = join(root, 'widget.typed.sql')
  const content = 'select id from widget where id=:id'
  await writeFile(config, "export default {schema:'schema.sql',cache:{deterministic:true}}")
  await writeFile(join(root, 'schema.sql'), 'create table widget(id integer primary key)')
  await writeFile(fileName, content)
  const project = await openQueryProject(config)
  const prepared = await project.prepare().finally(() => project.close())
  const receipt = await prepared.write(join(root, 'prepared.pts'))
  const projectHandle = 'prepared'
  const open = (noEmit: boolean, sha256 = receipt.sha256) =>
    client.request('openProject', {
      projectHandle,
      configFileName: join(root, 'tsconfig.json'),
      compilerOptions: { noEmit },
      options: { prepared: { file: 'prepared.pts', sha256 } },
    })
  const transform = async (text = content) =>
    result(await client.request('transform', { projectHandle, fileName, content: text }))
  const failed = await open(true, '0'.repeat(64))
  assert.ok(failed && typeof failed === 'object' && 'watchedFiles' in failed && Array.isArray(failed.watchedFiles))
  assert.ok(failed.watchedFiles.includes(receipt.file))
  assert.match(JSON.stringify(failed), /digest mismatch/u)
  await open(true)
  const types = await transform()
  assert.equal(types.text, prepared.declarations(fileName, content))
  assert.ok(!('mappings' in types))
  assert.match(JSON.stringify((await transform('select 1 as other')).diagnostics), /does not match/u)
  await open(false)
  assert.equal((await transform()).text, prepared.compile(fileName, content))
  await rm(config)
  const opened = await client.request('openProject', {
    projectHandle,
    configFileName: join(root, 'tsconfig.json'),
    compilerOptions: { noEmit: true },
    options: {
      immutable: {
        rootDir: '.',
        file: 'prepared.pts',
        sha256: receipt.sha256,
        configIdentity: prepared.configIdentity,
      },
    },
  })
  assert.deepEqual((opened as { watchedFiles: string[] }).watchedFiles, [receipt.file])
  assert.equal((await transform()).text, types.text)
  assert.match(JSON.stringify((await transform(content + ' ')).diagnostics), /does not match/u)
})

test(
  'watch compiler repairs its output and mapper handles saved, superseded and cancelled requests',
  {
    timeout: 60000,
    skip: process.platform === 'win32',
  },
  async (t) => {
    const root = await mkdtemp('/tmp/pts-live-')
    const socket = join(root, 'server.sock')
    const output = join(root, 'cache.pts')
    const config = join(root, 'postgres-typed-sql.config.mjs')
    const fileName = join(root, 'get.typed.sql')
    const content = 'select id from widget'
    await writeFile(config, "export default {schema:'schema.sql',cache:{deterministic:true}}")
    await writeFile(join(root, 'schema.sql'), 'create table widget(id integer primary key)')
    await writeFile(fileName, content)
    const server = spawn(
      process.execPath,
      [
        new URL('../src/cli.js', import.meta.url).pathname,
        'serve',
        '--root',
        root,
        '--socket',
        socket,
        '--output',
        output,
        '--watch',
        '--prewarm',
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] }
    )
    const done = once(server, 'exit')
    const client = mapper()
    t.after(async () => {
      await client.close()
      if (server.exitCode === null) server.kill('SIGTERM')
      await done
      await rm(root, { recursive: true, force: true })
    })
    await Promise.race([
      once(server.stdout, 'data'),
      done.then(() => {
        throw new Error('Compiler startup failed.')
      }),
    ])
    const request = () => requestPreparation(socket, config, output)
    const initial = await request()
    assert.match(initial.revision, /^[a-f0-9]{64}$/u)
    await writeFile(output, 'truncated')
    const restored = await request()
    assert.equal(restored.sha256, initial.sha256)
    const saved = await openImmutableProject(root, restored)
    const projectHandle = 'live'
    const opened = await client.request('openProject', {
      projectHandle,
      configFileName: join(root, 'tsconfig.json'),
      compilerOptions: { noEmit: true },
      options: { compiler: { socket, output }, latestOnly: true },
    })
    assert.ok(
      opened &&
        typeof opened === 'object' &&
        'watchedFiles' in opened &&
        Array.isArray(opened.watchedFiles) &&
        opened.watchedFiles.includes(output)
    )
    const transform = (text: string) =>
      client.request('transform', { projectHandle, fileName, content: text }).then(result)
    assert.equal((await transform(content)).text, saved.declarations(fileName, content))
    assert.match(
      JSON.stringify(await client.cancelTransform({ projectHandle, fileName, content: 'select 42 as answer' })),
      /-32800/u
    )
    const edit = 'select id as edited from widget'
    const [prior, next, twin] = await Promise.all([
      transform('select id as prior from widget'),
      transform(edit),
      transform(edit),
    ])
    assert.match(JSON.stringify(prior.diagnostics), /superseded/u)
    assert.match(next.text, /edited/u)
    assert.deepEqual(next, twin)
    assert.equal(await readFile(fileName, 'utf8'), content)
    const direct = (req: Parameters<typeof requestCompilation>[3], signal?: AbortSignal) =>
      requestCompilation(socket, config, output, req, signal)
    const original = await direct({ operation: 'archive' })
    assert.ok(original.archive)
    const frozen = await openAnalysisSnapshot(original.archive, original.revision, root)
    assert.equal((await frozen.analysis(fileName)).moduleText, saved.compile(fileName, content))
    const controller = new AbortController()
    const pending = direct({ operation: 'wait', revision: original.revision }, controller.signal)
    controller.abort()
    await assert.rejects(pending, /cancel/u)
    const subscription = direct({ operation: 'wait', revision: original.revision })
    const before = await readFile(output)
    const edited = await direct({
      operation: 'query',
      path: fileName,
      output: 'analysis',
      content: edit,
      revision: original.revision,
    })
    assert.equal(edited.analysis?.declarationText, next.text)
    assert.equal(edited.revision, original.revision)
    await assert.rejects(
      direct({ operation: 'query', path: join(root, 'unknown.typed.sql'), output: 'analysis' }),
      /does not match/u
    )
    await writeFile(fileName, edit)
    const changed = [{ path: fileName, sha256: createHash('sha256').update(edit).digest('hex') }]
    const updated = await direct({ operation: 'archive', changed })
    assert.notEqual(updated.revision, initial.revision)
    assert.equal((await subscription).revision, updated.revision)
    assert.deepEqual(await readFile(output), before)
    assert.ok(updated.archive)
    const archived = await openAnalysisSnapshot(updated.archive, updated.revision, root)
    assert.equal((await archived.analysis(fileName)).declarationText, next.text)
    assert.equal((await frozen.analysis(fileName)).declarationText, saved.declarations(fileName, content))
    await assert.rejects(
      direct({ operation: 'query', path: fileName, revision: initial.revision, output: 'analysis' }),
      /revision changed/u
    )
    await assert.rejects(
      direct({ operation: 'update', changed: [{ path: fileName, sha256: '1'.repeat(64) }] }),
      /digest mismatch/u
    )
    const fresh = await request()
    assert.notEqual(fresh.revision, initial.revision)
    assert.equal((await openImmutableProject(root, fresh)).declarations(fileName, edit), next.text)
  }
)
