#!/usr/bin/env bash
#
# Conductor archive hook (AECI-2631): drop this workspace's local Postgres database.
#
# Each workspace has its own database on the one shared local server
# (`apps/api/scripts/lib/local-pg.ts`). Archiving a workspace deletes its folder but not
# its database, so this script drops it first. It never stops the shared server, because
# other workspaces use it.
#
# Where Conductor calls it: the repository's `[scripts] archive` setting, which Conductor
# runs in the workspace folder before it removes the folder:
#
#   [scripts]
#   archive = "bash scripts/conductor-archive.sh"
#
# That setting lives in Conductor, not in this repo, so it is set by hand. A database left
# behind by a workspace archived without the hook is removed by
# `pnpm --filter @aeci/api db:local-pg prune`, which drops every database whose workspace
# folder no longer exists.
#
# Never fails the archive: a missing server or install only prints a warning.
set -uo pipefail

cd "$(dirname "$0")/.."

if ! pnpm --filter @aeci/api exec tsx scripts/local-pg.ts drop; then
  echo "⚠ conductor-archive — could not drop this workspace's local database. Run 'pnpm --filter @aeci/api db:local-pg prune' later." >&2
fi
exit 0
