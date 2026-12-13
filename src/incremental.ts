import { watch, type FSWatcher } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import {
  incrementalServices,
  openQueryProject,
  type QueryProject,
  type ProjectMetrics,
  type ProjectSignal,
} from './query-project.js'
import { digest } from './artifact-io.js'
import type { QueryAnalysis } from './project-facts.js'
import { sourceHashes } from './project-files.js'
import { revise, type AnalysisRevision } from './revisions.js'

export interface ProjectChanges {
  /** Authoritative set of absolute input paths changed since the last successful update. */
  readonly changed?: readonly string[]
  readonly removed?: readonly string[]
}
export interface IncrementalProject {
  readonly current: AnalysisRevision
  readonly watchedFiles: readonly string[]
  readonly metrics: ProjectMetrics
  readonly lastReuse: QueryProject['lastReuse']
  /** With no change list use pending watch events, or a full scan if not watching. */
  update(changes?: ProjectChanges): Promise<AnalysisRevision>
  /** Independent validation, including after uncertain or dropped events. */
  refresh(): Promise<AnalysisRevision>
  generate(options?: { check?: boolean }): Promise<readonly string[]>
  /** Analyze an unsaved buffer without changing the published revision. */
  transform(path: string, content: string, revision?: string): Promise<QueryAnalysis>
  prewarm(): Promise<void>
  close(): Promise<void>
}
type Options = {
  configDependencies?: readonly string[]
  watch?: boolean
  signal?: ProjectSignal
  prewarm?: boolean
}

