import { generatedByMarker, queryDescriptor, quoteString, renderTypes, renderInterface } from './render-common.js'
import { renderTypedSql } from './runtime-render.js'
import { renderDeclarations } from './declaration-render.js'
import { createHash, randomUUID } from 'node:crypto'
import { type Dirent, readFileSync } from 'node:fs'
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'

import { buildTypedSqlPostgresIrFromCompiledConfigs } from './analyzer-ir.js'
import {
  flattenJsonShapeAlternatives,
  resultNullabilityAllowsNull,
  type TypedSqlPostgresIrAccessConcern,
  type TypedSqlPostgresIrAccessEvidence,
  type TypedSqlPostgresIrCheckConstraintTypeExpression,
  type TypedSqlPostgresIrColumnExpressionSource,
  type TypedSqlPostgresIrJsonField,
  type TypedSqlPostgresIrJsonShape,
  type TypedSqlPostgresIr,
  type TypedSqlPostgresIrRowBounds,
} from './analyzer-ir-model.js'
import { buildCatalogTypes } from './catalog-generator.js'
import type { PostgresTypedSqlPropertyNaming, ResolvedPostgresTypedSqlConfig } from './config.js'
import {
  checkOperationPaths,
  jsonbContractProjectionPaths,
  resolveConfig,
  withinDirectory,
  type PostgresTypedSqlConfig,
} from './config.js'
import type { PostgresQueryable } from './database.js'
import { createAnalysisDatabase, type AnalysisDatabase } from './engine.js'
import {
  generationAnalysisVersion,
  type TypedSqlAccessConcern,
  type TypedSqlAccessEvidence,
  type TypedSqlAnalysisInput,
  type TypedSqlGenerationAnalysis,
  type TypedSqlParameterAnalysis,
} from './generation-analysis.js'
import {
  postgresJsonSupportsStringLiteralRefinement,
  postgresParameterSupportsStringLiteralRefinement,
  postgresResultSupportsStringLiteralRefinement,
  resolveBuiltinResultArrayElement,
  resolveTypeScriptJsonScalarTypeForPostgresType,
  resolveTypeScriptParameterTypeForPostgresType,
  resolveTypeScriptResultTypeForPostgresType,
  type PostgresTypeScriptResolution,
} from './postgres-codecs.js'
import {
  postgresJsonValueMayBeStructured,
  postgresTypeFact as typeFact,
  type PostgresTypeFact,
} from './postgres-types.js'
import { jsonPlanForShape, safeJsonCodecShape } from './json-plan.js'
import { resolveJsonbContracts } from './jsonb-contracts.js'
import { isJsonPlanSupported } from './json-values.js'
import type { PgJsonPlan } from './value-types.js'
import { compileNamedParameters, parseTypedSqlSource } from './sql-source.js'
import { storedModules } from './analysis-index.js'
import { mapInBatches } from './verify-inputs.js'
import { inventoryAt, sourceHashes } from './project-files.js'
import { cacheSlot, portablePath } from './artifact-io.js'
import { openGenerationProject, type QueryProject } from './query-project.js'
import type { QueryAnalysis, ProjectReuse } from './project-facts.js'
import { isTransactionIsolation } from './database-execution.js'
import type { OperationPlan, TransactionIsolation, TypedSqlResultKind } from './runtime.js'
import {
  assertTypeScriptBindingIdentifier,
  assertUniqueTypeScriptBindings,
  camelCasePropertyName,
  pascalCaseIdentifier,
  type TypeScriptBinding,
} from './typescript-names.js'

export const analysisBatchSize = 64
let generationInProgress = false
const typedSqlSourceSuffix = '.typed.sql'
const typedSqlOutputSuffix = '.typed-sql.ts'
const legacyTypedSqlOutputSuffixes = ['.typed.sql.ts']
const generatedMarkerLine = `// ${generatedByMarker}`
const discoveryBatchSize = 64
export const ignoredDiscoveryDirectories = new Set([
  '.git',
  '.next',
  '.turbo',
  'build',
  'coverage',
  'dist',
  'node_modules',
  'out',
  'playwright-report',
  'reports',
  'test-results',
])

interface NullableParameterDeclaration {
  readonly kind: 'nullable' | 'bindNull'
  readonly line: number
  readonly name: string
}

interface SqlParameter {
  readonly name: string
  readonly nullBinding?: NullableParameterDeclaration
  readonly propertyName: string
}

interface SqlColumn {
  readonly name: string
  readonly pgType?: string
}

interface TypedSqlConfig {
  readonly access?: TypedSqlAccess
  readonly operation?: OperationPlan
  readonly columns: readonly SqlColumn[]
  readonly name: string
  readonly nullableParameters: readonly NullableParameterDeclaration[]
  readonly outputPath: string
  readonly sourceFile: string
  readonly sourcePath: string
  readonly sourceSha256: string
  readonly sql: string
}

interface CompiledTypedSql extends Omit<TypedSqlConfig, 'nullableParameters'> {
  readonly parameters: readonly SqlParameter[]
}

interface ResolvedSqlField {
  readonly name: string
  readonly nullable: boolean
  readonly pgType: string
  readonly pgTypeName: string
  readonly pgTypeSchema: string
  readonly propertyName: string
  readonly tsType: string
  readonly typeIncludesNull?: boolean
  readonly type: PostgresTypeFact
}

interface ResolvedSqlColumn extends ResolvedSqlField {
  readonly expressionSource: TypedSqlPostgresIrColumnExpressionSource
  readonly jsonPlan?: PgJsonPlan
  readonly pgTypeOid: number
}

type TypedSqlCommand = 'delete' | 'insert' | 'merge' | 'select' | 'unknown' | 'update'
type TypedSqlAccess = 'read' | 'write'

export interface ResolvedTypedSql {
  readonly projections: readonly string[]
  readonly access: TypedSqlAccess
  readonly operation?: OperationPlan
  readonly accessEvidence: TypedSqlAccessEvidence
  readonly parameterAnalysis: readonly TypedSqlParameterAnalysis[]
  readonly resultKind: TypedSqlResultKind
  readonly columns: readonly ResolvedSqlColumn[]
  readonly command: TypedSqlCommand
  readonly generatedTypeDeclarations: readonly string[]
  readonly typeExports: readonly string[]
  readonly name: string
  readonly outputPath: string
  readonly parameters: readonly ResolvedSqlField[]
  readonly rowBounds: TypedSqlPostgresIrRowBounds
  readonly scalarTypeImports: readonly string[]
  readonly sourceFile: string
  readonly sourcePath: string
  readonly sql: string
}

interface TypeScriptDependencies {
  readonly ambient: Set<string>
  readonly scalar: Set<string>
}

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

// Explicit projection keeps the public contract independent of the private IR.
function publicAccessEvidence(evidence: TypedSqlPostgresIrAccessEvidence): TypedSqlAccessEvidence {
  if (evidence.kind === 'provenReadOnly') return { concerns: [] }
  if (evidence.kind !== 'notProvenReadOnly' || evidence.reasons.length === 0) {
    throw new Error('Cannot publish unsupported access evidence.')
  }
  const reasons = evidence.reasons.map((reason): TypedSqlAccessConcern => {
    switch (reason.kind) {
      case 'definiteDml':
        if (!['DELETE', 'INSERT', 'MERGE', 'UPDATE'].includes(reason.command)) {
          throw new Error('Cannot publish unsupported DML evidence.')
        }
        return { kind: 'definiteDml', command: reason.command }
      case 'dataModifyingCte':
      case 'rowLock':
      case 'volatileExecution':
      case 'procedureCall':
      case 'opaqueRoutine':
        return { kind: reason.kind }
      default:
        throw new Error('Cannot publish unsupported access concern.')
    }
  })
  return { concerns: reasons }
}

function relativePath(config: ResolvedPostgresTypedSqlConfig, filePath: string): string {
  return relative(config.rootDir, filePath)
}

function collectTypeResolutionDependencies(
  dependencies: TypeScriptDependencies,
  resolution: PostgresTypeScriptResolution
): void {
  for (const ambientBinding of resolution.ambientBindings) {
    dependencies.ambient.add(ambientBinding)
  }
  for (const scalarImport of resolution.scalarImports) {
    dependencies.scalar.add(scalarImport)
  }
}

function tsTypeForCheckConstraintType(type: TypedSqlPostgresIrCheckConstraintTypeExpression, nested = false): string {
  if (type.kind === 'literalUnion') {
    const rendered = type.labels.length > 0 ? type.labels.map(quoteString).join(' | ') : 'never'
    return nested ? `(${rendered})` : rendered
  }

  const operator = type.kind === 'union' ? ' | ' : ' & '
  const rendered = type.members.map((member) => tsTypeForCheckConstraintType(member, true)).join(operator)
  return nested ? `(${rendered})` : rendered
}

function typedSqlCommandFromPostgres(command: string): TypedSqlCommand {
  switch (command.toLowerCase()) {
    case 'delete':
      return 'delete'
    case 'insert':
      return 'insert'
    case 'merge':
      return 'merge'
    case 'select':
      return 'select'
    case 'update':
      return 'update'
    default:
      return 'unknown'
  }
}

function typedSqlAccessFromEvidence(evidence: TypedSqlPostgresIrAccessEvidence): TypedSqlAccess {
  return evidence.kind === 'provenReadOnly' ? 'read' : 'write'
}

