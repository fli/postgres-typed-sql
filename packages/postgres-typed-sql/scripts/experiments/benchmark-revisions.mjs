// An opt-in differential check. The reference always uses a new, empty cache.
// Measure only the candidate. Compare complete outputs after stopping the clock.
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, rename, writeFile, readdir, appendFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { compileProject, openIncrementalProject } from '../../dist/project.js'

const count = Number(process.argv[2] ?? 100)
assert(Number.isSafeInteger(count) && count > 0)
const root = await realpath(await mkdtemp(join(tmpdir(), 'pts-compare-')))
const file = (name) => join(root, name)
const config = file('config.mjs')
const schema = file('schema.sql')
const projection = file('inner.typed.sql')
const query = file('lookup0.typed.sql')
const simple = 'select id from widget where id=:id'
const original = 'select 42 as value'
const base = `
  create table widget(id integer not null);
  create type mood as enum ('happy','sad');
  create domain widget_id as integer;
  create function public.inner_data() returns jsonb language sql as $$select '{}'::jsonb$$;
  create function public.outer_data() returns jsonb language sql as $$select '{}'::jsonb$$;
  create function public.describe_widget(bigint) returns bigint language sql as $$select $1$$;
`
const outputs = { analysis: true, catalog: true }
async function compare(name, expectedMisses) {
  const start = performance.now()
  const candidate = await compileProject(config, { outputs })
  const ms = performance.now() - start
  const { statements } = candidate.analysis
  await rename(file('cache'), file('saved'))
  const reference = await compileProject(config, { outputs })
  assert.equal(reference.metrics.analyzedStatements, statements.length)
  assert.deepEqual(candidate.analysis, reference.analysis, name)
  assert.equal(candidate.catalog, reference.catalog, name)
  assert.equal(candidate.revision, reference.revision, name)
  if (expectedMisses !== undefined) assert.equal(candidate.reuse.misses, expectedMisses, name)
  await rm(file('cache'), { recursive: true })
  await rename(file('saved'), file('cache'))
  process.stdout.write(
    JSON.stringify({ name, count: statements.length, ms: +ms.toFixed(2), ...candidate.reuse, ...candidate.metrics }) +
      '\n'
  )
  return candidate.revision
}

try {
  await writeFile(
    config,
    `export default {
    schema:'schema.sql', extensions:['pg_trgm'], cache:{deterministic:true,directory:'cache',schema:'incremental'},
    jsonbFunctionContracts:[
      {schema:'public',name:'inner_data',argumentTypes:[],returns:{projection:'inner.typed.sql'}},
      {schema:'public',name:'outer_data',argumentTypes:[],returns:{projection:'middle.typed.sql'}}
    ]
  }`
  )
  await writeFile(schema, base)
  await writeFile(projection, original)
  await writeFile(file('middle.typed.sql'), 'select public.inner_data() as nested')
  await writeFile(file('outer.typed.sql'), 'select public.outer_data() as result')
  await writeFile(file('star.typed.sql'), 'select * from widget')
  await writeFile(file('types.typed.sql'), "select 'happy'::mood as feeling, 42::widget_id as id")
  await writeFile(file('overload.typed.sql'), 'select public.describe_widget(1) as result')
  for (let i = 0; i < count; i++) await writeFile(file('lookup' + i + '.typed.sql'), simple)
  const initial = await compare('cold', count + 6)
  assert.equal(await compare('warm', 0), initial)
  await writeFile(projection, 'select 42 as renamed')
  await compare('transitive-projection', 3)
  await writeFile(projection, original)
  assert.equal(await compare('restore-projection', 0), initial)

  const live = await openIncrementalProject(config)
  const added = file('added.typed.sql')
  const moved = file('moved.typed.sql')
  try {
    await Promise.all([writeFile(added, 'select 4 as n'), writeFile(query, simple + '\n-- saved')])
    const start = performance.now()
    const result = await live.update({ changed: [added, query] })
    assert.equal(live.lastReuse.misses, 2)
    assert.equal(result.sources.length, count + 7)
    await rename(added, moved)
    await live.update({ changed: [moved], removed: [added] })
    await rm(moved)
    const saved = await live.update({ removed: [moved] })
    process.stdout.write(
      JSON.stringify({ name: 'batch-rename-remove', ms: +(performance.now() - start).toFixed(2) }) + '\n'
    )
    assert.equal(saved.sources.length, count + 6)
    assert.equal(await compare('restart-after-moves', 0), saved.revision)
  } finally {
    await live.close()
  }
  const journals = []
  for (const name of await readdir(file('cache'))) {
    const path = join(file('cache'), name)
    if (name.endsWith('.journal') && (await stat(path)).size) journals.push(path)
  }
  assert.equal(journals.length, 1)
  await appendFile(journals[0], 'incomplete')
  await compare('damaged-journal', 0)
  await writeFile(query, simple)
  assert.equal(await compare('restore-query', 0), initial)
  const extra = base + '\ncreate table public.unreferenced_items(id integer);'
  for (const [name, sql, misses] of [
    ['append-table', extra, 0],
    ['append-two-more', extra + '\ncreate table public.labels(id int); create table public.invoices(id int);', 0],
    ['add-column', base + 'alter table widget add column name text;', 1],
    // Adding an enum label also shifts object identifiers for three functions.
    ['change-enum', base.replace("'happy','sad'", "'happy','sad','curious'"), 4],
    ['change-domain', base.replace('as integer;', 'as bigint;'), 1],
    [
      'new-overload',
      base + 'create function public.describe_widget(integer) returns text language sql as $$select $1::text$$;',
      1,
    ],
    ['new-cast', base + 'create cast (mood as text) with inout as assignment;', 1],
    ['schema-comment', '-- dump\n' + base, 0],
  ]) {
    await writeFile(schema, sql)
    await compare(name, misses)
  }
  await writeFile(schema, base)
  assert.equal(await compare('restore-schema', 0), initial)
} finally {
  await rm(root, { recursive: true, force: true })
}
