import { createTypedSqlOperation } from '../src/runtime.js'

const type = {
  pgType: 'integer',
  pgTypeName: 'int4',
  pgTypeSchema: 'pg_catalog',
  pgTypeKind: 'base',
  pgTypeOid: 0,
} as const
const field = { ...type, name: 'id', propertyName: 'id', type, nullable: false } as const
const definition = {
  valueModel: 'postgres-lossless-v1',
  name: 'saveItem',
  text: 'insert into item values ($1) returning id',
  access: 'write',
  command: 'insert',
  resultKind: 'one',
  parameters: [field],
  parameterNames: ['id'],
  columns: [{ ...field, expressionSource: { kind: 'expression', tag: 'Var' } }],
  rowBounds: { min: 1, max: 1, proof: 'single row' },
} as const

export interface Row {
  readonly id: number
}
export const insert = createTypedSqlOperation<Row, Row, 'write', 'one', false>({
  ...definition,
  operation: { isolation: 'default', validateBeforeCommit: false },
})
export const checked = createTypedSqlOperation<Row, Row, 'write', 'one', true>({
  ...definition,
  operation: { isolation: 'read committed', validateBeforeCommit: true },
})
export const isolated = createTypedSqlOperation<Row, Row, 'write', 'one', false>({
  ...definition,
  operation: { isolation: 'serializable', validateBeforeCommit: false },
})
export const read = createTypedSqlOperation<Record<string, never>, Row, 'read', 'one', false>({
  ...definition,
  access: 'read',
  command: 'select',
  text: 'select 3 as id',
  name: 'getItem',
  parameters: [],
  parameterNames: [],
  operation: { isolation: 'default', validateBeforeCommit: false },
})

export const input = { id: 3 }
export const success = { kind: 'executed', result: { rows: [['3']], rowCount: 1 } } as const
export const invalid = { kind: 'executed', result: { rows: [['bad']], rowCount: 1 } } as const
export const rejection = { kind: 'rejected', cause: new Error('conflict'), sqlState: '40001' } as const
