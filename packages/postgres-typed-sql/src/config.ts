import { isAbsolute, relative, resolve, sep } from 'node:path'

import type { SupportedExtension } from './engine.js'

export type PostgresTypedSqlPropertyNaming = 'camelCase' | 'preserve'

export interface PostgresTypedSqlNamingConfig {
  /** Naming convention for generated parameter-object properties. Defaults to camelCase. */
  readonly parameterProperties?: PostgresTypedSqlPropertyNaming
  /** Naming convention for top-level result-row properties. Defaults to preserve. */
  readonly resultColumns?: PostgresTypedSqlPropertyNaming
  /** Naming convention for fields in statically modeled JSON results. Defaults to preserve. */
  readonly structuredJsonFields?: PostgresTypedSqlPropertyNaming
}

export interface PostgresTypedSqlImportsConfig {
  /** Exact module specifier for the generated statement and operation factories. */
  readonly runtime: string
  /** Exact module specifier for PostgreSQL scalar type declarations used by generated code. */
  readonly scalars: string
}

export type JsonbContractShape =
  | 'string'
  | 'boolean'
  | 'number'
  | 'int4'
  | 'json'
  | 'null'
  | { readonly variants: JsonbContractVariants }
  | { readonly projection: string }
  | { readonly object: Readonly<Record<string, JsonbContractField>> }
  | { readonly array: JsonbContractShape }
  | { readonly nullable: JsonbContractShape }
type JsonbContractVariants = Readonly<Record<string, Readonly<Record<string, JsonbContractField>>>>
export type JsonbContractField = JsonbContractShape | { readonly optional: JsonbContractShape }
export type JsonbFunctionContract = {
  readonly schema: string
  readonly name: string
  readonly argumentTypes: readonly (string | { readonly schema: string; readonly name: string })[]
  readonly allowJsonNull?: true
} & (
  | { readonly returns: JsonbContractShape; readonly variants?: never }
  | {
      readonly variants: JsonbContractVariants
      readonly returns?: never
    }
)

export interface NativePostgresOptions {
  /** Path to a local PostgreSQL 18.3 pg_config executable. */
  readonly pgConfig: string
  /** Absolute or project-relative path to the matching compiled analyzer. */
  readonly library: string
}

export interface PostgresTypedSqlConfig {
  /** Launch an isolated local PostgreSQL backend instead of the embedded engine. */
  readonly native?: NativePostgresOptions
  /** Explicitly opt into trusted local reuse across independent, deterministic analysis sessions. */
  readonly cache?: {
    readonly deterministic: true
    /** Upper bound on isolated PostgreSQL instances for large cold projects. */
    readonly workers?: 1 | 2 | 3 | 4 | 'auto'
    readonly directory?: string
    /** Only for schemas whose complete state survives a database restart. */
    readonly schema?: boolean | 'blocks' | 'incremental'
  }
  /** Runtime-checked JSONB results for direct calls to specific PostgreSQL function overloads. */
  readonly jsonbFunctionContracts?: readonly JsonbFunctionContract[]
  /** Reuse catalog query results in a project session whose catalog and catalog name resolution are stable. */
  readonly assumeStableAnalysisCatalog?: boolean
  /** Reuse JSONB contract projections across requests when analysis is repeatable for the database session. */
  readonly assumeRepeatableProjectionAnalysis?: boolean
  /** Reuse unchanged project statements when all analysis, including projections, is independent and repeatable. */
  readonly assumeRepeatableStatementAnalysis?: boolean
  /** Directories recursively searched for *.typed.sql files. Defaults to rootDir. */
  readonly include?: readonly string[]
  /** Reviewed directories or individual .typed.sql files within include that export standalone operations. */
  readonly operations?: readonly string[]
  /** Exact module specifiers written into generated TypeScript. */
  readonly imports?: Partial<PostgresTypedSqlImportsConfig>
  /** Naming conventions for generated TypeScript properties. */
  readonly naming?: PostgresTypedSqlNamingConfig
  /** Project directory used to resolve every relative path. Defaults to process.cwd(). */
  readonly rootDir?: string
  /** Ordered SQL files used to construct the analysis schema. */
  readonly schema: string | readonly string[]
  /** PostgreSQL extensions that must exist before loading the schema. */
  readonly extensions?: readonly SupportedExtension[]
  /** Generated catalog types file. Defaults to postgres-typed-sql.types.ts in rootDir. */
  readonly typesOutput?: string
}

