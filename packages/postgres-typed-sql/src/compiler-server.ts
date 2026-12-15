import { serialSession } from './lifecycle.js'
import { once } from 'node:events'
import { chmod, mkdir, lstat, readFile } from 'node:fs/promises'
import { createConnection, createServer, type Socket } from 'node:net'
import { checkSocket, line } from './compiler-transport.js'
import type { CompilerRequest, CompilerResponse } from './compiler-client.js'
import { dirname, resolve, isAbsolute } from 'node:path'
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

export async function requestPreparation(socket: string, config: string, output: string) {
  checkSocket(socket)
  const client = createConnection(socket)
  try {
    const result = line(client, 65536)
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
  const session = serialSession('CompilerServer', 'SQL compiler server is closed.')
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
    void session.enqueue(async () => {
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
  const watchers = new Map<Socket, { revision: string; until: number }>()
  let tick: ReturnType<typeof setTimeout> | undefined
  const reply = (client: Socket, data: unknown) => {
    watchers.delete(client)
    if (!client.destroyed) client.end(JSON.stringify(data) + '\n')
  }
  const failure = (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) })
  function nextTick() {
    if (tick || session.stopping || !options.watch || !live) return
    tick = setTimeout(
      () => {
        tick = undefined
        void session.enqueue(async () => {
          if (!live || session.stopping) return
          try {
            const snapshot = await live.update()
            for (const [client, w] of watchers) {
              if (w.revision !== snapshot.revision || Date.now() >= w.until) reply(client, describe(live))
            }
          } catch (error) {
            for (const client of watchers.keys()) reply(client, failure(error))
          }
          nextTick()
        })
      },
      watchers.size ? 60 : 30000
    )
    tick.unref()
  }
  function describe(session: IncrementalProject): CompilerResponse {
    const { revision, configIdentity, sources } = session.current
    return { revision, configIdentity, statements: sources.length, watchedFiles: session.watchedFiles }
  }
  function normalized(path: string) {
    if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path || !path.endsWith('.typed.sql'))
      throw new Error('Expected a normalized absolute SQL path.')
    return path
  }
  async function direct(client: Socket, req: CompilerRequest) {
    if (!options.watch) throw new Error('Direct requests require a watch compiler.')
    live ??= await openIncrementalProject(config, options)
    const session = live
    if (client.destroyed) return
    if (req.operation !== 'wait' && req.revision !== undefined && req.revision !== session.current.revision)
      throw new Error('SQL revision changed.')
    const publishing = req.operation === 'update' || req.operation === 'archive'
    const changed = publishing ? (req.changed ?? []) : []
    const removed = publishing ? (req.removed ?? []) : []
    if (!Array.isArray(changed) || !Array.isArray(removed) || changed.length + removed.length > 16384)
      throw new Error('Invalid SQL changes.')
    const paths = changed.map((item) => {
      if (!/^[a-f0-9]{64}$/u.test(item.sha256)) throw new Error('Expected a SQL source digest.')
      return normalized(item.path)
    })
    const deleted = removed.map(normalized)
    if (new Set([...paths, ...deleted]).size !== paths.length + deleted.length) throw new Error('Duplicate SQL change.')
    const snapshot =
      req.operation === 'refresh'
        ? await session.refresh()
        : await session.update(publishing ? { changed: paths, removed: deleted } : undefined)
    if (req.configIdentity !== undefined && req.configIdentity !== snapshot.configIdentity)
      throw new Error('SQL configuration changed.')
    if (req.operation === 'query' && req.revision !== undefined && req.revision !== snapshot.revision)
      throw new Error('SQL revision changed.')
    for (const { path, sha256 } of changed)
      if (snapshot.analysis(path).sourceSha256 !== sha256) throw new Error('SQL source digest mismatch.')
    for (const path of deleted) if (snapshot.sources.includes(path)) throw new Error('Removed SQL path still exists.')
    if (client.destroyed) return
    const response = describe(session)
    switch (req.operation) {
      case 'wait':
        if (!/^[a-f0-9]{64}$/u.test(req.revision)) throw new Error('Expected a SQL revision.')
        if (req.revision === snapshot.revision) {
          watchers.set(client, { revision: req.revision, until: Date.now() + 25000 })
          clearTimeout(tick)
          tick = undefined
          return
        }
        break
      case 'query': {
        const path = normalized(req.path)
        const saved = snapshot.analysis(path)
        if (req.content !== undefined && typeof req.content !== 'string') throw new Error('Invalid SQL buffer.')
        if (
          req.sha256 !== undefined &&
          req.sha256 !== (req.content === undefined ? saved.sourceSha256 : digest(req.content))
        )
          throw new Error('SQL source digest mismatch.')
        const query = req.content === undefined ? saved : await session.transform(path, req.content, snapshot.revision)
        if (req.output === 'analysis')
          return reply(client, { ...response, sha256: query.sourceSha256, analysis: query })
        if (req.output !== 'runtime' && req.output !== 'declarations') throw new Error('Invalid compiler output.')
        return reply(client, {
          ...response,
          sha256: query.sourceSha256,
          text: req.output === 'runtime' ? query.moduleText : query.declarationText,
        })
      }
      case 'archive': {
        const archive = output + '.objects'
        await snapshot.archive(archive, { appendOnly: true })
        return reply(client, { ...response, archive })
      }
      case 'refresh':
      case 'info':
      case 'update':
        break
      default:
        throw new Error('Invalid compiler operation.')
    }
    reply(client, response)
  }
  const server = createServer((client) => {
    if (connections.size >= 64) {
      client.destroy()
      return
    }
    connections.add(client)
    client.once('close', () => {
      connections.delete(client)
      watchers.delete(client)
    })
    client.setTimeout(10000, () => client.destroy())
    void line(client, 8 * 1024 * 1024).then(
      (request) => {
        if (session.stopping) return client.destroy()
        let fields
        try {
          fields = JSON.parse(request)
        } catch {
          client.destroy()
          return
        }
        if (
          !Array.isArray(fields) ||
          fields[0] !== config ||
          fields[1] !== output ||
          (fields.length !== 2 && fields.length !== 3)
        ) {
          client.end(JSON.stringify({ error: 'Compiler project or output does not match.' }) + '\n')
          return
        }
        client.setTimeout(0)
        if (fields.length === 2) {
          schedule(client)
          return
        }
        const req = fields[2]
        void session.enqueue(async () => {
          if (client.destroyed) return
          try {
            await direct(client, req)
          } catch (error) {
            reply(client, failure(error))
          } finally {
            nextTick()
          }
        })
      },
      () => client.destroy()
    )
  })
  const release = async () => {
    await live?.close()
    await project?.close()
  }
  const stop = () => {
    if (session.stopping) return
    void session.close(release)
    clearTimeout(tick)
    if (server.listening) server.close()
    for (const connection of connections) connection.destroy()
  }
  try {
    server.listen(socket)
    await once(server, 'listening')
    await chmod(socket, 0o600)
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    if (options.prewarm)
      void session.enqueue(async () => {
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
    stop()
    await session.close(release)
  }
}
