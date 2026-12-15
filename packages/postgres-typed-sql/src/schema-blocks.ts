import { join } from 'node:path'
import { promisify } from 'node:util'
import { deflateRaw, inflateRaw } from 'node:zlib'
import { cacheSlot, digest, type CacheSlot } from './artifact-io.js'
import { mapInBatches } from './verify-inputs.js'

const size = 512 * 1024
const compress = promisify(deflateRaw)
const decompress = promisify(inflateRaw)
const zero = Buffer.alloc(size)
const empty = digest(zero)

// Images are immutable. Save only distinct compressed blocks, then commit a
// small manifest. Missing blocks simply force a shorter checkpoint or replay.
export function blockImage(directory: string, manifest: CacheSlot): CacheSlot {
  const slot = (hash: string) => cacheSlot(join(directory, 'blocks', hash.slice(0, 2)), hash, hash, 'block')
  async function readBlock(hash: string) {
    if (hash === empty) return zero
    if (!/^[a-f0-9]{64}$/u.test(hash)) throw new Error('Invalid schema block.')
    const data = await slot(hash).read()
    if (data) {
      const bytes = await decompress(data, { maxOutputLength: size })
      if (digest(bytes) === hash) return bytes
    }
    throw new Error('Missing schema block.')
  }
  return {
    async read() {
      const bytes = await manifest.read()
      if (!bytes) return
      try {
        const { version, length, blocks }: { version: number; length: number; blocks: string[] } = JSON.parse(
          bytes.toString('utf8')
        )
        if (
          version !== 1 ||
          !Number.isSafeInteger(length) ||
          length <= 0 ||
          length > 2 ** 31 - 1 ||
          !Array.isArray(blocks) ||
          blocks.length !== Math.ceil(length / size)
        )
          return
        const image = Buffer.allocUnsafe(length)
        await mapInBatches(
          blocks.map((hash, index) => ({ hash, index })),
          async ({ hash, index }) => {
            const block = await readBlock(hash)
            const start = index * size
            if (block.length !== Math.min(size, length - start)) throw new Error('Unexpected schema block size.')
            block.copy(image, start)
          }
        )
        return image
      } catch {
        return
      }
    },
    async write(payload) {
      const blocks: string[] = []
      const unique = new Map<string, Uint8Array>()
      for (let start = 0; start < payload.length; start += size) {
        const block = payload.subarray(start, start + size)
        const hash = digest(block)
        blocks.push(hash)
        if (hash !== empty) unique.set(hash, block)
      }
      await mapInBatches([...unique], async ([hash, block]) => {
        const stored = slot(hash)
        if (await stored.read()) return
        await stored.write(await compress(block, { level: 1 }))
      })
      await manifest.write(Buffer.from(JSON.stringify({ version: 1, length: payload.length, blocks })))
    },
  }
}
