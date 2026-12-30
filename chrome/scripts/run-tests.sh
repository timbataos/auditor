#!/usr/bin/env bash
# Serial, time-bounded test runner for the 1.3 candidate.
#   scripts/run-tests.sh [unit|desktop|service|smoke|toolbar|tx|v13|upgrade|all]...
#
# CPU pinning: FFmpeg and Chromium size their thread pools by CPU count. Under
# a low cgroup pids.max (256 here) on a 56-core host they fail with
# "pthread_create() failed" or abort. taskset only narrows our own affinity.
set -u
CHROME_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REPO="$(dirname "$CHROME_DIR")"
OUT="$CHROME_DIR/test-output"
PY="${AUDITOR_PY:-$REPO/.venv/bin/python}"
export AUDITOR_PY="$PY" PYTHONDONTWRITEBYTECODE=1
mkdir -p "$OUT"
PIN=()
command -v taskset >/dev/null && PIN=(taskset -c "0-$(( ${TEST_CPUS:-4} - 1 ))")

rc=0
run() { # name seconds dir command...
  local name=$1 secs=$2 dir=$3; shift 3
  ( cd "$dir" && "${PIN[@]}" timeout -k 10 "$secs" "$@" ) >"$OUT/$name.log" 2>&1
  local code=$?
  echo "$name exit=$code log=$OUT/$name.log"
  [ $code -eq 0 ] || rc=1
}

[ $# -gt 0 ] || set -- unit
[ "$1" = all ] && set -- unit desktop service smoke toolbar tx v13 upgrade
for what in "$@"; do
  case $what in
    unit)    run unit 300 "$CHROME_DIR" node --test --test-concurrency=1 'tests/unit/*.test.mjs' ;;
    desktop) run desktop 300 "$REPO" "$PY" -m pytest -q -p no:cacheprovider tests ;;
    service) run service 300 "$REPO/transcribe-service" "$PY" -m pytest -q -p no:cacheprovider tests/test_api.py ;;
    smoke)   run smoke 300 "$CHROME_DIR" node tests/smoke/smoke.mjs ;;
    toolbar) run toolbar 300 "$CHROME_DIR" node tests/smoke/toolbar-smoke.mjs ;;
    tx)      run tx 300 "$CHROME_DIR" node tests/smoke/transcribe-smoke.mjs ;;
    v13)     run v13 300 "$CHROME_DIR" node tests/smoke/v13-smoke.mjs ;;
    upgrade) run upgrade 300 "$CHROME_DIR" node tests/smoke/upgrade-smoke.mjs ;;
    *) echo "unknown suite: $what" >&2; exit 2 ;;
  esac
done
exit $rc
