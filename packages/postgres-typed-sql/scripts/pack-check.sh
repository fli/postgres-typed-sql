#!/bin/sh
set -eu

project_root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
pack_dir="$project_root/../../artifacts/npm-pack/postgres-typed-sql"
consumer=$(mktemp -d)
trap 'rm -rf "$consumer"' EXIT
rm -rf "$pack_dir"
mkdir -p "$pack_dir"
cd "$project_root"
pnpm pack --pack-destination "$pack_dir"
set -- "$pack_dir"/*.tgz
test "$#" -eq 1 && test -f "$1" || exit 1
tarball=$(basename "$1")

cp -R "$project_root/test/consumer/." "$consumer/"
cd "$consumer"
npm install --ignore-scripts --no-audit --no-fund "$pack_dir/$tarball"

before=$(find node_modules -type f -exec shasum -a 256 {} \; | sort | shasum -a 256 | awk '{print $1}')
node smoke.mjs
node smoke.cjs
node "$project_root/../../tools/workspace/installed-compiler.mjs" "$consumer" "$pack_dir/$tarball"
"$project_root/node_modules/.bin/tsrs" --project tsconfig.json
"$project_root/node_modules/.bin/tsrs" --project tsconfig.runtime.json
node compiled/execute.mjs
after=$(find node_modules -type f -exec shasum -a 256 {} \; | sort | shasum -a 256 | awk '{print $1}')

if [ "$before" != "$after" ]; then
  echo 'The installed package modified files under node_modules while running.' >&2
  exit 1
fi

node -e "const p=require('./node_modules/postgres-typed-sql/package.json'); if (JSON.stringify(p).includes('workspace:')) throw new Error('unresolved workspace range'); for (const key of ['preinstall','install','postinstall','prepare']) if (p.scripts?.[key]) throw new Error('lifecycle script: '+key)"

if ! tar -tzf "$pack_dir/$tarball" | grep -Fx 'package/SECURITY.md' >/dev/null; then
  echo 'The npm tarball does not contain SECURITY.md.' >&2
  exit 1
fi

if tar -tzf "$pack_dir/$tarball" | grep -E '(^|/)source/|(^|/)test/|(^|/)engine/'; then
  echo 'The npm tarball contains publisher-only source.' >&2
  exit 1
fi

shasum -a 256 "$pack_dir/$tarball"
du -h "$pack_dir/$tarball"
