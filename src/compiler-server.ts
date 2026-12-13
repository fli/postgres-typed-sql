import { once } from 'node:events'
import { chmod, mkdir } from 'node:fs/promises'
import { createConnection, createServer, type Socket } from 'node:net'
import { dirname } from 'node:path'
import { openQueryProject, type QueryProject } from './query-project.js'

export async function publishProject(project: QueryProject, output: string) {
  const prepared = await project.prepare()
  const receipt = await prepared.write(output)
  return { ...receipt, statements: prepared.sources.length, ...project.lastReuse }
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

export async function serveProject(socket: string, config: string, output: string) {
  checkSocket(socket)
  await mkdir(dirname(socket), { recursive: true, mode: 0o700 })
  let project: QueryProject | undefined
  let queue = Promise.resolve()
  const connections = new Set<Socket>()
  const prepare = async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        project ??= await openQueryProject(config)
        return await publishProject(project, output)
      } catch (error) {
        await project?.close()
        project = undefined
        if (attempt || !(error instanceof Error) || !error.message.includes('configuration input changed')) throw error
      }
    }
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
        queue = queue.then(async () => {
          if (client.destroyed) return
          try {
            client.end(JSON.stringify(await prepare()) + '\n')
          } catch (error) {
            client.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) + '\n')
          }
        })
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
    process.stdout.write(JSON.stringify({ socket, config, output }) + '\n')
    await once(server, 'close')
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    if (server.listening) stop()
    await queue
    await project?.close()
  }
}
