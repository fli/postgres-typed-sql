import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildTypedSqlPostgresIrFromCompiledConfigs,
  enableAnalysisCatalogReuse,
  type TypedSqlPostgresIr,
  type TypedSqlPostgresIrColumn,
} from '../src/analyzer-ir.js'
import type { PostgresQueryable } from '../src/database.js'
import { analyzerExprChildren } from '../src/postgres-analyzer-model.js'

import { analysisConfig as config, testWithDatabase } from './analyzer-test-support.js'

type IsExactly<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <Value>() => Value extends Right ? 1 : 2 ? true : false
type AssertTrue<Value extends true> = Value
type AnalyzerExpressionSourceIsRequired = AssertTrue<
  IsExactly<
    Pick<TypedSqlPostgresIrColumn, 'expressionSource'>,
    Required<Pick<TypedSqlPostgresIrColumn, 'expressionSource'>>
  >
>
type AnalyzerSourceIsAbsent = AssertTrue<IsExactly<Extract<keyof TypedSqlPostgresIrColumn, 'source'>, never>>

const analyzerSourceTypeAssertions: [AnalyzerExpressionSourceIsRequired, AnalyzerSourceIsAbsent] = [true, true]

type MutableEnvelopeObject = Record<string, unknown>

function envelopeObject(value: unknown): MutableEnvelopeObject {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value))
  return value as MutableEnvelopeObject
}

function envelopeArray(value: unknown): unknown[] {
  assert.ok(Array.isArray(value))
  return value
}

function corruptAnalyzerEnvelope(
  database: PostgresQueryable,
  mutate: (analysis: MutableEnvelopeObject) => void
): PostgresQueryable {
  return {
    async query<Row>(text: string, params?: readonly unknown[]) {
      const result = await database.query<Row>(text, params)
      if (!text.includes('postgres_typed_sql_analyze')) {
        return result
      }
      const rows = structuredClone(result.rows) as unknown[]
      const firstRow = envelopeObject(rows[0])
      assert.ok(typeof firstRow.analysis === 'string')
      const analysis = envelopeObject(JSON.parse(firstRow.analysis))
      mutate(analysis)
      firstRow.analysis = JSON.stringify(analysis)
      return { rows: rows as Row[] }
    },
  }
}

function firstEnvelopeQuery(analysis: MutableEnvelopeObject): MutableEnvelopeObject {
  const statement = envelopeObject(envelopeArray(analysis.statements)[0])
  return envelopeObject(envelopeArray(statement.queries)[0])
}

test('visits expression children in order and retains repeated arguments across target wrappers', () => {
  const param = (paramId: number) => ({ tag: 'Param', paramId })
  const repeated = param(13)
  const children = analyzerExprChildren({
    tag: 'UNRECOGNIZED',
    aggfilter: param(1),
    arg: param(2),
    condition: param(3),
    defresult: param(4),
    elementExpr: param(5),
    expr: param(6),
    result: param(7),
    testExpr: param(8),
    elements: [param(9), param(10)],
    whenClauses: [param(11), param(12)],
    args: [repeated, { expr: null }, {}, { expr: param(14) }, { expr: repeated }],
  })
  assert.deepEqual(
    children.map((child) => child.paramId),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 13]
  )
  assert.deepEqual(analyzerExprChildren({ tag: 'CaseExpr', arg: null, whenClauses: [] }), [])
})

testWithDatabase('refreshes column nullability as NOT NULL and CHECK constraints change', async (database) => {
  await database.query('create table public.column_probe (value integer)')
  const statement = config('columnProbe', 'select value from public.column_probe')
  const nullability = async () => {
    const result = await buildTypedSqlPostgresIrFromCompiledConfigs(database, [statement])
    return result.queries[0]?.resultColumns[0]?.nullability
  }
  const nullable = { kind: 'nullable', evidence: 'nullable_column:column_probe.value' }
  const checked = { kind: 'nonNull', basis: 'check_rejects_null_column:column_probe.value' }
  assert.deepEqual(await nullability(), nullable)
  await database.query('alter table public.column_probe add constraint required check (value is not null)')
  assert.deepEqual(await nullability(), checked)
  await database.query('alter table public.column_probe alter column value set not null')
  assert.deepEqual(await nullability(), { kind: 'nonNull', basis: 'not_null_column:column_probe.value' })
  await database.query('alter table public.column_probe alter column value drop not null')
  assert.deepEqual(await nullability(), checked)
  await database.query('alter table public.column_probe drop constraint required')
  assert.deepEqual(await nullability(), nullable)
})

testWithDatabase('refreshes CHECK proofs between cursor fetches after changes and rollback', async (database) => {
  await database.query(`create function public.checked_value(integer) returns integer
    language sql immutable strict as $$ select $1 $$`)
  await database.query(`create table public.check_probe (
    a integer, b integer, c integer, d integer,
    constraint a_checked check (public.checked_value(a) is not null),
    constraint pair_checked check (b is not null and c is not null),
    constraint untrusted check (d is not null) no inherit
  )`)
  await database.query('begin')
  try {
    await database.query(`declare proofs cursor for
      select pg_temp.postgres_typed_sql_column_check_not_null(to_regclass('public.check_probe'), i % 4 + 1) as proven
      from generate_series(0, 19) as n(i)`)
    const proofs = async () => {
      const result = await database.query<{ proven: boolean }>('fetch 4 from proofs')
      return result.rows.map((row) => row.proven)
    }
    assert.deepEqual(await proofs(), [true, true, true, false])
    await database.query('savepoint original_checks')
    await database.query('alter function public.checked_value(integer) volatile')
    await database.query(`alter table public.check_probe drop constraint pair_checked,
      add constraint pair_checked check (b is not null or c is not null)`)
    assert.deepEqual(await proofs(), [false, false, false, false])
    await database.query('rollback to original_checks')
    assert.deepEqual(await proofs(), [true, true, true, false])
    await database.query('drop table public.check_probe')
    await database.query(`create table public.check_probe (
      a integer, b integer, c integer, d integer, constraint impossible check (false)
    )`)
    assert.deepEqual(await proofs(), [true, true, true, true])
    await database.query(`alter table public.check_probe drop constraint impossible,
      add check (check_probe.* is not null)`)
    assert.deepEqual(await proofs(), [false, false, false, false])
  } finally {
    await database.query('rollback')
  }
})

testWithDatabase('reuses successful catalog reads without skipping statement or index analysis', async (database) => {
  await database.query('create table public.catalog_reuse (name text)')
  await database.query('create unique index on public.catalog_reuse (lower(name)) where name is not null')
  await database.query('create table public.catalog_other (name text not null)')
  await database.query('create unique index on public.catalog_other (lower(name))')
  const statement = config('catalogReuse', 'select name from public.catalog_reuse where lower(name) = $1', ['name'])
  const other = config('catalogOther', 'select name from public.catalog_other where lower(name) = $1', ['name'])
  const calls: string[] = []
  const client: PostgresQueryable = {
    query<Row>(text: string, params?: readonly unknown[]) {
      calls.push(text)
      return database.query<Row>(text, params)
    },
  }
  const analyze = () => buildTypedSqlPostgresIrFromCompiledConfigs(client, [statement])
  const baseline = await analyze()
  const uncachedCalls = calls.splice(0)
  const otherBaseline = await buildTypedSqlPostgresIrFromCompiledConfigs(client, [other])
  const uncachedOtherCalls = calls.splice(0)
  assert.ok(uncachedCalls.some((sql) => sql.includes('from pg_index')))
  enableAnalysisCatalogReuse(client)
  assert.deepEqual(await analyze(), baseline)
  assert.deepEqual(calls.splice(0), uncachedCalls)
  assert.deepEqual(await analyze(), baseline)
  assert.equal(calls.filter((sql) => sql.includes('pg_temp.postgres_typed_sql_analyze(')).length, 2)
  assert.ok(calls.includes('select 1'))
  assert.ok(!calls.some((sql) => sql.includes('from pg_index')))
  assert.ok(calls.length < uncachedCalls.length)

  calls.length = 0
  assert.deepEqual(await buildTypedSqlPostgresIrFromCompiledConfigs(client, [other]), otherBaseline)
  assert.ok(calls.some((sql) => sql.includes('from pg_index')))
  calls.length = 0
  const otherClient = { query: client.query }
  enableAnalysisCatalogReuse(otherClient)
  assert.deepEqual(await buildTypedSqlPostgresIrFromCompiledConfigs(otherClient, [other]), otherBaseline)
  assert.deepEqual(calls, uncachedOtherCalls)
})

testWithDatabase('preserves native index analysis order across catalog reuse', async (database) => {
  await database.query('create table public.first_table (name text)')
  await database.query('create table public.second_table (name text)')
  await database.query('create unique index on public.first_table (lower(name))')
  await database.query('create unique index on public.second_table (name) where name is not null')
  await database.query('create unique index on public.first_table (upper(name))')
  const first = config('first', 'select name from public.first_table')
  const second = config('second', 'select name from public.second_table')
  const indexCalls: string[] = []
  const client: PostgresQueryable = {
    query<Row>(text: string, params?: readonly unknown[]) {
      if (text.includes('pg_temp.postgres_typed_sql_analyze(') && text.includes(' from only ')) indexCalls.push(text)
      return database.query<Row>(text, params)
    },
  }
  const analyzeBoth = () => buildTypedSqlPostgresIrFromCompiledConfigs(client, [second, first])
  const baseline = await analyzeBoth()
  const uncached = indexCalls.splice(0)
  assert.equal(uncached.length, 3)

  enableAnalysisCatalogReuse(client)
  await buildTypedSqlPostgresIrFromCompiledConfigs(client, [first])
  indexCalls.length = 0
  await analyzeBoth()
  assert.deepEqual(indexCalls.splice(0), uncached)
  await analyzeBoth()
  assert.deepEqual(indexCalls.splice(0), uncached)

  const repeatable = { query: client.query }
  enableAnalysisCatalogReuse(repeatable, { reuseIndexAnalysis: true })
  await buildTypedSqlPostgresIrFromCompiledConfigs(repeatable, [second])
  assert.deepEqual(indexCalls.splice(0), [uncached[1]])
  assert.deepEqual(await buildTypedSqlPostgresIrFromCompiledConfigs(repeatable, [second, first]), baseline)
  assert.deepEqual(indexCalls.splice(0), [uncached[0], uncached[2]])
  assert.deepEqual(await buildTypedSqlPostgresIrFromCompiledConfigs(repeatable, [second, first]), baseline)
  assert.deepEqual(indexCalls, [])
})

testWithDatabase('reuses index analysis per client while analyzing identical source SQL', async (database) => {
  await database.query('create table public.index_source (name text)')
  await database.query('create unique index on public.index_source (lower(name))')
  const sql = 'select lower(name) from only public.index_source'
  const statement = config('names', sql)
  const baseline = await buildTypedSqlPostgresIrFromCompiledConfigs(database, [statement])
  const calls: string[] = []
  const query = <Row>(text: string, params?: readonly unknown[]) => {
    if (text.includes('pg_temp.postgres_typed_sql_analyze(')) calls.push(text)
    return database.query<Row>(text, params)
  }
  for (const client of [{ query }, { query }]) {
    enableAnalysisCatalogReuse(client, { reuseIndexAnalysis: true })
    assert.deepEqual(await buildTypedSqlPostgresIrFromCompiledConfigs(client, [statement]), baseline)
    const cold = calls.splice(0)
    assert.equal(cold.length, 2)
    assert.equal(cold[0], cold[1])
    assert.deepEqual(await buildTypedSqlPostgresIrFromCompiledConfigs(client, [statement]), baseline)
    assert.deepEqual(calls.splice(0), [cold[0]])
  }
})

testWithDatabase(
  'retries failed, missing and invalid index analyses without changing diagnostics',
  async (database) => {
    await database.query('create table public.index_retry (name text)')
    await database.query('create unique index on public.index_retry (lower(name))')
    const statement = config('retry', 'select name from public.index_retry')
    const baseline = await buildTypedSqlPostgresIrFromCompiledConfigs(database, [statement])
    const failure = new Error('index analysis failed')
    let attempts = 0
    const client: PostgresQueryable = {
      async query<Row>(text: string, params?: readonly unknown[]) {
        if (text.includes(' from only public.index_retry')) {
          attempts++
          if (attempts === 1) throw failure
          if (attempts === 2) return { rows: [] }
          if (attempts === 3) return { rows: [{ analysis: '{' }] as Row[] }
          if (attempts === 4) return { rows: [{ analysis: '{"schemaVersion":6}' }] as Row[] }
        }
        return database.query<Row>(text, params)
      },
    }
    enableAnalysisCatalogReuse(client, { reuseIndexAnalysis: true })
    const analyze = () => buildTypedSqlPostgresIrFromCompiledConfigs(client, [statement])
    await assert.rejects(analyze(), failure)
    await assert.rejects(analyze(), /analyzer returned unsupported schema version missing/u)
    await assert.rejects(analyze(), SyntaxError)
    await assert.rejects(analyze(), /analyzer returned unsupported schema version 6/u)
    assert.deepEqual(await analyze(), baseline)
    assert.deepEqual(await analyze(), baseline)
    assert.equal(attempts, 5)
  }
)

