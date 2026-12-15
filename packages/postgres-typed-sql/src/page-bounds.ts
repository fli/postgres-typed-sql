import type { TypedSqlPostgresIrRowBounds as Bounds } from './analyzer-ir-model.js'
import type { PgAnalyzerQuery } from './postgres-analyzer-model.js'

type LimitFact =
  | { readonly kind: 'absent' | 'unbounded' }
  | { readonly kind: 'constant'; readonly value: number }
  | { readonly kind: 'dynamic' }

// Use exactly the same cardinality arithmetic for the analyzer and cache.
export function applyBounds(
  base: Bounds,
  limit: LimitFact,
  offset: number | null,
  hasOffset: boolean,
  ties: boolean
): Bounds {
  if ((limit.kind === 'absent' || limit.kind === 'unbounded') && !hasOffset) return base
  const maxAfterOffset = base.max === null || offset === null ? base.max : Math.max(0, base.max - offset)
  const minAfterOffset = offset === null ? 0 : Math.max(0, base.min - offset)
  const maxAfterLimit =
    limit.kind === 'constant' && (!ties || limit.value === 0)
      ? maxAfterOffset === null
        ? limit.value
        : Math.min(maxAfterOffset, limit.value)
      : maxAfterOffset
  const minAfterLimit =
    limit.kind === 'dynamic' ? 0 : limit.kind === 'constant' ? Math.min(minAfterOffset, limit.value) : minAfterOffset
  return {
    max: maxAfterLimit,
    min: maxAfterLimit === 0 ? 0 : Math.min(minAfterLimit, maxAfterLimit ?? minAfterLimit),
    proof: [
      base.proof,
      limit.kind === 'constant'
        ? ties
          ? `constant_fetch_with_ties_${limit.value}`
          : `constant_limit_${limit.value}`
        : null,
      limit.kind === 'dynamic' ? 'dynamic_limit_can_drop_rows' : null,
      hasOffset ? (offset === null ? 'offset_can_drop_rows' : `constant_offset_${offset}`) : null,
    ]
      .filter((part): part is string => part !== null)
      .join('+'),
  }
}

export function selectKind(bounds: Bounds): 'one' | 'optional' | 'many' {
  return bounds.max === 1 && bounds.min === 1 ? 'one' : bounds.max === 1 && bounds.min === 0 ? 'optional' : 'many'
}

// Text alone is never authorization. A comment, string or inner LIMIT can
// look identical. Require PostgreSQL to attest both token locations once.
export function pageSuffix(sql: string) {
  const m =
    /\b(limit|offset)([ \r\n\t]+)(0|[1-9][0-9]{0,9})(?:([ \r\n\t]+offset[ \r\n\t]+)(0|[1-9][0-9]{0,9}))?([ \r\n\t]*(?:;[ \r\n\t]*)?)$/iu.exec(
      sql
    )
  if (!m?.[1] || !m[2] || !m[3]) return
  const first = Number(m[3])
  const limit = m[1].toLowerCase() === 'limit'
  if (first > 2147483647 || (m[5] && (!limit || Number(m[5]) > 2147483647))) return
  const start = m.index + m[1].length + m[2].length
  const prefix = sql.slice(0, start)
  return {
    prefix,
    gap: m[4] ?? '',
    ending: m[6] ?? '',
    limit: limit ? first : undefined,
    offset: limit ? (m[5] ? Number(m[5]) : undefined) : first,
    first: m[3],
    second: m[5] ?? '',
  }
}

export const unpaged = new WeakMap<Bounds, Bounds>()

export function rememberBase(query: PgAnalyzerQuery, sql: string, bounds: Bounds, base: Bounds) {
  if (
    query.commandType !== 'SELECT' ||
    query.limitWithTies ||
    query.hasModifyingCTE ||
    (query.limitLocation === undefined && query.offsetLocation === undefined)
  )
    return
  const page = pageSuffix(sql)
  if (
    !page ||
    !!query.hasLimitCount !== (page.limit !== undefined) ||
    !!query.hasLimitOffset !== (page.offset !== undefined)
  )
    return
  const start = Buffer.byteLength(page.prefix)
  if (page.limit !== undefined && start !== query.limitLocation) return
  if (
    page.offset !== undefined &&
    query.offsetLocation !== start + (page.gap ? page.first.length + page.gap.length : 0)
  )
    return
  unpaged.set(bounds, base)
}

export function rebindPage(sql: string, base: Bounds, page: NonNullable<ReturnType<typeof pageSuffix>>) {
  const old = pageSuffix(sql)
  if (!old || old.gap !== page.gap || (page.limit === undefined) !== (old.limit === undefined)) return
  const rowBounds = applyBounds(
    base,
    page.limit === undefined ? { kind: 'absent' } : { kind: 'constant', value: page.limit },
    page.offset ?? 0,
    page.offset !== undefined,
    false
  )
  unpaged.set(rowBounds, base)
  return {
    sql: old.prefix + page.first + old.gap + page.second + old.ending,
    rowBounds,
    resultKind: selectKind(rowBounds),
  }
}
