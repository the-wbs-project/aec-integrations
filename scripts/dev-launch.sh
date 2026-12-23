#!/usr/bin/env bash
#
# `pnpm dev:agent` — local dev launcher for Conductor *agent* workspaces.
#
# Boots the bound SSR + API Workers via `pnpm dev:bound`, automatically picking
# a free port pair so any number of agent workspaces can run in parallel without
# colliding. It deliberately starts scanning at SSR 8790 / API 8789 — the
# canonical 8788/8787 pair is reserved for the human's `pnpm dev:conductor`
# workspace, which must always launch on the same (button-linked) URL.
#
# So: `dev:conductor` is constant on 8788; every `dev:agent` lands on the next
# free pair above it (8790/8789, 8792/8791, …), no matter what's already up.
#
# Retry on a lost race (AECI-2014): the API runs its local migrations for about a
# minute before wrangler binds, so a sibling workspace can take the chosen port in
# that gap. When wrangler then fails with "Address already in use", this script
# re-scans from the next pair up and relaunches, at most AECI_DEV_RETRIES times
# in total (default 3). The last "▶ dev:agent →" line printed is the live pair.
#
# Claim before bind (AECI-2007): a free port is not a claimed one. Two launchers that
# scan in the same second both see 8790 free, and the first bind only lands after the
# build and the migrations. So each launcher claims its ports with a lock, one symlink
# per port in AECI_DEV_LOCK_DIR (default $TMPDIR/aeci-dev-ports). `ln -s` either
# creates the link or fails, so only one launcher wins a port. The link names the
# owner's pid and workspace. A launcher skips a port another live launcher holds,
# takes over a link whose pid is dead, and removes its own links when it exits.
#
# Explicit pin still wins (skips the scan, never retries), but it takes the same lock
# and fails loudly when another live launcher holds the pinned pair:
#   AECI_WEB_PORT=8900 AECI_API_PORT=8899 pnpm dev:agent
#
# Bash 3.2 compatible (macOS /bin/bash).
set -euo pipefail

cd "$(dirname "$0")/.."

MIN_WEB=8790 # 8788/8787 reserved for `dev:conductor`
MAX_WEB=8838 # 25 agent pairs of headroom
MAX_ATTEMPTS="${AECI_DEV_RETRIES:-3}"
LOG=".wrangler/dev-launch.log"
LOCK_ROOT="${AECI_DEV_LOCK_DIR:-${TMPDIR:-/tmp}/aeci-dev-ports}"
LOCK_ROOT="${LOCK_ROOT%/}"
# Physical path: on macOS /var is a symlink to /private/var, and $PWD keeps the
# logical form while callers resolve it (AECI-2410). pwd -P makes both sides match.
ME="$$@$(pwd -P)"
MINE=""

port_busy() { lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }

# The pid half of a lock link's target ("<pid>@<workspace>").
lock_pid() { printf '%s' "${1%%@*}"; }
lock_alive() {
  local pid
  pid=$(lock_pid "$1")
  case "$pid" in '' | *[!0-9]*) return 1 ;; esac
  kill -0 "$pid" 2>/dev/null
}

# claim_port PORT — take PORT's lock. Fails when another live launcher holds it.
# HELD is set to the holder's link target on failure.
claim_port() {
  local link="$LOCK_ROOT/$1" seen moved
  HELD=""
  if ln -s "$ME" "$link" 2>/dev/null; then
    MINE="$MINE $1"
    return 0
  fi
  seen=$(readlink "$link" 2>/dev/null || true)
  [ "$seen" = "$ME" ] && return 0
  if [ -n "$seen" ] && lock_alive "$seen"; then
    HELD="$seen"
    return 1
  fi
  # Stale: its launcher died without cleaning up. Move it aside under a name only
  # this launcher uses, then check it is still the stale link we read. If a sibling
  # took the port in between, we moved a live claim, so put it back and give way.
  moved="$LOCK_ROOT/.stale.$$.$1"
  mv "$link" "$moved" 2>/dev/null || { HELD="${seen:-another launcher}"; return 1; }
  if [ "$(readlink "$moved" 2>/dev/null || true)" != "$seen" ]; then
    ln -s "$(readlink "$moved")" "$link" 2>/dev/null || true
    rm -f "$moved"
    HELD="another launcher"
    return 1
  fi
  rm -f "$moved"
  if ln -s "$ME" "$link" 2>/dev/null; then
    MINE="$MINE $1"
    return 0
  fi
  HELD=$(readlink "$link" 2>/dev/null || echo "another launcher")
  return 1
}