function accessConcernDescription(concern: TypedSqlPostgresIrAccessConcern): string {
  switch (concern.kind) {
    case 'definiteDml':
      return `direct ${concern.command} DML`
    case 'dataModifyingCte':
      return 'a data-modifying CTE'
    case 'rowLock':
      return 'a row lock that is incompatible with read-only execution'
    case 'volatileExecution':
      return 'an execution-reachable volatile path that prevents a read-only proof'
    case 'opaqueRoutine':
      return 'an opaque routine whose body can contain writes'
    case 'procedureCall':
      return 'an opaque procedure call whose read-only behavior cannot be proved'
  }
}

export async function findTypedSqlFiles(
  config: ResolvedPostgresTypedSqlConfig,
  suffixes: readonly string[]
): Promise<string[]> {
  const files = new Map<string, string>()
  // Node 21.0 through 21.3 expose the parent directory as path.
  type DiscoveryEntry = Dirent | (Omit<Dirent, 'parentPath'> & { readonly path: string })
  async function walkInOrder(entries: readonly DiscoveryEntry[]): Promise<void> {
    const selected = entries.filter((entry) =>
      entry.isDirectory()
        ? !ignoredDiscoveryDirectories.has(entry.name) && !entry.name.startsWith('.')
        : entry.isFile() && suffixes.some((suffix) => entry.name.endsWith(suffix))
    )
    for (let i = 0; i < selected.length; i += discoveryBatchSize) {
      const reads = selected.slice(i, i + discoveryBatchSize).map(async (entry) => {
        const path = join('parentPath' in entry ? entry.parentPath : entry.path, entry.name)
        if (entry.isDirectory()) return readdir(path, { withFileTypes: true })
        return { path, canonical: await realpath(path) }
      })
      const pendingChildren: DiscoveryEntry[] = []
      for (const result of await Promise.allSettled(reads)) {
        if (result.status === 'rejected') {
          await walkInOrder(pendingChildren)
          throw result.reason
        }
        const item = result.value
        if (Array.isArray(item)) {
          for (const child of item) pendingChildren.push(child)
          continue
        }
        if (pendingChildren.length > 0) {
          await walkInOrder(pendingChildren)
          pendingChildren.length = 0
        }
        if (!files.has(item.canonical)) files.set(item.canonical, item.path)
      }
      if (pendingChildren.length > 0) await walkInOrder(pendingChildren)
    }
  }

  const includeRoots = new Map<string, string>()
  for (const includeRoot of config.include) {
    const canonical = await realpath(includeRoot)
    if (!includeRoots.has(canonical)) {
      includeRoots.set(canonical, includeRoot)
    }
  }
  for (const includeRoot of includeRoots.values()) {
    await walkInOrder(await readdir(includeRoot, { withFileTypes: true }))
  }
  return [...files.values()]
}

function generatedOutputPath(sourcePath: string): string {
  return `${sourcePath.slice(0, -typedSqlSourceSuffix.length)}${typedSqlOutputSuffix}`
}

async function readTypedSqlConfigs(generatorConfig: ResolvedPostgresTypedSqlConfig): Promise<TypedSqlConfig[]> {
  const sourcePaths = (await findTypedSqlFiles(generatorConfig, [typedSqlSourceSuffix])).toSorted((left, right) =>
    relativePath(generatorConfig, left).localeCompare(relativePath(generatorConfig, right))
  )
  checkOperationPaths(generatorConfig, sourcePaths)
  const configs: TypedSqlConfig[] = []

  for (const sourcePath of sourcePaths) {
    const bytes = readFileSync(sourcePath)
    const text = bytes.toString('utf8')
    configs.push({
      ...parseTypedSqlConfig({ sourcePath, content: text, config: generatorConfig }),
      sourceSha256: sha256(bytes),
    })
  }

  return configs
}

async function readProjectionConfigs(
  config: ResolvedPostgresTypedSqlConfig,
  existing: readonly TypedSqlConfig[],
  contents?: ReadonlyMap<string, string>
): Promise<TypedSqlConfig[]> {
  return Promise.all(
    jsonbContractProjectionPaths(config.jsonbFunctionContracts).map(async (path) => {
      const sourcePath = resolve(config.rootDir, path)
      const found = existing.find((entry) => entry.sourcePath === sourcePath)
      if (found && !contents?.has(sourcePath)) return found
      const content = contents?.get(sourcePath) ?? (await readFile(sourcePath, 'utf8'))
      return { ...parseTypedSqlConfig({ sourcePath, content, config }), sourceSha256: sha256(content) }
    })
  )
}

function parseTypedSqlConfig(input: {
  sourcePath: string
  content: string
  config: ResolvedPostgresTypedSqlConfig
}): TypedSqlConfig {
  const { sourcePath, content: text, config: generatorConfig } = input
  const sourceFile = relativePath(generatorConfig, sourcePath)
  const parsedSource = parseTypedSqlSource(text, sourceFile)
  let name = basename(sourceFile, typedSqlSourceSuffix).replace(/-([A-Za-z0-9])/gu, (_match, next: string) =>
    next.toUpperCase()
  )
  const isOperation = generatorConfig.operations?.some((path) => withinDirectory(path, sourcePath))
  let isolation: TransactionIsolation | undefined
  let validateBeforeCommit = false
  let access: TypedSqlAccess | undefined
  const nullableParameters: NullableParameterDeclaration[] = []
  const columns: SqlColumn[] = []
  let firstNameLocation: string | undefined
  let firstAccessLocation: string | undefined
  const firstColumnDirectiveByName = new Map<string, string>()
  const firstNullableDirectiveByName = new Map<string, string>()

  for (const directive of parsedSource.directives) {
    const location = `${sourceFile}:${directive.line}`
    const kind = directive.kind
    const bodyParts = /^(\S+)(?:\s+([\s\S]*))?$/u.exec(directive.body)
    const identifier = bodyParts?.[1]
    const rawPgType = bodyParts?.[2]?.trim()
    if (kind === 'name') {
      if (!identifier || rawPgType) {
        throw new Error(`${location}: @name requires exactly one TypeScript binding identifier.`)
      }
      if (firstNameLocation) {
        throw new Error(`${location}: duplicate @name; first declared at ${firstNameLocation}.`)
      }
      assertTypeScriptBindingIdentifier(identifier, `${location}: @name`)
      firstNameLocation = location
      name = identifier
      continue
    }

    if (kind === 'isolation' || kind === 'validateBeforeCommit') {
      if (!isOperation)
        throw new Error(`${location}: @${kind} requires a file selected by operations in the project config.`)
      if (kind === 'isolation') {
        const level = directive.body.toLowerCase().replace(/\s+/gu, ' ')
        if (!isTransactionIsolation(level))
          throw new Error(`${location}: @isolation requires read committed, repeatable read or serializable.`)
        if (isolation) throw new Error(`${location}: duplicate @isolation.`)
        isolation = level
      } else {
        if (directive.body) throw new Error(`${location}: @validateBeforeCommit takes no arguments.`)
        if (validateBeforeCommit) throw new Error(`${location}: duplicate @validateBeforeCommit.`)
        validateBeforeCommit = true
      }
      continue
    }

    if (kind === 'access') {
      if ((identifier !== 'read' && identifier !== 'write') || rawPgType) {
        throw new Error(`${location}: @access requires exactly read or write.`)
      }

      if (firstAccessLocation) {
        throw new Error(`${location}: duplicate @access; first declared at ${firstAccessLocation}.`)
      }
      firstAccessLocation = location
      access = identifier
      continue
    }

    if (kind !== 'nullable' && kind !== 'bindNull' && kind !== 'column') {
      throw new Error(`${location}: unsupported typed SQL directive @${kind}.`)
    }

    if (!identifier) {
      throw new Error(`${location}: @${kind} requires a name.`)
    }
    if (kind !== 'column' && (rawPgType || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(identifier))) {
      throw new Error(`${location}: @${kind} requires exactly one named-parameter identifier.`)
    }
    if (kind === 'column' && rawPgType?.endsWith('?')) {
      throw new Error(`${location}: @column does not support ?; PostgreSQL determines result nullability.`)
    }

    const firstDirectiveByName = kind !== 'column' ? firstNullableDirectiveByName : firstColumnDirectiveByName
    const firstLocation = firstDirectiveByName.get(identifier)
    if (firstLocation) {
      throw new Error(`${location}: duplicate @${kind} ${identifier}; first declared at ${firstLocation}.`)
    }
    firstDirectiveByName.set(identifier, location)

    if (kind !== 'column') {
      nullableParameters.push({
        kind,
        line: directive.line,
        name: identifier,
      })
    } else {
      columns.push({
        name: identifier,
        pgType: rawPgType,
      })
    }
  }

  assertTypeScriptBindingIdentifier(name, `${sourceFile}: typed SQL filename`)

  return {
    access,
    operation: isOperation ? { isolation: isolation ?? 'default', validateBeforeCommit } : undefined,
    columns,
    name,
    nullableParameters,
    outputPath: generatedOutputPath(sourcePath),
    sourceFile,
    sourcePath,
    sourceSha256: sha256(text),
    sql: parsedSource.sql,
  }
}