testWithDatabase('loads only missing catalog OIDs and isolates overlapping results', async (database) => {
  await database.query('create table public.events (day date primary key)')
  const account = config('account', 'select role, status from public.accounts where id = $1', ['id'])
  const event = config('event', 'select day from public.events where day = $1', ['day'])
  const reads = new Map<string, number[]>()
  const client: PostgresQueryable = {
    query<Row>(text: string, params?: readonly unknown[]) {
      const oids = params?.[0]
      if (Array.isArray(oids)) reads.set(text, [...(reads.get(text) ?? []), ...oids])
      return database.query<Row>(text, params)
    },
  }
  const analyzeBoth = () => buildTypedSqlPostgresIrFromCompiledConfigs(client, [account, event])
  const baseline = await analyzeBoth()
  const uncachedReads = new Map(reads)
  assert.ok(uncachedReads.size > 0)
  reads.clear()

  enableAnalysisCatalogReuse(client)
  const first = await buildTypedSqlPostgresIrFromCompiledConfigs(client, [account])
  const [role, status] = first.queries[0]?.resultColumns ?? []
  assert.ok(role?.checkConstraintType?.kind === 'literalUnion')
  assert.ok(status?.pgEnumLabels)
  Object.assign(role.checkConstraintType.labels, { 0: 'mutated' })
  Object.assign(status.pgEnumLabels, { 0: 'mutated' })

  const missing = new Map<string, number[]>()
  for (const [sql, oids] of uncachedReads) {
    const known = reads.get(sql)
    assert.ok(known?.length)
    const needed = oids.filter((oid) => !known.includes(oid))
    if (needed.length > 0) missing.set(sql, needed)
  }
  assert.ok(missing.size > 0)
  reads.clear()
  assert.deepEqual(await analyzeBoth(), baseline)
  assert.deepEqual(reads, missing)

  reads.clear()
  const eventOnly = await buildTypedSqlPostgresIrFromCompiledConfigs(client, [event])
  assert.deepEqual(eventOnly, await buildTypedSqlPostgresIrFromCompiledConfigs(database, [event]))
  assert.equal(reads.size, 0)
})

testWithDatabase('retries a failed catalog read on an overlapping request', async (database) => {
  const account = config('account', 'select role from public.accounts')
  const post = config('post', 'select title from public.posts')
  const failure = new Error('catalog unavailable')
  let fail = false
  const client: PostgresQueryable = {
    async query<Row>(text: string, params?: readonly unknown[]) {
      if (fail && text.includes('from pg_class c')) throw failure
      return database.query<Row>(text, params)
    },
  }
  enableAnalysisCatalogReuse(client)
  await buildTypedSqlPostgresIrFromCompiledConfigs(client, [account])
  fail = true
  await assert.rejects(buildTypedSqlPostgresIrFromCompiledConfigs(client, [account, post]), failure)
  fail = false
  assert.deepEqual(
    await buildTypedSqlPostgresIrFromCompiledConfigs(client, [account, post]),
    await buildTypedSqlPostgresIrFromCompiledConfigs(database, [account, post])
  )
})

testWithDatabase('decodes native JSON text to the same values as the legacy jsonb transport', async (database) => {
  await database.query('create table public.transport_probe (id bigint, value text)')
  const statements = [
    `select -9223372036854775808::bigint, 9223372036854775807::bigint,
       12345678901234567890.123456789::numeric, E'雪😀\\n\\t\\\\quote''s' as value`,
    `with first_cte as (select 1 as id), second_cte as (select id from first_cte)
       select id from second_cte`,
    `with inserted as (
       insert into public.transport_probe (id, value) values (1, E'雪\\n') returning id, value
     ) select id, value from inserted`,
    `update public.transport_probe set value = 'changed' where id = 1 returning id, value`,
  ]

  for (const sql of statements) {
    await database.query('select 1')
    const textResult = await database.query<{ readonly analysis: string }>(
      `select pg_temp.postgres_typed_sql_analyze($transport$${sql}$transport$) as analysis`
    )
    await database.query('select 1')
    const jsonbResult = await database.query<{ readonly analysis: unknown }>(
      `select pg_temp.postgres_typed_sql_analyze($transport$${sql}$transport$)::jsonb as analysis`
    )
    const textAnalysis = textResult.rows[0]?.analysis
    assert.ok(typeof textAnalysis === 'string')
    assert.deepEqual(JSON.parse(textAnalysis), jsonbResult.rows[0]?.analysis, sql)
  }
})

testWithDatabase('probes malformed analyzer text before continuing to later statements', async (database) => {
  const invocations: string[] = []
  const observedClient: PostgresQueryable = {
    async query<Row>(text: string, params?: readonly unknown[]) {
      if (text.includes('postgres_typed_sql_analyze')) {
        invocations.push(text)
        if (text.includes('$postgres_typed_sql$select 1001$postgres_typed_sql$')) {
          return { rows: [{ analysis: '{' }] as Row[] }
        }
      }
      return database.query<Row>(text, params)
    },
  }

  await assert.rejects(
    buildTypedSqlPostgresIrFromCompiledConfigs(observedClient, [
      config('malformedTransport', 'select 1001'),
      config('followingStatement', 'select 1002'),
    ]),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /queries\/malformedTransport\.typed\.sql/u)
      assert.ok(error.cause instanceof SyntaxError)
      return true
    }
  )
  assert.equal(invocations.length, 3)
  assert.match(invocations[0] ?? '', /select 1001/u)
  assert.match(invocations[1] ?? '', /\$postgres_typed_sql\$select 1\$postgres_typed_sql\$/u)
  assert.match(invocations[2] ?? '', /select 1002/u)
})

testWithDatabase(
  'rejects incomplete or unknown native access facts instead of proving read-only execution',
  async (database) => {
    for (const flag of ['hasModifyingCTE', 'hasRowMarks', 'hasVolatileFunctions']) {
      for (const value of [undefined, null, 'false']) {
        const corrupted = corruptAnalyzerEnvelope(database, (analysis) => {
          firstEnvelopeQuery(analysis)[flag] = value
        })
        await assert.rejects(
          buildTypedSqlPostgresIrFromCompiledConfigs(corrupted, [config('missingAccess', 'select 1 as value')]),
          /without required access fact/u
        )
      }
    }
    const unknownCommand = corruptAnalyzerEnvelope(database, (analysis) => {
      firstEnvelopeQuery(analysis).commandType = 'FUTURE_COMMAND'
    })
    await assert.rejects(
      buildTypedSqlPostgresIrFromCompiledConfigs(unknownCommand, [config('unknownCommand', 'select 1 as value')]),
      /unsupported access command/u
    )
  }
)

testWithDatabase(
  'aggregates probe-gated analyzer rejections in config order without loading shared catalog facts',
  async (database) => {
    const analyzerInvocations: string[] = []
    let sharedCatalogQueries = 0
    const observedClient: PostgresQueryable = {
      async query<Row>(text: string, params?: readonly unknown[]) {
        if (text.includes('postgres_typed_sql_analyze')) {
          analyzerInvocations.push(text)
        }
        if (text.includes('a.attnotnull') && text.includes('from pg_class c')) {
          sharedCatalogQueries += 1
        }
        return database.query<Row>(text, params)
      },
    }

    await assert.rejects(
      buildTypedSqlPostgresIrFromCompiledConfigs(observedClient, [
        config('missingAccounts', 'select * from public.analysis_missing_accounts'),
        config('validBetweenFailures', 'select 2 as value'),
        config('missingEvents', 'select * from public.analysis_missing_events'),
      ]),
      (error: unknown) => {
        assert.ok(error instanceof AggregateError)
        assert.equal(error.errors.length, 2)
        const [accounts, events] = error.errors
        assert.ok(accounts instanceof Error)
        assert.ok(events instanceof Error)
        assert.match(
          accounts.message,
          /queries\/missingAccounts\.typed\.sql: failed to analyze typed SQL missingAccounts: relation "public\.analysis_missing_accounts" does not exist/u
        )
        assert.match(
          events.message,
          /queries\/missingEvents\.typed\.sql: failed to analyze typed SQL missingEvents: relation "public\.analysis_missing_events" does not exist/u
        )
        assert.ok(accounts.cause instanceof Error)
        assert.ok(events.cause instanceof Error)
        assert.match(error.message, /^Failed to analyze 2 typed SQL statements:\n1\. queries\/missingAccounts/u)
        assert.match(error.message, /\n2\. queries\/missingEvents/u)
        return true
      }
    )

    assert.equal(analyzerInvocations.length, 5)
    assert.equal(
      analyzerInvocations.filter((text) => text.includes('$postgres_typed_sql$select 1$postgres_typed_sql$')).length,
      2
    )
    assert.equal(
      analyzerInvocations.filter((text) => text.includes('$postgres_typed_sql$select 2 as value$postgres_typed_sql$'))
        .length,
      1
    )
    assert.equal(sharedCatalogQueries, 0)
  }
)

testWithDatabase('aggregates source-policy failures without probing the healthy analyzer', async (database) => {
  const analyzerInvocations: string[] = []
  const observedClient: PostgresQueryable = {
    async query<Row>(text: string, params?: readonly unknown[]) {
      if (text.includes('postgres_typed_sql_analyze')) {
        analyzerInvocations.push(text)
      }
      return database.query<Row>(text, params)
    },
  }

  await assert.rejects(
    buildTypedSqlPostgresIrFromCompiledConfigs(observedClient, [
      config('multipleStatements', 'select 1; select 2'),
      config('unsupportedShow', 'show timezone'),
    ]),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError)
      assert.equal(error.errors.length, 2)
      assert.match(String(error.errors[0]), /typed SQL must contain exactly one PostgreSQL statement; received 2/u)
      assert.match(String(error.errors[1]), /PostgreSQL SHOW utility statements are not supported/u)
      return true
    }
  )

  assert.equal(analyzerInvocations.length, 2)
})

testWithDatabase(
  'stops after an invalid analyzer envelope instead of multiplying a batch-fatal failure',
  async (database) => {
    let analyzerInvocations = 0
    const corrupted = corruptAnalyzerEnvelope(database, (analysis) => {
      analysis.schemaVersion = 6
    })
    const observedClient: PostgresQueryable = {
      async query<Row>(text: string, params?: readonly unknown[]) {
        if (text.includes('postgres_typed_sql_analyze')) {
          analyzerInvocations += 1
        }
        return corrupted.query<Row>(text, params)
      },
    }

    await assert.rejects(
      buildTypedSqlPostgresIrFromCompiledConfigs(observedClient, [
        config('staleAnalyzerFirst', 'select 1'),
        config('staleAnalyzerSecond', 'select 2'),
      ]),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.ok(!(error instanceof AggregateError))
        assert.match(error.message, /queries\/staleAnalyzerFirst\.typed\.sql/u)
        assert.match(error.message, /analyzer returned unsupported schema version 6; expected 13/u)
        return true
      }
    )
    assert.equal(analyzerInvocations, 1)
  }
)

testWithDatabase('makes a failed native analyzer probe batch-fatal with both diagnostics visible', async (database) => {
  await database.query('drop function pg_temp.postgres_typed_sql_analyze(text)')
  let analyzerInvocations = 0
  const observedClient: PostgresQueryable = {
    async query<Row>(text: string, params?: readonly unknown[]) {
      if (text.includes('postgres_typed_sql_analyze')) {
        analyzerInvocations += 1
      }
      return database.query<Row>(text, params)
    },
  }

  await assert.rejects(
    buildTypedSqlPostgresIrFromCompiledConfigs(observedClient, [
      config('unavailableAnalyzerFirst', 'select 1'),
      config('unavailableAnalyzerSecond', 'select 2'),
    ]),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.ok(!(error instanceof AggregateError))
      assert.ok(error.cause instanceof AggregateError)
      assert.equal(error.cause.errors.length, 2)
      assert.match(error.message, /queries\/unavailableAnalyzerFirst\.typed\.sql/u)
      assert.match(error.message, /native analyzer health probe failed/u)
      assert.match(error.message, /Original invocation: .*postgres_typed_sql_analyze/u)
      assert.match(error.message, /Health probe: .*postgres_typed_sql_analyze/u)
      return true
    }
  )
  assert.equal(analyzerInvocations, 2)
})

testWithDatabase(
  'discards earlier recoverable failures when a later session boundary is batch-fatal',
  async (database) => {
    let parameterFreeBoundaries = 0
    let analyzerInvocations = 0
    const observedClient: PostgresQueryable = {
      async query<Row>(text: string, params?: readonly unknown[]) {
        if (text === 'select 1') {
          parameterFreeBoundaries += 1
          if (parameterFreeBoundaries === 3) {
            throw new Error('parameter-free boundary unavailable')
          }
        }
        if (text.includes('postgres_typed_sql_analyze')) {
          analyzerInvocations += 1
        }
        return database.query<Row>(text, params)
      },
    }

    await assert.rejects(
      buildTypedSqlPostgresIrFromCompiledConfigs(observedClient, [
        config('recoverableBeforeFatal', 'select * from public.analysis_missing_before_fatal'),
        config('fatalBoundary', 'select 2'),
        config('neverAttempted', 'select 3'),
      ]),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.ok(!(error instanceof AggregateError))
        assert.match(error.message, /queries\/fatalBoundary\.typed\.sql/u)
        assert.match(error.message, /parameter-free boundary unavailable/u)
        assert.doesNotMatch(error.message, /analysis_missing_before_fatal/u)
        return true
      }
    )

    assert.equal(parameterFreeBoundaries, 3)
    assert.equal(analyzerInvocations, 2)
  }
)

testWithDatabase('indents multiline analyzer failures while preserving child causes', async (database) => {
  const firstCause = new Error('first rejection\nDETAIL: first detail')
  const secondCause = new Error('second rejection\nHINT: second hint')
  const observedClient: PostgresQueryable = {
    async query<Row>(text: string, params?: readonly unknown[]) {
      if (text.includes('$postgres_typed_sql$select 1001$postgres_typed_sql$')) {
        throw firstCause
      }
      if (text.includes('$postgres_typed_sql$select 1002$postgres_typed_sql$')) {
        throw secondCause
      }
      return database.query<Row>(text, params)
    },
  }

  await assert.rejects(
    buildTypedSqlPostgresIrFromCompiledConfigs(observedClient, [
      config('firstMultiline', 'select 1001'),
      config('secondMultiline', 'select 1002'),
    ]),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError)
      assert.equal((error.errors[0] as Error).cause, firstCause)
      assert.equal((error.errors[1] as Error).cause, secondCause)
      assert.match(error.message, /\n {3}DETAIL: first detail\n2\. queries\/secondMultiline/u)
      assert.match(error.message, /\n {3}HINT: second hint$/u)
      return true
    }
  )
})

