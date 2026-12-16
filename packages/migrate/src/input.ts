import type { Source } from './history.js'
import { requireThat } from './io.js'
import type { ProjectOptions } from './project.js'

/** Object shapes are checked at the public boundary, including plain JavaScript callers. */
export function exact(value: unknown, keys: readonly string[], name: string) {
  requireThat(
    value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value)),
    'ARGUMENT',
    'Expected a plain object for ' + name + '.'
  )
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    requireThat(
      typeof key === 'string' && keys.includes(key) && descriptor?.enumerable && 'value' in descriptor,
      'ARGUMENT',
      'Unexpected option in ' + name + ': ' + String(key)
    )
  }
}

export function nonempty(value: string, name: string) {
  requireThat(typeof value === 'string' && value.trim(), 'ARGUMENT', 'Expected a nonempty ' + name + '.')
  return value
}

export function commitId(value: string) {
  requireThat(
    typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value),
    'INVALID_COMMIT',
    'Use a full immutable Git commit ID.'
  )
  return value
}

export function list<T>(value: readonly T[] | undefined, name: string) {
  if (value === undefined) return []
  requireThat(Array.isArray(value), 'ARGUMENT', 'Expected an array of ' + name + '.')
  return Array.from<T>(value)
}

export function programs(input?: readonly Source[]) {
  return list(input, 'positional SQL programs').map((p) => {
    exact(p, ['file', 'sql'], 'program')
    return Object.freeze({ file: nonempty(p.file, 'program name'), sql: nonempty(p.sql, 'SQL statement') })
  })
}

export function policy(input: ProjectOptions) {
  requireThat(
    input.generatedFiles === undefined || typeof input.generatedFiles === 'boolean',
    'ARGUMENT',
    'Expected a boolean generation policy.'
  )
  return { generatedFiles: input.generatedFiles, programs: programs(input.programs) }
}

export function guard(signal?: AbortSignal) {
  requireThat(signal === undefined || signal instanceof AbortSignal, 'ARGUMENT', 'Expected an AbortSignal.')
  requireThat(!signal?.aborted, 'CANCELLED', 'The operation was cancelled.')
}