function compileTypedSql(config: TypedSqlConfig, parameterNaming: PostgresTypedSqlPropertyNaming): CompiledTypedSql {
  const nullableByName = new Map(config.nullableParameters.map((parameter) => [parameter.name, parameter]))
  const compiled = compileNamedParameters(config.sql, config.sourceFile, undefined, config.operation !== undefined)
  const parameters = compiled.parameterNames.map((name): SqlParameter => {
    const nullable = nullableByName.get(name)
    return {
      name,
      ...(nullable ? { nullBinding: nullable } : {}),
      propertyName: propertyNameForNaming(name, parameterNaming),
    }
  })
  assertUniquePublicNames(
    parameters.map((parameter) => parameter.propertyName),
    'parameter property',
    config.sourceFile
  )

  const unusedParameters = config.nullableParameters.filter(
    (parameter) => !parameters.some((used) => used.name === parameter.name)
  )
  if (unusedParameters.length > 0) {
    const first = unusedParameters[0] as NullableParameterDeclaration
    throw new Error(
      `${config.sourceFile}:${first.line}: @${first.kind} parameter ${first.name} is not used by the SQL.`
    )
  }

  return {
    access: config.access,
    operation: config.operation,
    columns: config.columns,
    name: config.name,
    outputPath: config.outputPath,
    parameters,
    sourceFile: config.sourceFile,
    sourcePath: config.sourcePath,
    sourceSha256: config.sourceSha256,
    sql: compiled.sql,
  }
}

export interface GeneratedJsonTypeDeclaration {
  readonly fields: readonly (Pick<ResolvedSqlField, 'nullable' | 'propertyName' | 'tsType' | 'typeIncludesNull'> & {
    readonly optional?: boolean
  })[]
  readonly name: string
}

function propertyNameForNaming(name: string, naming: PostgresTypedSqlPropertyNaming): string {
  return naming === 'camelCase' ? camelCasePropertyName(name) : name
}

function validateJsonShapeNames(
  shape: TypedSqlPostgresIrJsonShape,
  naming: PostgresTypedSqlPropertyNaming,
  sourceFile: string,
  context: string
): void {
  switch (shape.kind) {
    case 'document':
      validateJsonShapeNames(shape.value, naming, sourceFile, `${context}.value`)
      break
    case 'array':
      validateJsonShapeNames(shape.element, naming, sourceFile, `${context}[]`)
      break
    case 'object':
      for (const field of shape.fields) {
        validateJsonShapeNames(field.shape, naming, sourceFile, `${context}.${field.name}`)
      }
      assertUniquePublicNames(
        shape.fields.map((field) => field.propertyName ?? propertyNameForNaming(field.name, naming)),
        `JSON field in ${context}`,
        sourceFile
      )
      break
    case 'union':
      for (const [index, alternative] of shape.alternatives.entries()) {
        validateJsonShapeNames(alternative, naming, sourceFile, `${context}<alternative ${index + 1}>`)
      }
  }
}

function isJsonTraversalBarrier(shape: TypedSqlPostgresIrJsonShape): boolean {
  return shape.kind === 'opaque' || (shape.kind === 'scalar' && postgresJsonValueMayBeStructured(shape))
}

function applyOpaqueJsonBarriersToAlternatives(
  shapes: readonly TypedSqlPostgresIrJsonShape[]
): readonly TypedSqlPostgresIrJsonShape[] {
  if (shapes.length === 0) {
    return shapes
  }
  const alternatives = shapes.flatMap(flattenJsonShapeAlternatives)
  if (alternatives.some(isJsonTraversalBarrier)) {
    return shapes.map((shape) => ({ kind: 'opaque', nullability: shape.nullability }))
  }

  const arrayElements = alternatives.flatMap((alternative) =>
    alternative.kind === 'array' ? [alternative.element] : []
  )
  const safeArrayElements = applyOpaqueJsonBarriersToAlternatives(arrayElements)
  let arrayIndex = 0

  const objectFields = new Map<string, TypedSqlPostgresIrJsonField[]>()
  for (const alternative of alternatives) {
    if (alternative.kind !== 'object') {
      continue
    }
    for (const field of alternative.fields) {
      const fields = objectFields.get(field.name) ?? []
      fields.push(field)
      objectFields.set(field.name, fields)
    }
  }
  const safeObjectFieldShapes = new Map(
    [...objectFields].map(([name, fields]) => [
      name,
      applyOpaqueJsonBarriersToAlternatives(fields.map((field) => field.shape)),
    ])
  )
  const objectFieldIndexes = new Map<string, number>()

  const rewrite = (shape: TypedSqlPostgresIrJsonShape): TypedSqlPostgresIrJsonShape => {
    switch (shape.kind) {
      case 'document':
        return { ...shape, value: applyOpaqueJsonBarriers(shape.value) }
      case 'array': {
        const element = safeArrayElements[arrayIndex]
        arrayIndex += 1
        return { ...shape, element: element ?? shape.element }
      }
      case 'object':
        return {
          ...shape,
          fields: shape.fields.map((field) => {
            const fieldIndex = objectFieldIndexes.get(field.name) ?? 0
            objectFieldIndexes.set(field.name, fieldIndex + 1)
            return {
              ...field,
              shape: safeObjectFieldShapes.get(field.name)?.[fieldIndex] ?? field.shape,
            }
          }),
        }
      case 'union':
        return { ...shape, alternatives: shape.alternatives.map(rewrite) }
      case 'opaque':
      case 'null':
      case 'sqlNull':
      case 'jsonScalar':
      case 'jsonNumber':
      case 'scalar':
      case 'stringLiteral':
        return shape
    }
  }

  return shapes.map(rewrite)
}

function applyOpaqueJsonBarriers(shape: TypedSqlPostgresIrJsonShape): TypedSqlPostgresIrJsonShape {
  return applyOpaqueJsonBarriersToAlternatives([shape])[0] ?? shape
}

function assertUniquePublicNames(names: readonly string[], kind: string, sourceFile: string): void {
  const firstIndexByName = new Map<string, number>()
  for (const [index, name] of names.entries()) {
    const firstIndex = firstIndexByName.get(name)
    if (firstIndex !== undefined) {
      throw new Error(
        `${sourceFile}: duplicate ${kind} name ${JSON.stringify(name)} at positions ${firstIndex + 1} and ${index + 1}.`
      )
    }
    firstIndexByName.set(name, index)
  }
}

function reserveGeneratedTypeBinding(
  bindings: Map<string, string>,
  name: string,
  source: string,
  sourceFile: string
): void {
  assertTypeScriptBindingIdentifier(name, `${sourceFile}: generated type for ${source}`)
  const firstSource = bindings.get(name)
  if (firstSource) {
    throw new Error(
      `${sourceFile}: generated TypeScript binding ${name} for ${source} collides with ${firstSource}. Alias the SQL field to give it a distinct name.`
    )
  }
  bindings.set(name, source)
}

function encodedTypeNameSegment(value: string): string {
  let encoded = ''
  for (const character of value) {
    encoded += /^[A-Za-z0-9_]$/u.test(character) ? character : `$${character.codePointAt(0)?.toString(16) ?? ''}$`
  }
  return `J${encoded.length}_${encoded}`
}

function scalarTsTypeForJsonShape(
  shape: Extract<TypedSqlPostgresIrJsonShape, { readonly kind: 'scalar' }>,
  dependencies: TypeScriptDependencies
): string {
  if (shape.checkConstraintType && postgresJsonSupportsStringLiteralRefinement(shape)) {
    return tsTypeForCheckConstraintType(shape.checkConstraintType)
  }

  const resolved = shape.sqlScalar
    ? resolveTypeScriptResultTypeForPostgresType(shape)
    : resolveTypeScriptJsonScalarTypeForPostgresType(shape)
  collectTypeResolutionDependencies(dependencies, resolved)
  return resolved.type
}

function jsonLiteralPrimitive(
  shape: TypedSqlPostgresIrJsonShape,
  rendered: string
): 'string' | 'number' | 'boolean' | undefined {
  if (shape.kind === 'stringLiteral' && rendered === quoteString(shape.value)) return 'string'
  if (shape.kind === 'scalar' && shape.checkConstraintType) {
    if (rendered === tsTypeForCheckConstraintType(shape.checkConstraintType)) return 'string'
  }
  if (shape.kind === 'jsonScalar') {
    if (typeof shape.value === 'string' && rendered === quoteString(shape.value)) return 'string'
    if (typeof shape.value === 'number' && rendered === String(shape.value)) return 'number'
    if (typeof shape.value === 'boolean' && rendered === String(shape.value)) return 'boolean'
  }
  return undefined
}

