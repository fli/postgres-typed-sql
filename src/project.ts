/** Build-time SQL project sessions. Close live sessions after use. Prepared snapshots are immutable. */
export { openPreparedProject, openQueryProject, QueryProjectError } from './query-project.js'
export type { QueryProject, QueryProjectOptions, ProjectMetrics, ProjectSignal } from './query-project.js'
export { projectAnalysisVersion } from './project-facts.js'
export type {
  PreparedFile,
  PreparedProject,
  PreparedOutput,
  ProjectAnalysis,
  ProjectInput,
  ProjectReuse,
  QueryAnalysis,
  QueryDescriptor,
} from './project-facts.js'

export type { TypedSqlNullAdmissionReason, TypedSqlNullAdmissionReasonCode } from './generation-analysis.js'
export { requestCompilation, type CompilerRequest, type CompilerResponse } from './compiler-client.js'
export { compileProject, type Compilation, type CompilationOptions } from './compile-project.js'
export { openIncrementalProject, type IncrementalProject, type ProjectChanges } from './incremental.js'
export { openAnalysisSnapshot, type AnalysisRevision } from './revisions.js'
export { openBuildSession, SqlBuildProject, type BuildSession, type BuildOptions } from './build-project.js'
export { openImmutableProject } from './reader.js'
