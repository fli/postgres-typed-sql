import { schemaFacts } from './schema-facts.js'
import { isUtf8 } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { cacheSlot, digest, portablePath } from './artifact-io.js'
import type { QueryAnalysis } from './project-facts.js'
import {
  analysisBatchSize,
  analyzeIndependentSources,
  statementProjections,
  type QuerySourceAnalyzerContext,
} from './generator.js'

interface Inputs {
  root: string
  directory: string
  compiler: string
  schema: string
  identity: string
  schemas: ReadonlyMap<string, string>
  projections: ReadonlyMap<string, string>
  plain: boolean
}

interface SavedStatement {
  query: QueryAnalysis
  dependencies: [string, string][]
}

export function statementCache(inputs: Inputs) {
  const { root, directory, compiler, schema, identity, projections } = inputs
  const facts = schemaFacts(inputs)
  const memory = new Map<string, QueryAnalysis>()
  const validation = cacheSlot(directory, identity, identity, 'validated')
  let validated: boolean | undefined
  async function valid() {
    validated ??= !!(await validation.read())
    return validated
  }
  async function markValid() {
    if (validated) return
    validated = true
    await validation.write(Buffer.from('ok'))
  }
  function slot(source: string, sha: string, content: string) {
    const relation = facts?.fingerprint(content)
    const key = digest(
      JSON.stringify([compiler, relation ? ['table', relation] : ['schema', schema], portablePath(root, source), sha])
    )
    return cacheSlot(join(directory, 'statements', key.slice(0, 2)), key, key, 'queries')
  }
  async function read(source: string, content: string) {
    const sha = digest(content)
    const existing = memory.get(source)
    if (existing?.sourceSha256 === sha) return existing
    const bytes = await slot(source, sha, content).read()
    if (!bytes) return
    try {
      const { query, dependencies }: SavedStatement = JSON.parse(bytes.toString('utf8'))
      if (
        query.source !== portablePath(root, source) ||
        query.sourceSha256 !== sha ||
        typeof query.moduleText !== 'string' ||
        typeof query.declarationText !== 'string' ||
        !Array.isArray(dependencies)
      )
        return
      for (const [path, hash] of dependencies) {
        const text = projections.get(resolve(root, path))
        if (text === undefined || digest(text) !== hash) return
      }
      const result = { ...query, source }
      memory.set(source, result)
      return result
    } catch {
      return
    }
  }
  async function save(query: QueryAnalysis, content: string) {
    const paths = statementProjections.get(query)
    if (!paths) return
    const dependencies: [string, string][] = []
    for (const path of paths) {
      const text = projections.get(resolve(root, path))
      if (text === undefined) return
      dependencies.push([path, digest(text)])
    }
    const saved: SavedStatement = { query: { ...query, source: portablePath(root, query.source) }, dependencies }
    await slot(query.source, query.sourceSha256, content).write(Buffer.from(JSON.stringify(saved)))
    memory.set(query.source, query)
  }
  return {
    async lookup(source: string, content: string, getSession: () => Promise<QuerySourceAnalyzerContext>) {
      await facts?.load(getSession)
      return (await valid()) ? read(source, content) : undefined
    },
    async remember(query: QueryAnalysis, content: string) {
      // Editor buffers can differ from the projection in the project snapshot.
      const original = projections.get(query.source)
      if (original !== undefined && original !== content) return
      const saved = await readFile(query.source).catch(() => undefined)
      if (!saved || digest(saved) !== query.sourceSha256) return
      await save(query, content)
      await markValid()
    },
    async project(paths: readonly string[], getSession: () => Promise<QuerySourceAnalyzerContext>, partial = false) {
      await facts?.load(getSession)
      const result: QueryAnalysis[] = []
      let reused = 0
      // Overlap publishing one batch with reading and analyzing the next.
      // One outstanding batch bounds write pressure on large projects.
      async function loadBatch(start: number) {
        const batch = await Promise.all(
          paths.slice(start, start + analysisBatchSize).map(async (sourcePath) => {
            const bytes = await readFile(sourcePath)
            if (!isUtf8(bytes)) throw new Error('Invalid UTF-8 SQL input: ' + sourcePath)
            const content = bytes.toString('utf8')
            return { sourcePath, content, found: await read(sourcePath, content) }
          })
        )
        const missing = batch.filter((item) => !item.found)
        const resolved = missing.length ? await analyzeIndependentSources(await getSession(), missing) : []
        return { batch, missing, resolved }
      }
      let publishing: Promise<unknown> = Promise.resolve()
      for (let start = 0; start < paths.length; start += analysisBatchSize) {
        const [{ batch, missing, resolved }] = await Promise.all([loadBatch(start), publishing])
        let index = 0
        for (const item of batch) {
          if (item.found) reused++
          const statement = item.found ?? resolved[index++]
          if (!statement) throw new Error('Missing SQL analysis result.')
          result.push(statement)
        }
        publishing = Promise.all(
          resolved.map((statement, i) => {
            const input = missing[i]
            if (!input) throw new Error('Unexpected SQL analysis result.')
            return save(statement, input.content)
          })
        )
      }
      await publishing
      if (reused === result.length && !(await valid())) {
        const session = await getSession()
        if (projections.size || session.config.jsonbFunctionContracts.length)
          await analyzeIndependentSources(session, [])
      }
      if (!partial) {
        const keep = new Set(paths)
        for (const key of memory.keys()) if (!keep.has(key)) memory.delete(key)
      }
      return { statements: result, reused, commit: markValid }
    },
  }
}