function tsTypeForJsonShape(
  shape: TypedSqlPostgresIrJsonShape,
  sourceFile: string,
  suggestedName: string,
  declarations: GeneratedJsonTypeDeclaration[],
  usedNames: Map<string, string>,
  dependencies: TypeScriptDependencies,
  naming: PostgresTypedSqlPropertyNaming
): string {
  function render(shape: TypedSqlPostgresIrJsonShape, name: string): string {
    switch (shape.kind) {
      case 'document':
        dependencies.scalar.add('PgJson')
        return `PgJson<${render(shape.value, `${name}${encodedTypeNameSegment('value')}`)}>`
      case 'array':
        return `readonly (${render(shape.element, `${name}${encodedTypeNameSegment('element')}`)}${resultNullabilityAllowsNull(shape.element.nullability) && !jsonShapeIncludesNull(shape.element) ? ' | null' : ''})[]`
      case 'object':
        reserveGeneratedTypeBinding(usedNames, name, `JSON object ${name}`, sourceFile)
        declarations.push({
          fields: shape.fields.map((field) => ({
            optional: field.optional,
            nullable: resultNullabilityAllowsNull(field.shape.nullability) && !jsonShapeIncludesNull(field.shape),
            propertyName: field.propertyName ?? propertyNameForNaming(field.name, naming),
            tsType: render(field.shape, `${name}${encodedTypeNameSegment(field.name)}`),
          })),
          name,
        })
        return name
      case 'opaque':
        dependencies.scalar.add('PgJsonValue')
        return 'PgJsonValue'
      case 'jsonNumber':
        dependencies.scalar.add('PgFiniteDecimal')
        return 'PgFiniteDecimal'
      case 'sqlNull':
        return 'null'
      case 'null':
      case 'jsonScalar':
        if (shape.kind === 'null') return 'null'
        if (typeof shape.value === 'string') return quoteString(shape.value)
        if (typeof shape.value === 'number') {
          dependencies.scalar.add('PgFiniteDecimal')
          return 'PgFiniteDecimal'
        }
        return String(shape.value)
      case 'union': {
        const alternatives = shape.alternatives.map((alternative, index) => {
          const type = render(alternative, `${name}${encodedTypeNameSegment(`alternative${index + 1}`)}`)
          return { type, literalPrimitive: jsonLiteralPrimitive(alternative, type) }
        })
        const renderedTypes = new Set(alternatives.map(({ type }) => type))
        // Codec type expressions are opaque. Only exact emitted primitives can
        // absorb our known literals; aliases and literal-only unions retain them.
        return [
          ...new Set(
            alternatives
              .filter(({ literalPrimitive }) => !literalPrimitive || !renderedTypes.has(literalPrimitive))
              .map(({ type }) => type)
          ),
        ].join(' | ')
      }
      case 'scalar':
        return scalarTsTypeForJsonShape(shape, dependencies)
      case 'stringLiteral': {
        if (postgresJsonSupportsStringLiteralRefinement(shape)) {
          return quoteString(shape.value)
        }
        const resolved = resolveTypeScriptJsonScalarTypeForPostgresType(shape)
        collectTypeResolutionDependencies(dependencies, resolved)
        return resolved.type
      }
    }
  }
  return render(shape, suggestedName)
}

function jsonShapeIncludesNull(shape: TypedSqlPostgresIrJsonShape): boolean {
  return (
    shape.kind === 'sqlNull' ||
    shape.kind === 'null' ||
    (shape.kind === 'union' && shape.alternatives.some((alternative) => jsonShapeIncludesNull(alternative)))
  )
}

async function assertColumnAssertions(
  client: PostgresQueryable,
  config: CompiledTypedSql,
  resolvedColumns: readonly ResolvedSqlColumn[]
): Promise<void> {
  if (config.columns.length === 0) {
    return
  }

  const resolvedByName = new Map(resolvedColumns.map((column) => [column.name, column]))
  const typedAssertions: { readonly assertion: SqlColumn; readonly resolved: ResolvedSqlColumn }[] = []
  for (const assertion of config.columns) {
    const resolved = resolvedByName.get(assertion.name)
    if (!resolved) {
      throw new Error(`${config.sourceFile}: @column ${assertion.name} does not exist in the PostgreSQL result.`)
    }

    if (assertion.pgType) {
      typedAssertions.push({ assertion, resolved })
    }
  }

  if (typedAssertions.length === 0) {
    return
  }

  const result = await client.query<{ readonly oid: number | null; readonly ordinal: number }>(
    `
      select
        asserted.ordinality::int as ordinal,
        to_regtype(asserted.pg_type)::oid::int as oid
      from unnest($1::text[]) with ordinality as asserted(pg_type, ordinality)
    `,
    [typedAssertions.map(({ assertion }) => assertion.pgType)]
  )
  const oidByOrdinal = new Map(result.rows.map((row) => [row.ordinal, row.oid]))
  for (const [index, { assertion, resolved }] of typedAssertions.entries()) {
    const assertedOid = oidByOrdinal.get(index + 1)
    if (!assertedOid) {
      throw new Error(`${config.sourceFile}: unknown @column type ${assertion.pgType} for ${assertion.name}.`)
    }
    if (assertedOid !== resolved.pgTypeOid) {
      throw new Error(
        `${config.sourceFile}: result column ${assertion.name} type drift. Expected ${assertion.pgType}, PostgreSQL inferred ${resolved.pgType}.`
      )
    }
  }
}

type ResolvedProjectionContracts = Awaited<ReturnType<typeof resolveJsonbContracts>>

interface SharedProjectionAnalysis {
  contracts?: ResolvedProjectionContracts
  dependencies?: Map<number, Set<string>>
}

function canBatch(config: ResolvedPostgresTypedSqlConfig, queries: readonly CompiledTypedSql[]) {
  return (
    !!config.cache && queries.length <= analysisBatchSize && queries.reduce((n, c) => n + c.sql.length, 0) < 512 * 1024
  )
}

async function resolveTypedSqlProjectionContracts(
  configs: readonly CompiledTypedSql[],
  queries: readonly TypedSqlPostgresIr[],
  client: AnalysisDatabase,
  generatorConfig: ResolvedPostgresTypedSqlConfig,
  projections: readonly CompiledTypedSql[],
  dependencies: Map<number, Set<string>>
): Promise<ResolvedProjectionContracts> {
  const analyzedByPath = new Map(configs.map((config, index) => [config.sourcePath, queries[index]]))
  const missingProjections = projections.filter((config) => !analyzedByPath.has(config.sourcePath))
  const projectionResult = missingProjections.length
    ? await buildTypedSqlPostgresIrFromCompiledConfigs(
        client,
        missingProjections.map((config) => ({
          name: config.name,
          parameterNames: config.parameters.map((parameter) => parameter.name),
          sourceFile: config.sourceFile,
          sql: config.sql,
        })),
        { batch: canBatch(generatorConfig, missingProjections) }
      )
    : undefined
  for (const [index, projection] of missingProjections.entries())
    analyzedByPath.set(projection.sourcePath, projectionResult?.queries[index])
  return resolveJsonbContracts(
    client,
    generatorConfig.jsonbFunctionContracts,
    (path, contract) => {
      const query = analyzedByPath.get(resolve(generatorConfig.rootDir, path))
      if (!query?.resultColumns.length) throw new Error(`Cannot infer JSONB contract projection ${path}.`)
      const fields = query.resultColumns.map((column, index): TypedSqlPostgresIrJsonField => {
        const name = column.name ?? `column_${index + 1}`
        const nested = column.jsonbFunctionOid ? contract(column.jsonbFunctionOid) : undefined
        const isJson = resolveTypeScriptResultTypeForPostgresType(column).type === 'PgJson'
        const value: TypedSqlPostgresIrJsonShape = nested ??
          column.jsonShape ?? {
            ...column,
            kind: 'scalar',
            ...(!postgresJsonValueMayBeStructured(column) &&
            resolveTypeScriptResultTypeForPostgresType(column).type !== 'PgRawValue'
              ? { sqlScalar: true as const }
              : {}),
          }
        return {
          name,
          propertyName: propertyNameForNaming(name, generatorConfig.naming.resultColumns),
          shape: isJson
            ? {
                kind: 'document',
                value: safeJsonCodecShape(applyOpaqueJsonBarriers(value), generatorConfig.naming.structuredJsonFields),
                nullability: column.nullability,
              }
            : value,
        }
      })
      return safeJsonCodecShape(
        applyOpaqueJsonBarriers({
          kind: 'object',
          fields,
          nullability: { kind: 'nonNull', basis: 'jsonb_contract_projection' },
        }),
        generatorConfig.naming.structuredJsonFields
      )
    },
    dependencies
  )
}

