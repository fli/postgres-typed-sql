import { openQueryProject, incrementalServices, type ProjectSignal, type ProjectMetrics } from './query-project.js'
import { revise } from './revisions.js'
import { createPrepared } from './prepared-project.js'
import type { ProjectAnalysis, PreparedProject, PreparedOutput, ProjectReuse } from './project-facts.js'

export interface CompilationOptions {
  readonly configDependencies?: readonly string[]
  readonly signal?: ProjectSignal
  /** Omit outputs to request the full analysis. Generation is always opt-in. */
  readonly outputs?: {
    readonly analysis?: boolean
    readonly runtime?: boolean
    readonly declarations?: boolean
    readonly catalog?: boolean
    readonly prepared?: boolean | PreparedOutput
    readonly provenance?: boolean
    readonly generate?: boolean | 'check'
  }
}
export interface Compilation {
  readonly revision: string
  readonly configIdentity: string
  readonly analysis?: ProjectAnalysis
  readonly catalog?: string
  readonly prepared?: PreparedProject
  readonly runtime?: PreparedProject['compile']
  readonly declarations?: PreparedProject['declarations']
  readonly provenance?: Pick<ProjectAnalysis, 'producer' | 'version' | 'postgresVersionNum' | 'extensions' | 'inputs'>
  readonly writtenFiles?: readonly string[]
  readonly reuse?: ProjectReuse
  readonly metrics: ProjectMetrics
}

/** Compile a single deterministic revision. All returned readers survive worker shutdown. */
export async function compileProject(configPath: string, options: CompilationOptions = {}): Promise<Compilation> {
  const project = await openQueryProject(configPath, options)
  try {
    const api = incrementalServices.get(project)
    if (!api) throw new Error('Compiling a SQL revision requires cache.deterministic: true.')
    const outputs = options.outputs ?? { analysis: true }
    const catalog = outputs.catalog || outputs.generate ? await project.catalog() : undefined
    const analysis = await project.analyzeProject()
    const { version, producer, postgresVersionNum, extensions, inputs, configIdentity } = analysis
    const { snapshot } = revise(project.rootDir, configIdentity, undefined, analysis.statements, [])
    const prepared = outputs.prepared
      ? (await createPrepared(analysis, undefined, outputs.prepared === true ? 'both' : outputs.prepared)).prepared
      : undefined
    if (options.signal?.aborted) throw new Error('SQL compilation was canceled.')
    let writtenFiles: readonly string[] | undefined
    if (outputs.generate && catalog !== undefined) {
      const { generateSession } = await import('./generator.js')
      writtenFiles = Object.freeze(
        await generateSession(project, api.config, undefined, snapshot, outputs.generate === 'check', {
          analysis,
          catalog,
        })
      )
    }
    return Object.freeze({
      revision: snapshot.revision,
      configIdentity,
      analysis: outputs.analysis ? analysis : undefined,
      catalog: outputs.catalog ? catalog : undefined,
      runtime: outputs.runtime ? snapshot.compile : undefined,
      declarations: outputs.declarations ? snapshot.declarations : undefined,
      provenance: outputs.provenance
        ? Object.freeze({ version, producer, postgresVersionNum, extensions, inputs })
        : undefined,
      prepared,
      writtenFiles,
      metrics: Object.freeze(project.metrics),
      reuse: project.lastReuse,
    })
  } finally {
    await project.close()
  }
}