export interface ResolvedPostgresTypedSqlNamingConfig {
  readonly parameterProperties: PostgresTypedSqlPropertyNaming
  readonly resultColumns: PostgresTypedSqlPropertyNaming
  readonly structuredJsonFields: PostgresTypedSqlPropertyNaming
}

export interface ResolvedPostgresTypedSqlConfig {
  readonly native?: NativePostgresOptions
  readonly cache?: {
    readonly directory: string
    readonly schema: boolean | 'blocks' | 'incremental'
    readonly workers?: 1 | 2 | 3 | 4 | 'auto'
  }
  readonly assumeRepeatableProjectionAnalysis?: true
  readonly assumeRepeatableStatementAnalysis?: true
  readonly assumeStableAnalysisCatalog?: true
  readonly jsonbFunctionContracts: readonly JsonbFunctionContract[]
  readonly extensions: readonly SupportedExtension[]
  readonly imports: PostgresTypedSqlImportsConfig
  readonly include: readonly string[]
  readonly operations?: readonly string[]
  readonly naming: ResolvedPostgresTypedSqlNamingConfig
  readonly rootDir: string
  readonly schemaFiles: readonly string[]
  readonly typesOutput: string
}

export function defineConfig(config: PostgresTypedSqlConfig): PostgresTypedSqlConfig {
  return config
}

function fromRoot(rootDir: string, value: string): string {
  return isAbsolute(value) ? value : resolve(rootDir, value)
}

export function withinDirectory(directory: string, path: string): boolean {
  const child = relative(directory, path)
  return child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child)
}

export function checkOperationPaths(config: ResolvedPostgresTypedSqlConfig, sources: readonly string[]): void {
  for (const path of config.operations ?? []) {
    if (!sources.some((source) => withinDirectory(path, source))) {
      throw new Error(`Operation path ${JSON.stringify(path)} did not match any included .typed.sql file.`)
    }
  }
}

