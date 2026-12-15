#!/bin/sh
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$root"
manager=$(node -p "require('./package.json').packageManager")
packs="$root/artifacts/npm-pack/migrate"
tsrs="$root/packages/migrate/node_modules/.bin/tsrs"
rm -rf "$packs"
mkdir -p "$packs"
(cd packages/migrate && pnpm pack --pack-destination "$packs")
set -- "$root"/artifacts/npm-pack/postgres-typed-sql/*.tgz "$packs"/*.tgz
test "$#" -eq 2 && test -f "$1" && test -f "$2" || exit 1
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
consumer="$work/npm"
mkdir "$consumer" "$work/pnpm"
cd "$consumer"
printf '%s\n' '{"private":true,"type":"module"}' >package.json
npm install --ignore-scripts --no-audit --no-fund "$1" "$2"

# A clean workspace links binaries before dist exists. The packed consumer
# and the workspace command must run the same compiler after the build.
"$root/packages/migrate/node_modules/.bin/postgres-typed-sql" --help > "$work/local-help"
node_modules/.bin/postgres-typed-sql --help > "$work/installed-help"
cmp "$work/local-help" "$work/installed-help"
cat > consumer.mts <<'TYPES'
import {openPreview, activate, status, adopt, apply, retain, type Artifact, type Controller, type Deployment, type Revision} from 'postgres-typed-sql-migrate'
export async function takeover(input:Deployment):Promise<Artifact> {
  if ((await adopt(input)).status==='pending') await apply(input)
  return retain(input.artifact)
}
export async function inspect(root:string,input:Deployment,controller:Controller) {
  const session = await openPreview(root)
  try {
    const revision:Revision = await session.refresh()
    if ((await status(input)).status==='complete') await activate(input,1,controller)
    return revision.compilation?.prepared?.sources
  } finally { await session.close() }
}
TYPES
"$tsrs" --strict --noEmit --target ES2022 --module nodenext consumer.mts
node "$root/tools/workspace/installed-migrate.mjs" "$consumer" "$1" "$2"

# pnpm isolates dependencies. A regular semver dependency can silently
# fetch a second compiler even when the caller supplies both tarballs.
cd "$work/pnpm"
cp "$1" compiler.tgz
cp "$2" migrate.tgz
cp "$consumer/consumer.mts" .
cat >package.json <<MANIFEST
{
  "private": true,
  "packageManager": "$manager",
  "type": "module",
  "dependencies": {
    "postgres-typed-sql": "file:./compiler.tgz",
    "postgres-typed-sql-migrate": "file:./migrate.tgz"
  }
}
MANIFEST
pnpm install --ignore-scripts --strict-peer-dependencies --prefer-offline
"$tsrs" --strict --noEmit --target ES2022 --module nodenext consumer.mts
node --input-type=module <<'PAIR'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
const consumer = createRequire(import.meta.url)
const migrate = createRequire(consumer.resolve('postgres-typed-sql-migrate'))
for (const api of ['postgres-typed-sql/project', 'postgres-typed-sql/reader']) {
  assert.equal(migrate.resolve(api), consumer.resolve(api))
}
const run = (...args) => JSON.parse(execFileSync('node_modules/.bin/pts-migrate', [...args, '--json'], {encoding:'utf8'}))
const { file } = run('new', 'widgets')
await writeFile(file,'CREATE TABLE widgets(id integer PRIMARY KEY);')
await writeFile('get.typed.sql','SELECT id FROM widgets WHERE id=:id')
const revision = run('refresh')
assert.equal(revision.queries, 1)
assert.deepEqual(run('check'),revision)
console.log('pnpm consumer and migration CLI used the same installed compiler.')
PAIR
