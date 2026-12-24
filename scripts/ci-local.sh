#!/bin/sh
# Run what CI runs, here, in about a minute: typecheck, lint, unused code,
# the three front ends' typechecks and builds, and every test file.
#
# It runs on the committed tree (HEAD), in a throwaway worktree with the
# example config, because that is what CI sees: the checkout's own tests
# read the live config.toml, and uncommitted changes are not pushed. Commit
# first, then run this before a push. Give a commit to check that instead.
#
#   bun run ci            # HEAD
#   sh scripts/ci-local.sh <commit>
set -u

ref=${1:-HEAD}

root=$(cd "$(dirname "$0")/.." && pwd)
if [ -n "$(git -C "$root" status --porcelain --untracked-files=no)" ]; then
  echo "note: uncommitted changes are not in this run (it checks $ref)"
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/edmund-ci.XXXXXX")
cleanup() {
  git -C "$root" worktree remove --force "$work" >/dev/null 2>&1
  rm -rf "$work"
}
trap cleanup EXIT INT TERM
git -C "$root" worktree add --quiet --detach "$work" "$ref" || exit 1

# The installs are the checkout's own: the lockfiles are the same.
ln -s "$root/node_modules" "$work/node_modules"
for app in web user-web ideation-template; do
  if [ -d "$root/dashboard/$app/node_modules" ]; then
    ln -s "$root/dashboard/$app/node_modules" "$work/dashboard/$app/node_modules"
  fi
done
cp "$work/config.example.toml" "$work/config.toml"
cd "$work" || exit 1

failed=0
step() {
  name=$1
  shift
  start=$(date +%s)
  if "$@" >"$work/step.log" 2>&1; then
    echo "ok    $name ($(($(date +%s) - start)) s)"
  else
    echo "FAIL  $name ($(($(date +%s) - start)) s)"
    # Which ones first: the end of the log can be any test's own output.
    LC_ALL=C grep -a -E '^\(fail\)|error:' "$work/step.log" | head -40
    tail -40 "$work/step.log"
    failed=1
  fi
}
frontend() { (cd "dashboard/$1" && bunx tsc --noEmit && bun run build); }

step "typecheck" bun run typecheck
step "lint" bun run lint
step "unused code" bun run knip
step "operator dashboard" frontend web
step "user portal" frontend user-web
step "ideation page template" frontend ideation-template
# Six workers: on the Mac mini (ten cores) six took 29 to 31 s and ten
# took 35 s, with the daemon running beside them.
step "tests" bun test --parallel=6 --only-failures \
  --timings="$root/node_modules/.cache/test-timings.json" --update-timings \
  ./tests/ ./integrations/

exit "$failed"
