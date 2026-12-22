import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function verifyResultChecks(root, config) {
  const write = (file, text) => writeFile(join(root, file), text)
  const declarations = `import { renameWidget } from './renameWidget.typed.sql'
import { decide as handle } from './handler.mjs'
import type { Database, ReadResult, WriteResult } from 'postgres-typed-sql/runtime'
declare const db: Database
const run = db.execute
const params = { code: 'blue', newLabel: 'Blue' }
declare function log(result: unknown): void
declare const enabled: boolean
declare const optional: { run?(): Promise<WriteResult<number>> }
declare function mapped(): Promise<Readonly<WriteResult<number>>>
declare function nullable(): Promise<WriteResult<number> | null>
declare function similar(): Promise<{ kind: 'completed', value: number, cleanupErrors?: [] }>
declare function read(): Promise<ReadResult<number>>
export const save = () => run(renameWidget, params)
export async function forward(){ return await save() }
export const map = async () => handle(await forward())
export const chain = () => save().then(handle)
await similar()
`
  await write(
    'handler.mts',
    `import type { WriteResult } from 'postgres-typed-sql/runtime'
export function decide<T>(outcome: WriteResult<T>){ return outcome.kind }
`
  )
  const discards = [
    'save()',
    'void save()',
    'await db.execute(renameWidget, params)',
    'void await run(renameWidget, params)',
    'await forward()',
    'await read()',
    'await optional.run?.()',
    'await mapped()',
    'await nullable()',
    'await (forward() as Promise<unknown>)',
    ';(await save()) as unknown',
    'enabled && await save()',
    'enabled ? await save() : undefined',
    'void [await read()]',
    'await Promise.all([save(), read()])',
    'const [first] = await Promise.all([save(), read()])',
    'const [,second] = await Promise.all([save(), read()])',
  ]
  const violations = [
    'log(await save())',
    'const result = await save()',
    'await save().then(() => undefined)',
    'await save()',
    'void forward()',
    'async function shadow(handle: (input: unknown) => void){ handle(await save()) }',
    'async function erased(): Promise<unknown> { return save() }',
    ';[1].forEach(async () => save())',
  ]
  await write('approved.mts', declarations)
  await write(
    'discards.mts',
    declarations +
      discards.join('\n') +
      `
const [left, right] = await Promise.all([save(), read()])
const [head, ...tail] = await Promise.all([save(), read(), save()])
handle(left)
log([right, head, tail, first, second])
`
  )
  await write('policy.mts', declarations + violations.join('\n'))
  await write('checks.json', JSON.stringify({ ...config, files: ['approved.mts', 'discards.mts', 'policy.mts'] }))
  const check = (...args) => {
    const result = spawnSync(
      process.execPath,
      [join(root, 'node_modules/postgres-typed-sql/dist/cli.js'), 'check-results', '--project', 'checks.json', ...args],
      { cwd: root, encoding: 'utf8', timeout: 60_000 }
    )
    if (result.error) throw result.error
    return result
  }
  const permission = check()
  assert.equal(permission.status, 1)
  assert.match(permission.stderr, /TS18068/u)
  const allow = ['--runExternalCode', '--handler', 'handler.mts#decide']
  const pass = check(...allow, '--include', 'approved.mts')
  assert.equal(pass.status, 0, pass.stderr)
  const start = declarations.split('\n').length
  for (const [file, lines, flags, message] of [
    ['discards.mts', discards, ['--runExternalCode'], 'Discarded SQL result'],
    ['policy.mts', violations, allow, 'Return the checked SQL result'],
  ]) {
    const result = check(...flags, '--include', file)
    assert.equal(result.status, 1, result.stderr)
    const reports = result.stderr.trim().split('\n')
    assert.equal(reports.length, lines.length, result.stderr)
    for (const [i, report] of reports.entries()) {
      assert.ok(report.startsWith(file + ':' + (start + i) + ':') && report.includes(message), report)
    }
  }
  const missing = check(...allow, '--include', 'typo')
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /No project sources match/u)
  const unknown = check('--runExternalCode', '--handler', 'handler.mts#typo')
  assert.equal(unknown.status, 1)
  assert.match(unknown.stderr, /callable export/u)
}
