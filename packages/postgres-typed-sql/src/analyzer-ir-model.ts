import type { TypedSqlResultKind } from './runtime.js'
import type { PostgresTypeFact } from './postgres-types.js'

export interface TypedSqlPostgresIr {
  readonly accessEvidence: TypedSqlPostgresIrAccessEvidence
  readonly analyzerSchemaVersion: number
  readonly command: string
  readonly name: string
  readonly params: readonly TypedSqlPostgresIrParam[]
  readonly postgresVersionNum: number
  readonly resultColumns: readonly TypedSqlPostgresIrColumn[]
  readonly resultKind: TypedSqlResultKind
  readonly rowBounds: TypedSqlPostgresIrRowBounds
  readonly sourceFile: string
}

export type TypedSqlPostgresIrAccessConcern =
  | {
      readonly command: 'DELETE' | 'INSERT' | 'MERGE' | 'UPDATE'
      readonly kind: 'definiteDml'
    }
  | {
      readonly kind: 'dataModifyingCte'
    }
  | {
      readonly kind: 'rowLock'
    }
  | {
      readonly kind: 'volatileExecution'
    }
  | {
      readonly kind: 'procedureCall'
    }
  | {
      readonly kind: 'opaqueRoutine'
    }

export type TypedSqlPostgresIrAccessEvidence =
  | {
      readonly kind: 'provenReadOnly'
    }
  | {
      readonly kind: 'notProvenReadOnly'
      readonly reasons: readonly [TypedSqlPostgresIrAccessConcern, ...TypedSqlPostgresIrAccessConcern[]]
    }

export interface TypedSqlPostgresIrRowBounds {
  /** A finite upper bound proved by analysis, or null when no finite upper bound was proved. */
  readonly max: number | null
  readonly min: number
  readonly proof: string
}

export interface TypedSqlPostgresIrParam extends PostgresTypeFact {
  readonly checkConstraintType?: TypedSqlPostgresIrCheckConstraintTypeExpression
  readonly name: string
  readonly nullAdmission: TypedSqlPostgresIrParamNullAdmission
  readonly nullAdmissionReasons: readonly TypedSqlNullAdmissionReason[]
}

export type TypedSqlPostgresIrParamNullAdmission = 'accepts' | 'rejects' | 'unknown'

export type TypedSqlNullAdmissionReasonCode =
  | 'target_not_null'
  | 'domain_not_null'
  | 'check_rejects'
  | 'required_nonnull'
  | 'conditional_required_nonnull'
  | 'opaque_callable'
  | 'opaque_trigger'
  | 'check_unresolved'
  | 'domain_unresolved'
  | 'index_unresolved'
  | 'unsupported_projection'
  | 'write_unresolved'
  | 'unresolved'

export interface TypedSqlNullAdmissionReason {
  readonly code: TypedSqlNullAdmissionReasonCode
  readonly message: string
  /** Zero-based UTF-8 byte offset in compiled SQL, when available. */
  readonly compiledByteOffset?: number
}

export interface TypedSqlPostgresIrColumn extends PostgresTypeFact {
  /** Present only when the SQL expression proves a flat array result. */
  readonly arrayShape?: {
    readonly dimensions: 1
    readonly elementNullability: TypedSqlPostgresIrResultNullability
  }
  readonly checkConstraintType?: TypedSqlPostgresIrCheckConstraintTypeExpression
  /** The immediate analyzed expression source, not ultimate column lineage. */
  readonly expressionSource: TypedSqlPostgresIrColumnExpressionSource
  readonly jsonbFunctionOid?: number
  readonly jsonShape?: TypedSqlPostgresIrJsonShape
  readonly name: string | null
  readonly nullability: TypedSqlPostgresIrResultNullability
}

export type TypedSqlPostgresIrResultNullability =
  | {
      readonly basis: string
      readonly kind: 'nonNull'
    }
  | {
      readonly evidence: string
      readonly kind: 'nullable'
    }
  | {
      readonly kind: 'unknown'
      readonly reason: string
    }