async function resolveTypedSqlWithAnalyzer(
  configs: readonly CompiledTypedSql[],
  client: AnalysisDatabase,
  generatorConfig: ResolvedPostgresTypedSqlConfig,
  projections: readonly CompiledTypedSql[],
  sharedProjections?: SharedProjectionAnalysis,
  observe?: (index: number, cost: number) => void
): Promise<ResolvedTypedSql[]> {
  const result = await buildTypedSqlPostgresIrFromCompiledConfigs(
    client,
    configs.map((config) => ({
      name: config.name,
      operation: config.operation !== undefined,
      parameterNames: config.parameters.map((parameter) => parameter.name),
      sourceFile: config.sourceFile,
      sql: config.sql,
    })),
    { batch: canBatch(generatorConfig, configs), observe }
  )

  const dependencies = sharedProjections?.dependencies ?? new Map<number, Set<string>>()
  const contracts =
    sharedProjections?.contracts ??
    (await resolveTypedSqlProjectionContracts(
      configs,
      result.queries,
      client,
      generatorConfig,
      projections,
      dependencies
    ))
  if (sharedProjections) {
    sharedProjections.contracts = contracts
    sharedProjections.dependencies = dependencies
  }
  const resolvedQueries: ResolvedTypedSql[] = []
  if (result.queries.length !== configs.length) {
    throw new Error('PostgreSQL analyzer returned an incomplete statement result.')
  }
  for (const [index, ir] of result.queries.entries()) {
    const config = configs[index]
    if (!config) {
      throw new Error(`PostgreSQL analyzer returned an unexpected extra query ${ir.name}.`)
    }
    if (ir.name !== config.name || ir.sourceFile !== config.sourceFile) {
      throw new Error('PostgreSQL analyzer returned a mismatched statement identity.')
    }
    if (ir.postgresVersionNum !== client.postgresVersionNum) {
      throw new Error('PostgreSQL analyzer version disagrees with the analysis engine.')
    }

    const generatedDeclarations: GeneratedJsonTypeDeclaration[] = []
    const typeDependencies: TypeScriptDependencies = {
      ambient: new Set(),
      scalar: new Set(),
    }
    const statementTypeBindings: TypeScriptBinding[] = [
      { name: `${pascalCaseIdentifier(config.name)}Params`, source: 'parameter interface' },
      { name: `${pascalCaseIdentifier(config.name)}Row`, source: 'row interface' },
    ]
    assertUniqueTypeScriptBindings(statementTypeBindings, config.sourceFile)
    const usedGeneratedTypeNames = new Map(statementTypeBindings.map((binding) => [binding.name, binding.source]))
    const columns = ir.resultColumns.map((column, columnIndex): ResolvedSqlColumn => {
      const name = column.name ?? `column_${columnIndex + 1}`
      const propertyName = propertyNameForNaming(name, generatorConfig.naming.resultColumns)
      const suggestedJsonTypeName = `${pascalCaseIdentifier(config.name)}${encodedTypeNameSegment(name)}Json`
      const contractShape = column.jsonbFunctionOid ? contracts.get(column.jsonbFunctionOid) : undefined
      const safeJsonShape =
        contractShape ??
        (column.jsonShape
          ? safeJsonCodecShape(applyOpaqueJsonBarriers(column.jsonShape), generatorConfig.naming.structuredJsonFields)
          : undefined)
      if (safeJsonShape) {
        validateJsonShapeNames(
          safeJsonShape,
          generatorConfig.naming.structuredJsonFields,
          config.sourceFile,
          `result column ${JSON.stringify(name)}`
        )
      }
      const jsonPlan = safeJsonShape
        ? jsonPlanForShape(safeJsonShape, generatorConfig.naming.structuredJsonFields)
        : undefined
      if (contractShape && jsonPlan && !isJsonPlanSupported(jsonPlan))
        throw new Error(`Invalid JSONB contract codec for ${name}.`)
      const jsonShape = safeJsonShape
      let tsType: string
      if (jsonShape) {
        typeDependencies.scalar.add('PgJson')
        tsType = `PgJson<${tsTypeForJsonShape(
          jsonShape,
          config.sourceFile,
          suggestedJsonTypeName,
          generatedDeclarations,
          usedGeneratedTypeNames,
          typeDependencies,
          generatorConfig.naming.structuredJsonFields
        )}>`
      } else {
        const arrayElement = column.arrayShape ? resolveBuiltinResultArrayElement(column) : undefined
        if (arrayElement && column.arrayShape) {
          collectTypeResolutionDependencies(typeDependencies, arrayElement)
          typeDependencies.scalar.add('PgArray')
          tsType = `PgArray<${arrayElement.type}${resultNullabilityAllowsNull(column.arrayShape.elementNullability) ? ' | null' : ''}>`
        } else if (column.checkConstraintType && postgresResultSupportsStringLiteralRefinement(column)) {
          tsType = tsTypeForCheckConstraintType(column.checkConstraintType)
        } else {
          const resolution = resolveTypeScriptResultTypeForPostgresType(column)
          collectTypeResolutionDependencies(typeDependencies, resolution)
          tsType = resolution.type
        }
      }
      return {
        expressionSource: column.expressionSource,
        ...(jsonPlan ? { jsonPlan } : {}),
        type: typeFact(column),
        name,
        nullable: resultNullabilityAllowsNull(column.nullability),
        pgType: column.pgType,
        pgTypeName: column.pgTypeName,
        pgTypeOid: column.pgTypeOid,
        pgTypeSchema: column.pgTypeSchema,
        propertyName,
        tsType,
      }
    })
    assertUniquePublicNames(
      columns.map((column) => column.propertyName),
      'result column',
      config.sourceFile
    )
    await assertColumnAssertions(client, config, columns)
    const parameterAnalysis: TypedSqlParameterAnalysis[] = []
    const parameters = config.parameters.map((parameter, paramIndex): ResolvedSqlField => {
      const analyzed = ir.params[paramIndex]
      if (!analyzed) {
        throw new Error(`${config.sourceFile}: analyzer returned no type for parameter ${parameter.name}.`)
      }

      const resolution =
        analyzed.checkConstraintType && postgresParameterSupportsStringLiteralRefinement(analyzed)
          ? {
              ambientBindings: [],
              scalarImports: [],
              type: tsTypeForCheckConstraintType(analyzed.checkConstraintType),
            }
          : resolveTypeScriptParameterTypeForPostgresType(analyzed)
      collectTypeResolutionDependencies(typeDependencies, resolution)
      if (parameter.nullBinding?.kind === 'nullable' && analyzed.nullAdmission !== 'accepts') {
        const reason =
          analyzed.nullAdmission === 'rejects'
            ? 'PostgreSQL proves that one of its uses rejects NULL'
            : 'PostgreSQL could not prove that every use accepts NULL'
        throw new Error(
          `${config.sourceFile}:${parameter.nullBinding?.line}: @nullable ${parameter.name} cannot be satisfied because ${reason}. ` +
            analyzed.nullAdmissionReasons
              .map(
                (detail) =>
                  `[${detail.code}] ${detail.message}${detail.compiledByteOffset === undefined ? '' : ` (compiled SQL byte offset ${detail.compiledByteOffset})`}`
              )
              .join(' ') +
            (analyzed.nullAdmission === 'unknown'
              ? ` Use @bindNull ${parameter.name} when the caller owns NULL admission for this input.`
              : '')
        )
      }
      parameterAnalysis.push({
        name: parameter.name,
        propertyName: parameter.propertyName,
        nullBinding:
          parameter.nullBinding?.kind === 'nullable'
            ? 'provedNullable'
            : parameter.nullBinding?.kind === 'bindNull'
              ? 'callerNullable'
              : 'nonNull',
        nullAdmission: analyzed.nullAdmission,
        nullAdmissionReasons: analyzed.nullAdmissionReasons,
      })
      return {
        name: parameter.name,
        nullable: parameter.nullBinding !== undefined,
        pgType: analyzed.pgType,
        pgTypeName: analyzed.pgTypeName,
        pgTypeSchema: analyzed.pgTypeSchema,
        propertyName: parameter.propertyName,
        tsType: resolution.type,
        type: typeFact(analyzed),
      }
    })
    const usesRecordUtilityType =
      parameters.length === 0 || columns.length === 0 || generatedDeclarations.some(({ fields }) => fields.length === 0)
    const ambientBindings = new Set(typeDependencies.ambient)
    if (usesRecordUtilityType) {
      ambientBindings.add('Record')
    }
    assertUniqueTypeScriptBindings(
      [
        ...(config.operation ? ['createTypedSqlOperation'] : ['createTypedSqlStatement', 'createTypedSqlExecutor']).map(
          (name) => ({ name, source: 'generated runtime import' })
        ),
        { name: config.name, source: 'exported statement constant' },
        ...[...usedGeneratedTypeNames].map(([name, source]) => ({ name, source })),
        ...[...ambientBindings].map((name) => ({ name, source: 'ambient TypeScript type' })),
        ...[...typeDependencies.scalar].map((name) => ({
          name,
          source: 'postgres-typed-sql scalar type import',
        })),
      ],
      config.sourceFile
    )

    const inferredAccess = typedSqlAccessFromEvidence(ir.accessEvidence)
    if (config.access === 'read' && inferredAccess === 'write') {
      const reasons =
        ir.accessEvidence.kind === 'notProvenReadOnly'
          ? ir.accessEvidence.reasons.map(accessConcernDescription).join('; ')
          : 'an unknown analyzer result'
      throw new Error(
        `${config.sourceFile}: @access read requires analyzer-proved read-only execution; PostgreSQL analysis found ${reasons}.`
      )
    }

    const access = config.access ?? inferredAccess
    const command = typedSqlCommandFromPostgres(ir.command)
    const accessEvidence = publicAccessEvidence(ir.accessEvidence)
    if (config.operation) {
      const { concerns } = accessEvidence
      if (command === 'unknown' || concerns.some((concern) => concern.kind === 'procedureCall'))
        throw new Error(
          `${config.sourceFile}: CALL cannot be an atomic operation. Use a function or a single DML statement.`
        )
      if (
        concerns.some((concern) => concern.kind === 'rowLock') &&
        !concerns.some((concern) => concern.kind === 'definiteDml' || concern.kind === 'dataModifyingCte')
      )
        throw new Error(
          `${config.sourceFile}: This operation releases its row lock before the caller can act. Move the protected work into the statement or a PostgreSQL function.`
        )
      if (access === 'read' && config.operation.validateBeforeCommit)
        throw new Error(`${config.sourceFile}: @validateBeforeCommit requires a write operation.`)
    }

    resolvedQueries.push({
      projections: [
        ...new Set(
          ir.resultColumns.flatMap((column) =>
            column.jsonbFunctionOid ? [...(dependencies.get(column.jsonbFunctionOid) ?? [])] : []
          )
        ),
      ],
      columns,
      access,
      accessEvidence,
      operation: config.operation,
      parameterAnalysis,
      resultKind: ir.resultKind,
      command,
      generatedTypeDeclarations: generatedDeclarations.map(({ name, fields }) => renderInterface(name, fields)),
      typeExports: [
        ...generatedDeclarations.map(({ name }) => name),
        `${pascalCaseIdentifier(config.name)}Params`,
        `${pascalCaseIdentifier(config.name)}Row`,
      ],
      name: config.name,
      outputPath: config.outputPath,
      parameters,
      rowBounds: ir.rowBounds,
      scalarTypeImports: [...typeDependencies.scalar].toSorted(),
      sourceFile: config.sourceFile,
      sourcePath: config.sourcePath,
      sql: config.sql,
    })
  }

  return resolvedQueries
}

