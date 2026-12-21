import assert from 'node:assert/strict'
import test from 'node:test'

import {
  nodePostgres,
  type NodePostgresTypedSqlClient,
  type NodePostgresTypedSqlPool,
} from '../src/adapters/node-postgres.js'
import {
  createDatabase,
  createTypedSqlOperation,
  type DatabaseAdapter,
  type DatabaseConnection,
  type OperationResponse,
  type PostgresExecutor,
  type ReadResult,
  type TypedSqlStatement,
  type WriteResult,
} from '../src/runtime.js'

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

interface Row {
  readonly id: number
}
const insert = createTypedSqlOperation<Row, Row, 'write', 'one', false>({
  ...definition,
  operation: { isolation: 'default', validateBeforeCommit: false },
})
const checked = createTypedSqlOperation<Row, Row, 'write', 'one', true>({
  ...definition,
  operation: { isolation: 'read committed', validateBeforeCommit: true },
})
const isolated = createTypedSqlOperation<Row, Row, 'write', 'one', false>({
  ...definition,
  operation: { isolation: 'serializable', validateBeforeCommit: false },
})
const read = createTypedSqlOperation<Record<string, never>, Row, 'read', 'one', false>({
  ...definition,
  access: 'read',
  command: 'select',
  text: 'select 3 as id',
  name: 'getItem',
  parameters: [],
  parameterNames: [],
  operation: { isolation: 'default', validateBeforeCommit: false },
})

function typeContracts(
  adapter: DatabaseAdapter,
  executor: PostgresExecutor,
  helper: TypedSqlStatement<Row, Row>,
  client: NodePostgresTypedSqlClient,
  pool: NodePostgresTypedSqlPool
) {
  const db = createDatabase(adapter)
  const get: Promise<ReadResult<Row>> = db.execute(read)
  const save = db.execute(insert, { id: 3 })
  const valid: Promise<WriteResult<Row, true>> = db.execute(checked, { id: 3 })
  // @ts-expect-error A server-decided write can have a committed but unusable result.
  const unsafe: Promise<WriteResult<Row, true>> = db.execute(insert, { id: 3 })
  // @ts-expect-error The setter requires a parameter object.
  void db.execute(insert)
  // @ts-expect-error Binding types cannot be widened by the second argument.
  void db.execute(insert, { id: '3' })
  // @ts-expect-error Extra policy arguments cannot override the operation.
  void db.execute(insert, { id: 3 }, { isolation: 'read committed' })
  // @ts-expect-error Legacy helpers are outside the operation boundary.
  void db.execute(helper, { id: 3 })
  // @ts-expect-error Cloning a generated operation loses the private fields.
  void db.execute({ ...insert }, { id: 3 })
  // @ts-expect-error A raw executor cannot own transaction completion.
  void createDatabase(executor)
  // @ts-expect-error A client with a caller-owned lifecycle cannot run an operation.
  void createDatabase(nodePostgres({ client }))
  // @ts-expect-error A pool must expose transaction status to run an operation.
  void createDatabase(nodePostgres({ pool }))
  // @ts-expect-error Ownership of the connection must be unambiguous.
  void nodePostgres({ client, pool })
  // @ts-expect-error An operation does not expose a raw query.
  void insert.query({ id: 3 })
  void save.then((result) => {
    if (result.kind === 'committedWithoutResult') {
      const phase: 'decode' = result.error.phase
      return phase
    }
    if (result.kind === 'notCommitted') {
      // @ts-expect-error A server-decided write already committed before decoding.
      if (result.error.phase === 'decode') return 'invalid'
    }
    return result.kind
  })
  void valid.then((result) => {
    // @ts-expect-error No COMMIT was sent when dispatch failed in an explicit transaction.
    if (result.kind === 'commitUnknown' && result.error.phase === 'execute') return 'invalid'
    return result.kind
  })
  return { get, save, valid, unsafe }
}
void typeContracts

const input = { id: 3 }
const success = { kind: 'executed', result: { rows: [['3']], rowCount: 1 } } as const
const invalid = { kind: 'executed', result: { rows: [['bad']], rowCount: 1 } } as const
const rejection = { kind: 'rejected', cause: new Error('conflict'), sqlState: '40001' } as const

