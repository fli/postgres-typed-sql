/** Read-only entry point. Never evaluates a configuration or initializes a database. */
import { openImmutableProject as readImmutable } from './prepared-project.js'
import type { PreparedFile, PreparedProject } from './project-facts.js'

/** The caller has independently admitted this exact immutable revision. */
export function openImmutableProject(
  rootDir: string,
  receipt: PreparedFile & { readonly configIdentity: string }
): Promise<PreparedProject> {
  return readImmutable(rootDir, receipt)
}
export { openAnalysisSnapshot } from './revisions.js'
export type { PreparedFile, PreparedProject, QueryAnalysis } from './project-facts.js'
