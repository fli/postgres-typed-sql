import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

// Startup tests care about the marker written by the child. A delayed or
// coalesced filesystem event must not leave a watcher alive after a timeout.
export async function workerMarker(root: string, name: string) {
  const file = join(root, name)
  const end = Date.now() + 8000
  do {
    try {
      const value = await readFile(file, 'utf8')
      if (value) return value
    } catch (error) {
      if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error
    }
    await wait(15)
  } while (Date.now() < end)
  throw new Error('Timed out waiting for worker marker ' + file)
}
