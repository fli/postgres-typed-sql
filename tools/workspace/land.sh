#!/bin/sh
# Only the checked, linear candidate may advance main. Release evidence is
# produced separately by the push workflow for that exact commit.
set -eu
root=$(git rev-parse --show-toplevel)
cd "$root"
test "$#" -eq 0 || { echo 'Usage: mise run land' >&2; exit 2; }

clean() {
  dirty=$(git status --porcelain --untracked-files=all)
  test -z "$dirty" || {
    echo 'Commit or save your changes before landing.' >&2
    exit 1
  }
  for state in rebase-merge rebase-apply MERGE_HEAD REVERT_HEAD CHERRY_PICK_HEAD sequencer; do
    path=$(git rev-parse --git-path "$state")
    if test -e "$path"; then
      echo 'Finish the current Git operation before landing.' >&2
      exit 1
    fi
  done
}

fetch_main() {
  git fetch -q --no-tags origin refs/heads/main:refs/remotes/origin/main || return 1
  git rev-parse origin/main
}

clean
base=$(fetch_main)
for _ in 1 2 3 4; do
  common=$(git merge-base HEAD "$base")
  if test "$(git rev-parse HEAD)" = "$common"; then
    echo "Already integrated into $base."
    exit 0
  fi
  merges=$(git rev-list --merges -1 "$common"..HEAD)
  if test -n "$merges"; then
    echo 'Submit linear commits or use a pull request.' >&2
    exit 1
  fi
  if test "$common" != "$base"; then
    if ! git -c rebase.autoSquash=false rebase --no-update-refs --no-autostash --no-rebase-merges --onto "$base" "$common"; then
      git rebase --abort
      echo 'Resolve the overlap with origin/main before landing.' >&2
      exit 1
    fi
  fi
  candidate=$(git rev-parse HEAD)
  test "$candidate" != "$base" || exit 0
  git merge-base --is-ancestor "$base" "$candidate"
  messages=$(git log --format=%B "$base".."$candidate")
  if printf '%s\n' "$messages" | grep -Eiq '\[(skip ci|ci skip|no ci|skip actions|actions skip)\]|^skip-checks:[[:space:]]*true'; then
    echo 'Remove the skip directive so CI can qualify the packages.' >&2
    exit 1
  fi
  git diff --check "$base" "$candidate"
  log=$(git rev-parse --git-path land-check.log)
  if ! mise run check >"$log" 2>&1; then
    tail -60 "$log" >&2
    echo "Check failed. Full log in $log." >&2
    exit 1
  fi
  clean
  test "$(git rev-parse HEAD)" = "$candidate" || { echo 'HEAD changed during checks.' >&2; exit 1; }
  if git push origin "$candidate:refs/heads/main"; then
    echo "Landed $candidate. Follow the main CI run for package qualification."
    exit 0
  fi
  clean
  test "$(git rev-parse HEAD)" = "$candidate" || exit 1
  next=$(fetch_main)
  test "$next" != "$base" || exit 1
  git merge-base --is-ancestor "$base" "$next"
  if git merge-base --is-ancestor "$candidate" "$next"; then exit 0; fi
  base=$next
done
echo 'Main is still moving. Retry mise run land.' >&2
exit 1
