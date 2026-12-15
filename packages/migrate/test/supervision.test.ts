import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { stat } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { withClient } from '../src/database.js'
import { fixture } from './fixtures.js'

test('the native database is reclaimed even when a development session is killed', { timeout: 30000 }, async (t) => {
  const { root, write } = await fixture(t)
  await write('db/migrations/000001_tags.sql', 'CREATE TABLE tags (id integer)')
  const app = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {openPreview} from '${new URL('../src/preview.js', import.meta.url).href}'
    const preview=await openPreview(process.cwd())
    const selection=await preview.refresh()
    process.stdout.write(selection.url+'\\n')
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
    import {openPreview} from '${new URL('../src/preview.js', import.meta.url).href}'
    const preview=await openPreview(process.cwd())
    const {url}=await preview.refresh()
    await Promise.all([preview.close(),preview.close()])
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