function fixture(
  options: {
    stateless?: boolean
    response?: OperationResponse
    rejectCommit?: boolean
    fail?: readonly string[]
  } = {}
) {
  const calls: string[] = []
  function step(name: string) {
    calls.push(name)
    if (options.fail?.includes(name)) throw Object.assign(new Error(name), { code: '40001' })
  }
  const transaction: DatabaseConnection['transaction'] = {
    async begin(isolation) {
      step('begin ' + isolation)
    },
    async commit() {
      step('commit')
      return options.rejectCommit ? rejection : { kind: 'committed' }
    },
    async rollback() {
      step('rollback')
    },
  }
  const db = createDatabase({
    async acquire() {
      step('acquire')
      return {
        transaction: options.stateless ? undefined : transaction,
        async execute(request) {
          step('execute')
          assert.deepEqual(request.columnNames, ['id'])
          assert.deepEqual(request.values, request.access === 'read' ? [] : ['3'])
          return options.response ?? success
        },
        release(discard) {
          step(discard ? 'discard' : 'release')
        },
      }
    },
  })
  return { calls, db }
}

test('only a genuine operation with encodable inputs can acquire a lease', async () => {
  const { db, calls } = fixture()
  assert.ok(Object.isFrozen(insert))
  assert.ok(Object.isFrozen(insert.operation))
  assert.deepEqual(Object.keys(db), ['execute'])
  // @ts-expect-error JavaScript cannot introduce policy arguments either.
  const override = await db.execute(insert, input, { validateBeforeCommit: true })
  assert.equal(override.kind, 'notCommitted')
  assert.equal(override.error.phase, 'contract')
  const extra = { ...input, isolation: 'repeatable read' }
  const wrongKeys = await db.execute(insert, extra)
  assert.equal(wrongKeys.kind, 'notCommitted')
  assert.equal(wrongKeys.error.phase, 'encode')
  const malformed = await db.execute(insert, { id: 3.5 })
  assert.equal(malformed.kind, 'notCommitted')
  assert.equal(malformed.error.phase, 'encode')
  // @ts-expect-error Simulate an untyped caller forging an operation.
  const forged = await db.execute({ ...insert }, input)
  assert.equal(forged.kind, 'notCommitted')
  assert.equal(forged.error.phase, 'contract')
  // @ts-expect-error An operation from a different bundle must still have a read failure shape.
  const unbrandedRead = await db.execute({ ...read })
  assert.equal(unbrandedRead.kind, 'failed')
  assert.equal(unbrandedRead.error.phase, 'contract')
  assert.deepEqual(calls, [])
})

test('a stateless adapter can execute ordinary reads and writes but cannot silently weaken the plan', async () => {
  const { db, calls } = fixture({ stateless: true })
  assert.deepEqual(await db.execute(read), { kind: 'completed', value: input })
  assert.deepEqual(await db.execute(insert, input), { kind: 'completed', value: input })
  assert.deepEqual(calls, ['acquire', 'execute', 'release', 'acquire', 'execute', 'release'])
  for (const operation of [isolated, checked]) {
    calls.length = 0
    const result = await db.execute(operation, input)
    assert.equal(result.kind, 'notCommitted')
    assert.equal(result.error.phase, 'contract')
    assert.deepEqual(calls, ['acquire', 'release'])
  }
})

test('a local error code alone proves neither server rejection nor a safe retry', async () => {
  for (const [operation, phase, kind, steps] of [
    [insert, 'acquire', 'notCommitted', ['acquire']],
    [insert, 'execute', 'commitUnknown', ['acquire', 'execute', 'discard']],
    [checked, 'begin read committed', 'notCommitted', ['acquire', 'begin read committed', 'discard']],
    [checked, 'execute', 'notCommitted', ['acquire', 'begin read committed', 'execute', 'discard']],
    [checked, 'commit', 'commitUnknown', ['acquire', 'begin read committed', 'execute', 'commit', 'discard']],
  ] as const) {
    const { db, calls } = fixture({ fail: [phase] })
    const result = await db.execute(operation, input)
    assert.equal(result.kind, kind)
    assert.equal(result.error.phase, phase.split(' ')[0])
    assert.equal(result.error.sqlState, undefined)
    assert.deepEqual(calls, steps)
  }
  const { db } = fixture({ fail: ['execute'] })
  assert.equal((await db.execute(read)).kind, 'failed')
})

test('validation and snapshot requirements are independent', async () => {
  for (const response of [
    invalid,
    { kind: 'invalidResult', cause: new Error('wrong fields') },
    { kind: 'executed', result: { rows: [], rowCount: 0 } },
    { kind: 'executed', result: { rows: [['1'], ['2']], rowCount: 2 } },
    { kind: 'executed', result: { rows: [[null]], rowCount: 1 } },
  ] satisfies OperationResponse[]) {
    const { db, calls } = fixture({ response })
    assert.equal((await db.execute(insert, input)).kind, 'committedWithoutResult')
    assert.equal((await db.execute(checked, input)).kind, 'notCommitted')
    assert.equal((await db.execute(isolated, input)).kind, 'committedWithoutResult')
    assert.deepEqual(calls, [
      'acquire',
      'execute',
      'release',
      'acquire',
      'begin read committed',
      'execute',
      'rollback',
      'release',
      'acquire',
      'begin serializable',
      'execute',
      'commit',
      'release',
    ])
  }
})

