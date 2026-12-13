#!/bin/sh
# Run locally on a Docker host. Only the public build and the synthetic harness
# enter the offline container. Memory includes every worker and its page cache.
set -eu
cd "$(dirname "$0")/../.."
image=${IMAGE:-node:26.13.0-trixie-slim}
for limits in 2:2 4:2 4:4; do
  cpus=${limits%:*}
  memory=${limits#*:}
  printf 'Linux CPUs=%s, memory=%s GiB\n' "$cpus" "$memory"
  docker run --rm --network none --cpus="$cpus" --memory="${memory}g" --memory-swap="${memory}g" \
    -e WORKERS="$cpus" -e COUNT="${COUNT:-1000}" -e SAMPLES="${SAMPLES:-8}" \
    -v "$PWD/dist:/pkg/dist:ro" -v "$PWD/package.json:/pkg/package.json:ro" \
    -v "$PWD/scripts/benchmark-incremental.mjs:/pkg/scripts/benchmark-incremental.mjs:ro" \
    -w /pkg "$image" sh -ec '
      trap "cat /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory.events" EXIT
      node scripts/benchmark-incremental.mjs "$COUNT" "$SAMPLES"
    '
done
