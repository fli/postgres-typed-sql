import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { compileProject, type Compilation, type QueryDescriptor } from 'postgres-typed-sql/project'
import { schema } from './history.js'
import { hash, identity, requireThat, utf8 } from './io.js'

type Profile = NonNullable<Compilation['provenance']>['profile']

interface Contract {
  file: string
  sql: string
  descriptor: QueryDescriptor | Requirements
}

export interface Contracts {
  profile: Profile
  statements: Contract[]
}

/** Keep the actual analyzed SQL and decoder requirements. No executable
 * configuration or absolute developer paths cross the release boundary. */
export async function retainContracts(compilation?: Compilation): Promise<Contracts | undefined> {
  if (!compilation?.analysis?.statements.length) return
  const { rootDir, statements } = compilation.analysis
  requireThat(compilation.provenance, 'MISSING_ANALYSIS', 'Missing the query analysis profile.')
  const retained: Contract[] = []
  for (const statement of statements) {
    const file = relative(rootDir, statement.source)
    const bytes = await readFile(statement.source)
    requireThat(hash(bytes) === statement.sourceSha256, 'STALE', file + ' changed while capturing the release.')
    retained.push({ file, sql: utf8(bytes, file), descriptor: requirements(statement.descriptor) })
  }
  return { statements: retained, profile: compilation.provenance.profile }
}

function shape(d: QueryDescriptor) {
  return identity({
    valueModel: d.valueModel,
    command: d.command,
    access: d.access,
    operation: d.operation,
    resultKind: d.resultKind,
    resultRowMapping: d.resultRowMapping,
    parameterNames: d.parameterNames,
    // Physical attribute numbers can shift when two contributors append
    // columns. Those numbers are not part of the returned row contract.
    columns: d.columns.map(({ name, propertyName, type, jsonPlan, pgType, pgTypeName, pgTypeSchema }) => ({
      name,
      propertyName,
      type,
      jsonPlan,
      pgType,
      pgTypeName,
      pgTypeSchema,
    })),
    parameters: d.parameters.map(({ name, propertyName, type, pgType, pgTypeName, pgTypeSchema }) => ({
      name,
      propertyName,
      type,
      pgType,
      pgTypeName,
      pgTypeSchema,
    })),
  })
}

interface Requirements {
  shape: string
  min: number
  max: number | null
  columns: boolean[]
  parameters: boolean[]
}

// Keep only facts the comparison uses. Decoder and type metadata must
// match exactly. The bounds and nullability may safely change in one direction.
export function requirements(d: QueryDescriptor | Requirements): Requirements {
  if ('shape' in d) return d
  return {
    shape: shape(d),
    min: d.rowBounds.min,
    max: d.rowBounds.max,
    columns: d.columns.map((c) => c.nullable),
    parameters: d.parameters.map((p) => p.nullable),
  }
}

export function compatible(file: string, prior: QueryDescriptor | Requirements, actual: QueryDescriptor) {
  const expected = requirements(prior)
  const { min, max } = expected
  requireThat(
    expected.shape === shape(actual) &&
      actual.rowBounds.min >= min &&
      (max === null || (actual.rowBounds.max !== null && actual.rowBounds.max <= max)) &&
      expected.columns.length === actual.columns.length &&
      expected.parameters.length === actual.parameters.length &&
      expected.columns.every((nullable, i) => nullable || !actual.columns[i]?.nullable) &&
      expected.parameters.every((nullable, i) => !nullable || actual.parameters[i]?.nullable),
    'CHANGED_RESULT',
    file + ' can no longer rely on the same result, parameter or row guarantees. Recheck the retained application.',
    { file, expected, actual: requirements(actual) }
  )
}

/** Recompile a retained application on the actual intermediate schema even
 * if the candidate has already deleted or changed the old query. */
export async function verifyContracts(contracts: Contracts, snapshot: string) {
  const dir = await mkdtemp('/tmp/pts-consumers-')
  try {
    for (const { file, sql } of [...contracts.statements, { file: schema, sql: snapshot }]) {
      const path = join(dir, file)
      requireThat(
        relative(dir, path) === file && !file.startsWith('../') && (file === schema || file.endsWith('.typed.sql')),
        'INVALID_CONTRACT',
        'Invalid retained query path.'
      )
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, sql, { flag: 'wx' })
    }
    const { extensions, naming, jsonbFunctionContracts, operations } = contracts.profile
    const { analysis } = await compileProject({
      rootDir: dir,
      schema,
      extensions,
      naming,
      jsonbFunctionContracts,
      operations,
      cache: { deterministic: true },
    })
    requireThat(
      analysis?.statements.length === contracts.statements.length,
      'MISSING_ANALYSIS',
      'The retained statement inventory changed.'
    )
    const statements = new Map(analysis.statements.map((q) => [relative(analysis.rootDir, q.source), q]))
    for (const prior of contracts.statements) {
      const actual = statements.get(prior.file)
      requireThat(
        actual && actual.sourceSha256 === hash(prior.sql),
        'MISSING_ANALYSIS',
        'Missing retained query ' + prior.file
      )
      compatible(prior.file, prior.descriptor, actual.descriptor)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
