import { once } from 'node:events'
import { chmod, mkdir, lstat, readFile } from 'node:fs/promises'
import { createConnection, createServer, type Socket } from 'node:net'
import { dirname } from 'node:path'
import { digest } from './artifact-io.js'
import { openIncrementalProject, type IncrementalProject } from './incremental.js'
import type { PreparedFile, PreparedProject } from './project-facts.js'
import { openQueryProject, type QueryProject } from './query-project.js'

export async function publishProject(project: QueryProject, output: string) {
  const prepared = await project.prepare()
  const receipt = await prepared.write(output)
  return {
    ...receipt,
    configIdentity: prepared.configIdentity,
    statements: prepared.sources.length,
    ...project.lastReuse,
  }
}

function checkSocket(socket: string) {
  if (process.platform === 'win32' || Buffer.byteLength(socket) > 100)
    throw new Error('Use a local Unix socket path of at most 100 bytes.')
}

// One short line per connection. A client can request a refresh of the fixed
// project and destination only. It cannot supply configuration or output paths.
function line(socket: Socket): Promise<string> {
  return new Promise((accept, reject) => {
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('error', reject)
    socket.once('close', () => reject(new Error('Compiler connection closed.')))
    function receive(chunk: string) {
      buffer += String(chunk)
      if (buffer.length > 65536) {
        socket.destroy()
        return
      }
      const end = buffer.indexOf('\n')
      if (end >= 0) {
        socket.off('data', receive)
        accept(buffer.slice(0, end))
      }
    }
    socket.on('data', receive)
  })
}
export async function requestPreparation(socket: string, config: string, output: string) {
  checkSocket(socket)
  const client = createConnection(socket)
  try {
    const result = line(client)
    client.write(JSON.stringify([config, output]) + '\n')
    const response = JSON.parse(await result)
    if (response.error) throw new Error(response.error)
    if (response.file !== output || !/^[0-9a-f]{64}$/u.test(response.sha256))
      throw new Error('Invalid preparation receipt.')
    return response
  } finally {
    client.destroy()
  }
}

export async function serveProject(
  socket: string,
  config: string,
  output: string,
  options: { watch?: boolean; prewarm?: boolean } = {}
) {
  checkSocket(socket)
  await mkdir(dirname(socket), { recursive: true, mode: 0o700 })
  let project: QueryProject | undefined
  let live: IncrementalProject | undefined
  let previous: { snapshot: Pick<PreparedProject, 'write' | 'sources'>; receipt: PreparedFile } | undefined
  let queue = Promise.resolve()
  async function publish(snapshot: Pick<PreparedProject, 'write' | 'sources'>) {
    if (previous?.snapshot === snapshot) {
      const info = await lstat(output).catch(() => undefined)
      if (info?.isFile()) {
        const bytes = await readFile(output).catch(() => undefined)
        if (bytes && digest(bytes) === previous.receipt.sha256) return previous.receipt
      }
    }
    const receipt = await snapshot.write(output)
    previous = { snapshot, receipt }
    return receipt
  }
  const connections = new Set<Socket>()
  const prepare = async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        if (options.watch) {
          const initial = !live
          live ??= await openIncrementalProject(config, options)
          const snapshot = initial ? live.current : await live.update()
          const count = snapshot.sources.length
          const same = previous?.snapshot === snapshot
          const misses = same ? 0 : (live.lastReuse?.misses ?? 0)
          return {
            ...(await publish(snapshot)),
            revision: snapshot.revision,
            configIdentity: snapshot.configIdentity,
            statements: count,
            hits: count - misses,
            misses,
            databaseOpened: live.metrics.databaseStarts > 0,
          }
        }
        project ??= await openQueryProject(config)
        const prepared = await project.prepare()
        return {
          ...(await publish(prepared)),
          configIdentity: prepared.configIdentity,
          statements: prepared.sources.length,
          ...project.lastReuse,
        }
      } catch (error) {
        await project?.close()
        await live?.close()
        project = undefined
        live = undefined
        previous = undefined
        if (attempt || !(error instanceof Error) || !error.message.includes('configuration input changed')) throw error
      }
    }
  }
  // Group only requests already waiting before validation starts. An edit
  // arriving during a scan always gets a subsequent validation boundary.
  let waiting: Socket[] = []
  function schedule(client: Socket) {
    waiting.push(client)
    if (waiting.length !== 1) return
    queue = queue.then(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve))
      const group = waiting.filter((c) => !c.destroyed)
      waiting = []
      if (!group.length) return
      try {
        const receipt = await prepare()
        for (const [i, c] of group.entries())
          c.end(JSON.stringify(i ? { ...receipt, hits: receipt.statements, misses: 0 } : receipt) + '\n')
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        for (const c of group) c.end(JSON.stringify({ error: message }) + '\n')
      }
    })
  }
  const server = createServer((client) => {
    connections.add(client)
    client.once('close', () => connections.delete(client))
    client.setTimeout(10000, () => client.destroy())
    void line(client).then(
      (request) => {
        if (request !== JSON.stringify([config, output])) {
          client.end(JSON.stringify({ error: 'Compiler project or output does not match.' }) + '\n')
          return
        }
        client.setTimeout(0)
        schedule(client)
      },
      () => client.destroy()
    )
  })
  const stop = () => {
    server.close()
    for (const connection of connections) connection.destroy()
  }
  try {
    server.listen(socket)
    await once(server, 'listening')
    await chmod(socket, 0o600)
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    if (options.prewarm)
      queue = queue.then(async () => {
        try {
          if (options.watch) live = await openIncrementalProject(config, options)
          else {
            project = await openQueryProject(config)
            await project.prewarm()
          }
        } catch (error) {
          await project?.close()
          project = undefined
          process.stderr.write('SQL prewarm failed: ' + String(error) + '\n')
        }
      })
    process.stdout.write(JSON.stringify({ socket, config, output }) + '\n')
    await once(server, 'close')
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    if (server.listening) stop()
    await queue
    await live?.close()
    await project?.close()
  }
}