test('a definitive rejection discards provisional values and is never replayed', async () => {
  for (const rejectCommit of [true, false]) {
    const { db, calls } = fixture({ response: rejectCommit ? success : rejection, rejectCommit })
    const result = await db.execute(checked, input)
    assert.equal(result.kind, 'notCommitted')
    assert.equal(result.error.phase, rejectCommit ? 'commit' : 'execute')
    assert.equal(result.error.sqlState, '40001')
    assert.equal(result.error.cause, rejection.cause)
    assert.equal('value' in result, false)
    assert.deepEqual(calls, [
      'acquire',
      'begin read committed',
      'execute',
      ...(rejectCommit ? ['commit', 'discard'] : ['rollback', 'release']),
    ])
  }
})

test('cleanup failures preserve the original evidence and a confirmed successful value', async () => {
  const failed = fixture({ response: invalid, fail: ['rollback', 'discard'] })
  const result = await failed.db.execute(checked, input)
  assert.equal(result.kind, 'notCommitted')
  assert.equal(result.error.phase, 'decode')
  assert.deepEqual(
    result.cleanupErrors?.map((error) => error.phase),
    ['rollback', 'release']
  )
  assert.deepEqual(failed.calls, ['acquire', 'begin read committed', 'execute', 'rollback', 'discard'])
  const committed = fixture({ fail: ['release'] })
  const completion = await committed.db.execute(checked, input)
  assert.equal(completion.kind, 'completed')
  assert.deepEqual(completion.value, input)
  assert.equal(completion.cleanupErrors?.[0]?.phase, 'release')
})

test('only confirmed PostgreSQL rejections settle a write on a pool connection', async () => {
  for (const [name, severity, code, kind] of [
    ['error', 'ERROR', '23505', 'notCommitted'],
    ['error', 'ERROR', '40003', 'commitUnknown'],
    ['error', 'ERROR', '08007', 'commitUnknown'],
    ['error', 'FATAL', '57P01', 'commitUnknown'],
    ['Error', 'ERROR', '40001', 'commitUnknown'],
  ] as const) {
    const cause = Object.assign(new Error('query failed'), { name, severity, length: 90, code })
    const releases: unknown[] = []
    const pool = {
      async connect() {
        return {
          getTransactionStatus: () => 'I',
          async query() {
            throw cause
          },
          release(discard?: boolean | Error) {
            releases.push(discard)
          },
        }
      },
    }
    const result = await createDatabase(nodePostgres({ pool })).execute(insert, input)
    assert.equal(result.kind, kind)
    assert.equal(result.error.cause, cause)
    assert.equal(result.error.sqlState, kind === 'notCommitted' ? code : undefined)
    assert.deepEqual(releases, [true])
  }
})

test('a connection lost after a confirmed write changes cleanup alone', async () => {
  for (const operation of [insert, checked]) {
    let status = 'I'
    let notify: ((error: Error) => void) | undefined
    const disconnect = new Error('socket closed')
    const releases: unknown[] = []
    const pool = {
      async connect() {
        return {
          getTransactionStatus: () => status,
          on(_event: 'error', fn: (error: Error) => void) {
            notify = fn
          },
          removeListener(_event: 'error', fn: (error: Error) => void) {
            assert.equal(fn, notify)
            notify = undefined
          },
          async query({ text, queryMode }: { text: string; queryMode?: string }) {
            const command = text.split(' ')[0]?.toUpperCase()
            if (command === 'BEGIN') status = 'T'
            if (command === 'COMMIT') status = 'I'
            if (status === 'I') notify?.(disconnect)
            if (command === 'INSERT') assert.equal(queryMode, 'extended')
            return { command, rows: [['3']], fields: [{ name: 'id', format: 'text' }], rowCount: 1 }
          },
          release(discard?: boolean | Error) {
            releases.push(discard)
          },
        }
      },
    }
    const result = await createDatabase(nodePostgres({ pool })).execute(operation, input)
    assert.equal(result.kind, 'completed')
    assert.deepEqual(result.value, input)
    assert.deepEqual(result.cleanupErrors, [{ phase: 'release', cause: disconnect }])
    assert.deepEqual(releases, [true])
    assert.equal(notify, undefined)
  }
})