# release_port PORT — drop PORT's lock, but only while it is still this launcher's.
release_port() {
  local link="$LOCK_ROOT/$1"
  if [ "$(readlink "$link" 2>/dev/null || true)" = "$ME" ]; then rm -f "$link"; fi
}
release_mine() {
  local p
  for p in $MINE; do release_port "$p"; done
}
trap release_mine EXIT

# claim_pair WEB API — both locks, or neither.
claim_pair() {
  claim_port "$1" || return 1
  if ! claim_port "$2"; then
    release_port "$1"
    return 1
  fi
}

holder() {
  case "$1" in
    *@*) printf 'pid %s, %s' "$(lock_pid "$1")" "${1#*@}" ;;
    *) printf '%s' "$1" ;;
  esac
}

mkdir -p "$LOCK_ROOT"

# pick_pair START — set WEB/API to the first free pair with WEB >= START.
pick_pair() {
  WEB="$1"
  [ "$WEB" -lt "$MIN_WEB" ] && WEB="$MIN_WEB"
  while :; do
    API=$((WEB - 1))
    if ! port_busy "$WEB" && ! port_busy "$API"; then
      if claim_pair "$WEB" "$API"; then return 0; fi
      echo "· dev:agent — SSR :${WEB} / API :${API} is claimed by another dev:agent ($(holder "$HELD")); trying the next pair." >&2
    fi
    WEB=$((WEB + 2))
    if [ "$WEB" -gt "$MAX_WEB" ]; then
      echo "✘ dev:agent — no free SSR/API pair between ${MIN_WEB} and ${MAX_WEB}." >&2
      echo "  Check what's holding them: lsof -nP -iTCP -sTCP:LISTEN | grep workerd" >&2
      exit 1
    fi
  done
}

# Supabase's redirect allow-list holds only http://localhost:8788/** and
# http://localhost:8790/**. On any other port BOTH sign-in paths still *start*
# correctly and then land the browser on the Site URL (demo.aecintegrations.com)
# instead of back here — so the failure looks like "sign-in did nothing" with
# nothing logged locally and no error on screen. Warn at the one moment the port
# is chosen, rather than leaving it to be rediscovered.
warn_allowlist() {
  case "$WEB" in
    8788 | 8790) ;;
    *)
      echo "⚠ dev:agent — port ${WEB} is NOT in Supabase's redirect allow-list (only 8788 and 8790 are)." >&2
      echo "  Sign-in will complete and then redirect to demo.aecintegrations.com instead of localhost." >&2
      echo "  Free 8790, or add http://localhost:${WEB}/** in Supabase → Authentication → URL Configuration." >&2
      ;;
  esac
}

PINNED=""
if [ -n "${AECI_WEB_PORT:-}" ]; then
  # Caller pinned a port — respect it, don't scan, don't retry.
  PINNED=1
  WEB="$AECI_WEB_PORT"
  API="${AECI_API_PORT:-$((WEB - 1))}"
  if ! claim_pair "$WEB" "$API"; then
    echo "✘ dev:agent — pinned pair SSR :${WEB} / API :${API} is claimed by another dev:agent ($(holder "$HELD"))." >&2
    echo "  Pin another pair, or unset AECI_WEB_PORT to auto-scan. A stale claim is removed automatically once its launcher exits." >&2
    exit 1
  fi
else
  pick_pair "$MIN_WEB"
fi

