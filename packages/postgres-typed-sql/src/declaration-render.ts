import { pascalCaseIdentifier } from './typescript-names.js'
import type { ResolvedPostgresTypedSqlConfig } from './config.js'
import type { ResolvedTypedSql } from './generator.js'
import { quoteString, renderTypes } from './render-common.js'
export function renderDeclarations(
  config: ResolvedTypedSql,
  generator: ResolvedPostgresTypedSqlConfig,
  types = renderTypes(config)
): string {
  const base = pascalCaseIdentifier(config.name)
  const args = [`${base}Params`, `${base}Row`, quoteString(config.access), quoteString(config.resultKind)].join(', ')
  const runtime = quoteString(generator.imports.runtime)
  const scalars = config.scalarTypeImports.length
    ? `import type { ${config.scalarTypeImports.join(', ')} } from ${quoteString(generator.imports.scalars)}\n\n`
    : ''
  // Derive the types from the configured factories so runtime facades work too.
  if (config.operation) {
    return `${scalars}import type { createTypedSqlOperation } from ${runtime}

${types}

export declare const ${config.name}: ReturnType<typeof createTypedSqlOperation<${args}, ${config.operation.validateBeforeCommit}>>
`
  }
  return `${scalars}import type { createTypedSqlStatement, createTypedSqlExecutor } from ${runtime}

${types}

export declare const ${config.name}: ReturnType<typeof createTypedSqlStatement<${args}>>
declare const ${config.name}Executor: ReturnType<typeof createTypedSqlExecutor<${args}>>
export default ${config.name}Executor
`
}
