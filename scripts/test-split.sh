#!/bin/sh
# The test suite in two parts, because three files check wall-clock budgets and fail under load or under coverage
# instrumentation without any regression (CLAUDE.md, "Known gaps and notes"):
#   sh scripts/test-split.sh main       every test file except the timing ones, in parallel as `npm test` does
#   sh scripts/test-split.sh timing     the timing files, one process at a time, so nothing else competes for the CPU
#   sh scripts/test-split.sh coverage   `main` with Node's built-in coverage of src/ (a threshold is not set)
# `npm test` still runs every file together. The CI workflow runs `main`, then `timing`, as two steps once Actions is on; both fail the build.
set -eu
cd "$(dirname "$0")/.."

TIMING="measure-limits trace-perf regex-sonar-pins"
mode="${1:-}"

main_files() {
  for f in test/*.test.ts; do
    name="$(basename "$f" .test.ts)"
    skip=0
    for t in $TIMING; do [ "$name" = "$t" ] && skip=1; done
    [ "$skip" -eq 0 ] && printf '%s\n' "$f"
  done
  return 0
}

case "$mode" in
  main)
    # shellcheck disable=SC2046
    exec node --import tsx --test --test-reporter=spec $(main_files)
    ;;
  coverage)
    # shellcheck disable=SC2046
    exec node --import tsx --test --experimental-test-coverage --test-coverage-include="src/**/*.ts" --test-reporter=spec $(main_files)
    ;;
  timing)
    for t in $TIMING; do
      echo "timing check: test/$t.test.ts"
      node --import tsx --test --test-reporter=spec "test/$t.test.ts"
    done
    ;;
  *)
    echo "usage: sh scripts/test-split.sh main|timing|coverage" >&2
    exit 2
    ;;
esac
