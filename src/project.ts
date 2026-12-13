/** Build-time SQL project sessions. Close live sessions after use. Prepared snapshots are immutable. */
export { openPreparedProject, openQueryProject, QueryProjectError } from './query-project.js'
export type { QueryProject, QueryProjectOptions } from './query-project.js'
export { projectAnalysisVersion } from './project-facts.js'
export type {
  PreparedFile,
  PreparedProject,
  ProjectAnalysis,
  ProjectInput,
  ProjectReuse,
  QueryAnalysis,
  QueryDescriptor,
} from './project-facts.js'

export type { TypedSqlNullAdmissionReason, TypedSqlNullAdmissionReasonCode } from './generation-analysis.js'
