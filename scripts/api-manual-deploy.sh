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
# Usage (any cwd; the script moves to apps/api itself):
#   bash scripts/api-manual-deploy.sh <staging|demo|production>
#
# Exit codes: 0 deployed; 1 a guard refused or a command failed (nothing deployed).

set -euo pipefail

ENV_NAME="${1:-}"
PROD_FLAG=()
case "$ENV_NAME" in
  staging | demo) ;;
  # `deploy:production` is the operator's deliberate choice of production, so it passes
  # the runner's production guard for them.
  production) PROD_FLAG=(--allow-production) ;;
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
if ! git merge-base --is-ancestor "$HEAD_SHA" origin/main; then
  echo "error: HEAD ($HEAD_SHA) is not merged into origin/main. A manual deploy would apply its unmerged migrations to ${DB_LABEL}. Check out main (or a commit on it) and retry." >&2
  exit 1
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
