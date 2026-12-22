/** One request or job. The deadline is absolute on the local performance.now() clock. */
export interface DatabaseScope {
  readonly deadlineAt: number
  // The AbortSignal subset keeps runtime declarations usable with just the ECMAScript lib.
  readonly signal?: {
    readonly aborted: boolean
    readonly reason?: unknown
    addEventListener(type: 'abort', listener: () => void, options?: { once: boolean }): void
    removeEventListener(type: 'abort', listener: () => void): void
  }
}

export function snapshotScope(value: DatabaseScope): DatabaseScope {
  const { deadlineAt, signal } = value
  if (!Number.isFinite(deadlineAt)) throw new TypeError('Expected a finite performance.now() deadline.')
  if (
    signal !== undefined &&
    (typeof signal?.aborted !== 'boolean' ||
      typeof signal.addEventListener !== 'function' ||
      typeof signal.removeEventListener !== 'function')
  )
    throw new TypeError('Expected an AbortSignal.')
  return Object.freeze({ deadlineAt, signal })
}

function timeout() {
  return new DOMException('The database deadline expired.', 'TimeoutError')
}

function abortReason(reason: unknown) {
  return reason === undefined ? new DOMException('Database operation aborted.', 'AbortError') : reason
}

export function interruption({ deadlineAt, signal }: DatabaseScope): unknown {
  if (signal?.aborted) return abortReason(signal.reason)
  if (performance.now() >= deadlineAt) return timeout()
  return undefined
}

// Check synchronously at admission as well. A timer can be delayed by synchronous
// work. Once a terminal reply wins, a late timeout cannot revise that evidence.
export function watchScope(scope: DatabaseScope) {
  const { deadlineAt, signal } = scope
  let timer: ReturnType<typeof setTimeout> | undefined
  let stop: (reason: unknown) => void
  const stopped = new Promise<never>((_, reject) => {
    stop = reject
  })
  // An adapter can synchronously abort and throw before it returns a promise.
  void stopped.catch(() => {})
  function abort() {
    stop(abortReason(signal?.reason))
  }
  function arm() {
    const remaining = deadlineAt - performance.now()
    if (remaining <= 0) stop(timeout())
    else timer = setTimeout(arm, Math.min(2_147_483_647, Math.ceil(remaining)))
  }
  signal?.addEventListener('abort', abort, { once: true })
  arm()
  return {
    interruption: () => interruption(scope),
    wait<T>(pending: Promise<T>): Promise<T> {
      return Promise.race([pending, stopped])
    },
    close() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    },
  }
}
