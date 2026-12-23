#!/usr/bin/env bash
set -euo pipefail

# Backfill `page_views.bot_purpose` on bot rows written BEFORE migration 0159 (AECI-762,
# VENDOR_PERFORMANCE_SPEC.md §3.5).
#
# Since 0159 ingest stores the purpose of each bot label beside it (`botPurposeOf` in
# apps/api/src/lib/bot-classification.ts). For most labels the purpose follows from the
# stored label alone, so older rows can take it after the fact. Six labels mixed two
# purposes on stored rows (`LEGACY_MERGED_LABELS`): `OpenAI`, `Meta`, `PerplexityBot`,
# `ClaudeBot (Anthropic)`, `DuckDuckBot` and `Googlebot`. Their rows stay NULL. The raw UA
# was never stored, so no backfill can split them.
#
# WHAT IT WRITES: `bot_purpose`, only where it is NULL, only on `is_bot = true` rows with a
# label outside that list. Nothing else. It never touches `is_bot` or `bot_name`, and
# never deletes. Idempotent: a second run changes nothing. It writes in chunks of 20,000
# rows (`backfill.sql`) and repeats while `remaining.sql` says a row is left.
#
# HOW TO UNDO: there is no rollback flag. Ingest writes the same values for a new row, so
# the backfilled rows cannot be told apart afterwards. Every row it writes was created
# before the 0159 deploy. A rollback is
#   UPDATE page_views SET bot_purpose = NULL WHERE created_at < '<deploy time>';
#
# NOT RUN ON ANY DEPLOYED TIER in AECI-762. Dry-run by default; `--apply` writes;
# production needs `--allow-production`, for a dry run too (the house rule of
# apps/api/scripts/lib/pg-script.ts: a production connection is always deliberate).
#
# POSTGRES (AECI-2636): the app database is Postgres. The script connects with psql as the
# app role, from AECI_PG_URL_<TIER>_APP (AECI_PG_URL_STAGING_APP for --env staging). The
# connection string is never printed. Each statement runs in its own transaction.
#
# USAGE (needs psql on PATH and the tier's AECI_PG_URL_<TIER>_APP exported):
#   scripts/ops/2026-12-page-view-bot-purpose-backfill/run.sh --env local
#   scripts/ops/2026-12-page-view-bot-purpose-backfill/run.sh --env staging --apply
#   scripts/ops/2026-12-page-view-bot-purpose-backfill/run.sh --env production --apply --allow-production

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKFILL_SQL="$HERE/backfill.sql"
PROJECTION_SQL="$HERE/projection.sql"
REMAINING_SQL="$HERE/remaining.sql"

# A chunk loop that never empties means something else is writing NULL purposes, or the
# statement is wrong. Stop rather than spin. 200 chunks is four million rows.
MAX_CHUNKS=200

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

[ -f "$BACKFILL_SQL" ] || { echo "missing $BACKFILL_SQL" >&2; exit 1; }
[ -f "$PROJECTION_SQL" ] || { echo "missing $PROJECTION_SQL" >&2; exit 1; }
[ -f "$REMAINING_SQL" ] || { echo "missing $REMAINING_SQL" >&2; exit 1; }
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

# Preflight: migration 0159 must be applied to this tier first.
if ! pg -q -c "SELECT count(bot_purpose) FROM page_views LIMIT 1;" >/dev/null 2>&1; then
  cat >&2 <<MSG
REFUSING: page_views.bot_purpose is not readable on $TARGET.

  Either the connection failed or the column is missing. Check $URL_VAR first.
  The column comes from migration 0159, which the Postgres baseline carries.

  Run this backfill AFTER the API Worker that writes the column is live. Rows written
  before that are NULL either way, and the backfill only writes over NULL, so running
  it after costs nothing.
MSG
  exit 1
fi

echo "== target: $TARGET"
echo "   mode:   $([ "$APPLY" = 1 ] && echo APPLY || echo DRY-RUN)"

counts() {
  pg -q -c "SELECT bot_purpose, count(*) AS rows FROM page_views WHERE is_bot = true GROUP BY bot_purpose ORDER BY rows DESC;"
}

echo
echo "-- before (bot rows by bot_purpose) --"
counts

echo
echo "-- projection (bot rows with a NULL bot_purpose, by label) --"
pg -q -f "$PROJECTION_SQL"

if [ "$APPLY" != "1" ]; then
  echo
  echo "DRY-RUN — nothing written. Re-run with --apply$([ "$ENV_NAME" = production ] && echo ' --allow-production') to write."
  exit 0
fi

echo
echo "-- backfill, in chunks --"

# The loop stops on remaining.sql, the predicate the spec pins to the write. Postgres
# reports the real change count (the "UPDATE n" tag), which is printed per chunk.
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
    ''|*[!0-9]*) echo "could not read the UPDATE tag ($tag). Stopping." >&2; exit 1 ;;
  esac
  if [ "$changed" = 0 ]; then
    echo "STOPPING: remaining.sql found a row but the chunk changed none. The two predicates drifted." >&2
    exit 1
  fi
  total=$((total + changed))
  echo "   chunk $chunk: $changed rows changed"
done
echo "   done after $chunk chunks, $total rows changed"

echo
echo "-- after --"
counts
echo
echo "-- projection after (no 'backfilled' row may remain) --"
pg -q -f "$PROJECTION_SQL"

echo
echo "NEXT STEP — record the tier, the date and the totals above on AECI-762 and in"
echo "  VENDOR_PERFORMANCE_SPEC.md §3.5."