testWithDatabase(
  'preserves singular parameterized analysis error shape and cause after a successful probe',
  async (database) => {
    const cause = new Error('singular rejection')
    const observedClient: PostgresQueryable = {
      async query<Row>(text: string, params?: readonly unknown[]) {
        if (text.includes('$postgres_typed_sql$select $1::integer$postgres_typed_sql$')) {
          throw cause
        }
        return database.query<Row>(text, params)
      },
    }

    await assert.rejects(
      buildTypedSqlPostgresIrFromCompiledConfigs(observedClient, [
        config('singularParameterized', 'select $1::integer', ['value']),
      ]),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.ok(!(error instanceof AggregateError))
        assert.equal(error.cause, cause)
        assert.equal(
          error.message,
          'queries/singularParameterized.typed.sql: failed to analyze typed SQL singularParameterized: singular rejection Compiled parameter map: $1 = :value.'
        )
        return true
      }
    )
  }
)

testWithDatabase(
  'loads every referenced relation attribute consistently in large and focused batches',
  async (database) => {
    const stressColumnCount = 1_501
    const stressColumns = Array.from(
      { length: stressColumnCount },
      (_, index) => `column_${index + 1} integer not null`
    )
    await database.query(`create table public.catalog_column_stress (${stressColumns.join(', ')})`)

    const representative = config(
      'batchStableRepresentative',
      `select
         account.id,
         account.role,
         account.display_name,
         jsonb_build_object('role', account.role) as payload
       from public.accounts account
       where account.display_name is not null`
    )
    const stress = config(
      'catalogColumnStress',
      `select ${Array.from({ length: stressColumnCount }, (_, index) => `column_${index + 1}`).join(', ')}
       from public.catalog_column_stress`
    )

    const focused = await buildTypedSqlPostgresIrFromCompiledConfigs(database, [representative])
    const columnCatalogQueries: { readonly params?: readonly unknown[]; readonly text: string }[] = []
    const observedClient: PostgresQueryable = {
      async query<Row>(text: string, params?: readonly unknown[]) {
        if (text.includes('a.attnotnull')) {
          columnCatalogQueries.push({ params, text })
        }
        return database.query<Row>(text, params)
      },
    }
    const batched = await buildTypedSqlPostgresIrFromCompiledConfigs(observedClient, [representative, stress])
    const expectedColumns = await database.query<{ readonly count: number }>(
      `select count(*)::int as count
       from pg_attribute
       where attrelid = any(array['public.accounts'::regclass, 'public.catalog_column_stress'::regclass])
         and attnum > 0
         and not attisdropped`
    )

    assert.equal(columnCatalogQueries.length, 1)
    assert.match(columnCatalogQueries[0]?.text ?? '', /where c\.oid = any\(\$1::oid\[\]\)/u)
    assert.equal(columnCatalogQueries[0]?.params?.length, 1)
    assert.equal((columnCatalogQueries[0]?.params?.[0] as readonly unknown[] | undefined)?.length, 2)
    assert.equal(batched.catalogFacts.columns, expectedColumns.rows[0]?.count)
    assert.deepEqual(batched.queries[0], focused.queries[0])
    assert.equal(batched.queries[1]?.resultColumns.length, stressColumnCount)
    assert.ok(batched.queries[1]?.resultColumns.every((column) => column.nullability.kind === 'nonNull'))

    const [id, role, displayName, payload] = focused.queries[0]?.resultColumns ?? []
    assert.equal(id?.nullability.kind, 'nonNull')
    assert.equal(id?.expressionSource.kind, 'tableColumn')
    assert.deepEqual(role?.checkConstraintType, {
      kind: 'literalUnion',
      labels: ['member', 'admin'],
    })
    assert.equal(displayName?.nullability.kind, 'nonNull')
    assert.equal(payload?.jsonShape?.kind, 'object')
  }
)

testWithDatabase(
  'exposes only immediate expressionSource metadata for direct, derived, and multi-source expressions',
  async (database) => {
    const result = await buildTypedSqlPostgresIrFromCompiledConfigs(database, [
      config('direct', 'select account.id from public.accounts account'),
      config('derived', 'select value from (select account.id as value from public.accounts account) derived'),
      config(
        'unioned',
        `select value
         from (
           select account.id as value from public.accounts account
           union all
           select post.id from public.posts post
         ) combined`
      ),
      config(
        'joined',
        `select value
         from (select 1 as value) left_side
         join (select 1 as value) right_side using (value)`
      ),
      config('casted', 'select account.id::text as value from public.accounts account'),
      config(
        'coalesced',
        `select coalesce(account.display_name, post.title) as value
         from public.accounts account
         left join public.posts post on post.account_id = account.id`
      ),
      config(
        'multiSourceOperator',
        `select account.email || coalesce(post.title, account.display_name) as value
         from public.accounts account
         left join public.posts post on post.account_id = account.id`
      ),
    ])
    const queries = new Map(result.queries.map((query) => [query.name, query]))
    assert.deepEqual(analyzerSourceTypeAssertions, [true, true])
    const column = (name: string) => {
      const value = queries.get(name)?.resultColumns[0]
      assert.ok(value, `missing result column for ${name}`)
      assert.equal(Object.hasOwn(value, 'source'), false)
      return value
    }

    assert.deepEqual(column('direct').expressionSource, {
      attname: 'id',
      kind: 'tableColumn',
      relname: 'accounts',
      varattno: 1,
      varlevelsup: 0,
      varno: 1,
      varnullingrels: [],
    })
    for (const name of ['derived', 'unioned', 'joined']) {
      assert.deepEqual(column(name).expressionSource, {
        kind: 'derivedVar',
        relname: null,
        varattno: 1,
        varlevelsup: 0,
        varno: 1,
        varnullingrels: [],
      })
    }
    assert.deepEqual(column('casted').expressionSource, {
      kind: 'expression',
      tag: 'CoerceViaIO',
    })
    assert.deepEqual(column('coalesced').expressionSource, {
      kind: 'expression',
      tag: 'CoalesceExpr',
    })
    assert.deepEqual(column('multiSourceOperator').expressionSource, {
      kind: 'expression',
      tag: 'OpExpr',
    })
  }
)

testWithDatabase('preserves base alias, outer-join, whole-row, and system-attribute distinctions', async (database) => {
  const result = await buildTypedSqlPostgresIrFromCompiledConfigs(database, [
    config('directAlias', 'select account.id from public.accounts account'),
    config(
      'qualifiedOuterJoin',
      `select account.id as account_id, post.id as post_id
         from public.accounts account
         left join public.posts post
           on post.account_id = account.id`
    ),
    config('wholeRowAndSystemAttribute', 'select account as account_row, account.ctid from public.accounts account'),
  ])
  const queries = new Map(result.queries.map((query) => [query.name, query]))

  assert.equal(queries.get('directAlias')?.resultColumns[0]?.nullability.kind, 'nonNull')
  assert.equal(queries.get('qualifiedOuterJoin')?.resultColumns[0]?.nullability.kind, 'nonNull')
  assert.deepEqual(queries.get('qualifiedOuterJoin')?.resultColumns[1]?.nullability, {
    evidence: 'outer_join_column',
    kind: 'nullable',
  })
  assert.deepEqual(queries.get('wholeRowAndSystemAttribute')?.resultColumns[0]?.nullability, {
    basis: 'whole_row',
    kind: 'nonNull',
  })
  assert.deepEqual(queries.get('wholeRowAndSystemAttribute')?.resultColumns[1]?.nullability, {
    kind: 'unknown',
    reason: 'system_attribute:-1',
  })
})

testWithDatabase(
  'resolves immediate JOIN, GROUP, VALUES, CTE, and opaque RTE sources once for every consumer',
  async (database) => {
    await database.query("create table public.immediate_left (value text not null check (value in ('left')))")
    await database.query("create table public.immediate_right (value text not null check (value in ('right')))")

    const result = await buildTypedSqlPostgresIrFromCompiledConfigs(database, [
      config('innerUsing', 'select value from public.immediate_left inner join public.immediate_right using (value)'),
      config('leftUsing', 'select value from public.immediate_left left join public.immediate_right using (value)'),
      config('rightUsing', 'select value from public.immediate_left right join public.immediate_right using (value)'),
      config('fullUsing', 'select value from public.immediate_left full join public.immediate_right using (value)'),
      config('groupOutput', 'select source.value from public.immediate_left source group by source.value'),
      config('oneRowValues', 'select value from (values (1)) source(value)'),
      config('multiRowValues', 'select value from (values (1), (2)) source(value)'),
      config('mixedValues', 'select value from (values (1), (null::integer)) source(value)'),
      config('ordinaryCte', 'with source as (select value from public.immediate_left) select value from source'),
      config(
        'modifyingCte',
        `with inserted as (
           insert into public.accounts(email) values ('immediate-source@example.com')
           returning id
         )
         select id from inserted`
      ),
      config(
        'recursiveCte',
        `with recursive source(value) as (
           values (1)
           union all
           select value from source where false
         )
         select value from source`
      ),
      config('functionOutput', 'select value from generate_series(1, 2) source(value)'),
      config(
        'jsonJoinOutput',
        `select payload
         from (values (jsonb_build_object('joined', 'value'))) left_source(payload)
         inner join (values (jsonb_build_object('joined', 'value'))) right_source(payload)
           using (payload)`
      ),
      config(
        'jsonGroupOutput',
        `select source.payload
         from (values (jsonb_build_object('grouped', 'value'))) source(payload)
         group by source.payload`
      ),
      config(
        'jsonValuesOutput',
        `select payload
         from (
           values
             (jsonb_build_object('left', 'value')),
             (jsonb_build_object('right', 'value'))
         ) source(payload)`
      ),
    ])
    const queries = new Map(result.queries.map((query) => [query.name, query]))
    const column = (name: string) => {
      const value = queries.get(name)?.resultColumns[0]
      assert.ok(value, `missing result column for ${name}`)
      return value
    }

    const leftCheck = { kind: 'literalUnion', labels: ['left'] } as const
    const rightCheck = { kind: 'literalUnion', labels: ['right'] } as const
    for (const name of ['innerUsing', 'leftUsing'] as const) {
      assert.equal(column(name).nullability.kind, 'nonNull')
      assert.deepEqual(column(name).checkConstraintType, leftCheck)
    }
    assert.equal(column('rightUsing').nullability.kind, 'nonNull')
    assert.deepEqual(column('rightUsing').checkConstraintType, rightCheck)
    assert.deepEqual(column('fullUsing').nullability, {
      evidence: 'coalesce_all_arms_nullable',
      kind: 'nullable',
    })
    assert.deepEqual(column('fullUsing').checkConstraintType, {
      kind: 'literalUnion',
      labels: ['left', 'right'],
    })

    assert.equal(column('groupOutput').nullability.kind, 'nonNull')
    assert.deepEqual(column('groupOutput').checkConstraintType, leftCheck)
    assert.equal(column('oneRowValues').nullability.kind, 'nonNull')
    assert.equal(column('multiRowValues').nullability.kind, 'nonNull')
    assert.deepEqual(column('mixedValues').nullability, {
      evidence: 'rte_expression_union:null_constant',
      kind: 'nullable',
    })

    assert.equal(column('ordinaryCte').nullability.kind, 'nonNull')
    assert.deepEqual(column('ordinaryCte').checkConstraintType, leftCheck)
    assert.equal(column('modifyingCte').nullability.kind, 'nonNull')
    assert.deepEqual(column('recursiveCte').nullability, {
      basis: 'query_union',
      kind: 'nonNull',
    })
    assert.deepEqual(column('functionOutput').nullability, {
      kind: 'unknown',
      reason: 'opaque_rte:function',
    })

    const fieldNames = (name: string): readonly (readonly string[])[] => {
      const shape = column(name).jsonShape
      assert.ok(shape)
      const alternatives = shape.kind === 'union' ? shape.alternatives : [shape]
      return alternatives.map((alternative) => {
        assert.equal(alternative.kind, 'object')
        return alternative.kind === 'object' ? alternative.fields.map((field) => field.name) : []
      })
    }
    assert.deepEqual(fieldNames('jsonJoinOutput'), [['joined']])
    assert.deepEqual(fieldNames('jsonGroupOutput'), [['grouped']])
    assert.deepEqual(fieldNames('jsonValuesOutput'), [['left'], ['right']])
  }
)

