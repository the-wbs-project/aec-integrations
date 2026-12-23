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
# WHAT IT WRITES: `bot_purpose`, only where it is NULL, only on `is_bot = 1` rows with a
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
# production additionally needs `--allow-production`.
#
# USAGE (remote tiers need CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID):
#   scripts/ops/2026-12-page-view-bot-purpose-backfill/run.sh --env local
#   scripts/ops/2026-12-page-view-bot-purpose-backfill/run.sh --env staging --apply
#   scripts/ops/2026-12-page-view-bot-purpose-backfill/run.sh --env production --apply --allow-production

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
WRANGLER="$ROOT/apps/api/node_modules/.bin/wrangler"
CONFIG="$ROOT/apps/api/wrangler.jsonc"
BACKFILL_SQL="$HERE/backfill.sql"
PROJECTION_SQL="$HERE/projection.sql"
REMAINING_SQL="$HERE/remaining.sql"

# A chunk loop that never empties means something else is writing NULL purposes, or the
# statement is wrong. Stop rather than spin. 200 chunks is four million rows.
MAX_CHUNKS=200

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
[ -f "$BACKFILL_SQL" ] || { echo "missing $BACKFILL_SQL" >&2; exit 1; }
[ -f "$PROJECTION_SQL" ] || { echo "missing $PROJECTION_SQL" >&2; exit 1; }
[ -f "$REMAINING_SQL" ] || { echo "missing $REMAINING_SQL" >&2; exit 1; }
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

# Preflight: migration 0159 must be applied to this tier first.
if ! d1 "SELECT COUNT(bot_purpose) FROM page_views LIMIT 1;" >/dev/null 2>&1; then
  cat >&2 <<MSG
REFUSING: page_views.bot_purpose does not exist on $TARGET.

  Apply migration 0159 first. The deploy lane applies it before 'wrangler deploy';
  locally run 'pnpm --filter @aeci/api db:migrate:local'.

  Run this backfill AFTER the API Worker that writes the column is live. Rows written
  between the migration and the deploy are NULL either way, and the backfill only
  writes over NULL, so running it after costs nothing.
MSG
  exit 1
fi

echo "== target: $TARGET"
echo "   mode:   $([ "$APPLY" = 1 ] && echo APPLY || echo DRY-RUN)"

counts() {
  d1 "SELECT bot_purpose, COUNT(*) AS rows FROM page_views WHERE is_bot = 1 GROUP BY bot_purpose ORDER BY rows DESC;"
}

echo
echo "-- before (bot rows by bot_purpose) --"
counts

echo
echo "-- projection (bot rows with a NULL bot_purpose, by label) --"
d1 "$(sql_of "$PROJECTION_SQL")"

if [ "$APPLY" != "1" ]; then
  echo
  echo "DRY-RUN — nothing written. Re-run with --apply$([ "$ENV_NAME" = production ] && echo ' --allow-production') to write."
  exit 0
fi

echo
echo "-- backfill, in chunks --"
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
  echo "   chunk $chunk: $changed rows changed"
done
echo "   done after $chunk chunks"

echo
echo "-- after --"
counts
echo
echo "-- projection after (no 'backfilled' row may remain) --"
d1 "$(sql_of "$PROJECTION_SQL")"

echo
echo "NEXT STEP — record the tier, the date and the totals above on AECI-762 and in"
echo "  VENDOR_PERFORMANCE_SPEC.md §3.5."
