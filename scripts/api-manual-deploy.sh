#!/usr/bin/env bash
# Manual deploy of the API Worker to one remote tier, migrations first (AECI-2069).
#
# CI is the normal deploy path (deploy.yml, refresh-staging.yml, promote-to-demo.yml,
# promote-to-prod.yml). This is the laptop fallback behind
# `pnpm --filter @aeci/api deploy:{staging,demo,production}`. It holds the same order CI
# holds: apply the tier's pending migrations, prove none are left, then deploy. Code
# that needs a column or index fails every query until the migration that creates it has
# run. See docs/migrations.md §0 "Every path that deploys the API Worker".
#
# DRAFT (AECI-2633, AECI-2594 Postgres move, pending the go ruling AECI-2600): the app
# database is Postgres. Migrations go through apps/api/scripts/pg-migrate.ts over a direct
# connection as the migrator role. The operator's shell must export the tier's
# AECI_PG_URL_<TIER>_MIGRATOR (for example AECI_PG_URL_STAGING_MIGRATOR). The D1 version of
# this script is in git history.
#
# Three guards, each closing a way the old bare `wrangler deploy` script could go wrong:
#
#   1. Revision guard. The working tree must be clean and HEAD must already be merged
#      into origin/main. Migrations are forward-only, so applying a feature branch's
#      unmerged migration to a shared remote database cannot be undone by a Worker
#      rollback and can collide with the numbering `main` later lands. Clean also means
#      the COMMIT_SHA we report is the code we ship.
#   2. Migrate through apps/api/scripts/pg-migrate.ts --apply, the runner CI uses. It also
#      upserts the three reference seeds.
#   3. Pending guard. The D1 runner could exit 0 on a declined prompt. The Postgres runner
#      has no prompt, but the guard stays: a second, separate run with --check re-reads
#      the ledger and exits 3 if anything is still pending, and we refuse to deploy.
#
# BREAK-GLASS EXCEPTION (AECI-2643, DRAFT): docs/runbooks/d1-break-glass.md. Inside the
# promote freeze a fix for a tier that still runs D1 is branched from the last D1 tag, so it
# is never merged into origin/main and guard 1 refuses it. With AECI_BREAK_GLASS_TAG set,
# guard 1 instead accepts HEAD only when all of these hold:
#   - the variable is a valid tag name, and the tag exists on origin (fetched, never forced);
#   - the merge base of HEAD and origin/main is exactly the tagged commit. So the tag is on
#     main, HEAD descends from it, and HEAD holds no main commit after it (no Postgres code).
# The clean-tree guard still runs first. On this path step 2 runs the D1 migration script
# (scripts/d1-apply-migrations.sh), not the Postgres runner, and step 3 reads the D1 ledger
# with `wrangler d1 migrations list`. It prints a loud warning. A HEAD that is merged into
# main is refused on this path: deploy it the normal way with the variable unset.
#
# Usage (any cwd; the script moves to apps/api itself):
#   bash scripts/api-manual-deploy.sh <staging|demo|production>
#   AECI_BREAK_GLASS_TAG=d1-final bash scripts/api-manual-deploy.sh <staging|demo|production>
#
# Exit codes: 0 deployed; 1 a guard refused or a command failed (nothing deployed).

set -euo pipefail

ENV_NAME="${1:-}"
PROD_FLAG=()
case "$ENV_NAME" in
  staging) D1_DATABASE=aeci-app-staging ;;
  demo) D1_DATABASE=aeci-app-demo ;;
  # `deploy:production` is the operator's deliberate choice of production, so it passes
  # the runner's production guard for them.
  production)
    D1_DATABASE=aeci-app-production
    PROD_FLAG=(--allow-production)
    ;;
  *)
    echo "error: usage: api-manual-deploy.sh <staging|demo|production> (got '${ENV_NAME}')" >&2
    exit 1
    ;;
esac
DB_LABEL="the ${ENV_NAME} database"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT/apps/api"

# 1. Revision guard.
if [ -n "$(git status --porcelain --untracked-files=normal)" ]; then
  echo "error: the working tree has uncommitted or untracked changes. Deploy only a committed revision that is merged into main." >&2
  exit 1
fi

if ! git fetch --quiet origin main; then
  echo "error: could not fetch origin/main, so the revision guard cannot run. Nothing deployed." >&2
  exit 1
fi

HEAD_SHA="$(git rev-parse HEAD)"
BREAK_GLASS_TAG="${AECI_BREAK_GLASS_TAG:-}"
if [ -z "$BREAK_GLASS_TAG" ]; then
  if ! git merge-base --is-ancestor "$HEAD_SHA" origin/main; then
    echo "error: HEAD ($HEAD_SHA) is not merged into origin/main. A manual deploy would apply its unmerged migrations to ${DB_LABEL}. Check out main (or a commit on it) and retry." >&2
    exit 1
  fi
