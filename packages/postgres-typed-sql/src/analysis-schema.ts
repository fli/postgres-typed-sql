import type { PostgresQueryable } from './database.js'
import { supportedExtensions } from './supported-extensions.js'

export const postgresVersion = '18.3' as const
export const postgresVersionNum = 180003

export { supportedExtensions }

export type SupportedExtension = (typeof supportedExtensions)[number]

export interface CreateAnalysisDatabaseOptions {
  readonly extensions?: readonly SupportedExtension[]
  readonly native?: import('./config.js').NativePostgresOptions
  /** Internal hook to capture the same bytes used to construct the analysis schema. */
  readonly readSchemaFile?: (path: string) => Promise<string>
  readonly schemaFiles: readonly string[]
  readonly readOnlyCheckpoints?: boolean
  /** Optional local, restartable database image. The caller binds it to all inputs. */
  readonly schemaCache?: readonly (
    | {
        read(): Promise<Uint8Array | { image: Uint8Array; tail: string } | undefined>
        write(data: Uint8Array): Promise<void>
      }
    | undefined
  )[]
}

export interface AnalysisDatabase extends PostgresQueryable {
  readonly postgresVersionNum: number
  close(): Promise<void>
}

export function executableSchema(contents: string, path: string): string {
  const unsupportedMetaCommands: string[] = []
  const lines = contents.split(/\r?\n/u).filter((line) => {
    if (/^\\(?:un)?restrict(?:\s|$)/u.test(line)) {
      return false
    }
    if (/^\\/u.test(line)) {
      unsupportedMetaCommands.push(line)
    }
    return true
  })

  if (unsupportedMetaCommands.length > 0) {
    throw new Error(
      `${path}: schema contains unsupported psql command ${JSON.stringify(unsupportedMetaCommands[0])}. ` +
        'Provide plain PostgreSQL SQL, not a psql script.'
    )
  }

  return lines.join('\n')
}