export async function openIncrementalProject(configPath: string, options: Options = {}): Promise<IncrementalProject> {
  const config = resolve(configPath)
  let project: QueryProject
  let tree: ReturnType<typeof revise>
  const watchers: FSWatcher[] = []
  const pending = new Set<string>()
  const outputs = new Set<string>()
  let installed = false
  let structural = false
  let uncertain = false
  let lastScan = 0
  let closed = false
  let queue = Promise.resolve()
  const stop = () => {
    for (const w of watchers) w.close()
    watchers.length = 0
  }
  const lost = () => {
    uncertain = true
    stop()
  }
  function listen(p: QueryProject) {
    if (!options.watch) return
    const inputs = new Set(p.watchedFiles)
    const track = (root: string, recursive: boolean) => {
      const watcher = watch(root, { recursive, persistent: false }, (event, file) => {
        if (!file) {
          lost()
          return
        }
        const path = resolve(root, file)
        if (inputs.has(path)) {
          uncertain = true
          return
        }
        if (!recursive) return
        if (path.endsWith('.typed.sql')) {
          pending.add(path)
          if (event === 'rename') structural = true
        }
        // Renaming a directory can move many sources without any child events.
        else if (
          event === 'rename' &&
          !path.endsWith('.typed-sql.ts') &&
          !path.endsWith('.pts') &&
          !path.endsWith('.ptsobj') &&
          !path.endsWith('.tmp') &&
          !path.includes('/node_modules/')
        )
          uncertain = true
      })
      watchers.push(watcher)
      watcher.on('error', lost)
    }
    try {
      for (const root of new Set(p.include)) track(root, true)
      for (const root of new Set(p.watchedFiles.map((file) => dirname(file)))) track(root, false)
    } catch {
      lost()
    }
  }
  async function reload() {
    stop()
    pending.clear()
    structural = false
    uncertain = false
    const next = await openQueryProject(config, options)
    try {
      if (!incrementalServices.has(next)) throw new Error('Incremental projects require cache.deterministic: true.')
      listen(next)
      const analysis = await next.analyzeProject()
      if (options.prewarm) await next.prewarm()
      const updated = revise(next.rootDir, next.configIdentity, undefined, analysis.statements, [])
      const old = project
      project = next
      tree = updated
      lastScan = Date.now()
      installed = false
      outputs.clear()
      await old?.close()
      return tree.snapshot
    } catch (error) {
      lost()
      await next.close()
      throw error
    }
  }
  function enqueue<T>(run: () => Promise<T>, invalidate = true) {
    if (closed) return Promise.reject(new Error('Incremental project is closed.'))
    const task = queue.then(run)
    queue = task.then(
      () => undefined,
      () => {
        if (invalidate) uncertain = true
      }
    )
    return task
  }
  async function reconcile() {
    // A periodic inventory pass can keep the existing database and projection
    // analysis. A configuration mismatch always starts a new project.
    pending.clear()
    structural = false
    try {
      const analysis = await project.analyzeProject()
      const keep = new Set(analysis.statements.map((q) => q.source))
      const removed = tree.snapshot.sources.filter((path) => !keep.has(path))
      const changes = analysis.statements.filter(
        (q) => !treeHas(q.source) || tree.snapshot.analysis(q.source).sourceSha256 !== q.sourceSha256
      )
      if (removed.length || changes.length) {
        tree = revise(project.rootDir, project.configIdentity, tree, changes, removed)
        installed = false
        outputs.clear()
      }
      lastScan = Date.now()
      return tree.snapshot
    } catch (error) {
      if (error instanceof Error && error.message.includes('configuration input changed')) return reload()
      throw error
    }
  }
  async function sync(hints?: ProjectChanges) {
    if (uncertain || (options.watch && !watchers.length)) return reload()
    if ((!hints && !options.watch) || (options.watch && Date.now() - lastScan > 30000)) return reconcile()
    for (const path of [...(hints?.changed ?? []), ...(hints?.removed ?? [])]) {
      if (!isAbsolute(path) || resolve(path) !== path) throw new Error('Expected a normalized absolute input path.')
      pending.add(path)
    }
    if (!pending.size) return tree.snapshot
    const paths = Array.from(pending).sort()
    pending.clear()
    if (paths.some((p) => project.watchedFiles.includes(p))) return reload()
    // Use the canonical inventory for additions, deletions and alias changes.
    let removed: string[] = []
    let changed = paths
    if (hints?.removed?.length || paths.some((p) => !treeHas(p)) || structural) {
      structural = false
      const inventory = new Set(await project.sources())
      removed = tree.snapshot.sources.filter((p) => !inventory.has(p))
      changed = [...new Set([...paths.filter((p) => inventory.has(p)), ...[...inventory].filter((p) => !treeHas(p))])]
      if (!options.watch && hints?.changed?.some((p) => !inventory.has(p)))
        throw new Error('Changed SQL path is outside the project inventory.')
      if (hints?.removed?.some((p) => inventory.has(p))) throw new Error('Removed SQL path still exists.')
    }
    // With a complete change list the caller owns configuration invalidation.
    // Strict and watcher-only requests still verify every input at both boundaries.
    const fresh = changed.length ? await currentServices().changes(changed, hints !== undefined && !options.watch) : []
    const hashes = await sourceHashes(changed)
    if (fresh.length !== changed.length || fresh.some((q) => q.sourceSha256 !== hashes.get(q.source)))
      throw new Error('SQL changed during incremental analysis.')
    const next = revise(project.rootDir, project.configIdentity, tree, fresh, removed)
    if (removed.length || fresh.some((q) => !treeHas(q.source))) installed = false
    for (const q of fresh)
      if (!treeHas(q.source) || tree.snapshot.analysis(q.source).sourceSha256 !== q.sourceSha256) outputs.add(q.source)
    if (next !== tree) await currentServices().persist(fresh, removed)
    tree = next
    return next.snapshot
  }
  function currentServices() {
    const services = incrementalServices.get(project)
    if (!services) throw new Error('Incremental compiler services unavailable.')
    return services
  }
  function treeHas(path: string) {
    try {
      tree.snapshot.analysis(path)
      return true
    } catch {
      return false
    }
  }
  await reload()
  const api: IncrementalProject = {
    get watchedFiles() {
      return [...project.watchedFiles]
    },
    get current() {
      return tree.snapshot
    },
    get metrics() {
      return project.metrics
    },
    get lastReuse() {
      return project.lastReuse
    },
    update(hints) {
      const copy = hints ? { changed: [...(hints.changed ?? [])], removed: [...(hints.removed ?? [])] } : undefined
      return enqueue(() => sync(copy))
    },
    refresh: () => enqueue(reload),
    transform(path, content, revision) {
      return enqueue(async () => {
        const snapshot = tree.snapshot
        if (revision !== undefined && revision !== snapshot.revision) throw new Error('SQL revision changed.')
        const saved = snapshot.analysis(path)
        if (digest(content) === saved.sourceSha256) return saved
        const query =
          revision === undefined ? await project.analyze(path, content) : await currentServices().overlay(path, content)
        // Never publish or mutate a saved revision while serving overlays.
        return query
      }, false)
    },
    prewarm: () => enqueue(() => project.prewarm()),
    generate(params = {}) {
      return enqueue(async () => {
        if (options.watch || uncertain) await sync()
        const { generateSession } = await import('./generator.js')
        const services = currentServices()
        const delta = installed && !params.check ? [...outputs].map((path) => tree.snapshot.analysis(path)) : undefined
        const result = await generateSession(project, services.config, delta, tree.snapshot, params.check)
        installed = true
        outputs.clear()
        return result
      })
    },
    async close() {
      closed = true
      options.signal?.removeEventListener('abort', abort)
      await queue
      stop()
      await project.close()
    },
  }
  function abort() {
    void api.close()
  }
  options.signal?.addEventListener('abort', abort, { once: true })
  if (options.signal?.aborted) await api.close()
  return api
}
