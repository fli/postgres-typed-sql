import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { chmod, rm, stat } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { withClient } from '../src/database.js'
import { refresh } from '../src/revision.js'
import { failure, fixture } from './fixtures.js'

test('the native database is reclaimed even when a development session is killed', { timeout: 30000 }, async (t) => {
  const { root, write } = await fixture(t)
  await write('db/migrations/000001_tags.sql', 'CREATE TABLE tags (id integer)')
  const app = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {refresh} from '${new URL('../src/revision.js', import.meta.url).href}'
    await refresh({root:process.cwd()}, r=>r.withDatabase(async({url})=>{
      process.stdout.write(url+'\\n')
      await new Promise(()=>{})
    }))
  `,
    ],
    {
      cwd: root,
      timeout: 20000,
      env: {
        ...process.env,
        PGHOST: 'unused.invalid',
        PGUSER: 'unused',
        PGSSLMODE: 'require',
        PGSSLNEGOTIATION: 'direct',
        PGOPTIONS: '-c default_transaction_read_only=on',
        DATABASE_URL: 'unused',
      },
    }
  )
  t.after(() => {
    if (app.exitCode === null && !app.killed) app.kill('SIGKILL')
  })
  const exited = once(app, 'close')
  let log = ''
  app.stderr.on('data', (chunk) => {
    log += chunk
  })
  const url = await Promise.race([
    once(app.stdout, 'data').then(([data]) => String(data).trim()),
    exited.then(() => assert.fail(log)),
  ])
  const directory = new URL(url).searchParams.get('host')
  assert.ok(directory && directory.startsWith('/tmp/pts-migrate-'))
  assert.equal(await withClient(url, async (client) => (await client.query('select * from tags')).rowCount), 0)
  assert.ok(app.kill('SIGKILL'))
  assert.equal((await exited)[1], 'SIGKILL')
  for (let i = 0; i < 100; i++) {
    if (!(await stat(directory).catch(() => undefined))) break
    await delay(50)
  }
  await assert.rejects(stat(directory), { code: 'ENOENT' })
  await assert.rejects(withClient(url, (c) => c.query('select 1')))
})

test(
  'normal close resolves in a standalone Node process without other active handles',
  { timeout: 30000 },
  async (t) => {
    const { root } = await fixture(t)
    const app = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import {refresh} from '${new URL('../src/revision.js', import.meta.url).href}'
    const {value:url}=await refresh({root:process.cwd()}, r=>r.withDatabase(async db=>db.url))
    console.log(new URL(url).searchParams.get('host'))
  `,
      ],
      { cwd: root, timeout: 20000 }
    )
    let directory = '',
      log = ''
    app.stderr.on('data', (chunk) => {
      log += chunk
    })
    app.stdout.on('data', (chunk) => {
      directory += chunk
    })
    assert.equal((await once(app, 'close'))[0], 0, log)
    assert.match(directory, /^\/tmp\/pts-migrate-/u)
    await assert.rejects(stat(directory.trim()), { code: 'ENOENT' })
  }
)

test(
  'the wrapper forwards arguments, exit code and termination and removes private readers',
  { timeout: 60000 },
  async (t) => {
    const { root, write } = await fixture(t)
    await write('db/migrations/000001_items.sql', 'CREATE TABLE items (id integer PRIMARY KEY);')
    await write('item.typed.sql', 'SELECT id FROM items WHERE id=:id')
    const script = await write(
      'child.mjs',
      `
    import {existsSync} from 'node:fs'
    import assert from 'node:assert/strict'
    assert.deepEqual(process.argv.slice(2),['--json','two words'])
    for (const name of ['PGPASSWORD','PGOPTIONS','PTS_MIGRATE_ROLLOUT','PTS_MIGRATE_URL'])assert.equal(process.env[name],undefined)
    const {file}=JSON.parse(process.env.PTS_MIGRATE_READER)
    assert.ok(existsSync(file))
    assert.match(process.env.PTS_MIGRATE_REVISION,/^[0-9a-f]{64}$/u)
    if(process.env.WAIT==='yes'){
      process.once('SIGTERM',()=>process.exit(43))
      setInterval(()=>{},1000)
    }else process.exitCode=42
    console.log(JSON.stringify([file,process.env.DATABASE_URL]))
  `
    )
    try {
      for (const command of ['refresh', 'check']) {
        if (command === 'check') {
          await rm(join(root, 'node_modules'), { recursive: true, force: true })
          await chmod(root, 0o555)
        }
        const app = spawn(
          process.execPath,
          [
            fileURLToPath(new URL('../src/cli.js', import.meta.url)),
            command,
            '--',
            process.execPath,
            script,
            '--json',
            'two words',
          ],
          {
            cwd: root,
            timeout: 25000,
            env: {
              ...process.env,
              WAIT: command === 'check' ? 'yes' : 'no',
              PGPASSWORD: 'invalid',
              PGOPTIONS: '-c default_transaction_read_only=on',
              PTS_MIGRATE_ROLLOUT: 'ignored',
              PTS_MIGRATE_URL: 'ignored',
            },
          }
        )
        t.after(() => {
          if (app.exitCode === null && !app.killed) app.kill('SIGKILL')
        })
        const done = once(app, 'close')
        let stderr = ''
        app.stderr.on('data', (data) => {
          stderr += data
        })
        const output = await Promise.race([
          once(app.stdout, 'data').then(([data]) => String(data)),
          done.then(() => assert.fail(stderr)),
        ])
        const [file, url] = JSON.parse(output)
        if (command === 'check') {
          assert.equal(await withClient(url, async (client) => (await client.query('TABLE items')).rowCount), 0)
          assert.ok(app.kill('SIGTERM'))
        }
        assert.equal((await done)[0], command === 'check' ? 43 : 42, stderr)
        await assert.rejects(stat(file), { code: 'ENOENT' })
        if (command === 'check') await assert.rejects(stat(join(root, 'node_modules')), { code: 'ENOENT' })
        await assert.rejects(withClient(url, (c) => c.query('select 1')))
      }
    } finally {
      await chmod(root, 0o755)
    }
  }
)

test(
  'a second writer is refused during publication and a killed writer cannot strand the project',
  { timeout: 30000 },
  async (t) => {
    const { root, write } = await fixture(t)
    await write('db/migrations/000001_items.sql', 'CREATE TABLE items(id int);')
    const app = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import {channel} from 'node:diagnostics_channel'
    import {writeSync} from 'node:fs'
    import {refresh} from '${new URL('../src/revision.js', import.meta.url).href}'
    channel('postgres-typed-sql.lifecycle').subscribe(({id})=>{
      if(id==='Template.requested.build.building'){
        writeSync(1,'preparing')
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20000)
      }
    })
    await refresh({root:process.cwd()})
  `,
      ],
      { cwd: root, timeout: 25000 }
    )
    t.after(() => {
      if (app.exitCode === null && !app.killed) app.kill('SIGKILL')
    })
    const done = once(app, 'close')
    let stderr = ''
    app.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    const ready = await Promise.race([
      once(app.stdout, 'data').then(([data]) => String(data)),
      done.then(() => assert.fail(stderr)),
    ])
    assert.equal(ready, 'preparing')
    await assert.rejects(refresh({ root }), failure('WRITER_BUSY'))
    await assert.rejects(stat(join(root, 'db/schema.sql')), { code: 'ENOENT' })
    assert.ok(app.kill('SIGKILL'))
    assert.equal((await done)[1], 'SIGKILL')
    assert.equal((await refresh({ root })).receipt.position, 1)
  }
)