async function findStaleGeneratedFiles(
  configs: readonly { outputPath: string }[],
  generatorConfig: ResolvedPostgresTypedSqlConfig,
  identity = filesystemPathIdentity
): Promise<readonly string[]> {
  const expectedOutputPaths = new Set(
    await mapInBatches([generatorConfig.typesOutput, ...configs.map((config) => config.outputPath)], identity)
  )
  const stale: string[] = []
  const generatedPaths = await findTypedSqlFiles(generatorConfig, [
    typedSqlOutputSuffix,
    ...legacyTypedSqlOutputSuffixes,
  ])
  const candidates = generatedPaths.toSorted()
  const destinations = await mapInBatches(candidates, identity)
  for (const [i, generatedPath] of candidates.entries()) {
    if (expectedOutputPaths.has(destinations[i] ?? '')) {
      continue
    }

    const contents = await readFile(generatedPath, 'utf8')
    if (
      contents !== generatedMarkerLine &&
      !contents.startsWith(`${generatedMarkerLine}\n`) &&
      !contents.startsWith(`${generatedMarkerLine}\r\n`)
    ) {
      continue
    }

    stale.push(generatedPath)
  }
  return stale
}

interface GeneratedOutput {
  readonly savedBytes?: Buffer
  readonly contents: string
  readonly outputPath: string
}

interface StagedGeneratedOutput extends GeneratedOutput {
  readonly backupPath: string
  readonly existed: boolean
  readonly stagedPath: string
}

interface StagedGeneratedDeletion {
  readonly backupPath: string
  readonly outputPath: string
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function isAlreadyExistsError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'EEXIST'
}

async function existingContents(outputPath: string): Promise<Buffer | null> {
  try {
    return await readFile(outputPath)
  } catch (error) {
    if (isMissingFileError(error)) {
      return null
    }
    throw error
  }
}

async function assertOutputIsNotSymbolicLink(outputPath: string): Promise<void> {
  try {
    const output = await lstat(outputPath)
    if (output.isSymbolicLink()) {
      throw new Error(`Generated output path ${outputPath} must not be a symbolic link.`)
    }
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error
    }
  }
}

async function canonicalFilesystemPath(path: string): Promise<string> {
  const missingSegments: string[] = []
  let existingAncestor = path

  while (true) {
    try {
      return join(await realpath(existingAncestor), ...missingSegments)
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error
      }
      const parent = dirname(existingAncestor)
      if (parent === existingAncestor) {
        throw error
      }
      missingSegments.unshift(basename(existingAncestor))
      existingAncestor = parent
    }
  }
}

async function filesystemPathIdentity(path: string): Promise<string> {
  return canonicalFilesystemPath(path)
}

async function cleanStagingFiles(
  staged: readonly StagedGeneratedOutput[],
  deletions: readonly StagedGeneratedDeletion[] = []
): Promise<void> {
  await Promise.allSettled(
    [
      ...staged.flatMap((entry) => [entry.stagedPath, entry.backupPath]),
      ...deletions.map((entry) => entry.backupPath),
    ].map((path) => rm(path, { force: true }))
  )
}

async function cleanStagedWrites(staged: readonly StagedGeneratedOutput[]): Promise<void> {
  await Promise.allSettled(staged.map((entry) => rm(entry.stagedPath, { force: true })))
}

async function rollbackGeneratedOutputs(
  installed: readonly StagedGeneratedOutput[],
  backedUp: readonly (StagedGeneratedDeletion | StagedGeneratedOutput)[]
): Promise<unknown[]> {
  const errors: unknown[] = []
  for (const entry of installed.toReversed()) {
    try {
      await rm(entry.outputPath, { force: true })
    } catch (error) {
      errors.push(error)
    }
  }
  for (const entry of backedUp.toReversed()) {
    try {
      await rename(entry.backupPath, entry.outputPath)
    } catch (error) {
      errors.push(error)
    }
  }
  return errors
}

async function commitGeneratedOutputs(
  outputs: readonly GeneratedOutput[],
  stalePaths: readonly string[],
  check = false
): Promise<string[]> {
  const outputByPath = new Map<string, GeneratedOutput>()
  const destinations = await mapInBatches(outputs, (output) => filesystemPathIdentity(output.outputPath))
  for (const [i, output] of outputs.entries()) {
    const identity = destinations[i]
    if (!identity) throw new Error('Missing generated destination.')
    const first = outputByPath.get(identity)
    if (first) {
      throw new Error(
        `Generated output paths ${first.outputPath} and ${output.outputPath} refer to the same filesystem destination, which is claimed more than once.`
      )
    }
    outputByPath.set(identity, output)
  }

  const orderedOutputs = [...outputByPath.values()].toSorted((left, right) =>
    left.outputPath.localeCompare(right.outputPath)
  )
  const staleByPath = new Map<string, string>()
  for (const stalePath of stalePaths) {
    const identity = await filesystemPathIdentity(stalePath)
    if (outputByPath.has(identity)) {
      throw new Error(`Generated output path ${stalePath} cannot be both installed and removed.`)
    }
    if (!staleByPath.has(identity)) {
      staleByPath.set(identity, stalePath)
    }
  }
  const orderedStalePaths = [...staleByPath.values()].toSorted()
  await mapInBatches(orderedOutputs, (output) => assertOutputIsNotSymbolicLink(output.outputPath))
  for (const stalePath of orderedStalePaths) {
    await assertOutputIsNotSymbolicLink(stalePath)
  }

  // Bound concurrent reads and discard unchanged bytes before staging writes.
  const changes = await mapInBatches(orderedOutputs, async (output) => {
    const previous = await existingContents(output.outputPath)
    if (previous?.equals(output.savedBytes ?? Buffer.from(output.contents))) return
    return { output, existed: previous !== null }
  })
  const changed = changes.filter((c) => c !== undefined)
  if (check && (changed.length || orderedStalePaths.length)) {
    throw new Error(
      'Generated SQL outputs are out of date:\n' +
        [...changed.map((c) => c.output.outputPath), ...orderedStalePaths].join('\n')
    )
  }
  if (!changed.length && !orderedStalePaths.length) return []
  const staged: StagedGeneratedOutput[] = []
  const stagedByPath = new Map<string, StagedGeneratedOutput>()
  const batchNonce = `${process.pid}-${randomUUID()}`
  const deletions: StagedGeneratedDeletion[] = orderedStalePaths.map((outputPath) => ({
    backupPath: join(dirname(outputPath), `.${basename(outputPath)}.${process.pid}-${randomUUID()}.backup`),
    outputPath,
  }))
  try {
    for (const { output, existed } of changed) {
      await mkdir(dirname(output.outputPath), { recursive: true })
      const stagedPath = join(dirname(output.outputPath), `.${basename(output.outputPath)}.${batchNonce}.staged`)
      const backupPath = join(dirname(output.outputPath), `.${basename(output.outputPath)}.${batchNonce}.backup`)
      try {
        await writeFile(stagedPath, output.contents, { flag: 'wx' })
      } catch (error) {
        if (isAlreadyExistsError(error)) {
          const first = stagedByPath.get(await filesystemPathIdentity(stagedPath))
          if (first) {
            throw new Error(
              `Generated output paths ${first.outputPath} and ${output.outputPath} refer to the same filesystem destination, which is claimed more than once.`
            )
          }
        }
        throw error
      }
      const entry = { ...output, backupPath, existed, stagedPath }
      staged.push(entry)
      stagedByPath.set(await filesystemPathIdentity(stagedPath), entry)
    }
  } catch (error) {
    await cleanStagingFiles(staged, deletions)
    throw error
  }

  const backedUp: (StagedGeneratedDeletion | StagedGeneratedOutput)[] = []
  const installed: StagedGeneratedOutput[] = []
  try {
    for (const entry of deletions) {
      await rename(entry.outputPath, entry.backupPath)
      backedUp.push(entry)
    }
    for (const entry of staged) {
      if (entry.existed) {
        await rename(entry.outputPath, entry.backupPath)
        backedUp.push(entry)
      }
    }
    for (const entry of staged) {
      await rename(entry.stagedPath, entry.outputPath)
      installed.push(entry)
    }
  } catch (error) {
    const rollbackErrors = await rollbackGeneratedOutputs(installed, backedUp)
    await cleanStagedWrites(staged)
    if (rollbackErrors.length > 0) {
      throw new AggregateError(
        [error, ...rollbackErrors],
        'Generated output commit failed and rollback was incomplete.'
      )
    }
    await cleanStagingFiles(staged, deletions)
    throw error
  }

  await cleanStagingFiles(staged, deletions)
  return changed.map((c) => c.output.outputPath)
}

export interface GenerateTypedSqlResult {
  /** Actually installed files, including the catalog. */
  readonly writtenFiles: readonly string[]
  readonly reuse?: ProjectReuse
  readonly generatedFiles: readonly string[]
  readonly removedFiles: number
  readonly statementCount: number
  /** Present only when requested through the second argument. */
  readonly analysis?: TypedSqlGenerationAnalysis
}

export interface GenerateTypedSqlOptions {
  /** Fail on missing, stale or changed outputs without writing generated files. */
  readonly check?: boolean
  /** Return complete semantic facts and input provenance after outputs commit successfully. */
  readonly analysis?: boolean
}

export interface GenerateTypedSqlAnalysisResult extends GenerateTypedSqlResult {
  readonly analysis: TypedSqlGenerationAnalysis
}

