import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { archiveIntegrity, compilerPeer, observePackage, registry, selectedPackage } from './publish.mjs'

// This job has no publishing permission. Exercise the same installed CLI,
// Git and PostgreSQL checks as CI, this time with npm's exact compiler.
const [, , directory, commit, output] = process.argv
const migration = selectedPackage(directory, commit, 'migrate')
const peer = compilerPeer()
const work = mkdtempSync(join(tmpdir(), 'pts-peer-'))
try {
  const run = (program, args) =>
    execFileSync(program, args, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  const filename = run('npm', [
    'pack',
    peer.name + '@' + peer.version,
    '--registry',
    registry,
    '--ignore-scripts',
    '--silent',
  ]).trim()
  if (filename !== peer.name + '-' + peer.version + '.tgz') throw new Error('Unexpected compiler archive')
  const compiler = join(work, filename)
  const integrity = archiveIntegrity(readFileSync(compiler))
  if ((await observePackage({ ...peer, integrity })) !== 'present') throw new Error('Compiler is not published')
  writeFileSync(join(work, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  run('npm', [
    'install',
    '--registry',
    registry,
    '--ignore-scripts',
    '--strict-peer-deps',
    '--no-audit',
    '--no-fund',
    compiler,
    migration.tarball,
  ])
  const exercise = fileURLToPath(new URL('../workspace/installed-migrate.mjs', import.meta.url))
  execFileSync(process.execPath, [exercise, work, compiler, migration.tarball], { stdio: 'inherit' })
  appendFileSync(output, `compiler=${integrity}\nmigration=${migration.integrity}\n`)
  process.stdout.write(`Verified ${migration.name}@${migration.version} with ${peer.name}@${peer.version} from npm.\n`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
