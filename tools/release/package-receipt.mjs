import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { URL } from 'node:url'

const [mode, directoryArg, commit, product = 'compiler'] = process.argv.slice(2)
if (!['compiler', 'migrate'].includes(product)) throw new Error('Unknown public package')
if (!['create', 'verify'].includes(mode) || !directoryArg || !/^[a-f0-9]{40}$/.test(commit ?? '')) {
  throw new Error(
    'Usage: node tools/release/package-receipt.mjs <create|verify> <directory> <commit-sha> [compiler|migrate]'
  )
}
const directory = resolve(directoryArg)
const packs = readdirSync(directory).filter((name) => name.endsWith('.tgz'))
if (packs.length !== 1) throw new Error('Expected exactly one package tarball')
const filename = packs[0]
const tarball = join(directory, filename)
const files = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' }).trim().split('\n')
if (files.filter((name) => name === 'package/package.json').length !== 1) {
  throw new Error('Expected exactly one package/package.json in tarball')
}
const metadata = JSON.parse(execFileSync('tar', ['-xOzf', tarball, 'package/package.json'], { encoding: 'utf8' }))
const compiler = JSON.parse(
  readFileSync(new URL('../../packages/postgres-typed-sql/package.json', import.meta.url), 'utf8')
)
const expected =
  product === 'compiler'
    ? compiler
    : JSON.parse(readFileSync(new URL('../../packages/migrate/package.json', import.meta.url), 'utf8'))
const name = product === 'compiler' ? 'postgres-typed-sql' : 'postgres-typed-sql-migrate'
if (expected.name !== name || expected.private || metadata.private)
  throw new Error('Only public packages can be released')
if (JSON.stringify(metadata).includes('workspace:')) throw new Error('Unresolved workspace range')
for (const deps of [metadata.dependencies, metadata.peerDependencies, metadata.optionalDependencies]) {
  if (Object.keys(deps ?? {}).some((name) => name.startsWith('@postgres-typed-sql/')))
    throw new Error('Private dependency in public package')
}
if (metadata.name !== expected.name || metadata.version !== expected.version) {
  throw new Error('Tarball package name or version does not match checkout')
}
if (product === 'migrate' && metadata.peerDependencies?.['postgres-typed-sql'] !== compiler.version)
  throw new Error('Expected an exact peer dependency on the tested compiler')
const receipt = {
  commit,
  name: metadata.name,
  version: metadata.version,
  filename: basename(filename),
  sha256: createHash('sha256').update(readFileSync(tarball)).digest('hex'),
}
const receiptPath = join(directory, 'receipt.json')
if (mode === 'create') {
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`)
} else {
  const recorded = JSON.parse(readFileSync(receiptPath, 'utf8'))
  for (const [key, value] of Object.entries(receipt)) {
    if (recorded[key] !== value) throw new Error(`Package receipt mismatch: ${key}`)
  }
  process.stdout.write(tarball)
}