testWithDatabase('composes canonical row bounds with scalar EXPR subquery output nullability', async (database) => {
  const result = await buildTypedSqlPostgresIrFromCompiledConfigs(database, [
    config('zeroValues', '(values (1)) limit 0'),
    config('oneValue', 'values (1)'),
    config('manyValues', 'values (1), (2), (3)'),
    config('projectedValues', 'select value from (values (1), (2)) source(value)'),
    config('guaranteedSelect', 'select 1 as value'),
    config('qualifiedSelect', 'select 1 as value where $1', ['include']),
    config('globalAggregate', 'select count(*) as value from public.accounts'),
    config('qualifiedGlobalAggregate', 'select count(*) as value from public.accounts having $1', ['include']),
    config('groupedValues', 'select value from (values (1), (2)) source(value) group by value'),
    config('unionAllValues', 'select 1 as value union all select 2'),
    config('unionValues', 'select 1 as value union select 2'),
    config('intersectValues', 'select 1 as value intersect select 1'),
    config('exceptValues', 'select 1 as value except select 2'),
    config('exceptEmpty', 'select 1 as value except (select 2 limit 0)'),
    config('limitedValues', '(values (1), (2)) limit 1'),
    config(
      'fetchWithTiesValues',
      `select value
         from (values (1), (2), (3), (4), (5)) source(value)
         order by value
         fetch first 2 rows with ties`
    ),
    config('offsetValues', '(values (1), (2)) offset 1'),
    config('dynamicLimitedValues', '(values (1), (2)) limit $1', ['limit']),
    config(
      'projectedSetOutput',
      `select value
         from (select 1 as value union all select null::integer) source`
    ),
    config('emptyScalar', 'select (select 1 limit 0) as value'),
    config('nonNullScalar', 'select (select 1) as value'),
    config('nullableScalar', 'select (select null::integer) as value'),
    config('unknownScalar', 'select (select $1::integer) as value', ['value']),
    config('unresolvedNonNullScalar', 'select (select 1 from public.accounts limit 1) as value'),
    config('unresolvedNullableScalar', 'select (select display_name from public.accounts limit 1) as value'),
    config('unresolvedUnknownScalar', 'select (select $1::text from public.accounts limit 1) as value', ['value']),
    config('possibleMultipleRowsScalar', 'select (values (1), (2)) as value'),
    config(
      'nestedSetScalar',
      `select (
           select value
           from (select 1 as value union all select null::integer) source
         ) as value`
    ),
  ])
  const queries = new Map(result.queries.map((query) => [query.name, query]))
  const query = (name: string): TypedSqlPostgresIr => {
    const value = queries.get(name)
    assert.ok(value, `missing normalized query ${name}`)
    return value
  }
  const nullability = (name: string) => query(name).resultColumns[0]?.nullability

  assert.deepEqual(query('zeroValues').rowBounds, {
    max: 0,
    min: 0,
    proof: 'values_1_rows+constant_limit_0',
  })
  assert.deepEqual(query('oneValue').rowBounds, { max: 1, min: 1, proof: 'values_1_rows' })
  assert.deepEqual(query('manyValues').rowBounds, { max: 3, min: 3, proof: 'values_3_rows' })
  assert.deepEqual(query('projectedValues').rowBounds, {
    max: 2,
    min: 2,
    proof: 'subquery_projection:values_2_rows',
  })
  assert.deepEqual(query('guaranteedSelect').rowBounds, {
    max: 1,
    min: 1,
    proof: 'select_without_from',
  })
  assert.deepEqual(query('qualifiedSelect').rowBounds, {
    max: 1,
    min: 0,
    proof: 'select_without_from_with_qual',
  })
  assert.deepEqual(query('globalAggregate').rowBounds, { max: 1, min: 1, proof: 'global_aggregate' })
  assert.deepEqual(query('qualifiedGlobalAggregate').rowBounds, {
    max: 1,
    min: 0,
    proof: 'global_aggregate_with_having',
  })
  assert.deepEqual(query('groupedValues').rowBounds, {
    max: 2,
    min: 1,
    proof: 'subquery_grouping:values_2_rows',
  })
  assert.deepEqual(query('unionAllValues').rowBounds, {
    max: 2,
    min: 2,
    proof: 'union_all(select_without_from,select_without_from)',
  })
  assert.deepEqual(query('unionValues').rowBounds, {
    max: 2,
    min: 1,
    proof: 'union(select_without_from,select_without_from)',
  })
  assert.deepEqual(query('intersectValues').rowBounds, {
    max: 1,
    min: 0,
    proof: 'intersect(select_without_from,select_without_from)',
  })
  assert.deepEqual(query('exceptValues').rowBounds, {
    max: 1,
    min: 0,
    proof: 'except(select_without_from,select_without_from)',
  })
  assert.deepEqual(query('exceptEmpty').rowBounds, {
    max: 1,
    min: 1,
    proof: 'except(select_without_from,select_without_from+constant_limit_0)',
  })
  assert.deepEqual(query('limitedValues').rowBounds, {
    max: 1,
    min: 1,
    proof: 'values_2_rows+constant_limit_1',
  })
  assert.deepEqual(query('fetchWithTiesValues').rowBounds, {
    max: 5,
    min: 2,
    proof: 'subquery_projection:values_5_rows+constant_fetch_with_ties_2',
  })
  assert.deepEqual(query('offsetValues').rowBounds, {
    max: 1,
    min: 1,
    proof: 'values_2_rows+constant_offset_1',
  })
  assert.deepEqual(query('dynamicLimitedValues').rowBounds, {
    max: 2,
    min: 0,
    proof: 'values_2_rows+dynamic_limit_can_drop_rows',
  })
  assert.deepEqual(query('projectedSetOutput').rowBounds, {
    max: 2,
    min: 2,
    proof: 'subquery_projection:union_all(select_without_from,select_without_from)',
  })
  assert.equal(nullability('projectedSetOutput')?.kind, 'nullable')

  assert.deepEqual(nullability('emptyScalar'), {
    evidence: 'scalar_sublink_empty_query',
    kind: 'nullable',
  })
  assert.equal(nullability('nonNullScalar')?.kind, 'nonNull')
  assert.equal(nullability('nullableScalar')?.kind, 'nullable')
  assert.equal(nullability('unknownScalar')?.kind, 'unknown')
  assert.deepEqual(nullability('unresolvedNonNullScalar'), {
    kind: 'unknown',
    reason: 'scalar_sublink_row_presence_unresolved',
  })
  assert.equal(nullability('unresolvedNullableScalar')?.kind, 'nullable')
  assert.deepEqual(nullability('unresolvedUnknownScalar'), {
    kind: 'unknown',
    reason: 'scalar_sublink_row_presence_unresolved',
  })
  assert.equal(nullability('possibleMultipleRowsScalar')?.kind, 'nonNull')
  assert.equal(nullability('nestedSetScalar')?.kind, 'nullable')
})

testWithDatabase('throws on malformed scalar EXPR subquery ownership', async (database) => {
  const cases: readonly {
    readonly corrupt: (analysis: MutableEnvelopeObject) => void
    readonly error: RegExp
    readonly name: string
  }[] = [
    {
      corrupt(analysis) {
        const query = firstEnvelopeQuery(analysis)
        const target = envelopeObject(envelopeArray(query.targetList)[0])
        const subquery = envelopeObject(envelopeObject(target.expr).subquery)
        subquery.targetList = []
      },
      error: /EXPR SubLink query has 0 result outputs; expected exactly 1/u,
      name: 'missingScalarOutput',
    },
    {
      corrupt(analysis) {
        const query = firstEnvelopeQuery(analysis)
        query.hasSubLinks = false
        const target = envelopeObject(envelopeArray(query.targetList)[0])
        const subquery = envelopeObject(envelopeObject(target.expr).subquery)
        delete subquery.dmlDirectAssignments
        query.whereQual = { args: 1 }
      },
      error: /analyzer returned a query without required DML direct-assignment facts/u,
      name: 'malformedSubqueryBeforeInvalidWhere',
    },
  ]

  for (const fixture of cases) {
    await assert.rejects(
      buildTypedSqlPostgresIrFromCompiledConfigs(corruptAnalyzerEnvelope(database, fixture.corrupt), [
        config(fixture.name, 'select (select 1) as value'),
      ]),
      fixture.error
    )
  }
})

testWithDatabase('rejects cyclic scalar EXPR subquery ownership on revalidation', async (database) => {
  const originalParse = JSON.parse
  const sentinel = 'cyclic analyzer envelope'
  let analysis: MutableEnvelopeObject | undefined
  const client: PostgresQueryable = {
    async query<Row>(text: string, params?: readonly unknown[]) {
      const result = await database.query<Row>(text, params)
      if (!text.includes('postgres_typed_sql_analyze')) return result
      const rows = structuredClone(result.rows) as unknown[]
      const firstRow = envelopeObject(rows[0])
      assert.ok(typeof firstRow.analysis === 'string')
      analysis ??= envelopeObject(originalParse(firstRow.analysis))
      firstRow.analysis = sentinel
      return { rows: rows as Row[] }
    },
  }
  const analyze = () =>
    buildTypedSqlPostgresIrFromCompiledConfigs(client, [config('cyclicScalarQuery', 'select (select 1) as value')])
  JSON.parse = (text, reviver) => (text === sentinel ? analysis : originalParse(text, reviver))
  try {
    await analyze()
    assert.ok(analysis)
    const query = firstEnvelopeQuery(analysis)
    const target = envelopeObject(envelopeArray(query.targetList)[0])
    const expr = envelopeObject(target.expr)
    const child = envelopeObject(expr.subquery)
    delete query.hasSubLinks
    expr.subquery = query
    await assert.rejects(analyze(), /cyclic nested-query ownership/u)
    expr.subquery = child
    child.whereQual = { tag: 'SubLink', subquery: query }
    await assert.rejects(analyze(), /cyclic nested-query ownership/u)
  } finally {
    JSON.parse = originalParse
  }
})

testWithDatabase(
  'derives cast and domain nullability once without unsafe CHECK or JSON unwrapping',
  async (database) => {
    await database.query('create domain public.nullable_integer_domain as integer')
    await database.query('create domain public.required_integer_domain as integer not null')
    await database.query('create domain public.checked_required_integer_domain as integer check (value is not null)')
    await database.query("create domain public.unknown_integer_domain as integer check (concat(value::text, '') <> '')")
    await database.query('create domain public.nested_required_integer_domain as public.required_integer_domain')
    await database.query("create type public.source_cast_enum as enum ('member')")
    await database.query("create type public.target_cast_enum as enum ('member')")
    await database.query(`create function public.source_to_target_cast(value public.source_cast_enum)
      returns public.target_cast_enum
      language sql immutable strict
      as $$ select value::text::public.target_cast_enum $$`)
    await database.query(`create cast (public.source_cast_enum as public.target_cast_enum)
      with function public.source_to_target_cast(public.source_cast_enum)`)
    await database.query(`create table public.coercion_probe (
      nullable_integer integer,
      required_integer integer not null,
      nullable_integers integer[],
      required_integers integer[] not null,
      nullable_user_value public.source_cast_enum,
      required_user_value public.source_cast_enum not null
    )`)
    await database.query('create table public.coercion_parent_row (parent_value integer)')
    await database.query(
      'create table public.coercion_child_row (child_value text) inherits (public.coercion_parent_row)'
    )

    const result = await buildTypedSqlPostgresIrFromCompiledConfigs(database, [
      config(
        'canonicalCoercions',
        `select
           required_integer::oid as required_relabel,
           nullable_integer::oid as nullable_relabel,
           required_integer::bigint as required_exact_function_cast,
           nullable_integer::bigint as nullable_exact_function_cast,
           required_integer::numeric as required_opaque_function_cast,
           nullable_integer::numeric as nullable_opaque_function_cast,
           required_integer::text as required_builtin_io,
           nullable_integer::text as nullable_builtin_io,
           nullable_integer::public.nullable_integer_domain as nullable_domain,
           nullable_integer::public.required_integer_domain as not_null_domain,
           nullable_integer::public.checked_required_integer_domain as rejecting_check_domain,
           nullable_integer::public.unknown_integer_domain as unknown_domain,
           required_integer::public.unknown_integer_domain as unknown_domain_with_required_source,
           nullable_integer::public.nested_required_integer_domain as nested_not_null_domain,
           required_integers::bigint[] as required_array_cast,
           nullable_integers::bigint[] as nullable_array_cast,
           required_user_value::public.target_cast_enum as required_user_cast,
           nullable_user_value::public.target_cast_enum as nullable_user_cast
         from public.coercion_probe`
      ),
      config(
        'joinCoercion',
        `select value
         from (
           select required_integer::bigint as value
           from public.coercion_probe
         ) left_source
         inner join (
           select required_integer::bigint as value
           from public.coercion_probe
         ) right_source using (value)`
      ),
      config(
        'groupCoercion',
        `select nullable_integer::numeric as value
         from public.coercion_probe
         group by nullable_integer::numeric`
      ),
      config('valuesCoercion', 'select value from (values (1::integer::bigint)) source(value)'),
      config(
        'rowtypeCoercion',
        `select coercion_child_row::public.coercion_parent_row
         from public.coercion_child_row`
      ),
      config('safeCheckRefinement', 'select account.role::varchar from public.accounts account'),
      config('unsafeCheckRefinement', 'select account.role::name from public.accounts account'),
      config(
        'unsafeJsonCheckRefinement',
        `select jsonb_build_object('role', account.role::name)
         from public.accounts account`
      ),
      config('unsafeJsonLiteralRefinement', "select to_jsonb(('member'::text)::bytea)"),
      config(
        'unsafeEmptyArrayRefinement',
        `select coalesce(
           jsonb_agg(jsonb_build_object('id', account.id)),
           ('[]'::text)::jsonb
         )
         from public.accounts account`
      ),
    ])
    const queries = new Map(result.queries.map((query) => [query.name, query]))
    const column = (name: string, index = 0) => {
      const value = queries.get(name)?.resultColumns[index]
      assert.ok(value, `missing result column ${index} for ${name}`)
      return value
    }

    assert.deepEqual(
      queries.get('canonicalCoercions')?.resultColumns.map(({ nullability }) => nullability),
      [
        { basis: 'not_null_column:coercion_probe.required_integer', kind: 'nonNull' },
        { evidence: 'nullable_column:coercion_probe.nullable_integer', kind: 'nullable' },
        { basis: 'not_null_column:coercion_probe.required_integer', kind: 'nonNull' },
        { evidence: 'nullable_column:coercion_probe.nullable_integer', kind: 'nullable' },
        { basis: 'not_null_column:coercion_probe.required_integer', kind: 'nonNull' },
        { evidence: 'nullable_column:coercion_probe.nullable_integer', kind: 'nullable' },
        { basis: 'not_null_column:coercion_probe.required_integer', kind: 'nonNull' },
        { evidence: 'nullable_column:coercion_probe.nullable_integer', kind: 'nullable' },
        { evidence: 'nullable_column:coercion_probe.nullable_integer', kind: 'nullable' },
        { basis: 'domain_rejects_null', kind: 'nonNull' },
        { basis: 'domain_rejects_null', kind: 'nonNull' },
        { kind: 'unknown', reason: 'domain_null_admission' },
        { basis: 'not_null_column:coercion_probe.required_integer', kind: 'nonNull' },
        { basis: 'domain_rejects_null', kind: 'nonNull' },
        { basis: 'not_null_column:coercion_probe.required_integers', kind: 'nonNull' },
        { evidence: 'nullable_column:coercion_probe.nullable_integers', kind: 'nullable' },
        { kind: 'unknown', reason: 'opaque_non_null_coercion:FuncExpr' },
        { evidence: 'nullable_column:coercion_probe.nullable_user_value', kind: 'nullable' },
      ]
    )

    assert.equal(column('joinCoercion').nullability.kind, 'nonNull')
    assert.equal(column('groupCoercion').nullability.kind, 'nullable')
    assert.equal(column('valuesCoercion').nullability.kind, 'nonNull')
    assert.deepEqual(column('rowtypeCoercion').nullability, {
      basis: 'whole_row',
      kind: 'nonNull',
    })

    assert.deepEqual(column('safeCheckRefinement').checkConstraintType, {
      kind: 'literalUnion',
      labels: ['member', 'admin'],
    })
    assert.equal(column('unsafeCheckRefinement').checkConstraintType, undefined)
    const unsafeJsonCheck = column('unsafeJsonCheckRefinement').jsonShape
    assert.equal(unsafeJsonCheck?.kind, 'object')
    if (unsafeJsonCheck?.kind === 'object') {
      assert.equal(unsafeJsonCheck.fields[0]?.shape.kind, 'scalar')
      assert.equal(
        unsafeJsonCheck.fields[0]?.shape.kind === 'scalar'
          ? unsafeJsonCheck.fields[0].shape.checkConstraintType
          : undefined,
        undefined
      )
    }
    assert.notEqual(column('unsafeJsonLiteralRefinement').jsonShape?.kind, 'stringLiteral')
    assert.equal(column('unsafeEmptyArrayRefinement').jsonShape?.kind, 'opaque')
  }
)