else
  # Break-glass: a fix branched from the last D1 tag (docs/runbooks/d1-break-glass.md).
  if ! git check-ref-format "refs/tags/${BREAK_GLASS_TAG}"; then
    echo "error: AECI_BREAK_GLASS_TAG='${BREAK_GLASS_TAG}' is not a valid tag name. Nothing deployed." >&2
    exit 1
  fi
  # Fetch the tag from origin without --force: a local tag that differs from origin's fails.
  if ! git fetch --quiet --no-tags origin "refs/tags/${BREAK_GLASS_TAG}:refs/tags/${BREAK_GLASS_TAG}" 2>/dev/null; then
    echo "error: tag '${BREAK_GLASS_TAG}' does not exist on origin, or differs from your local tag. Nothing deployed." >&2
    exit 1
  fi
  TAG_SHA="$(git rev-parse "refs/tags/${BREAK_GLASS_TAG}^{commit}")"
  BASE_SHA="$(git merge-base "$HEAD_SHA" origin/main || true)"
  if git merge-base --is-ancestor "$HEAD_SHA" origin/main && [ "$HEAD_SHA" != "$TAG_SHA" ]; then
    echo "error: HEAD ($HEAD_SHA) is merged into origin/main, so it is not a break-glass fix. Unset AECI_BREAK_GLASS_TAG and deploy it the normal way. Nothing deployed." >&2
    exit 1
  fi
  if [ "$BASE_SHA" != "$TAG_SHA" ]; then
    echo "error: HEAD ($HEAD_SHA) does not branch from tag '${BREAK_GLASS_TAG}' ($TAG_SHA). Its merge base with origin/main is ${BASE_SHA:-none}. A break-glass fix must branch from the tag and hold no later main commit. Nothing deployed." >&2
    exit 1
  fi
  if [ ! -f "$SCRIPT_DIR/d1-apply-migrations.sh" ]; then
    echo "error: scripts/d1-apply-migrations.sh is missing from this checkout, so it is not a D1 build. Nothing deployed." >&2
    exit 1
  fi
  {
    echo "################################################################################"
    echo "#  BREAK-GLASS DEPLOY to ${ENV_NAME} from tag '${BREAK_GLASS_TAG}'"
    echo "#  HEAD ${HEAD_SHA} is NOT on origin/main. It branches from ${TAG_SHA}."
    echo "#  This path runs the D1 migration script (scripts/d1-apply-migrations.sh)"
    echo "#  on ${D1_DATABASE}, NOT the Postgres runner. Use it only inside the promote"
    echo "#  freeze, per docs/runbooks/d1-break-glass.md. Port the fix to main after."
    echo "################################################################################"
  } >&2

  # 2. Migrate the D1 database (+ reference seeds), with the CI helper's retry.
  if ! bash "$SCRIPT_DIR/d1-apply-migrations.sh" "$D1_DATABASE" "$ENV_NAME"; then
    echo "error: migrating ${D1_DATABASE} failed. Nothing deployed." >&2
    exit 1
  fi

  # 3. Pending guard. `wrangler d1 migrations apply` exits 0 when the operator declines its
  # prompt, so read the remote ledger back.
  if ! LIST_OUT="$(pnpm exec wrangler d1 migrations list "$D1_DATABASE" --env "$ENV_NAME" --remote 2>&1)"; then
    printf '%s\n' "$LIST_OUT" >&2
    echo "error: could not read the migration ledger of ${D1_DATABASE}. Nothing deployed." >&2
    exit 1
  fi
  if ! printf '%s\n' "$LIST_OUT" | grep -q "No migrations to apply"; then
    printf '%s\n' "$LIST_OUT" >&2
    echo "error: ${D1_DATABASE} still has pending migrations (was the prompt declined?). Nothing deployed. Re-run and accept the prompt." >&2
    exit 1
  fi

  DEPLOYED_AT="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
  pnpm exec wrangler deploy --env "$ENV_NAME" --var "COMMIT_SHA:${HEAD_SHA}" --var "DEPLOYED_AT:${DEPLOYED_AT}"
  echo "Break-glass deploy of ${HEAD_SHA} to ${ENV_NAME} done. Record it on the incident issue and port the fix to main." >&2
  exit 0
fi

# 2. Migrate (+ reference seeds), with the runner's retry on transient errors.
if ! pnpm exec tsx scripts/pg-migrate.ts --env "$ENV_NAME" --apply ${PROD_FLAG[@]+"${PROD_FLAG[@]}"}; then
  echo "error: migrating ${DB_LABEL} failed. Nothing deployed." >&2
  exit 1
fi

# 3. Pending guard. Read the ledger back in a separate run.
set +e
pnpm exec tsx scripts/pg-migrate.ts --env "$ENV_NAME" --check ${PROD_FLAG[@]+"${PROD_FLAG[@]}"}
CHECK_RC=$?
set -e
if [ "$CHECK_RC" -eq 3 ]; then
  echo "error: ${DB_LABEL} still has pending migrations. Nothing deployed." >&2
  exit 1
fi
if [ "$CHECK_RC" -ne 0 ]; then
  echo "error: could not read the migration ledger of ${DB_LABEL}. Nothing deployed." >&2
  exit 1
fi

DEPLOYED_AT="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
pnpm exec wrangler deploy --env "$ENV_NAME" --var "COMMIT_SHA:${HEAD_SHA}" --var "DEPLOYED_AT:${DEPLOYED_AT}"