export function generateTypedSql(
  config: PostgresTypedSqlConfig,
  options: GenerateTypedSqlOptions & { readonly analysis: true }
): Promise<GenerateTypedSqlAnalysisResult>
export function generateTypedSql(
  config: PostgresTypedSqlConfig,
  options?: GenerateTypedSqlOptions
): Promise<GenerateTypedSqlResult>
export async function generateTypedSql(
  config: PostgresTypedSqlConfig,
  options: GenerateTypedSqlOptions = {}
): Promise<GenerateTypedSqlResult> {
  if (generationInProgress) {
    throw new Error('Concurrent generation in one process is not supported.')
  }

  generationInProgress = true
  let database: Awaited<ReturnType<typeof createAnalysisDatabase>> | undefined

  try {
    const collectAnalysis = options.analysis === true
    const resolvedConfig = resolveConfig(config)
    if (resolvedConfig.cache) return await generateCached(resolvedConfig, collectAnalysis, options.check)
    // Do not retain caller-owned arrays across asynchronous work.
    const include = [...resolvedConfig.include]
    const extensions = [...resolvedConfig.extensions]
    const inputs: TypedSqlAnalysisInput[] = []
    const rawConfigs = await readTypedSqlConfigs(resolvedConfig)
    const configs = rawConfigs.map((config) => compileTypedSql(config, resolvedConfig.naming.parameterProperties))
    const projectionConfigs = await readProjectionConfigs(resolvedConfig, rawConfigs)
    const projections = projectionConfigs.map((config) =>
      compileTypedSql(config, resolvedConfig.naming.parameterProperties)
    )
    database = await createAnalysisDatabase({
      native: resolvedConfig.native,
      extensions,
      schemaFiles: resolvedConfig.schemaFiles,
      ...(collectAnalysis
        ? {
            readSchemaFile: async (path: string) => {
              const bytes = await readFile(path)
              inputs.push({ path, role: 'schema', sha256: sha256(bytes) })
              return bytes.toString('utf8')
            },
          }
        : {}),
    })
    const catalogContents = await buildCatalogTypes(database, resolvedConfig)
    const resolvedConfigs = await resolveTypedSqlWithAnalyzer(configs, database, resolvedConfig, projections)

    const staleFiles = await findStaleGeneratedFiles(resolvedConfigs, resolvedConfig)
    const outputs = [
      { contents: catalogContents, outputPath: resolvedConfig.typesOutput },
      ...resolvedConfigs.map((entry) => ({
        contents: renderTypedSql(entry, resolvedConfig),
        outputPath: entry.outputPath,
      })),
    ]
    let analysis: TypedSqlGenerationAnalysis | undefined
    if (collectAnalysis) {
      inputs.push(
        ...rawConfigs
          .concat(
            projectionConfigs.filter(
              (projection) => !rawConfigs.some((entry) => entry.sourcePath === projection.sourcePath)
            )
          )
          .map((entry) => ({ path: entry.sourcePath, role: 'sql' as const, sha256: entry.sourceSha256 }))
      )
      const inputIdentities = new Set(await Promise.all(inputs.map((entry) => filesystemPathIdentity(entry.path))))
      for (const path of [...outputs.map((entry) => entry.outputPath), ...staleFiles]) {
        if (inputIdentities.has(await filesystemPathIdentity(path))) {
          throw new Error(`Generated output ${path} overlaps an analysis input.`)
        }
      }
      // Detect ordinary concurrent edits before committing. The hashes still describe
      // the consumed bytes if files change after this check; consumers must revalidate.
      for (const input of inputs) {
        if (sha256(await readFile(input.path)) !== input.sha256) {
          throw new Error(`Analysis input changed during generation: ${input.path}`)
        }
      }
      const discovered = (await findTypedSqlFiles(resolvedConfig, [typedSqlSourceSuffix])).toSorted()
      if (JSON.stringify(discovered) !== JSON.stringify(rawConfigs.map((entry) => entry.sourcePath).toSorted())) {
        throw new Error('SQL inventory changed during generation.')
      }
      const producer = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
        version: string
      }
      analysis = {
        version: generationAnalysisVersion,
        producer: { name: 'postgres-typed-sql', version: producer.version },
        postgresVersionNum: database.postgresVersionNum,
        rootDir: resolvedConfig.rootDir,
        include,
        extensions,
        inputs,
        statements: resolvedConfigs.map((entry) => ({
          source: entry.sourcePath,
          module: entry.outputPath,
          export: entry.name,
          sql: entry.sql,
          sqlSha256: sha256(entry.sql),
          access: entry.access,
          ...(entry.operation ? { operation: entry.operation } : {}),
          accessEvidence: entry.accessEvidence,
          parameters: entry.parameterAnalysis,
        })),
      }
    }
    const writtenFiles = await commitGeneratedOutputs(outputs, staleFiles, options.check)
    return {
      writtenFiles,
      generatedFiles: resolvedConfigs.map((entry) => entry.outputPath),
      removedFiles: staleFiles.length,
      statementCount: configs.length,
      ...(analysis ? { analysis } : {}),
    }
  } finally {
    try {
      await database?.close()
    } finally {
      generationInProgress = false
    }
  }
}

export type QuerySourceAnalyzerContext = {
  readonly database: AnalysisDatabase
  readonly projectionContents?: ReadonlyMap<string, string>
  readonly config: ResolvedPostgresTypedSqlConfig
  readonly sharedProjections?: SharedProjectionAnalysis
  readonly previousStatements?: Map<string, QueryAnalysis>
}

export async function analyzeTypedSqlSources(
  input: QuerySourceAnalyzerContext & { readonly sourcePaths: readonly string[] }
): Promise<QueryAnalysis[]> {
  const statements: QueryAnalysis[] = []
  const batchSize = 16
  let reads: PromiseSettledResult<Buffer>[] = []
  for (const [index, sourcePath] of input.sourcePaths.entries()) {
    if (input.previousStatements?.size && reads.length === 0) {
      const batch = input.sourcePaths.slice(index, index + batchSize)
      reads = await Promise.allSettled(batch.map((path) => readFile(path)))
    }
    const read = reads.shift()
    if (read?.status === 'rejected') throw read.reason
    const bytes = read?.value ?? (await readFile(sourcePath))
    const previous = input.previousStatements?.get(sourcePath)
    if (previous && previous.sourceSha256 === sha256(bytes)) {
      statements.push(previous)
      continue
    }
    statements.push(await analyzeTypedSqlSource({ ...input, sourcePath, content: bytes.toString('utf8') }))
  }
  return statements
}

type QuerySource = QuerySourceAnalyzerContext & { readonly sourcePath: string; readonly content: string }

export async function analyzeTypedSqlSource(
  input: QuerySource & { readonly declarations?: boolean }
): Promise<QueryAnalysis> {
  const statement = await resolveSource(input)
  return queryAnalysis(statement, sha256(input.content), input.config, input.declarations)
}

export async function compileTypedSqlSource(input: QuerySource, declarations: boolean): Promise<string> {
  const statement = await resolveSource(input)
  return declarations ? renderDeclarations(statement, input.config) : renderTypedSql(statement, input.config)
}

async function resolveSource(input: QuerySource): Promise<ResolvedTypedSql> {
  const parsed = parseTypedSqlConfig(input)
  const compiled = compileTypedSql(parsed, input.config.naming.parameterProperties)
  const savedProjection = input.projectionContents?.get(input.sourcePath)
  const fullBatchOrReusableContracts =
    savedProjection === undefined || (input.sharedProjections?.contracts && savedProjection === input.content)
  const sharedProjections = fullBatchOrReusableContracts ? input.sharedProjections : undefined
  const projections = sharedProjections?.contracts
    ? []
    : (await readProjectionConfigs(input.config, [parsed], input.projectionContents)).map((config) =>
        compileTypedSql(config, input.config.naming.parameterProperties)
      )
  const [statement] = await resolveTypedSqlWithAnalyzer(
    [compiled],
    input.database,
    input.config,
    projections,
    sharedProjections
  )
  if (!statement) throw new Error('PostgreSQL analyzer returned no statement.')
  return statement
}

// Batching may change the order of catalog reads. Only deterministic projects
// promise that analyzing one statement cannot affect any other statement.
// The output of the parameter compiler is the input PostgreSQL actually sees.
// Reuse it only together with the directives checked by the generator.
export function compileStatementInput(config: ResolvedPostgresTypedSqlConfig, sourcePath: string, content: string) {
  return compileTypedSql(parseTypedSqlConfig({ sourcePath, content, config }), config.naming.parameterProperties)
}

export async function analyzeIndependentSources(
  context: QuerySourceAnalyzerContext,
  sources: readonly { sourcePath: string; content: string; compiled?: CompiledTypedSql }[],
  observe?: (index: number, cost: number) => void
): Promise<QueryAnalysis[]> {
  const { config, database, sharedProjections, projectionContents } = context
  const compiled = sources.map(
    (source) => source.compiled ?? compileStatementInput(config, source.sourcePath, source.content)
  )
  const projections = sharedProjections?.contracts
    ? []
    : (await readProjectionConfigs(config, [], projectionContents)).map((entry) =>
        compileTypedSql(entry, config.naming.parameterProperties)
      )
  const resolved = await resolveTypedSqlWithAnalyzer(
    compiled,
    database,
    config,
    projections,
    sharedProjections,
    observe
  )
  return resolved.map((statement, index) => {
    const source = sources[index]
    if (!source || source.sourcePath !== statement.sourcePath) throw new Error('Mismatched SQL batch response.')
    return queryAnalysis(statement, sha256(source.content), config, true)
  })
}

export const resolvedStatements = new WeakMap<QueryAnalysis, ResolvedTypedSql>()