testWithDatabase('throws when a positive base Var is missing its required catalog column fact', async (database) => {
  const missingPostIdClient: PostgresQueryable = {
    async query<Row>(text: string, params?: readonly unknown[]) {
      const result = await database.query<Row>(text, params)
      if (!text.includes('a.attnotnull') || !text.includes('from pg_class c')) {
        return result
      }
      return {
        rows: result.rows.filter((row) => {
          const column = row as { readonly attname?: string; readonly relname?: string }
          return column.relname !== 'posts' || column.attname !== 'id'
        }),
      }
    },
  }

  await assert.rejects(
    buildTypedSqlPostgresIrFromCompiledConfigs(missingPostIdClient, [
      config(
        'missingOuterJoinedColumnFact',
        `select post.id
           from public.accounts account
           left join public.posts post
             on post.account_id = account.id`
      ),
    ]),
    /queries\/missingOuterJoinedColumnFact\.typed\.sql: failed to build typed SQL IR missingOuterJoinedColumnFact: internal analyzer catalog inconsistency: missing positive base-column fact for relation OID \d+, attribute number 1 in SELECT query/u
  )
})

testWithDatabase(
  'throws on malformed owner identity, output indices, aligned expressions, and schema versions',
  async (database) => {
    const cases: readonly {
      readonly corrupt: (analysis: MutableEnvelopeObject) => void
      readonly error: RegExp
      readonly name: string
      readonly sql: string
    }[] = [
      {
        corrupt(analysis) {
          analysis.schemaVersion = 6
        },
        error: /analyzer returned unsupported schema version 6; expected 13/u,
        name: 'staleSchema',
        sql: 'select account.id from public.accounts account',
      },
      ...[
        {
          name: 'missingReasons',
          mutate: (analysis: MutableEnvelopeObject) => {
            delete analysis.paramTypeNullAdmissionReasons
          },
        },
        {
          name: 'misalignedReasons',
          mutate: (analysis: MutableEnvelopeObject) => {
            analysis.paramUsageNullAdmissionReasons = []
          },
        },
        {
          name: 'invalidReasonCode',
          mutate: (analysis: MutableEnvelopeObject) => {
            analysis.paramTypeNullAdmissions = ['unknown']
            analysis.paramTypeNullAdmissionReasons = [[{ code: 'future', message: 'Unknown' }]]
          },
        },
        {
          name: 'invalidReasonOffset',
          mutate: (analysis: MutableEnvelopeObject) => {
            analysis.paramTypeNullAdmissions = ['unknown']
            analysis.paramTypeNullAdmissionReasons = [
              [{ code: 'unresolved', message: 'Unknown', compiledByteOffset: -1 }],
            ]
          },
        },
        {
          name: 'acceptedWithReason',
          mutate: (analysis: MutableEnvelopeObject) => {
            analysis.paramTypeNullAdmissions = ['accepts']
            analysis.paramTypeNullAdmissionReasons = [[{ code: 'unresolved', message: 'Unknown' }]]
          },
        },
        {
          name: 'unknownWithRejection',
          mutate: (analysis: MutableEnvelopeObject) => {
            analysis.paramTypeNullAdmissions = ['unknown']
            analysis.paramTypeNullAdmissionReasons = [[{ code: 'target_not_null', message: 'Rejected' }]]
          },
        },
        {
          name: 'rejectionWithoutProof',
          mutate: (analysis: MutableEnvelopeObject) => {
            analysis.paramTypeNullAdmissions = ['rejects']
            analysis.paramTypeNullAdmissionReasons = [[{ code: 'unresolved', message: 'Unknown' }]]
          },
        },
      ].map(({ name, mutate }) => ({
        corrupt: mutate,
        error: /analyzer returned inconsistent parameter NULL-admission evidence/u,
        name,
        sql: 'select $1::text',
      })),
      {
        corrupt(analysis) {
          firstEnvelopeQuery(analysis).dmlParameterNullAdmissions = [
            { admission: 'rejects', basis: 'direct_target_null_admission', paramId: 1, reasons: [] },
          ]
        },
        error: /analyzer returned an inconsistent DML parameter NULL-admission fact/u,
        name: 'dmlRejectionWithoutReason',
        sql: 'select $1::text',
      },
      {
        corrupt(analysis) {
          delete firstEnvelopeQuery(analysis).dmlDirectAssignments
        },
        error: /analyzer returned a query without required DML direct-assignment facts/u,
        name: 'missingDmlDirectAssignments',
        sql: 'select account.id from public.accounts account',
      },
      {
        corrupt(analysis) {
          delete firstEnvelopeQuery(analysis).dmlParameterNullAdmissions
        },
        error: /analyzer returned a query without required DML parameter NULL-admission facts/u,
        name: 'missingDmlParameterNullAdmissions',
        sql: 'select account.id from public.accounts account',
      },
      {
        corrupt(analysis) {
          const query = firstEnvelopeQuery(analysis)
          query.dmlDirectAssignments = [{ paramId: 0, targetAttnum: 0, targetRelid: 0, targetTypeOid: 0 }]
        },
        error: /analyzer returned an inconsistent DML direct-assignment fact/u,
        name: 'invalidDmlDirectAssignment',
        sql: 'select account.id from public.accounts account',
      },
      {
        corrupt(analysis) {
          const query = firstEnvelopeQuery(analysis)
          query.dmlDirectAssignments = [
            { directAssignment: true, paramId: 1, targetAttnum: 1, targetRelid: 1, targetTypeOid: 25 },
          ]
        },
        error: /analyzer returned an inconsistent DML direct-assignment fact/u,
        name: 'legacyDmlDirectAssignment',
        sql: 'select $1::text',
      },
      {
        corrupt(analysis) {
          const query = firstEnvelopeQuery(analysis)
          query.dmlParameterNullAdmissions = [{ admission: 'accepts', basis: 'unsupported_basis', paramId: 0 }]
        },
        error: /analyzer returned an inconsistent DML parameter NULL-admission fact/u,
        name: 'invalidDmlParameterNullAdmission',
        sql: 'select account.id from public.accounts account',
      },
      ...(
        [
          ['rejects', 'action_unreachable_when_null'],
          ['unknown', 'action_unreachable_when_null'],
          ['rejects', 'row_values_preserved_when_null'],
          ['unknown', 'row_values_preserved_when_null'],
          ['unknown', 'direct_target_null_admission'],
          ['accepts', 'unresolved'],
          ['rejects', 'unresolved'],
        ] as const
      ).map(([admission, basis]) => ({
        corrupt(analysis: MutableEnvelopeObject) {
          firstEnvelopeQuery(analysis).dmlParameterNullAdmissions = [{ admission, basis, paramId: 1 }]
        },
        error: /analyzer returned an inconsistent DML parameter NULL-admission fact/u,
        name: `invalidDmlParameterNullAdmission_${admission}_${basis}`,
        sql: 'select $1::text',
      })),
      {
        corrupt(analysis) {
          const query = firstEnvelopeQuery(analysis)
          query.dmlParameterNullAdmissions = [
            { admission: 'accepts', basis: 'direct_target_null_admission', paramId: 1, targetNullable: true },
          ]
        },
        error: /analyzer returned an inconsistent DML parameter NULL-admission fact/u,
        name: 'legacyDmlParameterNullAdmission',
        sql: 'select $1::text',
      },
      {
        corrupt(analysis) {
          const query = firstEnvelopeQuery(analysis)
          const target = envelopeObject(envelopeArray(query.targetList)[0])
          delete envelopeObject(target.expr).nonNullInputProducesNonNull
        },
        error: /RelabelType is missing canonical coercion nullability facts/u,
        name: 'missingCoercionFact',
        sql: 'select account.role::varchar from public.accounts account',
      },
      {
        corrupt(analysis) {
          const query = firstEnvelopeQuery(analysis)
          const target = envelopeObject(envelopeArray(query.targetList)[0])
          delete envelopeObject(target.expr).domainNullAdmission
        },
        error: /CoerceToDomain is missing canonical domain NULL admission/u,
        name: 'missingDomainAdmission',
        sql: 'select account.role::public.required_envelope_domain from public.accounts account',
      },
      {
        corrupt(analysis) {
          const query = firstEnvelopeQuery(analysis)
          const target = envelopeObject(envelopeArray(query.targetList)[0])
          delete envelopeObject(target.expr).inputFunctionOid
        },
        error: /CoerceViaIO is missing authoritative type I\/O function identity/u,
        name: 'missingTypeInputIdentity',
        sql: 'select account.id::text from public.accounts account',
      },
      {
        corrupt(analysis) {
          const query = firstEnvelopeQuery(analysis)
          const relation = envelopeObject(envelopeArray(query.rtable)[0])
          relation.relid = null
        },
        error: /RELATION RTE 1 is missing its authoritative relation OID/u,
        name: 'missingRelationIdentity',
        sql: 'select account.id from public.accounts account',
      },
      {
        corrupt(analysis) {
          const query = firstEnvelopeQuery(analysis)
          const target = envelopeObject(envelopeArray(query.targetList)[0])
          envelopeObject(target.expr).varattno = 2
        },
        error: /SUBQUERY RTE 1 has no positive output attribute 2; expected 1\.\.1/u,
        name: 'invalidOutputIndex',
        sql: 'select value from (values (1)) source(value)',
      },
      {
        corrupt(analysis) {
          const query = firstEnvelopeQuery(analysis)
          const join = envelopeArray(query.rtable)
            .map(envelopeObject)
            .find((rte) => rte.kind === 'JOIN')
          assert.ok(join)
          delete join.joinAliasVars
        },
        error: /JOIN RTE 3 has misaligned alias output expressions/u,
        name: 'missingJoinAliasExpression',
        sql: 'select value from (values (1)) left_source(value) full join (values (1)) right_source(value) using (value)',
      },
      {
        corrupt(analysis) {
          const query = firstEnvelopeQuery(analysis)
          const group = envelopeArray(query.rtable)
            .map(envelopeObject)
            .find((rte) => rte.kind === 'GROUP')
          assert.ok(group)
          delete group.groupExprs
        },
        error: /GROUP RTE 2 has misaligned output expressions/u,
        name: 'missingGroupExpression',
        sql: 'select source.value from (values (1)) source(value) group by source.value',
      },
      {
        corrupt(analysis) {
          const query = firstEnvelopeQuery(analysis)
          const outerRte = envelopeObject(envelopeArray(query.rtable)[0])
          const nestedQuery = envelopeObject(outerRte.subquery)
          const valuesRte = envelopeObject(envelopeArray(nestedQuery.rtable)[0])
          valuesRte.valuesLists = [[envelopeObject(envelopeArray(envelopeArray(valuesRte.valuesLists)[0])[0])], []]
        },
        error: /VALUES RTE 1 has misaligned row expressions/u,
        name: 'misalignedValuesRows',
        sql: 'select value from (values (1), (2)) source(value)',
      },
    ]

    await database.query('create domain public.required_envelope_domain as text not null')
    for (const fixture of cases) {
      await assert.rejects(
        buildTypedSqlPostgresIrFromCompiledConfigs(corruptAnalyzerEnvelope(database, fixture.corrupt), [
          config(fixture.name, fixture.sql, fixture.sql.includes('$1') ? ['value'] : []),
        ]),
        fixture.error
      )
    }
  }
)

testWithDatabase('infers structured JSON from scalar subqueries and derived whole rows', async (database) => {
  const result = await buildTypedSqlPostgresIrFromCompiledConfigs(database, [
    config(
      'jsonArrayFrom',
      `select coalesce(
          (
            select jsonb_agg(nested_row)
            from (
              select account.id as account_id, account.display_name
              from public.accounts account
            ) nested_row
          ),
          '[]'::jsonb
        ) as accounts`
    ),
    config(
      'jsonObjectFrom',
      `select (
          select to_jsonb(nested_row)
          from (
            select account.id as account_id, account.display_name
            from public.accounts account
            limit 1
          ) nested_row
        ) as account`
    ),
    config(
      'directJsonObject',
      `select to_jsonb(nested_row) as account
        from (
          select account.id as account_id, account.display_name
          from public.accounts account
        ) nested_row`
    ),
  ])

  const arrayShape = result.queries.find((query) => query.name === 'jsonArrayFrom')?.resultColumns[0]?.jsonShape
  assert.equal(arrayShape?.kind, 'array')
  if (arrayShape?.kind === 'array') {
    assert.equal(arrayShape.nullability.kind, 'nonNull')
    assert.equal(arrayShape.element.kind, 'object')
    if (arrayShape.element.kind === 'object') {
      assert.deepEqual(
        arrayShape.element.fields.map((field) => field.name),
        ['account_id', 'display_name']
      )
    }
  }

  const objectShape = result.queries.find((query) => query.name === 'jsonObjectFrom')?.resultColumns[0]?.jsonShape
  assert.equal(objectShape?.kind, 'object')
  if (objectShape?.kind === 'object') {
    assert.deepEqual(
      objectShape.fields.map((field) => field.name),
      ['account_id', 'display_name']
    )
  }
  const directObjectShape = result.queries.find((query) => query.name === 'directJsonObject')?.resultColumns[0]
    ?.jsonShape
  assert.equal(directObjectShape?.kind, 'object')
  assert.equal(directObjectShape?.nullability.kind, 'nonNull')
})

