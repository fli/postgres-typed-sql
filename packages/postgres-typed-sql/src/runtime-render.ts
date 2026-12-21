import { pascalCaseIdentifier } from './typescript-names.js'
import type { ResolvedPostgresTypedSqlConfig } from './config.js'
import type { ResolvedTypedSql } from './generator.js'
import { quoteString, renderTypes } from './render-common.js'
import { basename } from 'node:path'
import { renderTypeScriptLineCommentValue } from './typescript-names.js'
import { postgresValueModel } from './postgres-codecs.js'
import { generatedByMarker, queryDescriptor } from './render-common.js'
import type { QueryDescriptor } from './project-facts.js'
function renderImports(config: ResolvedTypedSql, generatorConfig: ResolvedPostgresTypedSqlConfig): string {
  const lines: string[] = []
  if (config.scalarTypeImports.length > 0) {
    lines.push(
      `import type { ${config.scalarTypeImports.join(', ')} } from ${quoteString(generatorConfig.imports.scalars)}`
    )
  }
  const factories = config.operation ? 'createTypedSqlOperation' : 'createTypedSqlStatement, createTypedSqlExecutor'
  lines.push(`import { ${factories} } from ${quoteString(generatorConfig.imports.runtime)}`)

  return lines.join('\n')
}

function renderMetadata(
  entries: readonly (QueryDescriptor['columns'][number] | QueryDescriptor['parameters'][number])[]
): string {
  if (entries.length === 0) {
    return '[]'
  }

  const objects = entries.map((entry) => {
    const fields = [
      `name: ${quoteString(entry.name)}`,
      `nullable: ${entry.nullable}`,
      `pgType: ${quoteString(entry.pgType)}`,
      `pgTypeName: ${quoteString(entry.pgTypeName)}`,
      `pgTypeSchema: ${quoteString(entry.pgTypeSchema)}`,
      `propertyName: ${quoteString(entry.propertyName)}`,
      `type: ${JSON.stringify(entry.type)}`,
    ]
    if ('expressionSource' in entry) {
      fields.unshift(
        `expressionSource: ${JSON.stringify(entry.expressionSource)}`,
        ...(entry.jsonPlan ? [`jsonPlan: ${JSON.stringify(entry.jsonPlan)}`] : [])
      )
    }
    return `    {\n      ${fields.join(',\n      ')},\n    }`
  })
  return `[\n${objects.join(',\n')},\n  ]`
}

function renderStatement(config: ResolvedTypedSql, descriptor: QueryDescriptor, types: string): string {
  const paramsName = `${pascalCaseIdentifier(config.name)}Params`
  const rowName = `${pascalCaseIdentifier(config.name)}Row`
  const parameterNames = descriptor.parameterNames.map(quoteString).join(', ')
  const { operation } = descriptor
  const factory = operation ? 'createTypedSqlOperation' : 'createTypedSqlStatement'
  const executor = operation ? '' : `\n\nexport default createTypedSqlExecutor(${config.name})`
  return `${types}

export const ${config.name} = ${factory}<
  ${paramsName},
  ${rowName},
  ${quoteString(descriptor.access)},
  ${quoteString(descriptor.resultKind)}${operation ? `,\n  ${operation.validateBeforeCommit}` : ''}
>({
  valueModel: ${quoteString(descriptor.valueModel)},${operation ? `\n  operation: { isolation: ${quoteString(operation.isolation)}, validateBeforeCommit: ${operation.validateBeforeCommit} },` : ''}
  access: ${quoteString(descriptor.access)},
  columns: ${renderMetadata(descriptor.columns)},
  command: ${quoteString(descriptor.command)},
  resultKind: ${quoteString(descriptor.resultKind)},
  name: ${quoteString(descriptor.name)},
  parameterNames: [${parameterNames}],
  parameters: ${renderMetadata(descriptor.parameters)},
  rowBounds: { min: ${descriptor.rowBounds.min}, max: ${descriptor.rowBounds.max ?? 'null'}, proof: ${quoteString(descriptor.rowBounds.proof)} },
  text: ${quoteString(descriptor.text)},
})${executor}`
}

export function renderTypedSql(
  config: ResolvedTypedSql,
  generatorConfig: ResolvedPostgresTypedSqlConfig,
  descriptor = queryDescriptor(config),
  types = renderTypes(config)
): string {
  const sourcePath = renderTypeScriptLineCommentValue(`./${basename(config.sourcePath)}`)
  return `// ${generatedByMarker}
// Source: ${sourcePath}
// Value model: ${postgresValueModel}
// DO NOT EDIT MANUALLY

${renderImports(config, generatorConfig)}

${renderStatement(config, descriptor, types)}
`
}
