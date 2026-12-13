import { log } from 'node:console'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { openGenerationProject, incrementalServices } from '../../dist/query-project.js'
import { resolveConfig } from '../../dist/config.js'

const file = resolve(process.argv[2])
const config = (await import(pathToFileURL(file))).default
assert.equal(config.cache?.deterministic, true)
let reference
const order = process.argv.slice(3).map(Number)
for (const size of order.length ? order : [1, 2, 4, 2, 1]) {
  assert(Number.isInteger(size) && size >= 1 && size <= 4)
  const directory = await mkdtemp(join(tmpdir(), 'pts-shards-'))
  const resolved = resolveConfig({
    ...config,
    rootDir: resolve(dirname(file), config.rootDir ?? '.'),
    cache: { deterministic: true, directory },
  })
  const projects = []
  try {
    const start = performance.now()
    const started = await Promise.allSettled(
      Array.from({ length: size }, async () => {
        projects.push(await openGenerationProject(resolved))
      })
    )
    for (const result of started) if (result.status === 'rejected') throw result.reason
    const paths = await projects[0].sources()
    const chunk = Math.ceil(paths.length / size)
    const results = await Promise.all(
      projects.map((p, i) => incrementalServices.get(p).changes(paths.slice(i * chunk, (i + 1) * chunk)))
    )
    const ms = +(performance.now() - start).toFixed(2)
    const statements = results.flat()
    const hash = createHash('sha256').update(JSON.stringify(statements)).digest('hex')
    reference ??= hash
    assert.equal(hash, reference)
    assert.equal(statements.length, paths.length)
    log(
      JSON.stringify({
        size,
        ms,
        queries: statements.length,
        databaseCalls: projects.reduce((n, p) => n + p.metrics.databaseQueries, 0),
      })
    )
  } finally {
    await Promise.all(projects.map((p) => p.close()))
    await rm(directory, { recursive: true, force: true })
  }
}
