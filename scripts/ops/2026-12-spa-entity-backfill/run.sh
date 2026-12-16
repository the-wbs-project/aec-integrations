#!/usr/bin/env bash
set -euo pipefail

# Name the product or vendor on in-app (SPA) page views written BEFORE the AECI-940 ingest
# change (Chris's ruling of 2026-12-16, VENDOR_PERFORMANCE_SPEC.md §2.3 rule 1).
#
# Since AECI-940 ingest resolves `product_id` or `vendor_id` for an SPA view of
# `/products/<slug>` or `/vendors/<slug>` from its concrete path, the lookup arrivals
# already used. Older SPA rows store the concrete path but no id. This script fills the id
# from the path with the same lookup, plus one guard: the product or vendor must have
# existed when the view was written.
#
# WHAT IT WRITES: `product_id` or `vendor_id`, only on `navigation = 'spa'` rows where both
# are NULL and the concrete path is exactly `/products/<slug>` or `/vendors/<slug>` with a
# slug that resolves today. Nothing else. It never touches `is_owner_visit` (decided at
# ingest from the same slug), the pair ids, `is_operator`, or any classification, and never
# deletes. Idempotent: a second run changes nothing. It walks the table in id ranges of
# CHUNK ids, two UPDATEs per range (backfill-products.sql, backfill-vendors.sql), so no
# statement reads more than CHUNK rows.
#
# HOW TO UNDO: the rows it writes are the SPA rows created before the AECI-940 deploy that
# now carry an id. A rollback is
#   UPDATE page_views SET product_id = NULL, vendor_id = NULL
#    WHERE navigation = 'spa' AND created_at < '<deploy time>';
#
# NOT RUN ON ANY DEPLOYED TIER in AECI-940. Dry-run by default; `--apply` writes;
# production additionally needs `--allow-production`. Run it only after the API Worker
# with the AECI-940 ingest change is live on the tier. README.md has the steps that follow.
#
# USAGE (remote tiers need CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID):
#   scripts/ops/2026-12-spa-entity-backfill/run.sh --env local
#   scripts/ops/2026-12-spa-entity-backfill/run.sh --env staging --apply
#   scripts/ops/2026-12-spa-entity-backfill/run.sh --env production --apply --allow-production

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
WRANGLER="$ROOT/apps/api/node_modules/.bin/wrangler"
CONFIG="$ROOT/apps/api/wrangler.jsonc"
PRODUCTS_SQL="$HERE/backfill-products.sql"
VENDORS_SQL="$HERE/backfill-vendors.sql"
PROJECTION_SQL="$HERE/projection.sql"

# Ids per range. Each UPDATE reads at most this many rows by primary key.
CHUNK=50000
# A range count past this means the bounds are wrong. 400 ranges is 20 million ids.
MAX_CHUNKS=400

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
for f in "$PRODUCTS_SQL" "$VENDORS_SQL" "$PROJECTION_SQL"; do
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

# Reads one field of the first result row of wrangler's --json output.
first_field() {
  node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const out = JSON.parse(s); const r = Array.isArray(out) ? out[0] : out;
      const v = process.argv[1] === "changes" ? r?.meta?.changes : r?.results?.[0]?.[process.argv[1]];
      process.stdout.write(v === undefined || v === null ? "?" : String(v));
    });' "$1"
}

echo "== target: $TARGET"
echo "   mode:   $([ "$APPLY" = 1 ] && echo APPLY || echo DRY-RUN)"

counts() {
  d1 "SELECT CASE WHEN product_id IS NOT NULL THEN 'product' WHEN vendor_id IS NOT NULL THEN 'vendor' ELSE 'none' END AS entity, count(*) AS rows FROM page_views WHERE navigation = 'spa' AND ((concrete_path GLOB '/products/?*' AND instr(substr(concrete_path, 11), '/') = 0) OR (concrete_path GLOB '/vendors/?*' AND instr(substr(concrete_path, 10), '/') = 0)) GROUP BY entity ORDER BY entity;"
}

echo
echo "-- before (SPA rows on a product or vendor page, by the entity they name) --"
counts

echo
echo "-- projection (SPA rows that name no entity yet, by what the backfill would do) --"
d1 "$(sql_of "$PROJECTION_SQL")"

if [ "$APPLY" != "1" ]; then
  echo
  echo "DRY-RUN — nothing written. Re-run with --apply$([ "$ENV_NAME" = production ] && echo ' --allow-production') to write."
  exit 0
fi

# The id bounds of the SPA rows. One scan, because `navigation` has no index.
BOUNDS="$(d1 "SELECT coalesce(min(id), 0) AS lo, coalesce(max(id), 0) AS hi FROM page_views WHERE navigation = 'spa';")"
LO="$(printf '%s' "$BOUNDS" | first_field lo)"
HI="$(printf '%s' "$BOUNDS" | first_field hi)"
case "$LO$HI" in
  *[!0-9]*|"") echo "could not read the id bounds ($LO, $HI). Stopping." >&2; exit 1 ;;
esac
if [ "$HI" = "0" ]; then
  echo "No SPA rows. Nothing to do."
  exit 0
fi

CHUNKS=$(( (HI - LO) / CHUNK + 1 ))
if [ "$CHUNKS" -gt "$MAX_CHUNKS" ]; then
  echo "STOPPING: $CHUNKS ranges of $CHUNK ids between $LO and $HI. Check the bounds." >&2
  exit 1
fi

echo
# Local wrangler reports no `meta.changes`, so a local run prints "?" per range. The
# before and after counts are the record there. A remote tier prints the real count.
echo "-- backfill, ids $LO to $HI in $CHUNKS ranges --"
PRODUCTS="$(sql_of "$PRODUCTS_SQL")"
VENDORS="$(sql_of "$VENDORS_SQL")"
from=$((LO - 1))
while [ "$from" -lt "$HI" ]; do
  to=$((from + CHUNK))
  p="$(d1 "$(printf '%s' "$PRODUCTS" | sed "s/__LO__/$from/; s/__HI__/$to/")" | first_field changes)"
  v="$(d1 "$(printf '%s' "$VENDORS" | sed "s/__LO__/$from/; s/__HI__/$to/")" | first_field changes)"
  echo "   ids ($from, $to]: $p product rows, $v vendor rows"
  from=$to
done

echo
echo "-- after --"
counts
echo
echo "-- projection after (only 'left NULL' may remain) --"
d1 "$(sql_of "$PROJECTION_SQL")"

echo
echo "-- the first day with SPA rows (the new seam once this run is recorded) --"
d1 "SELECT substr(min(created_at), 1, 10) AS first_spa_day FROM page_views WHERE navigation = 'spa';"

echo
echo "NEXT STEPS (README.md): if this was production, move SPA_ENTITY_ATTRIBUTION_STARTS_AT"
echo "  back to first_spa_day above, rebuild the per-product rollup for days older than 32,"
echo "  and record the tier, the date and the counts above on AECI-940."
