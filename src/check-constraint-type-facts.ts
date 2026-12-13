import type { PostgresQueryable } from './database.js'
import { postgresCheckConstraintTypeBinding } from './typescript-names.js'

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

export interface CheckConstraintLiteralUnionFact {
  readonly attname: string
  readonly attnum: number
  readonly constraintNames: readonly string[]
  readonly labels: readonly string[]
  readonly relid: number
  readonly relname: string
  readonly schema: string
  readonly typeName: string
}

interface CheckConstraintCatalogRow {
  readonly attname: string
  readonly attnum: number
  readonly collation_is_deterministic: boolean
  readonly constraint_name: string
  readonly expression: string
  readonly operators_are_builtin: boolean
  readonly relid: number
  readonly relname: string
  readonly schema: string
}

interface LoadCheckConstraintLiteralUnionFactsOptions {
  readonly relids?: readonly number[]
  readonly schemas?: readonly string[]
}

const defaultSchemas = ['public']

export function checkConstraintLiteralUnionTypeName(row: {
  readonly attname: string
  readonly relname: string
  readonly schema: string
}): string {
  return postgresCheckConstraintTypeBinding(row.schema, row.relname, row.attname)
}

export function checkConstraintLiteralUnionColumnKey(row: { readonly attnum: number; readonly relid: number }): string {
  return `${row.relid}:${row.attnum}`
}

function quotedIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`
}

function columnPattern(attname: string): string {
  return `(?:${escapeRegExp(attname)}|${escapeRegExp(quotedIdentifier(attname))})`
}

function stripOuterParens(input: string): string {
  let current = input.trim()

  while (current.startsWith('(') && current.endsWith(')')) {
    let depth = 0
    let quote: "'" | null = null
    let wrapsWholeExpression = true

    for (let index = 0; index < current.length; index += 1) {
      const char = current[index]
      const next = current[index + 1]
      if (!char) {
        continue
      }

      if (quote) {
        if (char === quote) {
          if (next === quote) {
            index += 1
          } else {
            quote = null
          }
        }
        continue
      }

      if (char === "'") {
        quote = "'"
        continue
      }

      if (char === '(') {
        depth += 1
      } else if (char === ')') {
        depth -= 1
        if (depth === 0 && index < current.length - 1) {
          wrapsWholeExpression = false
          break
        }
      }

      if (depth < 0) {
        wrapsWholeExpression = false
        break
      }
    }

    if (!wrapsWholeExpression || depth !== 0) {
      break
    }

    current = current.slice(1, -1).trim()
  }

  return current
}

function splitTopLevel(input: string, separator: string): string[] {
  const values: string[] = []
  let current = ''
  let depth = 0
  let quote: "'" | null = null

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]
    const next = input[index + 1]
    if (!char) {
      continue
    }

    if (quote) {
      current += char
      if (char === quote) {
        if (next === quote) {
          current += next
          index += 1
        } else {
          quote = null
        }
      }
      continue
    }

    if (char === "'") {
      quote = "'"
      current += char
      continue
    }

    if (char === '(') {
      depth += 1
      current += char
      continue
    }

    if (char === ')') {
      depth = Math.max(0, depth - 1)
      current += char
      continue
    }

    if (depth === 0 && input.slice(index, index + separator.length).toUpperCase() === separator.toUpperCase()) {
      values.push(current.trim())
      current = ''
      index += separator.length - 1
      continue
    }

    current += char
  }

  const trimmed = current.trim()
  if (trimmed.length > 0) {
    values.push(trimmed)
  }
  return values
}

function splitTopLevelSqlList(input: string): string[] {
  return splitTopLevel(input, ',')
}

function castableSqlLiteralPattern(): RegExp {
  return /^'((?:''|[^'])*)'(?:\s*::\s*(?:(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\.)?(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)(?:\[\])?)?$/u
}

function parseSqlStringLiteral(input: string): string | null {
  const match = castableSqlLiteralPattern().exec(stripOuterParens(input))
  return match?.[1] === undefined ? null : match[1].replaceAll("''", "'")
}

function parseAnyArrayLiteralUnion(expression: string, attname: string): readonly string[] | null {
  const match = new RegExp(`^${columnPattern(attname)}\\s*=\\s*ANY\\s*\\(\\s*ARRAY\\[(.*)\\]\\s*\\)$`, 'u').exec(
    expression
  )
  const body = match?.[1]
  if (!body) {
    return null
  }

  const labels = splitTopLevelSqlList(body).map(parseSqlStringLiteral)
  return labels.every((label): label is string => label !== null) && labels.length > 0 ? labels : null
}

function parseEqualityLiteralUnion(expression: string, attname: string): readonly string[] | null {
  const match = new RegExp(`^${columnPattern(attname)}\\s*=\\s*(.+)$`, 'u').exec(expression)
  const label = match?.[1] ? parseSqlStringLiteral(match[1]) : null
  return label === null ? null : [label]
}

function isColumnIsNullExpression(expression: string, attname: string): boolean {
  return new RegExp(`^${columnPattern(attname)}\\s+IS\\s+NULL$`, 'iu').test(stripOuterParens(expression))
}

function parseDirectLiteralUnion(expression: string, attname: string): readonly string[] | null {
  return parseAnyArrayLiteralUnion(expression, attname) ?? parseEqualityLiteralUnion(expression, attname)
}

function parseOrLiteralUnion(expression: string, attname: string): readonly string[] | null {
  const parts = splitTopLevel(expression, ' OR ')
  if (parts.length <= 1) {
    return null
  }

  const labels: string[] = []
  for (const part of parts) {
    const strippedPart = stripOuterParens(part)
    if (isColumnIsNullExpression(strippedPart, attname)) {
      continue
    }

    const partLabels = parseDirectLiteralUnion(strippedPart, attname)
    if (!partLabels) {
      return null
    }
    labels.push(...partLabels)
  }

  return labels.length > 0 ? labels : null
}

function parseLiteralUnionConstraintExpression(expression: string, attname: string): readonly string[] | null {
  const stripped = stripOuterParens(expression)
  return parseDirectLiteralUnion(stripped, attname) ?? parseOrLiteralUnion(stripped, attname)
}

interface ParsedLiteralUnion {
  readonly attname: string
  readonly labels: readonly string[] | null
}

const LITERAL_UNION_CACHE_LIMIT = 512
const literalUnionCaches = new WeakMap<PostgresQueryable, Map<string, ParsedLiteralUnion>>()

function cachedLiteralUnionLabels(
  client: PostgresQueryable,
  { expression, attname }: CheckConstraintCatalogRow
): readonly string[] | null {
  if (expression.length > 2048 || attname.length > 256) {
    return parseLiteralUnionConstraintExpression(expression, attname)
  }

  let cache = literalUnionCaches.get(client)
  if (!cache) {
    cache = new Map()
    literalUnionCaches.set(client, cache)
  }
  const cached = cache.get(expression)
  if (cached && cached.attname === attname) return cached.labels

  const labels = parseLiteralUnionConstraintExpression(expression, attname)
  if (!cached && cache.size >= LITERAL_UNION_CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(expression, { attname, labels })
  return labels
}

function intersectLabels(left: readonly string[], right: readonly string[]): readonly string[] {
  const rightLabels = new Set(right)
  return left.filter((label) => rightLabels.has(label))
}

function mergeFact(
  facts: Map<string, CheckConstraintLiteralUnionFact>,
  row: CheckConstraintCatalogRow,
  labels: readonly string[]
): void {
  const key = checkConstraintLiteralUnionColumnKey(row)
  const existing = facts.get(key)
  if (!existing) {
    facts.set(key, {
      attname: row.attname,
      attnum: row.attnum,
      constraintNames: [row.constraint_name],
      labels: [...new Set(labels)],
      relid: row.relid,
      relname: row.relname,
      schema: row.schema,
      typeName: checkConstraintLiteralUnionTypeName(row),
    })
    return
  }

  facts.set(key, {
    ...existing,
    constraintNames: [...existing.constraintNames, row.constraint_name],
    labels: intersectLabels(existing.labels, labels),
  })
}

export async function loadCheckConstraintLiteralUnionFacts(
  client: PostgresQueryable,
  options: LoadCheckConstraintLiteralUnionFactsOptions = {}
): Promise<readonly CheckConstraintLiteralUnionFact[]> {
  const relids = options.relids
  const schemas = options.schemas ?? defaultSchemas
  const relationFilter =
    relids && relids.length > 0 ? 'con.conrelid = any($1::oid[])' : 'namespace.nspname = any($1::text[])'
  const params: unknown[] = [relids && relids.length > 0 ? [...relids] : [...schemas]]
  const result = await client.query<CheckConstraintCatalogRow>(
    `
      select
        namespace.nspname as schema,
        class.oid::int as relid,
        class.relname,
        attribute.attnum::int as attnum,
        attribute.attname,
        (attribute.attcollation = 0 or (
          select collisdeterministic from pg_collation where oid = attribute.attcollation
        )) as collation_is_deterministic,
        con.conname as constraint_name,
        pg_get_expr(con.conbin, con.conrelid) as expression,
        con.oid not in (
          select operator_dependency.objid
          from pg_depend operator_dependency
          where operator_dependency.classid = 'pg_constraint'::regclass
            and operator_dependency.objsubid = 0
            and operator_dependency.refclassid = 'pg_operator'::regclass
        ) as operators_are_builtin
      from pg_constraint con
      join pg_class class
        on class.oid = con.conrelid
      join pg_namespace namespace
        on namespace.oid = class.relnamespace
      cross join lateral (
        select attnum, attname, attcollation
        from pg_attribute
        where attrelid = con.conrelid
          and attnum = con.conkey[1]
          and attnum > 0
          and not attisdropped
        limit 1
      ) attribute
      where ${relationFilter}
        and con.contype = 'c'
        and con.conenforced
        and not con.connoinherit
        and con.convalidated
        and array_length(con.conkey, 1) = 1
      order by namespace.nspname, class.relname, attribute.attnum, con.conname
    `,
    params
  )

  const facts = new Map<string, CheckConstraintLiteralUnionFact>()
  for (const row of result.rows) {
    if (!row.collation_is_deterministic || !row.operators_are_builtin) {
      continue
    }
    const labels = cachedLiteralUnionLabels(client, row)
    if (!labels || labels.length === 0) {
      continue
    }
    mergeFact(facts, row, labels)
  }

  return [...facts.values()]
    .filter((fact) => fact.labels.length > 0)
    .map((fact) => ({
      ...fact,
      constraintNames: fact.constraintNames.toSorted(),
    }))
}
