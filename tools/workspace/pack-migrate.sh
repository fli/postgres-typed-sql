#!/bin/sh
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$root"
packs="$root/artifacts/npm-pack/migrate"
rm -rf "$packs"
mkdir -p "$packs"
(cd packages/migrate && pnpm pack --pack-destination "$packs")
set -- "$root"/artifacts/npm-pack/postgres-typed-sql/*.tgz "$packs"/*.tgz
test "$#" -eq 2 && test -f "$1" && test -f "$2" || exit 1
consumer=$(mktemp -d)
trap 'rm -rf "$consumer"' EXIT
cd "$consumer"
printf '%s\n' '{"private":true,"type":"module"}' >package.json
npm install --ignore-scripts --no-audit --no-fund "$1" "$2"
cat > consumer.mts <<'TYPES'
import {openPreview, activate, status, type Controller, type Deployment, type Revision} from '@postgres-typed-sql/migrate'
export async function inspect(root:string,input:Deployment,controller:Controller) {
  const session = await openPreview(root)
  try {
    const revision:Revision = await session.refresh()
    if ((await status(input)).status==='complete') await activate(input,1,controller)
    return revision.compilation?.prepared?.sources
  } finally { await session.close() }
}
TYPES
"$root/node_modules/.bin/tsc" --strict --noEmit --target ES2022 --module nodenext consumer.mts
node "$root/tools/workspace/installed-migrate.mjs" "$consumer" "$1" "$2"
