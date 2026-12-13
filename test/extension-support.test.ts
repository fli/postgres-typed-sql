import assert from 'node:assert/strict'
import { mkdtemp, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { tmpdir } from 'node:os'

import { createAnalysisDatabase, supportedExtensions } from '../src/engine.js'

test('the staged engine installs every supported extension', async (context) => {
  const database = await createAnalysisDatabase({
    schemaFiles: ['schema.sql'],
    readSchemaFile: async () => 'select uuid_generate_v4()',
    extensions: supportedExtensions,
  })
  context.after(() => database.close())
  const result = await database.query<{ extname: string }>('select extname from pg_extension order by extname')
  assert.deepEqual(
    result.rows.map((row) => row.extname),
    supportedExtensions
  )
})

test('the staged engine omits unused extension entry points and archives', async () => {
  const files = await readdir(resolve(import.meta.dirname, '../src/vendor/pglite'), { recursive: true })
  assert(!files.includes(join('contrib', 'amcheck.js')))
  assert(!files.includes('amcheck.tar.gz'))
  assert(!files.includes('auth_delay.tar.gz'))
})

test('loads schema artifacts that use the supported Keepon extensions', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'postgres-typed-sql-extensions-'))
  const schemaFile = resolve(root, 'schema.sql')
  await writeFile(
    schemaFile,
    `create extension citext;
create extension hstore;
create extension pg_stat_statements;
create table public.extension_values (
  email citext not null,
  attributes hstore not null
);
`
  )

  const database = await createAnalysisDatabase({ schemaFiles: [schemaFile] })
  try {
    await database.query(
      `insert into public.extension_values (email, attributes)
       values ('person@example.com', '"enabled"=>"true"')`
    )
    const result = await database.query<{
      readonly emailType: string
      readonly attributesType: string
      readonly statementsInstalled: boolean
    }>(`select
      pg_typeof(email)::text as "emailType",
      pg_typeof(attributes)::text as "attributesType",
      to_regclass('public.pg_stat_statements') is not null as "statementsInstalled"
    from public.extension_values`)
    assert.deepEqual(result.rows, [
      {
        emailType: 'citext',
        attributesType: 'hstore',
        statementsInstalled: true,
      },
    ])
  } finally {
    await database.close()
  }

  assert.equal(supportedExtensions.includes('citext'), true)
  assert.equal(supportedExtensions.includes('hstore'), true)
  assert.equal(supportedExtensions.includes('pg_stat_statements'), true)
})

test('a new analysis starts without tables or extensions from the previous schema', async (context) => {
  const schemaFiles = ['schema.sql']
  const first = await createAnalysisDatabase({
    schemaFiles,
    extensions: ['citext'],
    readSchemaFile: async () => 'create table contacts (email citext)',
  })
  await first.close()

  const second = await createAnalysisDatabase({
    schemaFiles,
    readSchemaFile: async () => 'create table contacts (id integer)',
  })
  context.after(() => second.close())
  const result = await second.query("select to_regtype('citext') is null as clean")
  assert.deepEqual(result.rows, [{ clean: true }])
})