function requireModuleSpecifier(value: unknown, option: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${option} must be a non-empty module specifier.`)
  }
  return value
}

export function resolveConfig(config: PostgresTypedSqlConfig): ResolvedPostgresTypedSqlConfig {
  if (Object.hasOwn(config, 'packageImport')) {
    throw new Error('packageImport is no longer supported. Configure imports.runtime and imports.scalars explicitly.')
  }
  if (Object.hasOwn(config, 'scalarProfile')) {
    throw new Error('scalarProfile is no longer supported. Generated values use the built-in lossless model.')
  }
  if (Object.hasOwn(config, 'codecProfile')) {
    throw new Error('codecProfile is no longer supported. Map the built-in lossless values in application code.')
  }
  const cache = config.cache
  if (
    cache !== undefined &&
    (!cache ||
      cache.deterministic !== true ||
      (cache.workers !== undefined && ![1, 2, 3, 4, 'auto'].includes(cache.workers)) ||
      (cache.directory !== undefined && (typeof cache.directory !== 'string' || !cache.directory.trim())) ||
      (cache.schema !== undefined &&
        cache.schema !== 'blocks' &&
        cache.schema !== 'incremental' &&
        typeof cache.schema !== 'boolean'))
  ) {
    throw new Error(
      'cache requires deterministic: true, optional workers (1 to 4 or auto), a directory path if supplied and an optional schema setting (boolean, blocks or incremental).'
    )
  }
  const assumeRepeatableProjectionAnalysis = config.assumeRepeatableProjectionAnalysis
  if (assumeRepeatableProjectionAnalysis !== undefined && typeof assumeRepeatableProjectionAnalysis !== 'boolean') {
    throw new Error('assumeRepeatableProjectionAnalysis must be a boolean.')
  }
  const assumeRepeatableStatementAnalysis = config.assumeRepeatableStatementAnalysis
  if (assumeRepeatableStatementAnalysis !== undefined && typeof assumeRepeatableStatementAnalysis !== 'boolean') {
    throw new Error('assumeRepeatableStatementAnalysis must be a boolean.')
  }
  const assumeStableAnalysisCatalog = config.assumeStableAnalysisCatalog
  if (assumeStableAnalysisCatalog !== undefined && typeof assumeStableAnalysisCatalog !== 'boolean') {
    throw new Error('assumeStableAnalysisCatalog must be a boolean.')
  }
  if (config.imports !== undefined && (!config.imports || typeof config.imports !== 'object')) {
    throw new Error('The imports option must configure runtime and scalars module specifiers.')
  }
  const rootDir = resolve(config.rootDir ?? process.cwd())
  const include = (config.include ?? ['.']).map((entry) => fromRoot(rootDir, entry))
  const operations = config.operations
  if (
    operations !== undefined &&
    (!Array.isArray(operations) ||
      operations.length === 0 ||
      operations.some((path) => typeof path !== 'string' || !path.trim() || path.includes('\0')))
  ) {
    throw new Error('operations must list one or more directories or .typed.sql files within include.')
  }
  const entries = operations?.map((entry) => resolve(rootDir, entry))
  for (const path of entries ?? []) {
    if (!include.some((directory) => withinDirectory(directory, path)))
      throw new Error(`Operation path ${JSON.stringify(path)} must be within include.`)
  }
  const schema = typeof config.schema === 'string' ? [config.schema] : config.schema
  if (!schema || schema.length === 0) {
    throw new Error('The schema option must name at least one SQL file.')
  }
  const native = config.native
  if (native !== undefined) {
    if (
      !native ||
      typeof native.pgConfig !== 'string' ||
      !native.pgConfig.trim() ||
      typeof native.library !== 'string' ||
      !native.library.trim()
    )
      throw new Error('native requires pgConfig and library paths.')
    if (cache?.schema) throw new Error('Schema images require the embedded engine.')
  }
  const parameterProperties = config.naming?.parameterProperties ?? 'camelCase'
  if (parameterProperties !== 'preserve' && parameterProperties !== 'camelCase') {
    throw new Error(`Unsupported parameter-property naming ${JSON.stringify(parameterProperties)}.`)
  }
  const resultColumns = config.naming?.resultColumns ?? 'preserve'
  if (resultColumns !== 'preserve' && resultColumns !== 'camelCase') {
    throw new Error(`Unsupported result-column naming ${JSON.stringify(resultColumns)}.`)
  }
  const structuredJsonFields = config.naming?.structuredJsonFields ?? 'preserve'
  if (structuredJsonFields !== 'preserve' && structuredJsonFields !== 'camelCase') {
    throw new Error(`Unsupported structured-JSON field naming ${JSON.stringify(structuredJsonFields)}.`)
  }

  return {
    ...(native
      ? { native: { pgConfig: fromRoot(rootDir, native.pgConfig), library: fromRoot(rootDir, native.library) } }
      : {}),
    ...(cache
      ? {
          cache: {
            directory: fromRoot(rootDir, cache.directory ?? 'node_modules/.cache/postgres-typed-sql'),
            schema: cache.schema ?? false,
            ...(cache.workers ? { workers: cache.workers } : {}),
          },
        }
      : {}),
    ...(assumeRepeatableProjectionAnalysis ? { assumeRepeatableProjectionAnalysis: true } : {}),
    ...(assumeRepeatableStatementAnalysis ? { assumeRepeatableStatementAnalysis: true } : {}),
    ...(assumeStableAnalysisCatalog ? { assumeStableAnalysisCatalog: true } : {}),
    jsonbFunctionContracts: parseContracts(config.jsonbFunctionContracts),
    extensions: config.extensions ?? [],
    imports: {
      runtime: requireModuleSpecifier(config.imports?.runtime ?? 'postgres-typed-sql/runtime', 'imports.runtime'),
      scalars: requireModuleSpecifier(config.imports?.scalars ?? 'postgres-typed-sql/values', 'imports.scalars'),
    },
    include,
    ...(entries ? { operations: entries } : {}),
    naming: {
      parameterProperties,
      resultColumns,
      structuredJsonFields,
    },
    rootDir,
    schemaFiles: schema.map((entry) => fromRoot(rootDir, entry)),
    typesOutput: fromRoot(rootDir, config.typesOutput ?? 'postgres-typed-sql.types.ts'),
  }
}

function contractRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected an object in jsonbFunctionContracts.')
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null)
    throw new Error('Expected a plain object in jsonbFunctionContracts.')
  return value as Record<string, unknown>
}

function contractIdentifier(value: unknown): string {
  if (typeof value !== 'string' || !value.length || value.includes('\0'))
    throw new Error('Invalid PostgreSQL name in jsonbFunctionContracts.')
  return value
}

function contractShape(value: unknown, depth: number): JsonbContractShape {
  if (depth > 100) throw new Error('JSONB contract is too deeply nested.')
  switch (value) {
    case 'string':
    case 'boolean':
    case 'number':
    case 'int4':
    case 'json':
    case 'null':
      return value
  }
  const record = contractRecord(value)
  const keys = Object.keys(record)
  if (keys.length === 1) {
    switch (keys[0]) {
      case 'projection':
        if (
          typeof record.projection !== 'string' ||
          !record.projection.endsWith('.typed.sql') ||
          record.projection.includes('\0')
        )
          throw new Error('JSONB contract projection must name a .typed.sql file.')
        return { projection: record.projection }
      case 'variants':
        return { variants: contractVariants(record.variants, depth + 1) }
      case 'object':
        return { object: contractFields(record.object, depth + 1) }
      case 'array':
        return { array: contractShape(record.array, depth + 1) }
      case 'nullable':
        return { nullable: contractShape(record.nullable, depth + 1) }
    }
  }
  throw new Error('Invalid JSONB contract shape.')
}

function contractFields(value: unknown, depth: number): Readonly<Record<string, JsonbContractField>> {
  return Object.fromEntries(
    Object.entries(contractRecord(value)).map(([key, entry]) => {
      if (entry && typeof entry === 'object') {
        const record = contractRecord(entry)
        if (Object.keys(record).length === 1 && Object.hasOwn(record, 'optional'))
          return [key, { optional: contractShape(record.optional, depth) }]
      }
      return [key, contractShape(entry, depth)]
    })
  )
}

function contractVariants(value: unknown, fieldsDepth: number): JsonbContractVariants {
  const entries = Object.entries(contractRecord(value))
  if (entries.length < 2) throw new Error('JSONB contract requires at least two variants.')
  return Object.fromEntries(
    entries.map(([tag, fields]) => {
      const parsed = contractFields(fields, fieldsDepth)
      if (Object.hasOwn(parsed, 'kind')) throw new Error('JSONB contract variant cannot declare kind.')
      return [tag, parsed]
    })
  )
}

function parseContracts(input: unknown): readonly JsonbFunctionContract[] {
  if (input === undefined) return []
  if (!Array.isArray(input)) throw new Error('jsonbFunctionContracts must be an array.')
  return Array.from(input, (entry: unknown) => {
    const contract = contractRecord(entry)
    const schema = contractIdentifier(contract.schema)
    const name = contractIdentifier(contract.name)
    if (!Array.isArray(contract.argumentTypes)) throw new Error('Invalid JSONB contract argumentTypes.')
    const argumentTypes = Array.from(contract.argumentTypes, (value: unknown) => {
      if (typeof value === 'string') return contractIdentifier(value)
      const type = contractRecord(value)
      return { schema: contractIdentifier(type.schema), name: contractIdentifier(type.name) }
    })
    if (contract.allowJsonNull !== undefined && contract.allowJsonNull !== true)
      throw new Error('allowJsonNull must be true when present.')
    if (Object.hasOwn(contract, 'returns') === Object.hasOwn(contract, 'variants'))
      throw new Error('JSONB contract requires exactly one of returns or variants.')
    if (Object.hasOwn(contract, 'returns'))
      return {
        schema,
        name,
        argumentTypes,
        returns: contractShape(contract.returns, 0),
        allowJsonNull: contract.allowJsonNull,
      }
    const variants = contractVariants(contract.variants, 0)
    return { schema, name, argumentTypes, variants, allowJsonNull: contract.allowJsonNull }
  })
}

export function jsonbContractProjectionPaths(contracts: readonly JsonbFunctionContract[]): string[] {
  const paths = new Set<string>()
  const visitFields = (fields: Readonly<Record<string, JsonbContractField>>): void => {
    for (const field of Object.values(fields))
      visit(typeof field === 'object' && 'optional' in field ? field.optional : field)
  }
  const visitVariants = (variants: JsonbContractVariants): void => {
    for (const fields of Object.values(variants)) visitFields(fields)
  }
  const visit = (value: JsonbContractShape): void => {
    if (typeof value === 'string') return
    if ('projection' in value) paths.add(value.projection)
    else if ('array' in value) visit(value.array)
    else if ('nullable' in value) visit(value.nullable)
    else if ('variants' in value) visitVariants(value.variants)
    else visitFields(value.object)
  }
  for (const contract of contracts) {
    if (contract.returns !== undefined) visit(contract.returns)
    else visitVariants(contract.variants)
  }
  return [...paths]
}
