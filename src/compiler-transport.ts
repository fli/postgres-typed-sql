import type { Socket } from 'node:net'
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
