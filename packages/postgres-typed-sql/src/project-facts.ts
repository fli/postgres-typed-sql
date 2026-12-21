import type { TypedSqlAccessEvidence, TypedSqlParameterAnalysis } from './generation-analysis.js'
import type {
  OperationPlan,
  PgValueModel,
  TypedSqlAccessKind,
  TypedSqlColumnMetadata,
  TypedSqlCommandKind,
  TypedSqlParameterMetadata,
  TypedSqlResultKind,
  TypedSqlRowBounds,
} from './runtime.js'
import type { SupportedExtension } from './engine.js'

/** Version of the project analysis shape and its semantic guarantees. */
export const projectAnalysisVersion = 4 as const

export interface QueryDescriptor {
  readonly valueModel: PgValueModel
  readonly operation?: OperationPlan
  readonly name: string
  readonly text: string
  readonly access: TypedSqlAccessKind
  readonly resultKind: TypedSqlResultKind
  readonly rowBounds: TypedSqlRowBounds
  readonly columns: readonly TypedSqlColumnMetadata[]
  readonly command: TypedSqlCommandKind
  readonly parameterNames: readonly string[]
  readonly parameters: readonly TypedSqlParameterMetadata[]
  readonly resultRowMapping: 'positional'
}

export interface QueryAnalysis {
  readonly source: string
  /** SHA-256 of the UTF-8 source buffer supplied to analysis. */
  readonly sourceSha256: string
  readonly exports: {
    readonly statement: string
    readonly executor: 'default' | null
    readonly types: readonly string[]
  }
  readonly sqlSha256: string
  readonly descriptor: QueryDescriptor
  readonly accessEvidence: TypedSqlAccessEvidence
  readonly parameters: readonly TypedSqlParameterAnalysis[]
  /** TypeScript module text for the source, never written by the session. */
  readonly moduleText: string
  /** Available for operations and in prepared analyses. For type checking only. */
  readonly declarationText?: string
}

export interface ProjectInput {
  readonly path: string
  readonly sha256: string
  readonly role: 'config' | 'schema' | 'sql' | 'projection' | 'engine'
}

export interface ProjectAnalysis {
  readonly version: typeof projectAnalysisVersion
  readonly producer: { readonly name: 'postgres-typed-sql'; readonly version: string }
  readonly postgresVersionNum: number
  readonly configIdentity: string
  readonly rootDir: string
  readonly include: readonly string[]
  readonly extensions: readonly SupportedExtension[]
  readonly inputs: readonly ProjectInput[]
  readonly statements: readonly QueryAnalysis[]
}

export type WorkerProjectReply = Omit<ProjectAnalysis, 'configIdentity' | 'inputs' | 'statements'> & {
  readonly snapshotId?: number
  readonly reuse?: ProjectReuse
  readonly statements: readonly (QueryAnalysis | string)[]
}

export interface ProjectReuse {
  readonly hits: number
  readonly misses: number
  readonly databaseOpened: boolean
}

export type PreparedOutput = 'both' | 'runtime' | 'declarations'

export interface PreparedFile {
  readonly file: string
  /** Expected SHA-256 from the trusted producer, supplied separately. */
  readonly sha256: string
}

export interface PreparedProject {
  readonly configIdentity: string
  readonly sources: readonly string[]
  /** Immutable snapshot. Content must match the supplied UTF-8 source. */
  compile(sourcePath: string, content: string): string
  declarations(sourcePath: string, content: string): string
  write(file: string): Promise<PreparedFile>
}
