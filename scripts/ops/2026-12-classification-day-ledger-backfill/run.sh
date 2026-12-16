#!/usr/bin/env bash
set -euo pipefail

# Fill the classification-day ledger (`page_view_classification_days`, migration 0160) for
# days classified BEFORE it existed (AECI-940, DATABASE_SCHEMA.md §9.7a).
#
# Since 0160 the traffic classification writer (`classifyDay`) stores one ledger row per
# (day, classifier version) in the same batch as the rows it describes. Days classified
# earlier have none. `latestVersionPerDay` (apps/api/src/lib/admin-classification.ts)
# falls back to scanning `page_view_classifications` for such a day, so the answers are
# right before this runs. This script removes the fallback's cost, which is the old scan.
#
# WHAT IT WRITES: rows in `page_view_classification_days` only, derived from
# `page_view_classifications`. It never touches the classifications or `page_views`, and
# never deletes. Idempotent: the upsert keeps the greater timestamp, and a day that
# already has a ledger row is skipped. It writes 7 days per statement (`backfill.sql`)
# and repeats while `remaining.sql` says a day is left.
#
# HOW TO UNDO: the ledger is derived. `DELETE FROM page_view_classification_days;` puts
# every day back on the fallback, and the next nightly run writes its day again.
#
# Dry-run by default; `--apply` writes; production additionally needs `--allow-production`.
#
# USAGE (remote tiers need CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID):
#   scripts/ops/2026-12-classification-day-ledger-backfill/run.sh --env local
#   scripts/ops/2026-12-classification-day-ledger-backfill/run.sh --env staging --apply
#   scripts/ops/2026-12-classification-day-ledger-backfill/run.sh --env production --apply --allow-production

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
WRANGLER="$ROOT/apps/api/node_modules/.bin/wrangler"
CONFIG="$ROOT/apps/api/wrangler.jsonc"
BACKFILL_SQL="$HERE/backfill.sql"
PROJECTION_SQL="$HERE/projection.sql"
REMAINING_SQL="$HERE/remaining.sql"
CHECK_SQL="$HERE/check.sql"

# 400 days of retention is 58 chunks of 7. A loop that never empties means the statement
# is wrong. Stop rather than spin.
MAX_CHUNKS=100

usage() {
  echo "usage: run.sh --env <local|preview|staging|demo|production> [--apply] [--allow-production]" >&2
  exit 2
}

ENV_NAME=""
APPLY=0
ALLOW_PROD=0
while [ "${1:-}" != "" ]; do
  case "$1" in
    --env) ENV_NAME="${2:-}"; shift 2 ;;
    --env=*) ENV_NAME="${1#*=}"; shift ;;
    --apply) APPLY=1; shift ;;
    --allow-production) ALLOW_PROD=1; shift ;;
    -h|--help) usage ;;
    *) echo "unknown arg: $1" >&2; usage ;;
  esac
done

case "$ENV_NAME" in
  local|preview|staging|demo|production) ;;
  *) usage ;;
esac

if [ "$ENV_NAME" = "production" ] && [ "$APPLY" = "1" ] && [ "$ALLOW_PROD" != "1" ]; then
  echo "REFUSING: production writes need --allow-production." >&2
  exit 1
fi

[ -x "$WRANGLER" ] || { echo "missing wrangler at $WRANGLER (run pnpm install)" >&2; exit 1; }
for f in "$BACKFILL_SQL" "$PROJECTION_SQL" "$REMAINING_SQL" "$CHECK_SQL"; do
  [ -f "$f" ] || { echo "missing $f" >&2; exit 1; }
done
command -v node >/dev/null || { echo "missing node (needed to read wrangler's JSON)" >&2; exit 1; }

# `local` is the miniflare D1 that `pnpm db:migrate:local` writes (no --env, --local).
# Every other tier goes through its wrangler env block, by binding.
if [ "$ENV_NAME" = "local" ]; then
  d1() { (cd "$ROOT/apps/api" && "$WRANGLER" d1 execute DB --local --json --command "$1"); }
  TARGET="local D1 (aeci-app-preview, --local)"
else
  [ -n "${CLOUDFLARE_API_TOKEN:-}" ] || echo "warn: CLOUDFLARE_API_TOKEN is unset; wrangler will fall back to an interactive login." >&2
  d1() { "$WRANGLER" d1 execute DB --env "$ENV_NAME" --remote --json --config "$CONFIG" --command "$1"; }
  TARGET="DB binding, env $ENV_NAME (remote)"
fi

# `--command` takes one string; drop the `--` comment lines so the statement is all
# that is sent.
sql_of() { grep -v '^--' "$1"; }

# Preflight: migration 0160 must be applied to this tier first.
if ! d1 "SELECT count(*) FROM page_view_classification_days LIMIT 1;" >/dev/null 2>&1; then
  cat >&2 <<MSG
REFUSING: page_view_classification_days does not exist on $TARGET.

  Apply migration 0160 first. The deploy lane applies it before 'wrangler deploy';
  locally run 'pnpm --filter @aeci/api db:migrate:local'.

  Run this backfill AFTER the API Worker that writes the ledger is live on the tier, so
  no day is classified by an older Worker after its chunk ran.
MSG
  exit 1
fi

echo "== target: $TARGET"
echo "   mode:   $([ "$APPLY" = 1 ] && echo APPLY || echo DRY-RUN)"

echo
echo "-- projection (days to backfill, classified days, ledger rows) --"
d1 "$(sql_of "$PROJECTION_SQL")"

if [ "$APPLY" != "1" ]; then
  echo
  echo "DRY-RUN — nothing written. Re-run with --apply$([ "$ENV_NAME" = production ] && echo ' --allow-production') to write."
  exit 0
fi

echo
echo "-- backfill, in chunks of 7 days --"
STATEMENT="$(sql_of "$BACKFILL_SQL")"
REMAINING="$(sql_of "$REMAINING_SQL")"

# Reads one field of the first result row of wrangler's --json output.
first_field() {
  node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const out = JSON.parse(s); const r = Array.isArray(out) ? out[0] : out;
      const v = process.argv[1] === "changes" ? r?.meta?.changes : r?.results?.[0]?.[process.argv[1]];
      process.stdout.write(v === undefined || v === null ? "?" : String(v));
    });' "$1"
}

# The loop stops on remaining.sql, not on the change count, because local wrangler
# reports no `meta.changes`. The count is printed where the tier reports it.
chunk=0
while :; do
  more="$(d1 "$REMAINING" | first_field more)"
  case "$more" in
    0) break ;;
    1) ;;
    *) echo "could not read remaining.sql's answer ($more). Stopping." >&2; exit 1 ;;
  esac
  chunk=$((chunk + 1))
  if [ "$chunk" -gt "$MAX_CHUNKS" ]; then
    echo "STOPPING: $MAX_CHUNKS chunks and still writing. Read the projection before going on." >&2
    exit 1
  fi
  changed="$(d1 "$STATEMENT" | first_field changes)"
  echo "   chunk $chunk: $changed ledger rows written"
done
echo "   done after $chunk chunks"

echo
echo "-- projection after (days_to_backfill must read 0) --"
d1 "$(sql_of "$PROJECTION_SQL")"

echo
echo "-- parity check, last 35 days (no row is a pass) --"
d1 "$(sql_of "$CHECK_SQL")"

echo
echo "NEXT STEP — record the tier, the date and the totals above on AECI-940 and in"
echo "  DATABASE_SCHEMA.md §9.7a."
