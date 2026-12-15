import { realpath } from 'node:fs/promises'
import { stamp } from './catalog.js'
import { startCluster, withClient, withCluster, type Scratch } from './database.js'
import { flow } from './flow.js'
import { materialize, snapshot } from './git.js'
import { migrations, readHistory, suffix, type History } from './history.js'
import { requireThat } from './io.js'
import { prefix } from './ledger.js'
import { evaluate, generated, verifyFiles, type Revision, type ProjectOptions } from './project.js'
import { replay } from './runner.js'

export interface Selection extends Revision {
  readonly url: string
}

export interface CheckOptions extends ProjectOptions {
  /** Accepted Git revision supplied by the host for a serialized integration. */
  readonly base?: string
}

export async function check(root: string, options: CheckOptions = {}) {
  const history = await readHistory(root)
  let generatedFiles = options.generatedFiles
  if (options.base !== undefined) {
    const accepted = await snapshot(root, options.base)
    const files = new Map([...accepted.files].filter(([file]) => file.startsWith(migrations + '/')))
    const copy = await materialize(root, files)
    try {
      suffix(await readHistory(copy.dir), history)
      generatedFiles ||= [...accepted.files.keys()].some(generated)
    } finally {
      await copy.close()
    }
  }
  return withCluster(async (cluster) => {
    const database = await cluster.database()
    await replay(database, history)
    return evaluate(root, database, history, 'check', { ...options, generatedFiles })
  })
}

/** The template never escapes. Only a disposable clone can receive app writes. */
export async function openPreview(directory: string, options: ProjectOptions = {}) {
  const root = await realpath(directory)
  const cluster = await startCluster()
  const life = flow('Preview', 'empty', {
    empty: { request: 'queued', stop: 'closing' },
    queued: { request: 'queued', start: 'building', stop: 'closing' },
    building: { request: 'queued', select: 'ready', failed: 'stale', stop: 'closing' },
    ready: { request: 'queued', invalidated: 'stale', failed: 'stale', stop: 'closing' },
    stale: { request: 'queued', stop: 'closing' },
    closing: { released: 'closed' },
    closed: {},
  })
  let template: { database: Scratch; history: History } | undefined
  let active: { database: Scratch; selection: Selection } | undefined
  let ticket = 0
  let tail = Promise.resolve()
  let closing: Promise<void> | undefined
  function guard(id: number) {
    requireThat(ticket === id && !closing, 'SUPERSEDED', 'The worktree requested a newer revision or closed.')
  }
  async function build(id: number) {
    guard(id)
    life.go('start')
    let draft: Scratch | undefined
    let database: Scratch | undefined
    try {
      const history = await readHistory(root)
      const previous = template?.history
      const extendsPrevious = previous?.steps.every((step) => history.steps[step.position - 1]?.key === step.key)
      let source = template?.database
      if (!source || previous?.digest !== history.digest) {
        draft = await cluster.database(extendsPrevious ? source : undefined)
        await replay(draft, history)
        source = draft
      }
      guard(id)
      const result = await evaluate(root, source, history, 'refresh', options, () => guard(id))
      database = await cluster.database(source)
      await verifyFiles(root, result)
      guard(id)
      const selection = Object.freeze({ ...result, url: database.url })
      const retired = active?.database
      const replaced = draft ? template?.database : undefined
      template = { history, database: source }
      active = { database, selection }
      draft = database = undefined
      life.go('select')
      await retired?.dispose()
      await replaced?.dispose()
      guard(id)
      return selection
    } catch (error) {
      if (ticket === id) life.go('failed')
      await database?.dispose()
      await draft?.dispose()
      throw error
    }
  }
  function refresh() {
    requireThat(!closing, 'CLOSED', 'Preview is closed.')
    const id = ++ticket
    life.go('request')
    const result = tail.then(() => build(id))
    tail = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
  async function select() {
    requireThat(life.state === 'ready' && active, 'STALE', 'No preview is current. Refresh this worktree.')
    const id = ticket
    const { selection } = active
    try {
      await withClient(selection.url, async (client) => {
        const ledger = await prefix(client, selection.history)
        requireThat(
          ledger.count === selection.history.steps.length &&
            !ledger.attempt &&
            (await stamp(client)) === selection.catalog,
          'STALE',
          'The running database no longer matches the selected revision.'
        )
      })
      await verifyFiles(root, selection)
      guard(id)
      return selection
    } catch (error) {
      if (id === ticket && life.state === 'ready') life.go('invalidated')
      throw error
    }
  }
  function close() {
    if (closing) return closing
    ++ticket
    life.go('stop')
    closing = tail.then(async () => {
      await cluster.close()
      life.go('released')
    })
    return closing
  }
  return {
    get state() {
      return life.state
    },
    refresh,
    select,
    close,
  }
}

export async function withPreview<T>(
  root: string,
  work: (selection: Selection) => Promise<T>,
  options: ProjectOptions = {}
) {
  const session = await openPreview(root, options)
  try {
    await session.refresh()
    return await work(await session.select())
  } finally {
    await session.close()
  }
}
