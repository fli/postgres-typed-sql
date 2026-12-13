import { stat } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { cacheSlot, digest, portablePath } from './artifact-io.js'
import { mapInBatches } from './verify-inputs.js'

export function workerLimit(
  requested: number | 'auto',
  bytesPerSource: number,
  count: number,
  limit = process.constrainedMemory()
) {
  const mib = 1024 ** 2
  const cpu = requested === 'auto' ? Math.min(4, availableParallelism()) : requested
  // Respect hard cgroup limits even for explicitly requested fan-out.
  const available = limit && limit > 0 ? limit : requested === 'auto' ? process.availableMemory() : Infinity
  const perWorker = bytesPerSource > 1024 ? 2048 : 800
  return Math.max(1, Math.min(cpu, Math.floor(count / 128), Math.floor((available / mib - 350) / perWorker)))
}

type Task = { path: string; bytes: number; cost: number }
export function planAnalysis(tasks: Task[], workers: number) {
  // Longest processing time first, with more batches than workers so that
  // fast workers can take the next batch without waiting for a barrier.
  const groups = Array.from({ length: Math.max(workers * 2, Math.ceil(tasks.length / 64)) }, () => ({
    paths: [] as string[],
    cost: 0,
    bytes: 0,
  }))
  for (const item of tasks.toSorted((a, b) => b.cost - a.cost)) {
    let chosen
    for (const group of groups) {
      if (group.paths.length >= 64 || (group.paths.length && group.bytes + item.bytes > 384 * 1024)) continue
      if (!chosen || group.cost < chosen.cost) chosen = group
    }
    if (!chosen) {
      chosen = { paths: [] as string[], bytes: 0, cost: 0 }
      groups.push(chosen)
    }
    chosen.cost += item.cost
    chosen.bytes += item.bytes
    chosen.paths.push(item.path)
  }
  return groups
    .filter((g) => g.paths.length)
    .sort((a, b) => b.cost - a.cost)
    .map((g) => g.paths)
}

export async function analysisSchedule(
  directory: string,
  root: string,
  paths: readonly string[],
  workers: number | 'auto'
) {
  const key = digest(JSON.stringify(['schedule-v1', portablePath(root, directory)]))
  const history = cacheSlot(directory, key, key, 'costs')
  const saved = await history.read()
  let prior = new Map<string, number>()
  if (saved) {
    try {
      prior = new Map(JSON.parse(saved.toString('utf8')))
    } catch {
      /* A scheduling hint is optional. */
    }
  }
  const tasks = await mapInBatches(paths, async (path) => {
    const bytes = (await stat(path)).size
    const observed = prior.get(portablePath(root, path))
    const cost = observed && Number.isFinite(observed) && observed > 0 ? observed : 100 + bytes
    return { path, bytes, cost }
  })
  const size = workerLimit(workers, tasks.reduce((n, t) => n + t.bytes, 0) / tasks.length, paths.length)
  const groups = planAnalysis(tasks, size)
  const next = new Map<string, number>()
  return {
    groups,
    size,
    observe(path: string, cost: number) {
      next.set(path, cost)
    },
    async save() {
      if (!next.size) return
      const rows = tasks.map((t) => [portablePath(root, t.path), next.get(t.path) ?? t.cost])
      await history.write(Buffer.from(JSON.stringify(rows)))
    },
  }
}
