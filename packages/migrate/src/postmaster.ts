import { execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { reason, requireThat } from './io.js'

// This process owns exactly one private cluster. Never accept a directory
// from a caller. Killing the process using the preview closes its IPC pipe.
async function supervise(bin: string) {
  let closing = !process.connected
  let stop: (() => Promise<void>) | undefined
  function shutdown() {
    closing = true
    void stop?.()
  }
  process.once('disconnect', shutdown)
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  const root = await mkdtemp('/tmp/pts-migrate-')
  const data = join(root, 'pgdata')
  try {
    if (closing) return
    await promisify(execFile)(
      join(bin, 'initdb'),
      [
        '-D',
        data,
        '-U',
        'pts',
        '--auth-local=trust',
        '--auth-host=reject',
        '--no-sync',
        '--no-locale',
        '--encoding=UTF8',
      ],
      { timeout: 60000 }
    )
    if (closing) return
    const postgres = spawn(
      join(bin, 'postgres'),
      [
        '-D',
        data,
        '-k',
        root,
        '-p',
        '5432',
        '-c',
        'listen_addresses=',
        '-c',
        'jit=off',
        '-c',
        'fsync=off',
        '-c',
        'log_min_error_statement=panic',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    )
    let log = ''
    postgres.stderr.on('data', (chunk) => {
      log = (log + String(chunk)).slice(-2048)
    })
    let dead = false
    const exited = new Promise<void>((resolve) => {
      postgres.once('error', (error) => {
        log = error.message
      })
      postgres.once('close', () => {
        dead = true
        resolve()
      })
    })
    stop = () => {
      if (!dead && !postgres.killed) postgres.kill('SIGINT')
      return exited
    }
    const deadline = Date.now() + 20000
    while (!closing) {
      requireThat(!dead && Date.now() < deadline, 'CLUSTER_START', 'PostgreSQL failed to start. ' + log)
      const file = await readFile(join(data, 'postmaster.pid'), 'utf8').catch(() => '')
      if (file.split('\n')[7]?.trim() === 'ready') break
      await delay(20)
    }
    if (!closing && process.connected) {
      process.send?.({ root }, (error: Error | null) => {
        if (error) shutdown()
      })
      await exited
    }
  } finally {
    await stop?.()
    await rm(root, { force: true, recursive: true })
  }
}

const bin = process.argv[2]
if (bin && process.send) {
  try {
    await supervise(bin)
  } catch (error) {
    if (process.connected) process.send({ error: reason(error) }, () => {})
    process.exitCode = 1
  } finally {
    if (process.connected) process.disconnect()
  }
}