testWithDatabase(
  'models exposed whole-row names, set operations, and each JSON sublink result kind',
  async (database) => {
    const result = await buildTypedSqlPostgresIrFromCompiledConfigs(database, [
      config('aliasedDerivedRow', 'select to_jsonb(r) as payload from (select 1 as account_id) r(user_id)'),
      config('aliasedCteRow', 'with r(user_id) as (select 1 as account_id) select to_jsonb(r) as payload from r'),
      config(
        'setOperationWholeRow',
        `select to_jsonb(u) as payload
        from (
          select jsonb_build_object('left_key', 1) as details
          union all
          select jsonb_build_object('right_key', 2) as details
        ) u`
      ),
      config(
        'arraySublink',
        `select to_jsonb(array(
          select jsonb_build_object('item_id', account.id)
          from public.accounts account
        )) as payload`
      ),
      config('existsSublink', 'select to_jsonb(exists(select 1)) as payload'),
      config('anySublink', 'select to_jsonb(1 = any(select account.id from public.accounts account)) as payload'),
      config('allSublink', 'select to_jsonb(1 = all(select account.id from public.accounts account)) as payload'),
      config('rowCompareSublink', 'select to_jsonb((1, 2) = (select 1, 2)) as payload'),
    ])
    const shape = (name: string) => result.queries.find((query) => query.name === name)?.resultColumns[0]?.jsonShape

    for (const name of ['aliasedDerivedRow', 'aliasedCteRow']) {
      const rowShape = shape(name)
      assert.equal(rowShape?.kind, 'object')
      if (rowShape?.kind === 'object') {
        assert.deepEqual(
          rowShape.fields.map((field) => field.name),
          ['user_id']
        )
      }
    }

    const setShape = shape('setOperationWholeRow')
    assert.equal(setShape?.kind, 'object')
    if (setShape?.kind === 'object') {
      const details = setShape.fields.find((field) => field.name === 'details')?.shape
      assert.equal(details?.kind, 'union')
      if (details?.kind === 'union') {
        assert.deepEqual(
          details.alternatives.map((alternative) =>
            alternative.kind === 'object' ? alternative.fields.map((field) => field.name) : alternative.kind
          ),
          [['left_key'], ['right_key']]
        )
      }
    }

    const arrayShape = shape('arraySublink')
    assert.equal(arrayShape?.kind, 'array')
    assert.equal(arrayShape?.nullability.kind, 'nonNull')
    if (arrayShape?.kind === 'array') {
      assert.equal(arrayShape.element.kind, 'object')
      if (arrayShape.element.kind === 'object') {
        assert.deepEqual(
          arrayShape.element.fields.map((field) => field.name),
          ['item_id']
        )
      }
    }

    for (const name of ['existsSublink', 'anySublink', 'allSublink', 'rowCompareSublink']) {
      const predicateShape = shape(name)
      assert.equal(predicateShape?.kind, 'scalar')
      if (predicateShape?.kind === 'scalar') {
        assert.equal(predicateShape.pgTypeName, 'bool')
      }
    }
  }
)

testWithDatabase(
  'rejects unmodeled PostgreSQL utilities while write-routing an opaque no-result CALL',
  async (database) => {
    await database.query(`create procedure public.ir_no_result(value integer)
      language plpgsql
      as $$ begin null; end $$`)
    await database.query(`create procedure public.ir_out_result(
      input_value integer,
      out output_value integer
    )
      language plpgsql
      as $$ begin output_value := input_value * 2; end $$`)

    const result = await buildTypedSqlPostgresIrFromCompiledConfigs(database, [
      config('noResultCall', 'call public.ir_no_result($1::integer)', ['value']),
    ])
    const call = result.queries[0]
    assert.equal(call?.command, 'UTILITY')
    assert.deepEqual(call?.accessEvidence, {
      kind: 'notProvenReadOnly',
      reasons: [{ kind: 'procedureCall' }],
    })
    assert.deepEqual(call?.resultColumns, [])
    assert.deepEqual(call?.rowBounds, { max: 0, min: 0, proof: 'no_result_columns' })
    await database.query('call public.ir_no_result($1)', [1])

    for (const [name, sql, error] of [
      ['show', 'show timezone', /PostgreSQL SHOW utility statements are not supported/u],
      ['explain', 'explain select 1', /PostgreSQL EXPLAIN utility statements are not supported/u],
      ['ddl', 'create table public.unsupported_utility (id integer)', /PostgreSQL OTHER utility statements/u],
      ['outCall', 'call public.ir_out_result(2, null)', /CALL statements with result rows are not supported/u],
      ['fetch', 'fetch all from missing_cursor', /PostgreSQL FETCH utility statements are not supported/u],
      ['execute', 'execute missing_statement', /PostgreSQL EXECUTE utility statements are not supported/u],
    ] as const) {
      await assert.rejects(buildTypedSqlPostgresIrFromCompiledConfigs(database, [config(name, sql)]), error)
    }
  }
)