export type TypedSqlPostgresIrCheckConstraintTypeExpression =
  | {
      readonly kind: 'literalUnion'
      readonly labels: readonly string[]
    }
  | {
      readonly kind: 'intersection' | 'union'
      readonly members: readonly TypedSqlPostgresIrCheckConstraintTypeExpression[]
    }

export type TypedSqlPostgresIrJsonShape =
  | {
      readonly kind: 'document'
      readonly value: TypedSqlPostgresIrJsonShape
      readonly nullability: TypedSqlPostgresIrResultNullability
    }
  | {
      readonly kind: 'array'
      readonly element: TypedSqlPostgresIrJsonShape
      /** Exact positions when constructed from a complete static argument list. */
      readonly elements?: readonly TypedSqlPostgresIrJsonShape[]
      readonly nullability: TypedSqlPostgresIrResultNullability
    }
  | {
      readonly fields: readonly TypedSqlPostgresIrJsonField[]
      readonly kind: 'object'
      readonly nullability: TypedSqlPostgresIrResultNullability
    }
  | {
      readonly kind: 'opaque'
      readonly nullability: TypedSqlPostgresIrResultNullability
    }
  | {
      /** JSON null is a value, independent of SQL nullability. */
      readonly kind: 'null'
      /** Authored SQL scalar identity when NULL was embedded by a JSON constructor. */
      readonly sqlType?: PostgresTypeFact
      readonly nullability: TypedSqlPostgresIrResultNullability
    }
  | {
      /** No SQL value is present; COALESCE can skip this alternative. */
      readonly kind: 'sqlNull'
      readonly sqlType?: PostgresTypeFact
      readonly nullability: TypedSqlPostgresIrResultNullability
    }
  | {
      /** A decoded JSON primitive, with no invented source SQL scalar type. */
      readonly kind: 'jsonScalar'
      readonly nullability: TypedSqlPostgresIrResultNullability
      readonly value: boolean | number | string
    }
  | {
      readonly kind: 'jsonNumber'
      readonly nullability: TypedSqlPostgresIrResultNullability
      readonly decimalSource?: string
    }
  | {
      readonly alternatives: readonly TypedSqlPostgresIrJsonShape[]
      readonly kind: 'union'
      readonly nullability: TypedSqlPostgresIrResultNullability
    }
  | (PostgresTypeFact & {
      readonly kind: 'stringLiteral'
      readonly nullability: TypedSqlPostgresIrResultNullability
      readonly value: string
    })
  | (PostgresTypeFact & {
      readonly checkConstraintType?: TypedSqlPostgresIrCheckConstraintTypeExpression
      readonly kind: 'scalar'
      readonly sqlScalar?: true
      readonly nullability: TypedSqlPostgresIrResultNullability
    })

export interface TypedSqlPostgresIrJsonField {
  readonly optional?: boolean
  readonly name: string
  readonly propertyName?: string
  readonly shape: TypedSqlPostgresIrJsonShape
}

export type TypedSqlPostgresIrColumnExpressionSource =
  | {
      readonly kind: 'derivedVar'
      readonly relname?: string | null
      readonly varattno: number
      readonly varlevelsup: number
      readonly varno: number
      readonly varnullingrels: readonly number[]
    }
  | {
      readonly attname?: string
      readonly kind: 'tableColumn'
      readonly relname?: string | null
      readonly varattno: number
      readonly varlevelsup: number
      readonly varno: number
      readonly varnullingrels: readonly number[]
    }
  | {
      readonly kind: 'expression'
      readonly tag: string
    }

export interface TypedSqlPostgresIrCompiledConfig {
  readonly operation?: boolean
  readonly name: string
  readonly parameterNames: readonly string[]
  readonly sourceFile: string
  readonly sql: string
}

export function checkConstraintTypeKey(type: TypedSqlPostgresIrCheckConstraintTypeExpression): string {
  return type.kind === 'literalUnion'
    ? `literalUnion:${JSON.stringify(type.labels.toSorted())}`
    : `${type.kind}(${type.members.map(checkConstraintTypeKey).toSorted().join(',')})`
}

export function resultNullabilityAllowsNull(nullability: TypedSqlPostgresIrResultNullability): boolean {
  return nullability.kind !== 'nonNull'
}

