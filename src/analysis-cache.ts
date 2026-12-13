import { catalogSignature } from './catalog-signature.js'
import { schemaFacts } from './schema-facts.js'
import { isUtf8 } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { cacheSlot, digest, portablePath } from './artifact-io.js'
import type { QueryAnalysis } from './project-facts.js'
import {
  analysisBatchSize,
  analyzeIndependentSources,
  resolvedStatements,
  queryAnalysis,
  type ResolvedTypedSql,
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
  config: QuerySourceAnalyzerContext['config']
}

interface SavedStatement {
  source: string
  sha: string
  statement: Omit<ResolvedTypedSql, 'sourcePath' | 'outputPath' | 'sourceFile'>
  dependencies: [string, string][]
}

export function statementCache(inputs: Inputs) {
  const { root, directory, compiler, schema, identity, projections } = inputs
  const simple = schemaFacts(inputs)
  const catalog = !simple && !inputs.config.native ? catalogSignature(inputs) : undefined
  const facts = simple ?? catalog
  // Retain one overwritten projection variant for revision switches. This
  // uses the bytes already read on a miss, with no extra lookup on cold builds.
  const memory = new Map<string, QueryAnalysis | { displaced: SavedStatement }>()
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
  function slot(source: string, sha: string, content: string, version = schema) {
    const relation = facts?.fingerprint(content)
    const key = digest(
      JSON.stringify([compiler, relation ? ['table', relation] : ['schema', version], portablePath(root, source), sha])
    )
    return cacheSlot(join(directory, 'statements', key.slice(0, 2)), key, key, 'queries')
  }
  async function read(source: string, content: string) {
    const sha = digest(content)
    const existing = memory.get(source)
    if (existing && 'sourceSha256' in existing && existing.sourceSha256 === sha) return existing
    let bytes = await slot(source, sha, content).read()
    const sameSlot = !!bytes
    const predecessor = catalog?.schemaFor(content)
    if (!bytes && predecessor && predecessor !== schema) bytes = await slot(source, sha, content, predecessor).read()
    if (!bytes) return
    try {
      const saved: SavedStatement & { previous?: SavedStatement } = JSON.parse(bytes.toString('utf8'))
      const path = portablePath(root, source)
      const validRecord = (row: SavedStatement) =>
        row.source === path &&
        row.sha === sha &&
        typeof row.statement?.sql === 'string' &&
        Array.isArray(row.dependencies)
      const matches = (row: SavedStatement) =>
        row.dependencies.every(([file, hash]) => {
          const text = projections.get(resolve(root, file))
          return text !== undefined && digest(text) === hash
        })
      if (!validRecord(saved)) return
      let statement = saved.statement
      if (!matches(saved)) {
        const { previous } = saved
        if (!previous || !validRecord(previous) || !matches(previous)) {
          // Never promote records from a different schema into this slot.
          if (sameSlot)
            memory.set(source, { displaced: { source: path, sha, statement, dependencies: saved.dependencies } })
          return
        }
        statement = previous.statement
      }
      const result = queryAnalysis(
        {
          ...statement,
          sourcePath: source,
          sourceFile: saved.source,
          outputPath: source.replace(/\.typed\.sql$/u, '.typed-sql.ts'),
        },
        sha,
        inputs.config,
        true
      )
      memory.set(source, result)
      return result
    } catch {
      return
    }
  }
  async function save(query: QueryAnalysis, content: string) {
    const resolved = resolvedStatements.get(query)
    if (!resolved) return
    const paths = resolved.projections
    const dependencies: [string, string][] = []
    for (const path of paths) {
      const text = projections.get(resolve(root, path))
      if (text === undefined) return
      dependencies.push([path, digest(text)])
    }
    const { sourcePath } = resolved
    const statement = { ...resolved, sourceFile: undefined, sourcePath: undefined, outputPath: undefined }
    const old = memory.get(sourcePath)
    const saved = {
      source: portablePath(root, sourcePath),
      sha: query.sourceSha256,
      statement,
      dependencies,
      previous: old && 'displaced' in old && old.displaced.sha === query.sourceSha256 ? old.displaced : undefined,
    }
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
    async project(
      paths: readonly string[],
      getSession: () => Promise<QuerySourceAnalyzerContext>,
      partial = false,
      costs?: [string, number][]
    ) {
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
        const resolved: QueryAnalysis[] = []
        // Large batches used to disable batching for every statement.
        for (let i = 0; i < missing.length; ) {
          const start = i
          let bytes = 0
          while (i < missing.length) {
            const input = missing[i]
            if (!input) throw new Error('Missing SQL batch input.')
            if (i > start && bytes + input.content.length >= 480 * 1024) break
            bytes += input.content.length
            i++
          }
          const group = missing.slice(start, i)
          resolved.push(
            ...(await analyzeIndependentSources(
              await getSession(),
              group,
              costs
                ? (index, cost) => {
                    const item = group[index]
                    if (item) costs.push([item.sourcePath, cost])
                  }
                : undefined
            ))
          )
        }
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
