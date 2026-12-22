import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(import.meta.dirname, '../..')
const run = (bin, args) => execFileSync(bin, args, { cwd: root, encoding: 'utf8' }).trim()

export function checkToolchain(expectedNode, packageManager, node, pnpm) {
  if (node !== expectedNode || packageManager.split('+')[0] !== 'pnpm@' + pnpm) {
    throw new Error('Workspace tools do not match .node-version and package.json. Run mise install.')
  }
}

function prepare() {
  const head = () => run('git', ['rev-parse', '--verify', 'HEAD'])
  const source = head()
  const node = process.versions.node
  const pnpm = run('pnpm', ['--version'])
  const read = (file) => readFileSync(resolve(root, file), 'utf8').trim()
  checkToolchain(read('.node-version'), JSON.parse(read('package.json')).packageManager, node, pnpm)

  // Let pnpm reconcile the frozen workspace. Native builds remain demand-driven.
  execFileSync('pnpm', ['setup:dependencies'], { cwd: root, stdio: ['ignore', 2, 2] })
  if (source !== head()) throw new Error('Workspace changed during preparation')
  process.stdout.write(JSON.stringify({ source, node, pnpm }) + '\n')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) prepare()