# Local Postgres (AECI-2631). One shared server per machine, one database per workspace:
# `apps/api/scripts/local-pg.ts env` starts the server if it is down, creates this
# workspace's database if it is missing, and prints the connection env, including
# CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE, which `wrangler dev` reads for
# the API's HYPERDRIVE binding. It runs here, before `set -m`, so the server is never in
# the stack's process group: stopping the stack leaves the server up for the next boot and
# for sibling workspaces. The API's `dev:preview` then migrates and seeds that database.
# Stop the server with `pnpm --filter @aeci/api db:local-pg stop` (docs/local-dev.md §1a).
# A caller that already set AECI_PG_URL_LOCAL_MIGRATOR (CI) keeps its own server.
echo "▶ dev:agent — local Postgres…"
if ! pg_env=$(pnpm --filter @aeci/api exec tsx scripts/local-pg.ts env); then
  echo "✘ dev:agent — could not start the local Postgres server. See docs/local-dev.md §1a." >&2
  exit 1
fi
eval "$pg_env"

# Rebuild the web bundle + clear the local SSR cache before booting. `dev:preview`
# (what `dev:bound` runs) serves a *prebuilt* `dist/`, and the content `.md` files
# are inlined into that bundle at build time — so a stale `dist/` silently serves
# old content on every launch. Rebuilding here makes the launch reflect current
# source; clearing `.wrangler/state/v3/cache` drops persisted SSR edge-cache
# entries (that dir is Cache-API only — no D1/KV lives there).
# Set DEV_SKIP_BUILD=1 for a fast restart when the bundle is already current.
# Neither step depends on the port, so it runs once, not once per attempt.
if [ -z "${DEV_SKIP_BUILD:-}" ]; then
  echo "▶ dev:agent — rebuilding web bundle… (DEV_SKIP_BUILD=1 to skip)"
  pnpm --filter @aeci/web build
fi
rm -rf apps/web/.wrangler/state/v3/cache
mkdir -p "$(dirname "$LOG")"

# The stack runs as a background job in its own process group (`set -m`), so we
# can tell a bind failure apart and relaunch. That replaces the old `exec`, so
# forward termination signals to the whole group: otherwise Ctrl-C or Conductor's
# stop button would leave orphaned `workerd` processes squatting the pair.
CHILD=""
stop_child() {
  trap - INT TERM HUP
  if [ -n "$CHILD" ]; then
    kill -TERM -- "-$CHILD" 2>/dev/null || kill -TERM "$CHILD" 2>/dev/null || true
    wait "$CHILD" 2>/dev/null || true
  fi
  exit 130
}
trap stop_child INT TERM HUP
set -m

attempt=1
while :; do
  suffix=""
  [ "$attempt" -gt 1 ] && suffix="  (attempt ${attempt}/${MAX_ATTEMPTS})"
  echo "▶ dev:agent → SSR http://localhost:${WEB}  ·  API :${API} (proxied via http://localhost:${WEB}/api/*)${suffix}"
  warn_allowlist

  export AECI_WEB_PORT="$WEB"
  export AECI_API_PORT="$API"

  : >"$LOG"
  pnpm dev:bound > >(tee -a "$LOG") 2>&1 &
  CHILD=$!
  status=0
  wait "$CHILD" || status=$?
  CHILD=""
  sleep 0.2 # let tee flush the last lines into the log

  if [ "$status" -eq 0 ]; then exit 0; fi

  # Wrangler prints "Address already in use." (sometimes with "(host:port)").
  taken=$(grep -Eo 'Address already in use( \([^)]*\))?|EADDRINUSE' "$LOG" | head -n 1 || true)
  if [ -z "$taken" ]; then exit "$status"; fi

  if [ -n "$PINNED" ]; then
    echo "✘ dev:agent — pinned port is taken (${taken}). Unset AECI_WEB_PORT to auto-scan." >&2
    exit "$status"
  fi
  if [ "$attempt" -ge "$MAX_ATTEMPTS" ]; then
    echo "✘ dev:agent — ${taken} on SSR :${WEB} / API :${API}; gave up after ${attempt} attempt(s)." >&2
    echo "  Check what's holding them: lsof -nP -iTCP -sTCP:LISTEN | grep workerd" >&2
    exit "$status"
  fi

  attempt=$((attempt + 1))
  echo "↻ dev:agent — ${taken} on SSR :${WEB} / API :${API} during boot; retrying from the next pair (attempt ${attempt}/${MAX_ATTEMPTS})" >&2
  release_port "$WEB"
  release_port "$API"
  pick_pair $((WEB + 2))
done