export function queryAnalysis(
  statement: ResolvedTypedSql,
  sourceSha256: string,
  config: ResolvedPostgresTypedSqlConfig,
  declarations = false
): QueryAnalysis {
  const descriptor = queryDescriptor(statement)
  const types = renderTypes(statement)
  const analysis: QueryAnalysis = {
    source: statement.sourcePath,
    sourceSha256,
    exports: {
      statement: statement.name,
      executor: statement.operation ? null : 'default',
      types: statement.typeExports,
    },
    sqlSha256: sha256(statement.sql),
    descriptor,
    accessEvidence: statement.accessEvidence,
    parameters: statement.parameterAnalysis,
    moduleText: renderTypedSql(statement, config, descriptor, types),
    ...(declarations || statement.operation ? { declarationText: renderDeclarations(statement, config, types) } : {}),
  }
  if (declarations) resolvedStatements.set(analysis, statement)
  return analysis
}

// Use the project worker for deterministic builds, including catalog and
// input verification. Both generation paths commit through the same transaction.
// This manifest belongs to one validated compiler, config, schema and projection
// identity. All filesystem paths are reconstructed from the current inventory.
// A hit avoids reading the catalog, decoding statements or running generation.
interface OutputManifest {
  version: 1
  catalog: string
  statements: [source: string, input: string, output: string][]
}
function operationPaths() {
  const resolved = new Map<string, Promise<string>>()
  return (path: string) => {
    let value = resolved.get(path)
    if (!value) {
      value = filesystemPathIdentity(path)
      resolved.set(path, value)
    }
    return value
  }
}
async function matchOutputs(
  bytes: Buffer,
  config: ResolvedPostgresTypedSqlConfig,
  project: QueryProject,
  expected?: import('./revisions.js').AnalysisRevision
): Promise<GenerateTypedSqlResult | undefined> {
  let saved: OutputManifest
  try {
    saved = JSON.parse(bytes.toString('utf8'))
  } catch {
    return
  }
  if (!saved || saved.version !== 1 || !Array.isArray(saved.statements)) return
  const paths = await inventoryAt(project, 'start')
  if (paths.length !== saved.statements.length || (expected && expected.sources.length !== paths.length)) return
  const modules = []
  const outputs = [{ outputPath: config.typesOutput, hash: saved.catalog }]
  for (const [i, source] of paths.entries()) {
    const row = saved.statements[i]
    if (!Array.isArray(row) || row[0] !== portablePath(config.rootDir, source)) return
    if (expected && (expected.sources[i] !== source || expected.analysis(source).sourceSha256 !== row[1])) return
    const item = { outputPath: generatedOutputPath(source), hash: row[2], source }
    outputs.push(item)
    modules.push(item)
  }
  const hashes = await sourceHashes(paths)
  if (paths.some((p, i) => hashes.get(p) !== saved.statements[i]?.[1])) return
  const identity = operationPaths()
  const inputs = [
    ...paths,
    ...config.schemaFiles,
    ...jsonbContractProjectionPaths(config.jsonbFunctionContracts).map((p) => resolve(config.rootDir, p)),
  ]
  const sources = new Set(await mapInBatches(inputs, identity))
  const checked = await mapInBatches(outputs, async ({ outputPath, hash }) => {
    await assertOutputIsNotSymbolicLink(outputPath)
    const data = await existingContents(outputPath)
    if (!data || sha256(data) !== hash) return
    return identity(outputPath)
  })
  if (checked.some((path) => !path || sources.has(path)) || new Set(checked).size !== outputs.length) return
  if ((await findStaleGeneratedFiles(modules, config, identity)).length) return
  if (JSON.stringify(paths) !== JSON.stringify(await inventoryAt(project, 'end'))) return
  modules.sort((a, b) => relativePath(config, a.source).localeCompare(relativePath(config, b.source)))
  return {
    writtenFiles: [],
    removedFiles: 0,
    statementCount: modules.length,
    generatedFiles: modules.map((m) => m.outputPath),
    reuse: { hits: modules.length, misses: 0, databaseOpened: project.metrics.databaseStarts > 0 },
  }
}

async function generateCached(
  config: ResolvedPostgresTypedSqlConfig,
  collect: boolean,
  check?: boolean,
  existing?: QueryProject,
  expected?: import('./revisions.js').AnalysisRevision,
  compiled?: { analysis: import('./project-facts.js').ProjectAnalysis; catalog: string }
): Promise<GenerateTypedSqlResult> {
  const project = existing ?? (await openGenerationProject(config))
  try {
    const manifest =
      config.cache && cacheSlot(config.cache.directory, project.configIdentity, project.configIdentity, 'outputs')
    if (manifest && !collect && !compiled) {
      const saved = await manifest.read()
      if (saved) {
        const hit = await matchOutputs(saved, config, project, expected)
        if (hit) return hit
      }
    }
    const catalog = compiled?.catalog ?? (await project.catalog())
    const snapshot = compiled?.analysis ?? (await project.analyzeProject())
    if (
      expected &&
      (snapshot.statements.length !== expected.sources.length ||
        snapshot.statements.some(
          (s, i) => expected.sources[i] !== s.source || expected.analysis(s.source).sourceSha256 !== s.sourceSha256
        ))
    )
      throw new Error('SQL input changed. Update the incremental project before generating.')
    const ordered = snapshot.statements.toSorted((a, b) =>
      relativePath(config, a.source).localeCompare(relativePath(config, b.source))
    )
    const modules = ordered.map((s) => ({
      get contents() {
        return s.moduleText
      },
      savedBytes: storedModules.get(s),
      outputPath: generatedOutputPath(s.source),
    }))
    const outputs = [{ contents: catalog, outputPath: config.typesOutput }, ...modules]
    const identity = operationPaths()
    const stale = await findStaleGeneratedFiles(modules, config, identity)
    const hashes = new Map(snapshot.inputs.map((i) => [i.path, i.sha256]))
    const hashFor = (path: string) => {
      const hash = hashes.get(path)
      if (!hash) throw new Error('Missing generation input: ' + path)
      return hash
    }
    const paths = new Set([
      ...ordered.map((s) => s.source),
      ...jsonbContractProjectionPaths(config.jsonbFunctionContracts).map((p) => resolve(config.rootDir, p)),
    ])
    const inputs: TypedSqlAnalysisInput[] = [
      ...config.schemaFiles.map((path) => ({ path, role: 'schema' as const, sha256: hashFor(path) })),
      ...Array.from(paths, (path) => ({ path, role: 'sql' as const, sha256: hashFor(path) })),
    ]
    const identities = new Set(await mapInBatches(inputs, (i) => identity(i.path)))
    await mapInBatches([...outputs.map((o) => o.outputPath), ...stale], async (path) => {
      if (identities.has(await identity(path))) throw new Error(`Generated output ${path} overlaps an analysis input.`)
    })
    const analysis: TypedSqlGenerationAnalysis | undefined = collect
      ? {
          version: generationAnalysisVersion,
          producer: snapshot.producer,
          postgresVersionNum: snapshot.postgresVersionNum,
          rootDir: config.rootDir,
          include: snapshot.include,
          extensions: snapshot.extensions,
          inputs,
          statements: ordered.map((s) => ({
            source: s.source,
            module: generatedOutputPath(s.source),
            export: s.exports.statement,
            sql: s.descriptor.text,
            sqlSha256: s.sqlSha256,
            access: s.descriptor.access,
            ...(s.descriptor.operation ? { operation: s.descriptor.operation } : {}),
            accessEvidence: s.accessEvidence,
            parameters: s.parameters,
          })),
        }
      : undefined
    await project.verify(snapshot)
    const writtenFiles = await commitGeneratedOutputs(outputs, stale, check)
    if (manifest && !check) {
      const saved: OutputManifest = {
        version: 1,
        catalog: sha256(catalog),
        statements: snapshot.statements.map((q) => [
          portablePath(config.rootDir, q.source),
          q.sourceSha256,
          sha256(storedModules.get(q) ?? q.moduleText),
        ]),
      }
      await manifest.write(Buffer.from(JSON.stringify(saved)))
    }
    return {
      writtenFiles,
      generatedFiles: modules.map((m) => m.outputPath),
      removedFiles: stale.length,
      statementCount: ordered.length,
      reuse: project.lastReuse,
      ...(collect ? { analysis } : {}),
    }
  } finally {
    if (!existing) await project.close()
  }
}

export async function generateSession(
  project: QueryProject,
  config: ResolvedPostgresTypedSqlConfig,
  delta: readonly QueryAnalysis[] | undefined,
  expected: import('./revisions.js').AnalysisRevision,
  check?: boolean,
  compiled?: { analysis: import('./project-facts.js').ProjectAnalysis; catalog: string }
) {
  if (generationInProgress) throw new Error('Concurrent generation in one process is not supported.')
  generationInProgress = true
  try {
    if (!delta) return (await generateCached(config, false, check, project, expected, compiled)).writtenFiles
    // The preceding successful full transaction established the inventory and
    // unique output destinations. Structural changes require a full transaction.
    if (!delta.length) return []
    const hashes = await sourceHashes(delta.map((q) => q.source))
    if (delta.some((q) => hashes.get(q.source) !== q.sourceSha256))
      throw new Error('SQL input changed before generation.')
    return await commitGeneratedOutputs(
      delta.map((q) => ({ contents: q.moduleText, outputPath: generatedOutputPath(q.source) })),
      []
    )
  } finally {
    generationInProgress = false
  }
}