export function unionResultNullabilities(
  nullabilities: readonly TypedSqlPostgresIrResultNullability[],
  basis: string
): TypedSqlPostgresIrResultNullability {
  if (nullabilities.length === 0) {
    return { kind: 'unknown', reason: `${basis}:no_inputs` }
  }
  const nullable = nullabilities.find((candidate) => candidate.kind === 'nullable')
  if (nullable?.kind === 'nullable') {
    return { evidence: `${basis}:${nullable.evidence}`, kind: 'nullable' }
  }
  const unknown = nullabilities.find((candidate) => candidate.kind === 'unknown')
  if (unknown?.kind === 'unknown') {
    return { kind: 'unknown', reason: `${basis}:${unknown.reason}` }
  }
  return { basis, kind: 'nonNull' }
}

export function intersectResultNullabilities(
  left: TypedSqlPostgresIrResultNullability,
  right: TypedSqlPostgresIrResultNullability,
  basis: string
): TypedSqlPostgresIrResultNullability {
  if (left.kind === 'nonNull' || right.kind === 'nonNull') {
    return { basis, kind: 'nonNull' }
  }
  if (left.kind === 'nullable' && right.kind === 'nullable') {
    return { evidence: `${basis}:${left.evidence}+${right.evidence}`, kind: 'nullable' }
  }
  const reason = left.kind === 'unknown' ? left.reason : right.kind === 'unknown' ? right.reason : 'incomplete'
  return { kind: 'unknown', reason: `${basis}:${reason}` }
}

export function jsonShapeWithNullability(
  shape: TypedSqlPostgresIrJsonShape,
  nullability: TypedSqlPostgresIrResultNullability
): TypedSqlPostgresIrJsonShape {
  return { ...shape, nullability }
}

export function flattenJsonShapeAlternatives(
  shape: TypedSqlPostgresIrJsonShape
): readonly TypedSqlPostgresIrJsonShape[] {
  return shape.kind === 'union' ? shape.alternatives.flatMap(flattenJsonShapeAlternatives) : [shape]
}

function jsonShapeKey(shape: TypedSqlPostgresIrJsonShape): string {
  switch (shape.kind) {
    case 'document':
      return keyPart(JSON.stringify([shape.kind, shape.nullability.kind])) + keyPart(jsonShapeKey(shape.value))
    case 'array':
      return (
        keyPart(JSON.stringify([shape.kind, shape.nullability.kind])) +
        keyPart(jsonShapeKey(shape.element)) +
        (shape.elements == null ? '0' : `1${keyList(shape.elements.map(jsonShapeKey))}`)
      )
    case 'object':
      return (
        keyPart(JSON.stringify([shape.kind, shape.nullability.kind])) +
        keyList(
          shape.fields
            .map((field) => [field.name, keyPart(field.propertyName ?? '') + jsonShapeKey(field.shape)] as const)
            .toSorted(([left], [right]) => left.localeCompare(right))
            .map(([name, key]) => keyPart(name) + keyPart(key))
        )
      )
    case 'null':
    case 'sqlNull':
      return JSON.stringify({
        kind: shape.kind,
        nullability: shape.nullability.kind,
        sqlTypeOid: shape.sqlType?.pgTypeOid,
      })
    case 'opaque':
      return JSON.stringify({ kind: shape.kind, nullability: shape.nullability.kind })
    case 'jsonScalar':
      return JSON.stringify({ kind: shape.kind, nullability: shape.nullability.kind, value: shape.value })
    case 'jsonNumber':
      return JSON.stringify({
        kind: shape.kind,
        nullability: shape.nullability.kind,
        decimalSource: shape.decimalSource,
      })
    case 'scalar':
      return JSON.stringify({
        sqlScalar: shape.sqlScalar,
        checkConstraintType: shape.checkConstraintType ? checkConstraintTypeKey(shape.checkConstraintType) : undefined,
        kind: shape.kind,
        nullability: shape.nullability.kind,
        pgType: shape.pgType,
        pgTypeKind: shape.pgTypeKind,
        pgTypeOid: shape.pgTypeOid,
      })
    case 'stringLiteral':
      return JSON.stringify({
        kind: shape.kind,
        nullability: shape.nullability.kind,
        pgType: shape.pgType,
        pgTypeKind: shape.pgTypeKind,
        pgTypeOid: shape.pgTypeOid,
        value: shape.value,
      })
    case 'union':
      return (
        keyPart(JSON.stringify([shape.kind, shape.nullability.kind])) +
        keyList(shape.alternatives.map(jsonShapeKey).toSorted())
      )
  }
}

