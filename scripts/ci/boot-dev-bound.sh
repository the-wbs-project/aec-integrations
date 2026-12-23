#!/usr/bin/env bash
# Boot `pnpm dev:bound` (API + SSR Workers) in the background and wait until
# /api/health answers 200 through the SSR Worker on :8788 (AECI-2409).
#
# Wait on /api/health, not `/`: it proxies through the `env.API` service
# binding and answers 200 only once the binding is up and the database
# answers `SELECT 1`. The SSR Worker answers 503 until then.
#
# The wait is wall-clock seconds. Before AECI-2409 each workflow counted loop
# passes, and a pass is a curl of up to 2 s plus a 1 s sleep, so "within 90s"
# was not seconds. Run `.github/actions/local-postgres` first (AECI-2632 draft;
# was local-d1): with the migrations out of the boot, the boot is seeds plus
# `wrangler dev` start, well inside 90 s.
#
# Usage: bash scripts/ci/boot-dev-bound.sh [timeout-seconds]   (default 90)
# The server log is dev-bound.log in the working directory; its last 200 lines
# print on a timeout.
set -uo pipefail

timeout_s="${1:-90}"
log=dev-bound.log

nohup pnpm dev:bound > "$log" 2>&1 &
start=$SECONDS
while (( SECONDS - start < timeout_s )); do
  if curl -fs -o /dev/null --max-time 2 http://localhost:8788/api/health; then
    echo "dev:bound healthy after $((SECONDS - start))s"
    exit 0
  fi
  sleep 1
done
echo "::error::dev:bound did not become healthy on :8788 within ${timeout_s}s"
tail -200 "$log"
exit 1
