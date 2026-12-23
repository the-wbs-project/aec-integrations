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
# Dry-run by default; `--apply` writes; production needs `--allow-production`, for a dry
# run too (the house rule of apps/api/scripts/lib/pg-script.ts: a production connection
# is always deliberate).
#
# POSTGRES (AECI-2636): the app database is Postgres. The script connects with psql as the
# app role, from AECI_PG_URL_<TIER>_APP (AECI_PG_URL_STAGING_APP for --env staging). The
# connection string is never printed. Each statement runs in its own transaction.
#
# USAGE (needs psql on PATH and the tier's AECI_PG_URL_<TIER>_APP exported):
#   scripts/ops/2026-12-classification-day-ledger-backfill/run.sh --env local
#   scripts/ops/2026-12-classification-day-ledger-backfill/run.sh --env staging --apply
#   scripts/ops/2026-12-classification-day-ledger-backfill/run.sh --env production --apply --allow-production

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKFILL_SQL="$HERE/backfill.sql"
PROJECTION_SQL="$HERE/projection.sql"
REMAINING_SQL="$HERE/remaining.sql"
CHECK_SQL="$HERE/check.sql"

# 400 days of retention is 58 chunks of 7. A loop that never empties means the statement
# is wrong. Stop rather than spin.
MAX_CHUNKS=100

usage() {
  echo "usage: run.sh --env <local|staging|demo|production> [--apply] [--allow-production]" >&2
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
  local|staging|demo|production) ;;
  *) usage ;;
esac

if [ "$ENV_NAME" = "production" ] && [ "$ALLOW_PROD" != "1" ]; then
  echo "REFUSING: production needs --allow-production, for a dry run too." >&2
  exit 1
fi

for f in "$BACKFILL_SQL" "$PROJECTION_SQL" "$REMAINING_SQL" "$CHECK_SQL"; do
  [ -f "$f" ] || { echo "missing $f" >&2; exit 1; }
done
command -v psql >/dev/null || { echo "missing psql (install the Postgres client)" >&2; exit 1; }

URL_VAR="AECI_PG_URL_$(printf '%s' "$ENV_NAME" | tr '[:lower:]' '[:upper:]')_APP"
PG_URL="${!URL_VAR:-}"
[ -n "$PG_URL" ] || { echo "$URL_VAR is not set. It holds the app connection string for $ENV_NAME." >&2; exit 1; }
case "$PG_URL" in
  postgres://*|postgresql://*) ;;
  *) echo "$URL_VAR is not a postgres:// or postgresql:// URL. Its value is not shown." >&2; exit 1 ;;
esac
TARGET="$ENV_NAME as role app (connection string from $URL_VAR)"

# One psql call per statement: no .psqlrc, stop on the first error.
pg() { psql "$PG_URL" -X -v ON_ERROR_STOP=1 "$@"; }

# Preflight: the ledger table (migration 0160) must exist on this tier.
if ! pg -q -c "SELECT count(*) FROM page_view_classification_days LIMIT 1;" >/dev/null 2>&1; then
  cat >&2 <<MSG
REFUSING: page_view_classification_days is not readable on $TARGET.

  Either the connection failed or the table is missing. Check $URL_VAR first.
  The table comes from migration 0160, which the Postgres baseline carries.

  Run this backfill AFTER the API Worker that writes the ledger is live on the tier, so
  no day is classified by an older Worker after its chunk ran.
MSG
  exit 1
fi

echo "== target: $TARGET"
echo "   mode:   $([ "$APPLY" = 1 ] && echo APPLY || echo DRY-RUN)"

echo
echo "-- projection (days to backfill, classified days, ledger rows) --"
pg -q -f "$PROJECTION_SQL"

if [ "$APPLY" != "1" ]; then
  echo
  echo "DRY-RUN — nothing written. Re-run with --apply$([ "$ENV_NAME" = production ] && echo ' --allow-production') to write."
  exit 0
fi

echo
echo "-- backfill, in chunks of 7 days --"

# The loop stops on remaining.sql, the day test the spec runs the backfill against.
# Postgres reports the real row count (the "INSERT 0 n" tag), which is printed per chunk.
chunk=0
total=0
while :; do
  more="$(pg -q -At -f "$REMAINING_SQL")"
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
  tag="$(pg -f "$BACKFILL_SQL")"
  changed="${tag##* }"
  case "$changed" in
    ''|*[!0-9]*) echo "could not read the INSERT tag ($tag). Stopping." >&2; exit 1 ;;
  esac
  if [ "$changed" = 0 ]; then
    echo "STOPPING: remaining.sql found a day but the chunk wrote no row. The two day tests drifted." >&2
    exit 1
  fi
  total=$((total + changed))
  echo "   chunk $chunk: $changed ledger rows written"
done
echo "   done after $chunk chunks, $total ledger rows written"

echo
echo "-- projection after (days_to_backfill must read 0) --"
pg -q -f "$PROJECTION_SQL"

echo
echo "-- parity check, last 35 days (no row is a pass) --"
pg -q -f "$CHECK_SQL"

echo
echo "NEXT STEP — record the tier, the date and the totals above on AECI-940 and in"
echo "  DATABASE_SCHEMA.md §9.7a."
