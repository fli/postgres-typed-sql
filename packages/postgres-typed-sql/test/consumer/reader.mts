// Only ES2023 is ambient in this consumer. Public types must work without Node or the DOM.
import { openImmutableProject, openAnalysisSnapshot, type PreparedProject } from 'postgres-typed-sql/reader'
import {
  compileProject,
  openBuildSession,
  requestCompilation,
  openIncrementalProject,
  type ProjectSignal,
} from 'postgres-typed-sql/project'

declare const signal: ProjectSignal
const live = await openIncrementalProject('config.mjs', { signal })
const revision = await live.update({ changed: ['/absolute/query.typed.sql'] })
const pack = await revision.write('build.pts')
const reader: PreparedProject = await openImmutableProject('/absolute', {
  ...pack,
  configIdentity: revision.configIdentity,
})
const archive = await openAnalysisSnapshot('archive', await revision.archive('archive'), '/absolute')
const query = await archive.analysis('/absolute/query.typed.sql')
reader.declarations(query.source, 'select 1')
await live.close()
const build = await compileProject('config.mjs', { outputs: { runtime: true, prepared: 'declarations' } })
build.runtime?.(query.source, 'select 1')
const session = await openBuildSession(
  { immutable: { ...pack, rootDir: '/absolute', configIdentity: revision.configIdentity } },
  signal
)
await session.close()
await requestCompilation('server.sock', 'config.mjs', 'build.pts', { operation: 'info' }, signal)
