#!/usr/bin/env bash
# Manual deploy of the API Worker to one remote tier, migrations first (AECI-2069).
#
# CI is the normal deploy path (deploy.yml, refresh-staging.yml, promote-to-demo.yml,
# promote-to-prod.yml). This is the laptop fallback behind
# `pnpm --filter @aeci/api deploy:{staging,demo,production}`. It holds the same order CI
# holds: apply the tier's pending D1 migrations, prove none are left, then deploy. Code
# that pins an index with `INDEXED BY` (lib/seo-queue.ts) fails every query until the
# migration that creates the index has run. See docs/migrations.md §0 "Every path that
# deploys the API Worker".
#
# Three guards, each closing a way the old bare `wrangler deploy` script could go wrong:
#
#   1. Revision guard. The working tree must be clean and HEAD must already be merged
#      into origin/main. Migrations are forward-only, so applying a feature branch's
#      unmerged migration to a shared remote D1 cannot be undone by a Worker rollback
#      and can collide with the numbering `main` later lands. Clean also means the
#      COMMIT_SHA we report is the code we ship.
#   2. Migrate through scripts/d1-apply-migrations.sh, the helper CI uses.
#   3. Pending guard. `wrangler d1 migrations apply` exits 0 when the operator DECLINES
#      its confirmation prompt (wrangler 4.151: `if (!ok) return;`). So the exit code
#      cannot prove the schema is current. We re-read the remote ledger with
#      `wrangler d1 migrations list` and refuse to deploy unless it reports none pending.
#
# BREAK-GLASS EXCEPTION (AECI-2643, for the AECI-2594 Postgres move): see
# docs/runbooks/d1-break-glass.md on the flip branch. After the flip merges, a fix for a
# tier that still runs D1 is branched from the last D1 tag (`d1-final`). That branch holds
# THIS copy of the script, so the exception must be here before the tag is set. With
# AECI_BREAK_GLASS_TAG set, guard 1 accepts HEAD instead of requiring it on origin/main,
# only when the tag exists on origin (fetched, never forced) and the merge base of HEAD and
# origin/main is exactly the tagged commit: HEAD descends from the tag and holds no later
# main commit. A HEAD already on main past the tag is refused on this path. Guards 2 and 3
# run unchanged, on D1. It prints a loud warning.
#
# Usage (any cwd; the script moves to apps/api itself):
#   bash scripts/api-manual-deploy.sh <staging|demo|production>
#   AECI_BREAK_GLASS_TAG=d1-final bash scripts/api-manual-deploy.sh <staging|demo|production>
#
# Exit codes: 0 deployed; 1 a guard refused or a command failed (nothing deployed).

set -euo pipefail

ENV_NAME="${1:-}"
case "$ENV_NAME" in
  staging) D1_DATABASE=aeci-app-staging ;;
  demo) D1_DATABASE=aeci-app-demo ;;
  production) D1_DATABASE=aeci-app-production ;;
  *)
    echo "error: usage: api-manual-deploy.sh <staging|demo|production> (got '${ENV_NAME}')" >&2
    exit 1
    ;;
esac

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
    echo "error: HEAD ($HEAD_SHA) is not merged into origin/main. A manual deploy would apply its unmerged migrations to the shared ${D1_DATABASE}. Check out main (or a commit on it) and retry." >&2
    exit 1
  fi
else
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
  {
    echo "################################################################################"
    echo "#  BREAK-GLASS DEPLOY to ${ENV_NAME} from tag '${BREAK_GLASS_TAG}'"
    echo "#  HEAD ${HEAD_SHA} is NOT on origin/main. It branches from ${TAG_SHA}."
    echo "#  This path runs the D1 migration script (scripts/d1-apply-migrations.sh)"
    echo "#  on ${D1_DATABASE}, NOT the Postgres runner. Use it only inside the promote"
    echo "#  freeze, per docs/runbooks/d1-break-glass.md. Port the fix to main after."
    echo "################################################################################"
  } >&2
fi

# 2. Migrate (+ reference seeds), with the CI helper's retry on transient D1 errors.
bash "$SCRIPT_DIR/d1-apply-migrations.sh" "$D1_DATABASE" "$ENV_NAME"

# 3. Pending guard. A declined prompt exits 0 above, so read the ledger back.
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
