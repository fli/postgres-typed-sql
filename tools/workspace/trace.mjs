import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

// Only the installed code emits edges. The probe supplies independent
// assertions about the results (database state, generated types, errors).
export async function trace(product, archives, exercise) {
  const observed = []
  const events = channel('postgres-typed-sql.lifecycle')
  const collect = (event) => observed.push(event)
  events.subscribe(collect)
  try {
    await exercise()
  } finally {
    events.unsubscribe(collect)
  }
  assert.ok(observed.length, 'No production transitions executed')
  const digests = await Promise.all(
    archives.map(async (archive) =>
      createHash('sha256')
        .update(await readFile(archive))
        .digest('hex')
    )
  )
  const diagrams = new Map()
  for (const item of observed) {
    const { owner, from, event, to, id, version } = item
    assert.deepEqual(item, { version: 1, owner, from, event, to, id: [owner, from, event, to].join('.') })
    assert.match(id, /^[A-Za-z0-9_.]+$/u)
    if (!diagrams.has(owner)) diagrams.set(owner, new Set())
    diagrams.get(owner).add(`  ${from} --> ${to} : ${event}`)
  }
  const directory = resolve(import.meta.dirname, '../../artifacts/lifecycles')
  await mkdir(directory, { recursive: true })
  const lines = [
    `# ${product} · observed transitions`,
    '',
    'Installed archives by SHA-256',
    '',
    ...digests.map((hash) => '- ' + hash),
    '',
  ]
  for (const [owner, edges] of diagrams) {
    lines.push('## ' + owner, '', '```mermaid', 'stateDiagram-v2', ...[...edges].sort(), '```', '')
  }
  await writeFile(resolve(directory, product + '.md'), lines.join('\n'))
  await writeFile(resolve(directory, product + '.json'), JSON.stringify({ digests, observed }, null, 2) + '\n')
  return new Set(observed.map((edge) => edge.id))
}