testWithDatabase(
  'normalizes PostgreSQL statement, nullability, DML, and cardinality facts conservatively',
  async (database) => {
    await database.query("create table public.rule_source (value text check (value in ('source_a', 'source_b')))")
    await database.query("create table public.rule_sink (value text not null check (value in ('sink_a', 'sink_b')))")
    await database.query('create domain public.account_score as integer check (value >= 0)')
    await database.query('create domain public.account_score_list as integer[]')
    await database.query('create domain public.required_source_text as text not null')
    await database.query('create table public.source_domain_probe (value text)')
    await database.query("create table public.outer_join_probe (value text check (value in ('allowed')))")
    await database.query('create table public.null_admission_sample (value integer)')
    await database.query(`create table public.null_admission_place (
      id integer primary key,
      required_location point not null
    )`)
    await database.query(`create procedure public.accept_null(value integer)
      language plpgsql
      as $$ begin null; end $$`)
    await database.query(`
      create table public.type_fact_probe (
        score public.account_score,
        score_list public.account_score_list,
        scores public.account_score[],
        status public.account_status
      )
    `)
    await database.query(`
      create rule rule_source_write as
      on insert to public.rule_source do also
      insert into public.rule_sink(value) values (new.value)
    `)

    const result = await buildTypedSqlPostgresIrFromCompiledConfigs(database, [
      config(
        'directRefinement',
        'select account.display_name from public.accounts account where account.display_name is not null'
      ),
      config(
        'andRefinement',
        'select account.display_name from public.accounts account where account.display_name is not null and $1::boolean',
        ['include']
      ),
      config(
        'orRefinement',
        'select account.display_name from public.accounts account where account.display_name is not null or $1::boolean',
        ['include']
      ),
      config(
        'orIntersectionRefinement',
        `select account.display_name
         from public.accounts account
         where (account.display_name is not null and $1::boolean)
            or (account.display_name is not null and not $1::boolean)`,
        ['include']
      ),
      config(
        'notRefinement',
        'select account.display_name from public.accounts account where not (account.display_name is not null)'
      ),
      config('scalarSublink', 'select (select account.display_name from public.accounts account limit 1) as value'),
      config('existsSublink', 'select exists(select 1 from public.accounts) as value'),
      config('arraySublink', 'select array(select account.display_name from public.accounts account) as value'),
      config('unionNullability', 'select value from (select 1 as value union all select null::integer) source'),
      config('intersectNullability', 'select value from (select null::integer as value intersect all select 1) source'),
      config('exceptNullability', 'select value from (select 1 as value except all select null::integer) source'),
      config(
        'nestedSetNullability',
        `with source as (
           (select 1 as value union all select null::integer)
           intersect all
           select null::integer
         )
         select value from source`
      ),
      config(
        'divergentJsonUnion',
        `select value
         from (
           select jsonb_build_object('a', 1) as value
           union all
           select jsonb_build_object('b', 'two')
         ) source`
      ),
      config('dynamicLimit', 'select 1 as value limit $1', ['limit']),
      config(
        'rejectingWindowFrame',
        `select sum(value) over (rows between $1 preceding and current row) as total
         from (values (1), (2)) input(value)`,
        ['offset']
      ),
      config(
        'acceptingWindowFrame',
        `select sum(value) over (rows between coalesce($1, 0) preceding and current row) as total
         from (values (1), (2)) input(value)`,
        ['offset']
      ),
      config('rejectingTableSample', 'select value from public.null_admission_sample tablesample system ($1)', [
        'percentage',
      ]),
      config(
        'acceptingTableSample',
        'select value from public.null_admission_sample tablesample system (coalesce($1, 100))',
        ['percentage']
      ),
      config('opaqueCall', 'call public.accept_null($1)', ['value']),
      config('nullLimit', 'select 1 as value limit null'),
      config('allLimit', 'select 1 as value limit all'),
      config('zeroLimit', 'select 1 as value limit 0'),
      config('noFromSelect', 'select 1 as value'),
      config('noFromHaving', 'select 1 as value having false'),
      config('noFromGroupingSets', 'select 1 as value group by grouping sets ((), ())'),
      config('zeroColumnNoFromSelect', 'select'),
      config('zeroColumnNoFromHaving', 'select having false'),
      config('zeroColumnNoFromGroupingSets', 'select group by grouping sets ((), ())'),
      config('nullableSelectParameter', 'select $1::text as value', ['value']),
      config(
        'rowPreservingPointUpdate',
        `update public.null_admission_place
         set required_location = coalesce(
           point($1::double precision, $2::double precision),
           required_location
         )
         where id = 1`,
        ['latitude', 'longitude']
      ),
      config(
        'rowPreservingPointCaseUpdate',
        `update public.null_admission_place
         set required_location = coalesce(
           case
             when $1::double precision is not null and $2::double precision is not null
               then point($1::double precision, $2::double precision)
           end,
           required_location
         )
         where id = 1`,
        ['latitude', 'longitude']
      ),
      config('uniqueLookup', 'select account.id from public.accounts account where account.id = $1', ['id']),
      config(
        'multipliedUniqueLookup',
        `select account.id
         from public.accounts account
         cross join generate_series(1, 2) generated(value)
         where account.id = $1`,
        ['id']
      ),
      config(
        'multiRowInsert',
        `insert into public.accounts(email, display_name)
         values ($1, $2), ($3, $2)
         returning id`,
        ['email', 'display_name', 'second_email']
      ),
      config('mixedTargetInsert', 'insert into public.accounts(email, display_name) values ($1, $1) returning id', [
        'value',
      ]),
      config(
        'opaqueNullableTargetInsert',
        `insert into public.accounts(display_name)
         select $1::text
         union all
         select coalesce($1, 'fallback')`,
        ['display_name']
      ),
      config('checkedRoleInsert', 'insert into public.accounts(email, role) values ($1, $2) returning id', [
        'email',
        'role',
      ]),
      config('recursiveTypeFacts', 'select score, score_list, scores, status from public.type_fact_probe'),
      config('fixedLengthTypeElement', 'select point(1, 2) as value'),
      config(
        'jsonScalarTypeFacts',
        `select jsonb_build_object(
           'role', role,
           'status', status,
           'scores', array[1::public.account_score]
         ) as value
         from public.accounts`
      ),
      config(
        'modifyingCte',
        `with inserted as (
           insert into public.accounts(email, display_name) values ($1, $2)
           returning id
         )
         select id from inserted`,
        ['email', 'display_name']
      ),
      config('rewrittenInsert', 'insert into public.rule_source(value) values ($1) returning value', ['value']),
      config(
        'domainTypedSource',
        'insert into public.source_domain_probe(value) values ($1::public.required_source_text)',
        ['value']
      ),
      config(
        'rejectingReturningUse',
        `insert into public.source_domain_probe(value)
         values ($1::text)
         returning ($1::text)::public.required_source_text`,
        ['value']
      ),
      config(
        'nullExtendedInsert',
        `insert into public.outer_join_probe(value)
         select candidate.value
         from (values (1)) guaranteed(marker)
         left join (values ($1::text)) candidate(value) on false`,
        ['value']
      ),
      config(
        'nestedRowLock',
        `select left_account.id
         from public.accounts left_account
         join public.accounts right_account on exists (
           select 1
           from public.accounts locked_account
           where locked_account.id = left_account.id
           for update
         )`
      ),
    ])

    const byName = new Map(result.queries.map((query) => [query.name, query]))
    const query = (name: string): TypedSqlPostgresIr => {
      const value = byName.get(name)
      assert.ok(value, `missing normalized query ${name}`)
      return value
    }

    assert.equal(query('directRefinement').resultColumns[0]?.nullability.kind, 'nonNull')
    assert.equal(query('andRefinement').resultColumns[0]?.nullability.kind, 'nonNull')
    assert.equal(query('orRefinement').resultColumns[0]?.nullability.kind, 'nullable')
    assert.equal(query('orIntersectionRefinement').resultColumns[0]?.nullability.kind, 'nonNull')
    assert.equal(query('notRefinement').resultColumns[0]?.nullability.kind, 'nullable')

    assert.equal(query('scalarSublink').resultColumns[0]?.nullability.kind, 'nullable')
    assert.equal(query('existsSublink').resultColumns[0]?.nullability.kind, 'nonNull')
    assert.equal(query('arraySublink').resultColumns[0]?.nullability.kind, 'nonNull')
    assert.equal(query('unionNullability').resultColumns[0]?.nullability.kind, 'nullable')
    assert.equal(query('intersectNullability').resultColumns[0]?.nullability.kind, 'nonNull')
    assert.equal(query('exceptNullability').resultColumns[0]?.nullability.kind, 'nonNull')
    assert.equal(query('nestedSetNullability').resultColumns[0]?.nullability.kind, 'nullable')

    const divergentJsonShape = query('divergentJsonUnion').resultColumns[0]?.jsonShape
    assert.equal(divergentJsonShape?.kind, 'union')
    if (divergentJsonShape?.kind === 'union') {
      assert.deepEqual(
        divergentJsonShape.alternatives.map((alternative) =>
          alternative.kind === 'object' ? alternative.fields.map((field) => field.name) : alternative.kind
        ),
        [['a'], ['b']]
      )
    }

    assert.deepEqual(query('dynamicLimit').rowBounds, {
      max: 1,
      min: 0,
      proof: 'select_without_from+dynamic_limit_can_drop_rows',
    })
    assert.equal(query('dynamicLimit').params[0]?.nullAdmission, 'accepts')
    assert.equal(query('rejectingWindowFrame').params[0]?.nullAdmission, 'rejects')
    assert.equal(query('acceptingWindowFrame').params[0]?.nullAdmission, 'unknown')
    assert.equal(query('rejectingTableSample').params[0]?.nullAdmission, 'rejects')
    assert.equal(query('acceptingTableSample').params[0]?.nullAdmission, 'unknown')
    assert.equal(query('opaqueCall').params[0]?.nullAdmission, 'unknown')
    assert.deepEqual(query('nullLimit').rowBounds, { max: 1, min: 1, proof: 'select_without_from' })
    assert.deepEqual(query('allLimit').rowBounds, { max: 1, min: 1, proof: 'select_without_from' })
    assert.deepEqual(query('zeroLimit').rowBounds, {
      max: 0,
      min: 0,
      proof: 'select_without_from+constant_limit_0',
    })
    assert.deepEqual(query('noFromSelect').rowBounds, { max: 1, min: 1, proof: 'select_without_from' })
    assert.deepEqual(query('noFromHaving').rowBounds, {
      max: 0,
      min: 0,
      proof: 'contradictory_qual',
    })
    assert.deepEqual(query('noFromGroupingSets').rowBounds, {
      max: null,
      min: 0,
      proof: 'select_without_from_with_grouping',
    })
    assert.deepEqual(query('zeroColumnNoFromSelect').rowBounds, {
      max: 1,
      min: 1,
      proof: 'select_without_from',
    })
    assert.deepEqual(query('zeroColumnNoFromHaving').rowBounds, {
      max: 0,
      min: 0,
      proof: 'contradictory_qual',
    })
    assert.deepEqual(query('zeroColumnNoFromGroupingSets').rowBounds, {
      max: null,
      min: 0,
      proof: 'select_without_from_with_grouping',
    })
    assert.equal(query('nullableSelectParameter').params[0]?.nullAdmission, 'accepts')
    assert.deepEqual(
      query('rowPreservingPointUpdate').params.map(({ name, nullAdmission }) => ({ name, nullAdmission })),
      [
        { name: 'latitude', nullAdmission: 'accepts' },
        { name: 'longitude', nullAdmission: 'accepts' },
      ]
    )
    assert.deepEqual(
      query('rowPreservingPointCaseUpdate').params.map(({ name, nullAdmission }) => ({ name, nullAdmission })),
      [
        { name: 'latitude', nullAdmission: 'accepts' },
        { name: 'longitude', nullAdmission: 'accepts' },
      ]
    )

    assert.deepEqual(query('uniqueLookup').rowBounds, {
      max: 1,
      min: 0,
      proof: 'primary_key_equality:accounts_pkey',
    })
    assert.deepEqual(query('multipliedUniqueLookup').rowBounds, {
      max: null,
      min: 0,
      proof: 'unbounded',
    })

    assert.deepEqual(
      query('multiRowInsert').params.map(({ name, nullAdmission }) => ({
        name,
        nullAdmission,
      })),
      [
        { name: 'email', nullAdmission: 'rejects' },
        { name: 'display_name', nullAdmission: 'accepts' },
        { name: 'second_email', nullAdmission: 'rejects' },
      ]
    )
    assert.equal(query('mixedTargetInsert').params[0]?.nullAdmission, 'rejects')
    assert.equal(query('opaqueNullableTargetInsert').params[0]?.nullAdmission, 'unknown')
    assert.deepEqual(query('checkedRoleInsert').params[1]?.checkConstraintType, {
      kind: 'literalUnion',
      labels: ['member', 'admin'],
    })

    const [domainType, arrayDomainType, domainArrayType, enumType] = query('recursiveTypeFacts').resultColumns
    assert.equal(domainType?.pgTypeKind, 'domain')
    assert.equal(domainType?.pgBaseType?.pgTypeKind, 'base')
    assert.equal(domainType?.pgBaseType?.pgTypeName, 'int4')
    assert.equal(domainType?.pgBaseType?.pgTypeOid, 23)
    assert.equal(arrayDomainType?.pgTypeKind, 'domain')
    assert.equal(arrayDomainType?.pgBaseType?.pgTypeKind, 'array')
    assert.equal(arrayDomainType?.pgBaseType?.pgTypeOid, 1007)
    assert.equal(arrayDomainType?.pgBaseType?.pgArrayElementType?.pgTypeName, 'int4')
    assert.equal(domainArrayType?.pgTypeKind, 'array')
    assert.equal(domainArrayType?.pgArrayElementType?.pgTypeKind, 'domain')
    assert.equal(domainArrayType?.pgArrayElementType?.pgBaseType?.pgTypeKind, 'base')
    assert.equal(domainArrayType?.pgArrayElementType?.pgBaseType?.pgTypeName, 'int4')
    assert.equal(enumType?.pgTypeKind, 'enum')
    assert.equal(query('fixedLengthTypeElement').resultColumns[0]?.pgTypeKind, 'base')
    assert.equal(query('fixedLengthTypeElement').resultColumns[0]?.pgArrayElementType, undefined)

    const jsonShape = query('jsonScalarTypeFacts').resultColumns[0]?.jsonShape
    assert.equal(jsonShape?.kind, 'object')
    if (jsonShape?.kind === 'object') {
      const jsonFields = new Map(jsonShape.fields.map((field) => [field.name, field.shape]))
      const roleShape = jsonFields.get('role')
      const scoresShape = jsonFields.get('scores')
      const statusShape = jsonFields.get('status')
      assert.equal(roleShape?.kind, 'scalar')
      if (roleShape?.kind === 'scalar') {
        assert.equal(roleShape.pgTypeKind, 'base')
        assert.deepEqual(roleShape.checkConstraintType, {
          kind: 'literalUnion',
          labels: ['member', 'admin'],
        })
      }
      assert.equal(scoresShape?.kind, 'array')
      if (scoresShape?.kind === 'array') {
        assert.equal(scoresShape.element.kind, 'scalar')
        if (scoresShape.element.kind === 'scalar') {
          assert.equal(scoresShape.element.pgTypeKind, 'domain')
          assert.equal(scoresShape.element.pgBaseType?.pgTypeName, 'int4')
        }
      }
      assert.equal(statusShape?.kind, 'scalar')
      if (statusShape?.kind === 'scalar') {
        assert.equal(statusShape.pgTypeKind, 'enum')
        assert.equal(statusShape.pgTypeName, 'account_status')
      }
    }
    assert.equal(query('modifyingCte').command, 'SELECT')
    assert.deepEqual(query('modifyingCte').accessEvidence, {
      kind: 'notProvenReadOnly',
      reasons: [{ kind: 'dataModifyingCte' }, { kind: 'volatileExecution' }],
    })
    assert.deepEqual(
      query('modifyingCte').params.map(({ name, nullAdmission }) => ({ name, nullAdmission })),
      [
        { name: 'email', nullAdmission: 'rejects' },
        { name: 'display_name', nullAdmission: 'accepts' },
      ]
    )

    assert.equal(query('rewrittenInsert').command, 'INSERT')
    assert.equal(query('rewrittenInsert').resultColumns[0]?.name, 'value')
    assert.deepEqual(query('rewrittenInsert').accessEvidence, {
      kind: 'notProvenReadOnly',
      reasons: [{ command: 'INSERT', kind: 'definiteDml' }],
    })
    assert.equal(query('rewrittenInsert').params[0]?.nullAdmission, 'rejects')
    assert.equal(query('rewrittenInsert').params[0]?.checkConstraintType, undefined)

    assert.equal(query('domainTypedSource').params[0]?.nullAdmission, 'rejects')
    assert.equal(query('rejectingReturningUse').params[0]?.nullAdmission, 'unknown')
    assert.equal(query('nullExtendedInsert').params[0]?.nullAdmission, 'accepts')
    assert.equal(query('nullExtendedInsert').params[0]?.checkConstraintType, undefined)
    assert.deepEqual(query('nestedRowLock').accessEvidence, {
      kind: 'notProvenReadOnly',
      reasons: [{ kind: 'rowLock' }],
    })
    assert.equal((await database.query('select 1 as value')).rows.length, 1)
    assert.equal((await database.query('select 1 as value having false')).rows.length, 0)
    assert.equal((await database.query('select 1 as value group by grouping sets ((), ())')).rows.length, 2)
    assert.equal((await database.query('select')).rows.length, 1)
    assert.equal((await database.query('select having false')).rows.length, 0)
    assert.equal((await database.query('select group by grouping sets ((), ())')).rows.length, 2)
    assert.deepEqual((await database.query('select $1::text as value', [null])).rows, [{ value: null }])
    assert.deepEqual((await database.query('select 1 as value limit $1', [null])).rows, [{ value: 1 }])
    await assert.rejects(
      database.query('insert into public.source_domain_probe(value) values ($1::public.required_source_text)', [null]),
      /does not allow null/u
    )
    await assert.rejects(
      database.query(
        `insert into public.source_domain_probe(value)
         values ($1::text)
         returning ($1::text)::public.required_source_text`,
        [null]
      ),
      /does not allow null/u
    )
    await database.query(
      `insert into public.outer_join_probe(value)
       select candidate.value
       from (values (1)) guaranteed(marker)
       left join (values ($1::text)) candidate(value) on false`,
      ['outside-check-union']
    )
    const nullExtendedRows = await database.query<{ readonly value: string | null }>(
      'select value from public.outer_join_probe'
    )
    assert.deepEqual(nullExtendedRows.rows, [{ value: null }])

    await assert.rejects(
      buildTypedSqlPostgresIrFromCompiledConfigs(database, [config('multipleStatements', 'select 1; select 2')]),
      /typed SQL must contain exactly one PostgreSQL statement; received 2/u
    )
  }
)

testWithDatabase(
  'preserves correlated CHECK metadata and folds CHECK result types through set operations',
  async (database) => {
    for (const sql of [
      `create table public.outer_correlation (
         value text check (value in ('outer_only'))
       )`,
      `create table public.inner_correlation (
         value text not null check (value in ('inner_only'))
       )`,
      "insert into public.outer_correlation(value) values (null), ('outer_only')",
      "insert into public.inner_correlation(value) values ('inner_only')",
      `create table public.check_left (
         value text check (value in ('left_only', 'shared'))
       )`,
      `create table public.check_right (
         value text check (value in ('right_only', 'shared'))
       )`,
      'create table public.check_unknown (value text)',
      "insert into public.check_left(value) values ('left_only'), ('shared')",
      "insert into public.check_right(value) values ('right_only'), ('shared')",
      "insert into public.check_unknown(value) values ('unknown')",
    ]) {
      await database.query(sql)
    }

    const result = await buildTypedSqlPostgresIrFromCompiledConfigs(database, [
      config(
        'correlatedLateral',
        `select lateral_value.value
         from public.outer_correlation outer_row
         cross join lateral (
           select outer_row.value
           from public.inner_correlation inner_row
         ) lateral_value`
      ),
      config(
        'constrainedUnion',
        `select value from public.check_left
         union
         select value from public.check_right`
      ),
      config(
        'constrainedUnknownUnion',
        `select value from public.check_left
         union all
         select value from public.check_unknown`
      ),
      config(
        'unknownConstrainedUnion',
        `select value from public.check_unknown
         union
         select value from public.check_left`
      ),
      config(
        'constrainedIntersect',
        `select value from public.check_left
         intersect all
         select value from public.check_right`
      ),
      config(
        'constrainedUnknownIntersect',
        `select value from public.check_left
         intersect
         select value from public.check_unknown`
      ),
      config(
        'unknownConstrainedIntersect',
        `select value from public.check_unknown
         intersect all
         select value from public.check_left`
      ),
      config(
        'constrainedExcept',
        `select value from public.check_left
         except all
         select value from public.check_right`
      ),
      config(
        'sameVarnoLeaves',
        `select left_value.value from public.check_left left_value
         union all
         select right_value.value from public.check_right right_value`
      ),
      config(
        'nestedSetCheck',
        `(select value from public.check_left
          union
          select value from public.check_right)
         intersect
         select value from public.check_left`
      ),
    ])
    const queries = new Map(result.queries.map((query) => [query.name, query]))
    const refinement = (name: string) => queries.get(name)?.resultColumns[0]?.checkConstraintType
    const left = { kind: 'literalUnion', labels: ['left_only', 'shared'] } as const
    const right = { kind: 'literalUnion', labels: ['right_only', 'shared'] } as const

    assert.equal(queries.get('correlatedLateral')?.resultColumns[0]?.nullability.kind, 'nullable')
    assert.deepEqual(refinement('correlatedLateral'), {
      kind: 'literalUnion',
      labels: ['outer_only'],
    })
    assert.deepEqual(refinement('constrainedUnion'), { kind: 'union', members: [left, right] })
    assert.equal(refinement('constrainedUnknownUnion'), undefined)
    assert.equal(refinement('unknownConstrainedUnion'), undefined)
    assert.deepEqual(refinement('constrainedIntersect'), { kind: 'intersection', members: [left, right] })
    assert.deepEqual(refinement('constrainedUnknownIntersect'), left)
    assert.deepEqual(refinement('unknownConstrainedIntersect'), left)
    assert.deepEqual(refinement('constrainedExcept'), left)
    assert.deepEqual(refinement('sameVarnoLeaves'), { kind: 'union', members: [left, right] })
    assert.deepEqual(refinement('nestedSetCheck'), {
      kind: 'intersection',
      members: [{ kind: 'union', members: [left, right] }, left],
    })

    const correlatedRows = await database.query<{ readonly value: string | null }>(
      `select lateral_value.value
       from public.outer_correlation outer_row
       cross join lateral (
         select outer_row.value
         from public.inner_correlation inner_row
       ) lateral_value
       order by lateral_value.value nulls first`
    )
    assert.deepEqual(correlatedRows.rows, [{ value: null }, { value: 'outer_only' }])

    const unionRows = await database.query<{ readonly value: string }>(
      `select value from public.check_left
       union
       select value from public.check_right
       order by value`
    )
    assert.deepEqual(unionRows.rows, [{ value: 'left_only' }, { value: 'right_only' }, { value: 'shared' }])
  }
)

