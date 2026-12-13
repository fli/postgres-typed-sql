import { createConnection, type Socket } from 'node:net'
import type { QueryAnalysis } from './project-facts.js'
import type { ProjectSignal } from './query-project.js'

export type CompilerRequest = {
  /** Reject a request based on a revision the compiler has already superseded. */
  readonly revision?: string
  readonly configIdentity?: string
} & (
  | { readonly operation: 'info' | 'refresh' }
  | { readonly operation: 'wait'; readonly revision: string }
  | {
      readonly operation: 'update' | 'archive'
      readonly changed?: readonly { path: string; sha256: string }[]
      readonly removed?: readonly string[]
    }
  | {
      readonly operation: 'query'
      readonly path: string
      readonly content?: string
      readonly output: 'runtime' | 'declarations' | 'analysis'
      readonly sha256?: string
    }
)
export interface CompilerResponse {
  readonly revision: string
  readonly configIdentity: string
  readonly watchedFiles: readonly string[]
  readonly statements: number
  readonly archive?: string
  readonly text?: string
  readonly analysis?: QueryAnalysis
  readonly sha256?: string
}
export function checkSocket(socket: string) {
  if (process.platform === 'win32' || Buffer.byteLength(socket) > 100)
    throw new Error('Use a local Unix socket path of at most 100 bytes.')
}

export function line(socket: Socket, limit: number): Promise<string> {
  return new Promise((accept, reject) => {
    let length = 0
    const pieces: string[] = []
    socket.setEncoding('utf8')
    socket.on('error', reject)
    socket.once('close', () => reject(new Error('Compiler connection closed.')))
    function receive(chunk: string) {
      length += Buffer.byteLength(chunk)
      if (length > limit) {
        reject(new Error('SQL compiler message too large.'))
        socket.destroy()
        return
      }
      const end = chunk.indexOf('\n')
      if (end < 0) {
        pieces.push(chunk)
        return
      }
      socket.off('data', receive)
      pieces.push(chunk.slice(0, end))
      accept(pieces.join(''))
    }
    socket.on('data', receive)
  })
}

/** One request per connection. Disconnecting cancels queued work and long polls. */
export async function requestCompilation(
  socket: string,
  config: string,
  output: string,
  request: CompilerRequest,
  signal?: ProjectSignal
): Promise<CompilerResponse> {
  checkSocket(socket)
  if (signal?.aborted) throw new Error('SQL compiler request canceled.')
  const payload = JSON.stringify([config, output, request]) + '\n'
  if (Buffer.byteLength(payload) > 8 * 1024 * 1024) throw new Error('SQL compiler message too large.')
  const client = createConnection(socket)
  const abort = () => client.destroy(new Error('SQL compiler request canceled.'))
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const result = line(client, 64 * 1024 * 1024)
    client.write(payload)
    const response = JSON.parse(await result)
    if (response.error) throw new Error(response.error)
    if (
      !/^[0-9a-f]{64}$/u.test(response.revision) ||
      !/^[0-9a-f]{64}$/u.test(response.configIdentity) ||
      !Array.isArray(response.watchedFiles)
    )
      throw new Error('Invalid SQL compiler response.')
    return response
  } finally {
    signal?.removeEventListener('abort', abort)
    client.destroy()
  }
}
