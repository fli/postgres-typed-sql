import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { watch } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ModuleKind, transpileModule } from 'typescript'

import { resolveConfig } from '../src/config.js'
import { createAnalysisDatabase } from '../src/engine.js'
import { analyzeTypedSqlSources, findTypedSqlFiles, generateTypedSql } from '../src/generator.js'
import { openQueryProject, QueryProjectError } from '../src/query-project.js'

const imports = { runtime: 'postgres-typed-sql/adapters/node-postgres', scalars: 'postgres-typed-sql/scalars' }

async function fixture(schema = 'create table widget (id integer primary key, display_name text);') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'typed-sql-direct-')))
  await writeFile(join(root, 'schema.sql'), schema)
  await writeFile(join(root, 'helper.mjs'), "export default {resultColumns: 'camelCase'}")
  const config = join(root, 'postgres-typed-sql.config.mjs')
  await writeFile(
    config,
    `import naming from './helper.mjs'\nexport default {schema: ['schema.sql'], imports: ${JSON.stringify(imports)}, naming}`
  )
  return { root, config, sourcePath: join(root, 'findWidget.typed.sql') }
}

test('direct compilation consumes supplied text, preserves legacy modules, and writes no outputs', async () => {
  const { root, config, sourcePath } = await fixture()
  const sql = 'select id, display_name from widget where id = :id'
  await writeFile(sourcePath, 'invalid saved query')
  const before = await readdir(root)
  const project = await openQueryProject(config)
  try {
    const text = await project.compile(sourcePath, sql)
    assert.match(text, /resultKind: 'optional'/u)
    assert.match(text, /readonly displayName: string \| null/u)
    assert.deepEqual(await readdir(root), before)
    assert.equal(await readFile(sourcePath, 'utf8'), 'invalid saved query')
    await writeFile(sourcePath, sql)
    await generateTypedSql({
      schema: ['schema.sql'],
      imports,
      rootDir: root,
      naming: { resultColumns: 'camelCase' },
    })
    assert.equal(text, await readFile(join(root, 'findWidget.typed-sql.ts'), 'utf8'))
    assert.match(await project.compile(sourcePath, 'select 1 as value'), /resultKind: 'one'/u)
  } finally {
    await project.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('catalog reuse preserves project output, first SQL error, and schema refresh', async () => {
  const { root, config, sourcePath } = await fixture()
  const secondPath = join(root, 'second.typed.sql')
  const sql = 'select id from widget where id = :id'
  const originalConfig = await readFile(config, 'utf8')
  try {
    await writeFile(sourcePath, sql)
    await writeFile(secondPath, sql)
    const baseline = await openQueryProject(config)
    let original
    try {
      original = await baseline.analyzeProject()
    } finally {
      await baseline.close()
    }

    await writeFile(
      config,
      originalConfig.replace('export default {', 'export default {assumeStableAnalysisCatalog:true,')
    )
    const project = await openQueryProject(config)
    try {
      assert.notEqual(project.configIdentity, original.configIdentity)
      const first = await project.compile(sourcePath, sql)
      const { statements } = await project.analyzeProject()
      assert.deepEqual(statements, original.statements)
      assert.equal(first, statements[0]?.moduleText)

      await writeFile(sourcePath, 'select id from missing_table')
      await writeFile(secondPath, '-- @name\nselect 1')
      await assert.rejects(
        project.analyzeProject(),
        /^Error: findWidget\.typed\.sql: failed to analyze typed SQL findWidget: relation "missing_table" does not exist$/u
      )
      assert.equal(await project.compile(sourcePath, sql), first)

      await writeFile(join(root, 'schema.sql'), 'create table widget (id integer);')
      await assert.rejects(project.compile(sourcePath, sql), /SQL configuration input changed/u)
    } finally {
      await project.close()
    }
    const refreshed = await openQueryProject(config)
    try {
      assert.match(await refreshed.compile(sourcePath, sql), /resultKind: 'many'/u)
    } finally {
      await refreshed.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('only combined catalog and statement reuse skips repeated index analysis', async (t) => {
  const { root, config, sourcePath } = await fixture(`
    create table widget (id integer);
    create sequence inputs maxvalue 2;
    create domain probe as integer check (nextval('inputs') > 0);
    create unique index on widget (id) where id = any('{1}'::probe[]);
    alter sequence inputs restart with 2;
  `)
  t.after(() => rm(root, { recursive: true, force: true }))
  const sql = 'select id from widget'
  for (const assumeStableAnalysisCatalog of [false, true]) {
    for (const assumeRepeatableStatementAnalysis of [false, true]) {
      const options = { schema: 'schema.sql', assumeStableAnalysisCatalog, assumeRepeatableStatementAnalysis }
      await writeFile(config, `export default ${JSON.stringify(options)}`)
      const project = await openQueryProject(config)
      try {
        const first = await project.compile(sourcePath, sql)
        const next = project.compile(sourcePath, sql)
        if (assumeStableAnalysisCatalog && assumeRepeatableStatementAnalysis) assert.equal(await next, first)
        else await assert.rejects(next, /nextval: reached maximum value/u)
      } finally {
        await project.close()
      }
    }
  }
})

test('only statement reuse skips native analysis of unchanged project files in the same database', async (t) => {
  const { root, config, sourcePath } = await fixture(
    "create sequence inputs maxvalue 2 start with 2; create domain probe as integer check (nextval('inputs') > 0);"
  )
  t.after(() => rm(root, { recursive: true, force: true }))
  const sql = "select 1 as id from unnest('{1}'::probe[])"
  const secondPath = join(root, 'second.typed.sql')
  await writeFile(sourcePath, sql)
  await writeFile(secondPath, 'select 1 as value')
  await writeFile(
    config,
    "export default {schema:'schema.sql', assumeStableAnalysisCatalog:true, assumeRepeatableProjectionAnalysis:true}"
  )
  const baseline = await openQueryProject(config)
  const sequenceExhausted = /findWidget\.typed\.sql:.*nextval: reached maximum value/u
  try {
    await baseline.analyzeProject()
    await assert.rejects(baseline.analyzeProject(), sequenceExhausted)
  } finally {
    await baseline.close()
  }

  await writeFile(config, "export default {schema:'schema.sql', assumeRepeatableStatementAnalysis:true}")
  const project = await openQueryProject(config)
  t.after(() => project.close())
  const first = await project.analyzeProject()
  assert.deepEqual(await project.analyzeProject(), first)
  const edit = 'select 2 as value'
  await writeFile(secondPath, edit)
  const changed = await project.analyzeProject()
  assert.deepEqual(changed.statements, [first.statements[0], await project.analyze(secondPath, edit)])
  await assert.rejects(project.verify(first), /SQL input changed/u)

  await assert.rejects(project.analyze(sourcePath, sql), sequenceExhausted)
  assert.deepEqual(await project.analyzeProject(), changed)
  await assert.rejects(project.compile(sourcePath, sql), sequenceExhausted)
  await project.analyzeProject()
  await rm(sourcePath)
  assert.deepEqual((await project.analyzeProject()).statements, [changed.statements[1]])
  await writeFile(sourcePath, sql)
  await assert.rejects(project.analyzeProject(), sequenceExhausted)
})

test('repeat scans preserve source order for edits and errors across read batches', async (t) => {
  const { root, sourcePath } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const config = resolveConfig({ rootDir: root, schema: 'schema.sql', assumeRepeatableStatementAnalysis: true })
  const database = await createAnalysisDatabase(config)
  t.after(() => database.close())
  const lastPath = join(root, 'last.typed.sql')
  const sourcePaths = [...Array.from({ length: 16 }, (_, i) => join(root, `query${i}.typed.sql`)), sourcePath, lastPath]
  const sql = 'select 1 as value'
  await Promise.all(sourcePaths.map((path) => writeFile(path, sql)))
  const first = await analyzeTypedSqlSources({ config, database, sourcePaths })
  const previousStatements = new Map(first.map((statement) => [statement.source, statement]))
  const input = { config, database, sourcePaths, previousStatements }

  await writeFile(sourcePath, 'select 2 as value')
  const changed = await analyzeTypedSqlSources(input)
  assert.deepEqual(
    changed.map((statement) => statement.source),
    sourcePaths
  )
  assert.equal(changed[15], first[15])
  assert.match(changed[16]?.moduleText ?? '', /select 2 as value/u)
  assert.equal(changed[17], first[17])

  await writeFile(sourcePath, 'select id from missing_table')
  await rm(lastPath)
  await assert.rejects(
    analyzeTypedSqlSources(input),
    /findWidget\.typed\.sql:.*relation "missing_table" does not exist/u
  )
  await writeFile(sourcePath, sql)
  await assert.rejects(analyzeTypedSqlSources(input), { code: 'ENOENT', path: lastPath })
})

function assertDeeplyFrozen(value: unknown, path = 'snapshot'): void {
  if (value === null || typeof value !== 'object') return
  assert.ok(Object.isFrozen(value), `${path} is mutable`)
  for (const [key, child] of Object.entries(value)) assertDeeplyFrozen(child, `${path}.${key}`)
}

test('overlapping project scans reuse only matching frozen statements after edits', async (t) => {
  const { root, config, sourcePath } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const added = join(root, 'alpha.typed.sql')
  const edited = join(root, 'second.typed.sql')
  await writeFile(config, "export default {schema:'schema.sql', assumeRepeatableStatementAnalysis:true}")
  await writeFile(sourcePath, 'select id from widget where id = :id')
  await writeFile(edited, 'select 1 as value')
  const project = await openQueryProject(config)
  t.after(() => project.close())
  const first = await project.analyzeProject()
  const repeated = await project.analyzeProject()
  assertDeeplyFrozen(first)
  assertDeeplyFrozen(repeated)
  assert.equal(repeated.statements[0], first.statements[0])
  await writeFile(edited, 'select 2 as value')
  await writeFile(added, 'select 3 as value')

  const [left, right] = await Promise.all([project.analyzeProject(), project.analyzeProject()])
  assert.deepEqual(
    left.statements.map((statement) => statement.source),
    [added, sourcePath, edited]
  )
  assert.equal(left.statements[1], repeated.statements[0])
  assert.match(left.statements[2]?.moduleText ?? '', /select 2 as value/u)
  assert.deepEqual(right, left)
  for (const snapshot of [left, right]) {
    for (const statement of snapshot.statements) assert.ok(statement.descriptor.columns[0])
    assertDeeplyFrozen(snapshot)
    await project.verify(snapshot)
    await assert.rejects(project.verify(structuredClone(snapshot)), /unchanged snapshot/u)
    await assert.rejects(project.verify(Object.freeze({ ...snapshot })), /unchanged snapshot/u)
  }
  await assert.rejects(project.verify(repeated), /inventory changed/u)
  await rm(added)
  const reduced = await project.analyzeProject()
  assert.deepEqual(reduced.statements, right.statements.slice(1))
  assert.equal(reduced.statements[0], right.statements[1])

  await assert.rejects(project.analyze(sourcePath, 'invalid SQL'), /syntax error/u)
  const restarted = await project.analyzeProject()
  assert.deepEqual(restarted, reduced)
  assert.notEqual(restarted.statements[0], reduced.statements[0])
  await writeFile(config, "export default {schema:'schema.sql'}")
  await assert.rejects(project.analyzeProject(), /configuration input changed/u)
})

test('projects reload imported helpers and schema constraints and reject obsolete work', async () => {
  const { root, config, sourcePath } = await fixture()
  const sql = 'select id, display_name from widget where id = :id'
  const first = await openQueryProject(config)
  try {
    assert.ok(first.watchedFiles.includes(join(root, 'helper.mjs')))
    assert.match(await first.compile(sourcePath, sql), /resultKind: 'optional'/u)
    await writeFile(join(root, 'schema.sql'), 'create table widget (id integer, display_name text);')
    await assert.rejects(first.compile(sourcePath, sql), /input changed/u)
    await writeFile(join(root, 'helper.mjs'), "export default {resultColumns: 'preserve'}")
    const second = await openQueryProject(config)
    try {
      assert.notEqual(second.configIdentity, first.configIdentity)
      const result = await second.compile(sourcePath, sql)
      assert.match(result, /resultKind: 'many'/u)
      assert.match(result, /readonly display_name: string \| null/u)
      await writeFile(join(root, 'schema.sql'), 'create table widget (id integer primary key, display_name text);')
      const third = await openQueryProject(config)
      try {
        assert.match(await third.compile(sourcePath, sql), /resultKind: 'optional'/u)
      } finally {
        await third.close()
      }
    } finally {
      await second.close()
    }
  } finally {
    await first.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('separate native processes isolate schemas, recover from repeated SQL errors, and close queued work', async () => {
  const left = await fixture('create table widget (id integer primary key);')
  const right = await fixture('create table widget (id text);')
  const [a, b] = await Promise.all([openQueryProject(left.config), openQueryProject(right.config)])
  try {
    const sql = 'select id from widget where id = :id'
    const [one, many] = await Promise.all([a.compile(left.sourcePath, sql), b.compile(right.sourcePath, sql)])
    assert.match(one, /resultKind: 'optional'/u)
    assert.match(one, /readonly id: number/u)
    assert.match(many, /resultKind: 'many'/u)
    assert.match(many, /readonly id: string/u)
    for (let index = 0; index < 7; index++) await assert.rejects(a.compile(left.sourcePath, 'select from'))
    assert.match(await a.compile(left.sourcePath, sql), /resultKind: 'optional'/u)
    const pending = a.compile(left.sourcePath, sql)
    const rejection = assert.rejects(pending, /closed/u)
    await a.close()
    await rejection
    await assert.rejects(a.compile(left.sourcePath, sql), /closed/u)
  } finally {
    await Promise.all([a.close(), b.close()])
    await Promise.all([
      rm(left.root, { recursive: true, force: true }),
      rm(right.root, { recursive: true, force: true }),
    ])
  }
})

test('a repeated cached helper import cannot relabel evaluated configuration with newer bytes', async () => {
  const { root, config, sourcePath } = await fixture()
  await writeFile(
    config,
    `import naming from './helper.mjs'
import {writeFile} from 'node:fs/promises'
await writeFile(new URL('./helper.mjs', import.meta.url), "export default {resultColumns: 'preserve'}")
await import('./helper.mjs')
export default {schema: ['schema.sql'], naming, imports: ${JSON.stringify(imports)}}`
  )
  const project = await openQueryProject(config)
  try {
    await assert.rejects(project.compile(sourcePath, 'select display_name from widget'), /input changed/u)
  } finally {
    await project.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('package export changes invalidate configuration and unchanged revisions have stable identities', async () => {
  const { root, config, sourcePath } = await fixture()
  const helper = join(root, 'node_modules', 'config-helper')
  await mkdir(helper, { recursive: true })
  const manifest = join(helper, 'package.json')
  await writeFile(manifest, JSON.stringify({ type: 'module', exports: './camel.mjs' }))
  await writeFile(join(helper, 'camel.mjs'), "export default {resultColumns: 'camelCase'}")
  await writeFile(join(helper, 'preserve.mjs'), "export default {resultColumns: 'preserve'}")
  await writeFile(
    config,
    `import naming from 'config-helper'; export default {schema: 'schema.sql', naming, imports: ${JSON.stringify(imports)}}`
  )
  const first = await openQueryProject(config, { configDependencies: [manifest] })
  try {
    const unchanged = await openQueryProject(config, { configDependencies: [manifest] })
    try {
      assert.equal(unchanged.configIdentity, first.configIdentity)
    } finally {
      await unchanged.close()
    }
    assert.ok(first.watchedFiles.includes(manifest))
    await writeFile(manifest, JSON.stringify({ type: 'module', exports: './preserve.mjs' }))
    await assert.rejects(first.compile(sourcePath, 'select display_name from widget'), /input changed/u)
    const next = await openQueryProject(config, { configDependencies: [manifest] })
    try {
      assert.notEqual(next.configIdentity, first.configIdentity)
      assert.match(await next.compile(sourcePath, 'select display_name from widget'), /readonly display_name: string/u)
    } finally {
      await next.close()
    }
  } finally {
    await first.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('disconnecting during configuration evaluation retires the startup worker', { timeout: 15000 }, async () => {
  const { root, config } = await fixture()
  await writeFile(
    config,
    "import {writeFile} from 'node:fs/promises'; await writeFile(new URL('./started', import.meta.url), 'started'); await new Promise(() => {}); export default {}"
  )
  const watcher = watch(root)
  const started = new Promise<void>((accept) =>
    watcher.on('change', (_event, filename) => {
      if (filename === 'started') accept()
    })
  )
  const worker = fork(new URL('../src/query-worker.js', import.meta.url), [config], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    execArgv: [],
  })
  const exited = once(worker, 'exit')
  try {
    await started
    worker.disconnect()
    const [code] = await exited
    assert.equal(code, 0)
  } finally {
    watcher.close()
    worker.kill('SIGKILL')
    await rm(root, { recursive: true, force: true })
  }
})

test('different module URLs cannot retain two source revisions under one dependency identity', async () => {
  const { root, config } = await fixture()
  await writeFile(
    config,
    `import naming from './helper.mjs'
import {writeFile} from 'node:fs/promises'
await writeFile(new URL('./helper.mjs', import.meta.url), "export default {resultColumns: 'preserve'}")
await import('./helper.mjs?fresh')
export default {schema: 'schema.sql', naming, imports: ${JSON.stringify(imports)}}`
  )
  try {
    await assert.rejects(openQueryProject(config), /dependency changed while evaluating/u)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('fresh projects preserve imported naming configuration and include helper source in identity', async () => {
  const { root, config, sourcePath } = await fixture()
  const helper = join(root, 'helper.mjs')
  const namingSource = (naming: string) => `const spelling = '${naming}'; export default {resultColumns: spelling}`
  await writeFile(helper, namingSource('camelCase'))
  const first = await openQueryProject(config)
  try {
    assert.match(await first.compile(sourcePath, 'select display_name from widget'), /readonly displayName: string/u)
    await writeFile(helper, namingSource('preserve'))
    await assert.rejects(first.compile(sourcePath, 'select display_name from widget'), /input changed/u)
    const next = await openQueryProject(config)
    try {
      assert.notEqual(next.configIdentity, first.configIdentity)
      assert.match(await next.compile(sourcePath, 'select display_name from widget'), /readonly display_name: string/u)
    } finally {
      await next.close()
    }
  } finally {
    await first.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('canceling startup terminates an uncooperative configuration worker', { timeout: 15000 }, async () => {
  const { root, config } = await fixture()
  await writeFile(
    config,
    "import {writeFile,rename} from 'node:fs/promises'; process.removeAllListeners('disconnect'); process.on('SIGTERM',()=>{}); setInterval(()=>{},1000); await writeFile(new URL('./pid.tmp',import.meta.url),String(process.pid)); await rename(new URL('./pid.tmp',import.meta.url),new URL('./started',import.meta.url)); await new Promise(()=>{}); export default {}"
  )
  const watcher = watch(root)
  const started = new Promise<void>((accept) =>
    watcher.on('change', (_event, filename) => {
      if (filename === 'started') accept()
    })
  )
  const controller = new AbortController()
  const dependency = join(root, 'settings.json')
  await writeFile(dependency, '{}')
  const opening = openQueryProject(config, { signal: controller.signal, configDependencies: [dependency] })
  const canceled = assert.rejects(opening, (error) => {
    assert.ok(error instanceof QueryProjectError)
    assert.match(error.message, /opening was canceled/u)
    assert.ok(error.watchedFiles.includes(dependency))
    return true
  })
  try {
    await started
    const pid = Number(await readFile(join(root, 'started'), 'utf8'))
    assert.ok(Number.isSafeInteger(pid) && pid > 0)
    controller.abort()
    await canceled
    assert.throws(() => process.kill(pid, 0), /ESRCH/u)
  } finally {
    controller.abort()
    watcher.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('package aliases include root export manifests below nested package scopes', async () => {
  const { root, config, sourcePath } = await fixture()
  const helper = join(root, 'node_modules', 'config-helper')
  await mkdir(join(helper, 'lib'), { recursive: true })
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', imports: { '#naming': 'config-helper' } })
  )
  const manifest = join(helper, 'package.json')
  await writeFile(manifest, JSON.stringify({ type: 'module', exports: './lib/camel.mjs' }))
  await writeFile(join(helper, 'lib', 'package.json'), JSON.stringify({ type: 'module' }))
  await writeFile(join(helper, 'lib', 'camel.mjs'), "export default {resultColumns:'camelCase'}")
  await writeFile(join(helper, 'lib', 'preserve.mjs'), "export default {resultColumns:'preserve'}")
  await writeFile(
    config,
    `import naming from '#naming'; export default {schema:'schema.sql',naming,imports:${JSON.stringify(imports)}}`
  )
  const first = await openQueryProject(config, { configDependencies: [join(root, 'package.json'), manifest] })
  try {
    assert.ok(first.watchedFiles.includes(manifest))
    await writeFile(manifest, JSON.stringify({ type: 'module', exports: './lib/preserve.mjs' }))
    await assert.rejects(first.compile(sourcePath, 'select display_name from widget'), /input changed/u)
    const next = await openQueryProject(config, { configDependencies: [join(root, 'package.json'), manifest] })
    try {
      assert.match(await next.compile(sourcePath, 'select display_name from widget'), /readonly display_name: string/u)
    } finally {
      await next.close()
    }
  } finally {
    await first.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('declared package metadata remains watched when Node returns no resolved module URL', async () => {
  const { root, config, sourcePath } = await fixture()
  const helper = join(root, 'node_modules', 'config-helper')
  await mkdir(helper, { recursive: true })
  const scope = join(root, 'package.json')
  await writeFile(scope, JSON.stringify({ type: 'module', imports: { '#naming': 'config-helper' } }))
  const manifest = join(helper, 'package.json')
  await writeFile(manifest, JSON.stringify({ type: 'module', exports: { './other': './helper.mjs' } }))
  await writeFile(join(helper, 'helper.mjs'), "export default {resultColumns:'preserve'}")
  await writeFile(
    config,
    `import naming from '#naming'; export default {schema:'schema.sql',naming,imports:${JSON.stringify(imports)}}`
  )
  const options = { configDependencies: [scope, manifest] }
  try {
    await assert.rejects(
      openQueryProject(config, options),
      (error) => error instanceof QueryProjectError && error.watchedFiles.includes(manifest)
    )
    await writeFile(manifest, JSON.stringify({ type: 'module', exports: './helper.mjs' }))
    const project = await openQueryProject(config, options)
    try {
      assert.match(
        await project.compile(sourcePath, 'select display_name from widget'),
        /readonly display_name: string/u
      )
    } finally {
      await project.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('handled missing ESM helpers remain valid configuration inputs and refresh when created', async () => {
  const { root, config, sourcePath } = await fixture()
  const helper = join(root, 'optional.mjs')
  await writeFile(
    config,
    `let naming = {resultColumns:'camelCase'};
try { naming = (await import('./optional.mjs')).default }
catch (error) { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error }
export default {schema:'schema.sql',naming,imports:${JSON.stringify(imports)}}`
  )
  const first = await openQueryProject(config)
  try {
    assert.ok(first.watchedFiles.includes(helper))
    assert.match(await first.compile(sourcePath, 'select display_name from widget'), /readonly displayName: string/u)
    await writeFile(helper, "export default {resultColumns:'preserve'}")
    await assert.rejects(first.compile(sourcePath, 'select display_name from widget'), /input changed/u)
    const next = await openQueryProject(config)
    try {
      assert.notEqual(next.configIdentity, first.configIdentity)
      assert.match(await next.compile(sourcePath, 'select display_name from widget'), /readonly display_name: string/u)
    } finally {
      await next.close()
    }
  } finally {
    await first.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('project verification reports same-size edits in input order even with restored timestamps', async () => {
  const { root, config, sourcePath } = await fixture()
  const second = join(root, 'second.typed.sql')
  const helper = join(root, 'helper.mjs')
  const schema = join(root, 'schema.sql')
  const sql = 'select 1 as value'
  const timestamp = new Date('2025-01-01T00:00:00Z')
  const write = async (path: string, text: string) => {
    await writeFile(path, text)
    await utimes(path, timestamp, timestamp)
  }
  await write(sourcePath, sql)
  await write(second, sql)
  const project = await openQueryProject(config)
  try {
    const snapshot = await project.analyzeProject()
    await write(sourcePath, 'select 2 as value')
    await write(second, 'select 3 as value')
    await assert.rejects(project.verify(snapshot), /SQL input changed.*findWidget\.typed\.sql$/u)
    await write(sourcePath, sql)
    await assert.rejects(project.verify(snapshot), /SQL input changed.*second\.typed\.sql$/u)
    await write(second, sql)
    await project.verify(snapshot)

    const original = await readFile(helper, 'utf8')
    await writeFile(helper, original + '\n')
    await rm(schema)
    await assert.rejects(project.sources(), /SQL configuration input changed.*helper\.mjs$/u)
    await writeFile(helper, original)
    await assert.rejects(project.sources(), /SQL configuration input changed.*schema\.sql$/u)
  } finally {
    await project.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('unexpected startup exits retain declared configuration watches', async () => {
  const { root, config } = await fixture()
  const dependency = join(root, 'settings.json')
  await writeFile(dependency, '{}')
  await writeFile(config, 'process.exit(3); export default {}')
  try {
    await assert.rejects(openQueryProject(config, { configDependencies: [dependency] }), (error) => {
      assert.ok(error instanceof QueryProjectError)
      assert.match(error.message, /worker exited/u)
      assert.ok(error.watchedFiles.includes(dependency))
      return true
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('public project snapshots expose runtime facts without outputs and reject forged or stale snapshots', async () => {
  const { root, config, sourcePath } = await fixture()
  const sql = 'select id, display_name from widget where id = :id'
  await writeFile(sourcePath, sql)
  const before = await readdir(root)
  const project = await openQueryProject(config)
  try {
    const buffer = await project.analyze(sourcePath, 'select 1 as value')
    assert.equal(buffer.source, sourcePath)
    assert.equal(buffer.exports.executor, 'default')
    const nullable = await project.analyze(sourcePath, '-- @bindNull id\nselect id from widget where id = :id')
    assert.deepEqual(nullable.parameters, [
      {
        name: 'id',
        propertyName: 'id',
        nullBinding: 'callerNullable',
        nullAdmission: 'accepts',
        nullAdmissionReasons: [],
      },
    ])
    assert.equal(buffer.descriptor.resultKind, 'one')
    assert.match(buffer.moduleText, /select 1 as value/u)
    const snapshot = await project.analyzeProject()
    assert.equal(snapshot.version, 3)
    assert.equal(snapshot.rootDir, root)
    assert.deepEqual(
      snapshot.inputs.filter((input) => input.role === 'sql').map((input) => input.path),
      [sourcePath]
    )
    assert.ok(snapshot.inputs.some((input) => input.path === config && input.role === 'config'))
    assert.ok(snapshot.inputs.some((input) => input.path === join(root, 'schema.sql') && input.role === 'schema'))
    const statement = snapshot.statements[0]
    assert.ok(statement)
    assert.equal(statement.exports.statement, 'findWidget')
    assert.deepEqual(statement.exports.types, ['FindWidgetParams', 'FindWidgetRow'])
    assert.equal(statement.descriptor.name, 'findWidget')
    assert.equal(statement.descriptor.resultKind, 'optional')
    assert.equal(statement.descriptor.resultRowMapping, 'positional')
    assert.deepEqual(statement.descriptor.parameterNames, ['id'])
    assert.equal(statement.parameters[0]?.nullBinding, 'nonNull')
    assert.equal(statement.parameters[0]?.name, 'id')
    assert.equal(statement.descriptor.columns[1]?.propertyName, 'displayName')
    const runtimeUrl = new URL('../src/adapters/node-postgres.js', import.meta.url).href
    const js = transpileModule(statement.moduleText.replace(imports.runtime, runtimeUrl), {
      compilerOptions: { module: ModuleKind.ESNext },
    }).outputText
    const loaded: unknown = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)
    assert.ok(loaded && typeof loaded === 'object')
    const actual: unknown = Reflect.get(loaded, statement.exports.statement)
    assert.equal(JSON.stringify(statement.descriptor), JSON.stringify(actual))
    assert.match(await project.catalog(), /export /u)
    assert.deepEqual(await readdir(root), before)
    await project.verify(snapshot)
    await assert.rejects(project.verify(structuredClone(snapshot)), /unchanged snapshot/u)
    let serialized = false
    const forged = {
      ...snapshot,
      statements: [],
      toJSON() {
        serialized = true
      },
    }
    await assert.rejects(project.verify(forged), /unchanged snapshot/u)
    assert.equal(serialized, false)
    const other = await openQueryProject(config)
    try {
      assert.equal(other.configIdentity, snapshot.configIdentity)
      await assert.rejects(other.verify(snapshot), /unchanged snapshot/u)
    } finally {
      await other.close()
    }
    const pendingVerification = project.verify(snapshot)
    assert.throws(() => Object.assign(statement.descriptor, { resultKind: 'many' }), TypeError)
    assert.throws(() => Object.assign(statement.descriptor.columns, { 0: {} }), TypeError)
    const sqlInput = snapshot.inputs.find((input) => input.role === 'sql')
    assert.ok(sqlInput)
    assert.throws(() => Object.assign(sqlInput, { sha256: 'forged' }), TypeError)
    await pendingVerification
    await writeFile(sourcePath, 'select 2')
    await assert.rejects(project.verify(snapshot), /SQL input changed/u)
    await writeFile(sourcePath, sql)
    await writeFile(join(root, 'another.typed.sql'), 'select 1')
    await assert.rejects(project.verify(snapshot), /inventory changed/u)
    await rm(join(root, 'another.typed.sql'))
    await writeFile(join(root, 'helper.mjs'), "export default {resultColumns: 'preserve'}")
    await assert.rejects(project.verify(snapshot), /input changed/u)
    await project.close()
    await assert.rejects(project.verify(snapshot), /closed/u)
  } finally {
    await project.close()
    await assert.rejects(project.catalog(), /closed/u)
    await rm(root, { recursive: true, force: true })
  }
})

test('generated file discovery visits nested matches before later siblings across suffixes', async () => {
  const { root } = await fixture()
  const nested = join(root, 'a', 'deep', 'z.typed.sql.ts')
  const adjacent = join(root, 'b', 'a.typed-sql.ts')
  const sibling = join(root, 'b.typed-sql.ts')
  const last = join(root, 'c', 'a.typed.sql.ts')
  try {
    await mkdir(join(root, 'a', 'deep'), { recursive: true })
    await mkdir(join(root, 'b'))
    await mkdir(join(root, 'c'))
    for (const path of [last, sibling, adjacent, nested]) await writeFile(path, '')
    await writeFile(join(root, 'a', 'unrelated.ts'), '')
    const config = resolveConfig({ rootDir: root, schema: 'schema.sql' })
    assert.deepEqual(await findTypedSqlFiles(config, ['.typed-sql.ts', '.typed.sql.ts']), [
      nested,
      adjacent,
      sibling,
      last,
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test(
  'source inventory reports errors in depth-first order when multiple directories are unreadable',
  { skip: process.platform === 'win32' || process.getuid?.() === 0 },
  async () => {
    const { root } = await fixture()
    const nested = join(root, 'a', 'locked')
    const sibling = join(root, 'b')
    await mkdir(nested, { recursive: true })
    await mkdir(sibling)
    try {
      await chmod(nested, 0)
      await chmod(sibling, 0)
      const config = resolveConfig({ rootDir: root, schema: 'schema.sql' })
      await assert.rejects(findTypedSqlFiles(config, ['.typed.sql']), { code: 'EACCES', path: nested })
    } finally {
      await chmod(nested, 0o755)
      await chmod(sibling, 0o755)
      await rm(root, { recursive: true, force: true })
    }
  }
)

test('source inventory keeps the first include alias and rescans overlapping roots', async () => {
  const { root, config, sourcePath } = await fixture()
  const nested = join(root, 'queries', 'nested')
  const alias = join(root, 'z-link')
  await mkdir(nested, { recursive: true })
  await symlink(nested, alias, 'dir')
  await writeFile(config, "export default {schema:'schema.sql',include:['z-link','queries','.','queries/nested']}")
  await writeFile(join(nested, '猫.typed.sql'), 'select 1')
  await writeFile(sourcePath, 'select 2')
  for (const ignored of ['dist', '.hidden']) {
    await mkdir(join(root, ignored))
    await writeFile(join(root, ignored, 'ignored.typed.sql'), 'select 3')
  }
  await symlink(join(root, 'dist'), join(root, 'linked'), 'dir')
  await symlink(sourcePath, join(root, 'link.typed.sql'), 'file')

  const project = await openQueryProject(config)
  try {
    assert.deepEqual(await project.sources(), [sourcePath, join(alias, '猫.typed.sql')])
    await rm(sourcePath)
    await writeFile(join(nested, 'added.typed.sql'), 'select 4')
    assert.deepEqual(await project.sources(), [join(alias, 'added.typed.sql'), join(alias, '猫.typed.sql')])
    await rm(alias)
    await writeFile(alias, 'no longer a directory')
    await assert.rejects(project.sources(), /ENOTDIR/u)
  } finally {
    await project.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('source inventory does not analyze invalid saved SQL and supports unsaved buffers', async () => {
  const { root, config, sourcePath } = await fixture()
  await writeFile(sourcePath, 'invalid saved SQL')
  const project = await openQueryProject(config)
  try {
    assert.equal(project.rootDir, root)
    assert.deepEqual(project.include, [root])
    assert.deepEqual(await project.sources(), [sourcePath])
    await assert.rejects(project.analyzeProject())
    assert.match((await project.analyze(sourcePath, 'select 1 as value')).moduleText, /resultKind: 'one'/u)
    assert.match(
      (await project.analyze(join(root, 'draft.typed.sql'), 'select 2 as value')).moduleText,
      /resultKind: 'one'/u
    )
  } finally {
    await project.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('late configuration imports reject analysis even when the import rejection is caught', async () => {
  const { root, config, sourcePath } = await fixture()
  await writeFile(join(root, 'late.mjs'), 'export const value = 1')
  await writeFile(
    config,
    `setTimeout(() => { void import('./late.mjs').catch(() => {}) }, 0); export default {schema:'schema.sql',imports:${JSON.stringify(imports)}}`
  )
  const project = await openQueryProject(config)
  try {
    await assert.rejects(project.analyze(sourcePath, 'select id from widget'), /late import/u)
    await assert.rejects(project.analyzeProject(), /late import/u)
    await writeFile(join(root, 'late.mjs'), 'export const value = 2')
    await assert.rejects(project.compile(sourcePath, 'select id from widget'), /late import/u)
  } finally {
    await project.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('configuration dependencies reject CommonJS modules', async () => {
  const { root, config } = await fixture()
  await writeFile(join(root, 'helper.cjs'), 'module.exports = {}')
  await writeFile(
    config,
    `import helper from './helper.cjs'; export default {schema:'schema.sql',imports:${JSON.stringify(imports)},naming:helper}`
  )
  try {
    await assert.rejects(openQueryProject(config), /must use ESM/u)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('source inventory does not initialize the schema database', async () => {
  const { root, config, sourcePath } = await fixture('invalid schema SQL')
  await writeFile(sourcePath, 'select 1 as value')
  const project = await openQueryProject(config)
  try {
    assert.deepEqual(await project.sources(), [sourcePath])
    await assert.rejects(project.compile(sourcePath, 'select 1 as value'), /syntax error/u)
    await assert.rejects(project.catalog(), /syntax error/u)
  } finally {
    await project.close()
    await rm(root, { recursive: true, force: true })
  }
})