testWithDatabase('resolves correlated derived provenance from the Var owner query scope', async (database) => {
  for (const sql of [
    `create table public.scope_outer_left (
         value text check (value in ('outer_left'))
       )`,
    `create table public.scope_outer_right (
         value text check (value in ('outer_right'))
       )`,
    `create table public.scope_inner (
         value text not null check (value in ('inner'))
       )`,
    "insert into public.scope_outer_left(value) values ('outer_left')",
    "insert into public.scope_outer_right(value) values ('outer_right')",
    "insert into public.scope_inner(value) values ('inner')",
  ]) {
    await database.query(sql)
  }

  const outerDerivedSql = `select lateral_value.value, lateral_value.nullable_value, lateral_value.payload
      from (
        select
          value,
          null::text as nullable_value,
          jsonb_build_object('outer_left', value) as payload
        from public.scope_outer_left
        union all
        select
          value,
          'present'::text as nullable_value,
          jsonb_build_object('outer_right', value) as payload
        from public.scope_outer_right
      ) outer_row
      cross join lateral (
        select outer_row.value, outer_row.nullable_value, outer_row.payload
        from (
          select
            value,
            'inner-not-null'::text as nullable_value,
            jsonb_build_object('inner', value) as payload
          from public.scope_inner
        ) unrelated_inner
      ) lateral_value`
  const levelTwoSql = `select level_one.value
      from (
        select value from public.scope_outer_left
        union all
        select value from public.scope_outer_right
      ) outer_row
      cross join lateral (
        select level_two.value
        from (select value from public.scope_inner) unrelated_one
        cross join lateral (
          select outer_row.value
          from (select value from public.scope_inner) unrelated_two
        ) level_two
      ) level_one`

  const result = await buildTypedSqlPostgresIrFromCompiledConfigs(database, [
    config('outerDerivedScope', outerDerivedSql),
    config('levelTwoScope', levelTwoSql),
  ])
  const queries = new Map(result.queries.map((query) => [query.name, query]))
  const outerDerived = queries.get('outerDerivedScope')
  const levelTwo = queries.get('levelTwoScope')
  const left = { kind: 'literalUnion', labels: ['outer_left'] } as const
  const right = { kind: 'literalUnion', labels: ['outer_right'] } as const

  assert.deepEqual(outerDerived?.resultColumns[0]?.checkConstraintType, {
    kind: 'union',
    members: [left, right],
  })
  assert.notDeepEqual(outerDerived?.resultColumns[0]?.checkConstraintType, {
    kind: 'literalUnion',
    labels: ['inner'],
  })
  assert.equal(outerDerived?.resultColumns[1]?.nullability.kind, 'nullable')

  const jsonShape = outerDerived?.resultColumns[2]?.jsonShape
  assert.equal(jsonShape?.kind, 'union')
  if (jsonShape?.kind === 'union') {
    assert.deepEqual(
      jsonShape.alternatives.map((alternative) =>
        alternative.kind === 'object' ? alternative.fields.map((field) => field.name) : alternative.kind
      ),
      [['outer_left'], ['outer_right']]
    )
  }

  assert.deepEqual(levelTwo?.resultColumns[0]?.checkConstraintType, {
    kind: 'union',
    members: [left, right],
  })

  const executed = await database.query<{
    readonly nullable_value: string | null
    readonly payload: unknown
    readonly value: string
  }>(`${outerDerivedSql} order by value`)
  assert.deepEqual(executed.rows, [
    { nullable_value: null, payload: { outer_left: 'outer_left' }, value: 'outer_left' },
    { nullable_value: 'present', payload: { outer_right: 'outer_right' }, value: 'outer_right' },
  ])
})

testWithDatabase(
  'uses exact PostgreSQL proof objects for uniqueness, inheritance, checks, and expression completeness',
  async (database) => {
    for (const sql of [
      'create table public.operator_unique (id integer primary key, payload text)',
      "insert into public.operator_unique values (1, 'first'), (2, 'second')",
      'create unique index operator_unique_id_include on public.operator_unique(id) include (payload)',
      `create table public.deferred_unique (
         id integer,
         constraint deferred_unique_id unique (id) deferrable initially deferred
       )`,
      'create table public.parent_unique (id integer primary key)',
      'create table public.child_unique () inherits (public.parent_unique)',
      'insert into public.parent_unique values (1)',
      'insert into public.child_unique values (1)',
      `create table public.parent_check (
         status text constraint parent_status check (status in ('parent')) no inherit
       )`,
      'create table public.child_check () inherits (public.parent_check)',
      "insert into public.parent_check values ('parent')",
      "insert into public.child_check values ('child')",
      `create table public.inherited_check (
         status text constraint inherited_status check (status in ('shared'))
       )`,
      'create table public.empty_rows ()',
      'insert into public.empty_rows select from generate_series(1, 2)',
      'create table public.tie_rows (sort_key integer, payload text)',
      "insert into public.tie_rows values (1, 'first'), (1, 'second'), (2, 'third')",
      `create function public.always_equal(integer, integer)
       returns boolean language sql immutable
       as $$ select true $$`,
      `create operator public.= (
         leftarg = integer,
         rightarg = integer,
         function = public.always_equal
       )`,
    ]) {
      await database.query(sql)
    }

    const result = await buildTypedSqlPostgresIrFromCompiledConfigs(database, [
      config('customEquality', 'select id from public.operator_unique where id operator(public.=) $1', ['id']),
      config('ordinaryEquality', 'select id from public.operator_unique where id = $1', ['id']),
      config('includeKey', 'select id from public.operator_unique where id = $1', ['id']),
      config('includePayload', 'select id from public.operator_unique where payload = $1', ['payload']),
      config('deferredEquality', 'select id from public.deferred_unique where id = $1', ['id']),
      config('inheritedParent', 'select id from public.parent_unique where id = $1', ['id']),
      config('onlyParent', 'select id from only public.parent_unique where id = $1', ['id']),
      config('noInheritCheck', 'select status from public.parent_check'),
      config('inheritedCheck', 'select status from public.inherited_check'),
      config('emptyRows', 'select from public.empty_rows'),
      config('withTies', 'select payload from public.tie_rows order by sort_key fetch first 1 row with ties'),
      config('withoutTies', 'select payload from public.tie_rows order by sort_key fetch first 1 row only'),
      config('truncatedNull', `select null::text::integer::text::integer::text::integer::text::integer::text as value`),
    ])
    const queries = new Map(result.queries.map((query) => [query.name, query]))
    const query = (name: string): TypedSqlPostgresIr => {
      const value = queries.get(name)
      assert.ok(value, `missing normalized query ${name}`)
      return value
    }

    assert.equal(query('customEquality').rowBounds.max, null)
    assert.deepEqual(query('ordinaryEquality').rowBounds, {
      max: 1,
      min: 0,
      proof: 'primary_key_equality:operator_unique_pkey',
    })
    assert.equal(query('includeKey').rowBounds.max, 1)
    assert.equal(query('includePayload').rowBounds.max, null)
    assert.equal(query('deferredEquality').rowBounds.max, null)
    assert.equal(query('inheritedParent').rowBounds.max, null)
    assert.equal(query('onlyParent').rowBounds.max, 1)
    assert.equal(query('noInheritCheck').resultColumns[0]?.checkConstraintType, undefined)
    assert.deepEqual(query('inheritedCheck').resultColumns[0]?.checkConstraintType, {
      kind: 'literalUnion',
      labels: ['shared'],
    })
    assert.equal(query('emptyRows').resultColumns.length, 0)
    assert.equal(query('emptyRows').rowBounds.max, null)
    assert.equal(query('withTies').rowBounds.max, null)
    assert.equal(query('withoutTies').rowBounds.max, 1)
    assert.equal(query('truncatedNull').resultColumns[0]?.nullability.kind, 'unknown')

    const customRows = await database.query('select id from public.operator_unique where id operator(public.=) $1', [1])
    assert.equal(customRows.rows.length, 2)
    const emptyRows = await database.query('select from public.empty_rows')
    assert.equal(emptyRows.rows.length, 2)
    const tiedRows = await database.query(
      'select payload from public.tie_rows order by sort_key fetch first 1 row with ties'
    )
    assert.equal(tiedRows.rows.length, 2)

    await database.query('begin')
    try {
      await database.query('insert into public.deferred_unique values (1), (1)')
      const deferredRows = await database.query('select id from public.deferred_unique where id = 1')
      assert.equal(deferredRows.rows.length, 2)
    } finally {
      await database.query('rollback')
    }
  }
)

testWithDatabase('row-bound traversal retains exact CTE and correlated subquery owners', async (database) => {
  const statements = [
    `with seed as (select 1 as value), projected as (
       select value from seed where value = 1
     ) select value from projected`,
    `with seed(value) as (values (1), (2)), projected as (
       select value from seed where value = 1
       union all select value from seed where value = 2
     ) select value from projected`,
    `with seed as (select 1 as value), projected as (
       with seed as (select 2 as value)
       select nested.value from (select value from seed) nested where nested.value = 2
     ) select value from projected`,
    `with seed(value) as (values (1), (2))
     select nested.value from seed outer_seed
     cross join lateral (
       select value from seed where value = outer_seed.value
     ) nested(value)`,
    `select (select value from (select outer_seed.value) nested(value) where value = 1) as value
     from (values (1)) outer_seed(value)`,
    `with seed as (select 1 as value)
     select (select sum(value) from (select value from seed) nested) as value from seed`,
  ]
  const { queries: reports } = await buildTypedSqlPostgresIrFromCompiledConfigs(
    database,
    statements.map((sql, index) => config(`owned${index}`, sql))
  )
  for (const [index, report] of reports.entries()) {
    const rows = (await database.query(statements[index] as string)).rows
    assert.ok(report.rowBounds.min <= rows.length, `${index}: minimum exceeds execution`)
    assert.ok(
      report.rowBounds.max === null || report.rowBounds.max >= rows.length,
      `${index}: maximum excludes execution`
    )
  }
  assert.deepEqual((await database.query(statements[2] as string)).rows, [{ value: 2 }])
})

testWithDatabase('keeps limits local to each reference to a shared CTE', async (database) => {
  const sql = `with seed(value) as (values (1), (2))
    (select value from seed limit 1)
    union all select value from seed`
  const { queries } = await buildTypedSqlPostgresIrFromCompiledConfigs(database, [config('sharedSeed', sql)])
  assert.deepEqual(queries[0]?.rowBounds, {
    max: 3,
    min: 3,
    proof: 'union_all(cte_projection:values_2_rows+constant_limit_1,cte_projection:values_2_rows)',
  })
})

testWithDatabase('resolves a correlated CTE under the predicate facts of each CASE arm', async (database) => {
  const sql = `select (
    with seed as (select 1 as value where src.n is null)
    select case when src.n is null then (select value from seed) else (select value from seed) end
  ) as value from (values (null), (1)) src(n)`
  const { queries } = await buildTypedSqlPostgresIrFromCompiledConfigs(database, [config('correlatedSeed', sql)])
  assert.deepEqual(queries[0]?.resultColumns[0]?.nullability, {
    evidence: 'case:scalar_sublink_empty_query',
    kind: 'nullable',
  })
})

testWithDatabase('rejects a CTE cycle when a prior traversal reached the aggregate as a leaf', async (database) => {
  const sql = `with seed as (select 1), totals as (select sum(1) as total from seed),
    projected as (select 1 as value from totals)
    select (select 1 from totals), (select value from projected), (select total from totals)`
  const corrupted = corruptAnalyzerEnvelope(database, (analysis) => {
    const ctes = envelopeArray(firstEnvelopeQuery(analysis).cteList)
    const totals = envelopeObject(envelopeObject(ctes[1]).query)
    envelopeObject(envelopeArray(totals.rtable)[0]).cteName = 'projected'
  })
  await assert.rejects(
    buildTypedSqlPostgresIrFromCompiledConfigs(corrupted, [config('cyclicTotals', sql)]),
    /cyclic query row-bound ownership/u
  )
})

testWithDatabase('deep expanded views keep set-operation bodies and nullable output evidence', async (database) => {
  await database.query('create view public.depth_leaf as select 1 as value union all select null::integer')
  for (let level = 1; level <= 24; level++) {
    await database.query(
      `create view public.depth_${level} as select value from public.${level === 1 ? 'depth_leaf' : `depth_${level - 1}`}`
    )
  }
  const sql = 'select value from public.depth_24'
  const {
    queries: [report],
  } = await buildTypedSqlPostgresIrFromCompiledConfigs(database, [config('deepView', sql)])
  assert.ok(report)
  assert.equal(report.resultColumns[0]?.nullability.kind, 'nullable')
  assert.deepEqual((await database.query(sql)).rows, [{ value: 1 }, { value: null }])
  assert.ok(report.rowBounds.min <= 2)
  assert.ok(report.rowBounds.max === null || report.rowBounds.max >= 2)
})

testWithDatabase(
  'query ownership omissions remain envelope errors even beside truncated expressions',
  async (database) => {
    const corrupted = corruptAnalyzerEnvelope(database, (analysis) => {
      const query = firstEnvelopeQuery(analysis)
      const rte = envelopeObject(envelopeArray(query.rtable)[0])
      delete rte.subquery
      query.fromTree = { tag: 'FromExpr', truncated: true }
    })
    await assert.rejects(
      buildTypedSqlPostgresIrFromCompiledConfigs(corrupted, [
        config('missingBody', 'select 1 as value union all select 2'),
      ]),
      /set-operation leaf RTE 1 is missing its query/u
    )
    const invalidOwner = corruptAnalyzerEnvelope(database, (analysis) => {
      const query = firstEnvelopeQuery(analysis)
      envelopeObject(envelopeArray(query.rtable)[0]).cteLevelSup = 2
    })
    await assert.rejects(
      buildTypedSqlPostgresIrFromCompiledConfigs(invalidOwner, [
        config('invalidOwner', 'with seed as (select 1 as value) select value from seed'),
      ]),
      /owner level 2 has no query scope/u
    )
  }
)