function keyPart(value: string): string {
  return `${value.length}:${value}`
}

function keyList(values: readonly string[]): string {
  return `${values.length}:${values.map(keyPart).join('')}`
}

function uniqueJsonShapes(shapes: readonly TypedSqlPostgresIrJsonShape[]): readonly TypedSqlPostgresIrJsonShape[] {
  const seen = new Set<string>()
  return shapes.filter((shape) => {
    const key = jsonShapeKey(shape)
    if (seen.has(key)) {
      return false
    }
    seen.add(key)
    return true
  })
}

/** A null candidate represents an arm whose only possible value is SQL NULL. */
export function joinJsonShapes(
  candidates: readonly (TypedSqlPostgresIrJsonShape | null)[],
  allNullFallback: TypedSqlPostgresIrJsonShape
): TypedSqlPostgresIrJsonShape {
  const nullability = unionResultNullabilities(
    candidates.length === 0
      ? [{ kind: 'unknown', reason: 'no_json_candidates' }]
      : candidates.map((candidate) =>
          candidate ? candidate.nullability : { evidence: 'null_json_arm', kind: 'nullable' }
        ),
    'json_join'
  )
  const alternatives = uniqueJsonShapes(
    candidates.flatMap((candidate) =>
      candidate
        ? flattenJsonShapeAlternatives(candidate)
            .filter((shape) => shape.kind !== 'sqlNull')
            .map((shape) => jsonShapeWithNullability(shape, { basis: 'json_alternative', kind: 'nonNull' }))
        : []
    )
  )
  if (alternatives.some((shape) => shape.kind === 'opaque')) {
    return { kind: 'opaque', nullability }
  }

  const onlyAlternative = alternatives.length === 1 ? alternatives[0] : undefined
  if (onlyAlternative) {
    return jsonShapeWithNullability(onlyAlternative, nullability)
  }
  return alternatives.length === 0
    ? candidates.length > 0 && candidates.every((candidate) => !candidate || candidate.kind === 'sqlNull')
      ? {
          kind: 'sqlNull',
          ...(allNullFallback.kind === 'sqlNull' && allNullFallback.sqlType
            ? { sqlType: allNullFallback.sqlType }
            : {}),
          nullability,
        }
      : jsonShapeWithNullability(allNullFallback, nullability)
    : { alternatives, kind: 'union', nullability }
}

export function unionJsonShapes(
  left: TypedSqlPostgresIrJsonShape,
  right: TypedSqlPostgresIrJsonShape
): TypedSqlPostgresIrJsonShape {
  return joinJsonShapes([left, right], left)
}

export function intersectJsonShapes(
  left: TypedSqlPostgresIrJsonShape,
  right: TypedSqlPostgresIrJsonShape
): TypedSqlPostgresIrJsonShape {
  const nullability = intersectResultNullabilities(left.nullability, right.nullability, 'json_intersection')
  if (left.kind === 'opaque') {
    return jsonShapeWithNullability(right, nullability)
  }
  if (right.kind === 'opaque') {
    return jsonShapeWithNullability(left, nullability)
  }

  const alternatives = uniqueJsonShapes(
    [...flattenJsonShapeAlternatives(left), ...flattenJsonShapeAlternatives(right)].map((shape) =>
      jsonShapeWithNullability(shape, { basis: 'json_alternative', kind: 'nonNull' })
    )
  )
  const onlyAlternative = alternatives.length === 1 ? alternatives[0] : undefined
  return onlyAlternative
    ? jsonShapeWithNullability(onlyAlternative, nullability)
    : { alternatives, kind: 'union', nullability }
}
