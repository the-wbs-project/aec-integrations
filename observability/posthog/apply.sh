#!/usr/bin/env bash
#
# AECi PostHog observability applier (AECI-647 / PH-6, docs/POSTHOG_MIGRATION_SPEC.md §AW6).
#
# A THIN applier over the committed JSON in this directory. It invents nothing: every
# dashboard, insight, alert, name, query and threshold comes from insights.json /
# alerts.json / project-config.json. If something is wrong on the live project, fix the
# JSON and re-run — do not fix it in the UI, because the next run will not know.
#
# ── What it does ────────────────────────────────────────────────────────────────
#   dashboards  → BOTH projects (prod 354071 + non-prod 525793)
#   insights    → BOTH projects, attached to their dashboard. Two kinds (AECI-1054): a
#                 HogQL tile (`query`) is wrapped in DataVisualizationNode + HogQLQuery; a
#                 native insight (`queryNode`, e.g. the activation FunnelsQuery) is pushed
#                 as committed and must set source.filterTestAccounts: true.
#   alerts      → PROD ONLY. A non-prod tier failing a cron is not an incident, and the
#                 same alert firing from two projects trains the operator to ignore it.
#
# ── Design rules this file is held to (spec §4, verbatim from the EV migration) ──
#   * Fails LOUDLY with a per-project failure summary, while still COMPLETING the run.
#     A half-applied plane that stops at the first 400 is worse than a full run plus an
#     accurate list of what broke — you cannot plan a fix from a truncated report.
#   * Idempotent BY STABLE KEY, not by name. Re-running is the normal case (a new insight
#     lands, a threshold moves, a title gets rewritten); it must not mint duplicates.
#     Every dashboard and insight in insights.json carries a `key`, pushed as the tag
#     `aeci-key:<key>`, and that tag is the identity. Names are written for a reader and
#     WILL be rewritten; a name-keyed applier turns each rewrite into a fork.
#     Alerts have no tags in PostHog. An alert is found by the insight it reads, which
#     its `insightKey` resolves by tag (AECI-1456). One alert per insight is the rule.
#     The name is only a fallback when no live alert reads that insight. A second
#     alert on one insight is reported as DUPLICATE, and a live `AECi —` alert that
#     matches no entry as ORPHAN. Neither is ever deleted by this script.
#   * Reconciles NAME and DESCRIPTION, not just the query. Those two are the whole of
#     what an operator reads on a board, so a change to either has to reach the live
#     project or this file stops describing it.
#   * Preflight probes EVERY optional scope up front and reports ALL misses at once.
#     One-at-a-time scope discovery means N runs to find N missing scopes.
#   * --dry-run and --verify.
#   * Prints a RECREATE RECIPE instead of an API call for anything it cannot express.
#   * Stock macOS bash 3.2. See the portability note below.
#   * Reads the personal key from POSTHOG_PERSONAL_API_KEY *or* POSTHOG_CLI_API_KEY.
#     It is a local/operator tool — it CANNOT read the GitHub secret of the same name.
#
# ── bash 3.2 portability (macOS ships 3.2.57 from 2007 and always will) ──────────
#   NO `declare -A` (associative arrays)   — 4.0+
#   NO namerefs (`local -n`, `${!var}`)    — 4.3+ / awkward in 3.2
#   NO `mapfile` / `readarray`             — 4.0+
#   `:-` guard on EVERY array expansion    — `set -u` + an empty array is an unbound error
#   NEVER `((${#ARR[@]})) && cmd`          — arithmetic returning 0 exits 1, and under
#                                            `set -e` that KILLS THE SCRIPT on an empty
#                                            array. Use `if [ ${#ARR[@]} -gt 0 ]`.
#   The `key<TAB>value` flat-file idiom below replaces the associative arrays.
#
# ── Usage ───────────────────────────────────────────────────────────────────────
#   export POSTHOG_PERSONAL_API_KEY=phx_...       # or POSTHOG_CLI_API_KEY
#   ./observability/posthog/apply.sh --dry-run    # plan only, no writes, no key needed
#   ./observability/posthog/apply.sh              # apply
#   ./observability/posthog/apply.sh --verify     # read-only drift report
#   ./observability/posthog/apply.sh --only prod  # restrict to one project key
#
# --dry-run makes no API calls, so it cannot report DUPLICATE or ORPHAN alerts. Apply and
# --verify both report them.
#
# Exit codes: 0 clean · 1 one or more operations failed · 2 bad usage / missing tooling.

set -uo pipefail
# NOT `set -e`: this script's whole contract is "complete the run, then report every
# failure". `set -e` would abort on the first non-zero curl and produce exactly the
# truncated report the contract forbids. Every fallible call is checked explicitly.

HERE="$(cd "$(dirname "$0")" && pwd)"
CONFIG="$HERE/project-config.json"
INSIGHTS="$HERE/insights.json"
ALERTS="$HERE/alerts.json"

MODE="apply"
ONLY_PROJECT=""

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) MODE="dry-run" ;;
    --verify)  MODE="verify" ;;
    --only)    shift; ONLY_PROJECT="${1:-}" ;;
    -h|--help)
      sed -n '2,64p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "apply.sh: unknown argument '$1' (try --help)" >&2
      exit 2
      ;;
  esac
  shift
done

# ── Tooling ─────────────────────────────────────────────────────────────────────
for tool in jq curl; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "apply.sh: '$tool' is required and not on PATH." >&2
    exit 2
  fi
done
for f in "$CONFIG" "$INSIGHTS" "$ALERTS"; do
  if [ ! -f "$f" ]; then
    echo "apply.sh: missing $f" >&2
    exit 2
  fi
  if ! jq empty "$f" >/dev/null 2>&1; then
    echo "apply.sh: $f is not valid JSON." >&2
    exit 2
  fi
done

# PostHog caps `description` at 400 characters on dashboards and insights and rejects the
# whole PATCH with a 400 `max_length` when it is longer. Catching it here means a
# dry-run fails, not the live apply — a rename that half-lands is exactly the state the
# failure ledger below exists to avoid. (First hit 2026-09-10: two insights, one board.)
too_long="$(jq -r '
  ((.dashboards // []) | map(select((.description // "" | length) > 400) | "dashboard\t\(.key)\t\(.description | length)")),
  ((.insights   // []) | map(select((.description // "" | length) > 400) | "insight\t\(.key)\t\(.description | length)"))
  | .[]' "$INSIGHTS")"
if [ -n "$too_long" ]; then
  echo "apply.sh: PostHog rejects descriptions longer than 400 characters. Shorten these in insights.json:" >&2
  printf '%s\n' "$too_long" | awk -F'\t' '{ printf "  %-9s %-40s %s chars\n", $1, $2, $3 }' >&2
  exit 2
fi

# AECI-858: the internal-user filter only reaches a SQL insight through the `{filters}`
# placeholder, and only when query.source.filters.filterTestAccounts is true. Either half
# alone is silently inert: the tile renders, the number still counts the operator. So an
# insight that carries `filters` must have both halves, and no insight may carry the
# placeholder without them. Checked here so a dry-run fails, not the live board.
bad_filters="$(jq -r '
  (.insights // [])[]
  | select(.queryNode == null)
  | select(.filters != null or ((.query // "") | test("\\{filters\\}")))
  | select((.filters.filterTestAccounts != true) or (((.query // "") | test("\\{filters\\}")) | not))
  | .key' "$INSIGHTS")"
if [ -n "$bad_filters" ]; then
  echo "apply.sh: these insights set only half of the internal-user filter. Each needs filters.filterTestAccounts: true AND {filters} in its query:" >&2
  printf '  %s\n' $bad_filters >&2
  exit 2
fi

# AECI-1115: PostHog moved metric labels off posthog.metrics into posthog.metric_series.
# A query that still reads `m.attributes.<key>` fails validation, and an alert built on
# it sits in `Errored` without paging anyone. Join the series table instead (README.md
# "Migration hazards" item 6). Checked here so a dry-run fails, not the live alert.
old_labels="$(jq -r '(.insights // [])[] | select((.query // "") | test("\\bm\\.attributes\\.[a-z_]")) | .key' "$INSIGHTS")"
if [ -n "$old_labels" ]; then
  echo "apply.sh: these insights read m.attributes.<key>, which posthog.metrics no longer has. Join posthog.metric_series and read labels['<key>'] instead:" >&2
  printf '%s\n' "$old_labels" | sed 's/^/  /' >&2
  exit 2
fi

# AECI-1054: an insight is either a HogQL tile (`query`, a string) or a native insight
# (`queryNode`, a full InsightVizNode pushed as-is). Exactly one, never both. Every native
# insight here reads person-linked events, so it MUST carry source.filterTestAccounts:
# true. `filters` is the HogQL-only half of that rule and means nothing beside a
# queryNode, so the two may not be combined. Checked here so a dry-run fails too.
bad_kinds="$(jq -r '
  (.insights // [])[]
  | if (.query != null) == (.queryNode != null) then "\(.key)\tneeds exactly one of query or queryNode"
    elif .queryNode == null then empty
    elif .queryNode.kind != "InsightVizNode" then "\(.key)\tqueryNode.kind must be InsightVizNode"
    elif .queryNode.source.filterTestAccounts != true then "\(.key)\tqueryNode.source.filterTestAccounts must be true"
    elif .filters != null then "\(.key)\tfilters is for HogQL insights; a queryNode carries its own"
    else empty end' "$INSIGHTS")"
if [ -n "$bad_kinds" ]; then
  echo "apply.sh: these insights break the query/queryNode rule. Fix them in insights.json:" >&2
  printf '%s\n' "$bad_kinds" | awk -F'\t' '{ printf "  %-32s %s\n", $1, $2 }' >&2
  exit 2
fi

# AECI-1456: an alert's identity is its source insight. PostHog alerts carry no tags, so
# the applier finds a live alert by the insight it reads, and that only works if each
# committed alert has its own insight. A duplicate `key`, a duplicate `insightKey` or an
# `insightKey` with no insight is a config error. Checked here so a dry-run fails too.
bad_alerts="$(jq -r --slurpfile ins "$INSIGHTS" '
  ([($ins[0].insights // [])[] | .key]) as $keys
  | ([($ins[0].insights // [])[] | select(.queryNode != null) | .key]) as $native
  | (.alerts // []) as $a
  | ([$a[] | .key] | group_by(.) | map(select(length > 1) | "duplicate key\t\(.[0])")),
    ([$a[] | .insightKey] | group_by(.) | map(select(length > 1) | "duplicate insightKey\t\(.[0])")),
    ([$a[] | select(.insightKey as $k | $keys | index($k) | not) | "insightKey not in insights.json\t\(.key) -> \(.insightKey)"]),
    ([$a[] | select(.insightKey as $k | $native | index($k)) | "insightKey reads a queryNode\t\(.key) -> \(.insightKey)"])
  | .[]' "$ALERTS")"
if [ -n "$bad_alerts" ]; then
  echo "apply.sh: alerts.json breaks the one-alert-per-insight rule. Fix these:" >&2
  printf '%s\n' "$bad_alerts" | awk -F'\t' '{ printf "  %-32s %s\n", $1, $2 }' >&2
  exit 2
fi

API_KEY="${POSTHOG_PERSONAL_API_KEY:-${POSTHOG_CLI_API_KEY:-}}"
APP_HOST="$(jq -r '.hosts.management' "$CONFIG")"

TMPDIR_APPLY="$(mktemp -d "${TMPDIR:-/tmp}/aeci-posthog-apply.XXXXXX")"
trap 'rm -rf "$TMPDIR_APPLY"' EXIT

# ── Failure ledger ──────────────────────────────────────────────────────────────
# One `project<TAB>kind<TAB>name<TAB>detail` line per failure. A flat file rather than
# an associative array because bash 3.2 has none, and because a file survives subshells
# (which command substitution creates) where a shell array would not.
FAILURES="$TMPDIR_APPLY/failures.tsv"
: > "$FAILURES"
RECIPES="$TMPDIR_APPLY/recipes.txt"
: > "$RECIPES"

record_failure() {
  # $1 project key · $2 kind · $3 name · $4 detail
  printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" >> "$FAILURES"
  echo "    FAIL  [$1] $2 '$3' — $4"
}

record_recipe() {
  printf '%s\n' "$1" >> "$RECIPES"
}

# ── HTTP ────────────────────────────────────────────────────────────────────────
# Writes the body to $TMPDIR_APPLY/body and echoes the status code. Never returns
# non-zero — callers branch on the status, so a transport error must not abort the run.
api() {
  # $1 method · $2 path (project-relative or absolute) · $3 optional JSON body file
  local method="$1" path="$2" body_file="${3:-}"
  local url="${APP_HOST}${path}"
  local status
  # --verify is read-only, and the scheduled CI check relies on that (AECI-1958). Every
  # write path above already branches on MODE first. This guard is the backstop, so a
  # future branch that forgets cannot write from a check that is meant to only read.
  if [ "$MODE" != "apply" ] && [ "$method" != "GET" ]; then
    printf 'refused: %s %s in --%s mode\n' "$method" "$path" "$MODE" > "$TMPDIR_APPLY/body"
    printf '%s' 'RO!'
    return 0
  fi
  if [ -n "$body_file" ]; then
    status="$(curl -sS -o "$TMPDIR_APPLY/body" -w '%{http_code}' \
      -X "$method" "$url" \
      -H 'content-type: application/json' \
      -H "Authorization: Bearer ${API_KEY}" \
      --max-time 45 \
      --data-binary "@${body_file}" 2>"$TMPDIR_APPLY/curlerr")" || status='000'
  else
    status="$(curl -sS -o "$TMPDIR_APPLY/body" -w '%{http_code}' \
      -X "$method" "$url" \
      -H "Authorization: Bearer ${API_KEY}" \
      --max-time 45 2>"$TMPDIR_APPLY/curlerr")" || status='000'
  fi
  printf '%s' "$status"
}

body_snippet() {
  head -c 300 "$TMPDIR_APPLY/body" 2>/dev/null | tr '\n' ' '
}

# ── Preflight: probe EVERY scope up front, report ALL misses at once ────────────
#
# The whole point is that a key missing three scopes produces ONE report naming three,
# not three consecutive failed runs. Each probe is a cheap GET against the endpoint the
# applier will later write to — which also validates the PATH, not just the scope, and
# path drift is at least as likely as scope drift.
# The third field of each probe is `required` or `optional`, and it is LOAD-BEARING:
#
#   required — this applier cannot do its job without it. Block the project.
#   optional — probed so a missing scope is reported ONCE, here, instead of being
#              discovered later by whoever needs it. It must NOT block, because
#              nothing in this file uses it. Annotations are written by
#              `scripts/ci/posthog-deploy-marker.sh`, and log alerts are a §5
#              re-home path that is deliberately unused (recipe 4).
#
# The first version of this function collected every miss into one list and
# returned 1 if the list was non-empty, which made `optional` decorative and
# skipped BOTH projects over two scopes this script never calls. Keep the split.
preflight() {
  local project_id="$1" project_key="$2"
  local blocking="" advisory="" probe path status label required note

  echo "  preflight [$project_key / $project_id]"

  # `path|label|required`
  for probe in \
    "/api/projects/${project_id}/|project read|required" \
    "/api/projects/${project_id}/dashboards/?limit=1|dashboard read+write|required" \
    "/api/projects/${project_id}/insights/?limit=1|insight read+write|required" \
    "/api/projects/${project_id}/alerts/?limit=1|alert read+write|optional" \
    "/api/projects/${project_id}/annotations/?limit=1|annotation write (deploy markers)|optional" \
    "/api/projects/${project_id}/logs/alerts/?limit=1|log-alert read+write (future §5 re-home)|optional"
  do
    path="${probe%%|*}"
    label="$(printf '%s' "$probe" | cut -d'|' -f2)"
    required="$(printf '%s' "$probe" | cut -d'|' -f3)"
    status="$(api GET "$path")"
    case "$status" in
      200|201) echo "    ok    ${label}"; continue ;;
      404)     note="      - ${label}  (HTTP 404 — endpoint moved or product not enabled: ${path})
" ;;
      *)       note="      - ${label}  (HTTP ${status} on ${path})
" ;;
    esac
    if [ "$required" = "required" ]; then
      blocking="${blocking}${note}"
    else
      advisory="${advisory}${note}"
    fi
  done

  if [ -n "$advisory" ]; then
    echo "    ---- NOT AVAILABLE, NOT BLOCKING (nothing in this applier uses these) ----"
    printf '%s' "$advisory"
    echo "      Add these scopes only if you want the capability they gate:"
    echo "        annotation write  -> deploy markers draw a line on every insight"
    echo "                             (scripts/ci/posthog-deploy-marker.sh, same key)."
    echo "                             Without it the marker's EVENT leg still works."
    echo "        log alerts        -> the §5 tighter-cadence re-home path. Unused"
    echo "                             today (recipe 4); safe to leave off."
  fi

  if [ -n "$blocking" ]; then
    echo "    ---- BLOCKING: this applier cannot run without these ----"
    printf '%s' "$blocking"
    echo "    Fix the personal key at ${APP_HOST}/settings/user-api-keys, then re-run."
    echo "    Required scope union (spec §7 + §8.3): insight write, dashboard write,"
    echo "    alert write, project read — plus error tracking write + organization read"
    echo "    if the SAME key is also used for source-map upload (§AW5)."
    return 1
  fi
  return 0
}

# ── Idempotency helpers: find an existing object by key, then by name ───────────
#
# PostHog list endpoints paginate at 100 by default; ?limit=500 covers a plane this size
# with room to spare. If this ever grows past 500 objects the lookup silently starts
# missing them and the applier starts creating duplicates — assert rather than hope.
#
# ── Object identity: the key tag first, the name only as a fallback ─────────────
#
# PostHog objects have no external id field, so the original applier used the exact NAME
# as the identity. That works right up until a name changes — and then it does not rename
# anything, it creates a second object and leaves the first on the board, silently. It is
# also fragile in the other direction: production 354071 carried
# "…Cron job failed (any of the twelve…)" against a committed "…thirteen…", so a name-only
# lookup would have duplicated that insight on the next run (verified 2026-09-04).
#
# So every dashboard and insight in insights.json carries a stable `key`, pushed as the
# tag `aeci-key:<key>`. Resolution order:
#
#   1. the `aeci-key:<key>` tag   — authoritative, survives any rename
#   2. the current `name`         — first run after this change, before the tag exists
#   3. `previousNames` in order   — the same run, for objects already renamed upstream
#
# and whichever matches is then PATCHed with the current name, description, tags and
# query. After one apply everything carries its tag and steps 2–3 stop mattering — but
# they must stay, because they are what a fresh project falls back to.
#
# Alerts do NOT go through this function. PostHog alerts have no tags, so an alert cannot
# carry `aeci-key:`. Its identity rides on the insight it reads; see the alert loop.
find_object() {
  # $1 project_id · $2 collection (dashboards|insights) · $3 name
  # $4 optional JSON array of previous names · $5 optional stable key
  # echoes the id, or empty. Echoes "__OVERFLOW__" if the page filled up.
  local project_id="$1" collection="$2" name="$3" prev="${4:-[]}" key="${5:-}" status count id
  status="$(api GET "/api/projects/${project_id}/${collection}/?limit=500")"
  if [ "$status" != "200" ]; then
    printf '__ERROR__%s' "$status"
    return 0
  fi
  count="$(jq -r '(.results // []) | length' "$TMPDIR_APPLY/body")"
  if [ "$count" = "500" ]; then
    printf '__OVERFLOW__'
    return 0
  fi
  find_in_list "$TMPDIR_APPLY/body" "$name" "$prev" "$key"
}

# The lookup half of find_object, over a list response already on disk. The alert loop
# uses it to resolve 22 insights from one GET instead of 22.
find_in_list() {
  # $1 list response file · $2 name · $3 JSON array of previous names · $4 stable key
  local file="$1" name="$2" prev="${3:-[]}" key="${4:-}" id
  id="$(jq -r --arg n "$name" --arg k "$key" --argjson prev "$prev" '
      (.results // []) as $r
      | (if $k == "" then null
         else ($r | map(select(((.tags // []) | index("aeci-key:" + $k)) != null)) | .[0].id)
         end
         // ($r | map(select((.name // "") == $n)) | .[0].id)
         // (first($prev[] as $p | $r[] | select((.name // "") == $p) | .id))
         // "")' "$file")"
  printf '%s' "$id"
}

# ── Alert subscribers: committed by EMAIL, resolved to PostHog user ids ──────────
#
# PostHog emails an alert only to `subscribed_users`, and those must be members of the
# organization. project-config.json names each subscriber by email so a mailbox change
# is a one-line edit. A `posthogUserId`, when present, is used as-is. An email with no
# matching member is an ERROR, not a silent drop: an alert with no subscribers emails
# nobody and looks perfectly healthy. Echoes a JSON array of ids, or "__ERROR__<why>".
resolve_subscribers() {
  local status emails ids missing
  ids="$(jq -c '[.alertSubscribers[] | .posthogUserId // empty]' "$CONFIG")"
  emails="$(jq -c '[.alertSubscribers[] | select(.posthogUserId == null) | .email | ascii_downcase]' "$CONFIG")"
  if [ "$emails" = "[]" ]; then
    printf '%s' "$ids"
    return 0
  fi
  status="$(api GET "/api/organizations/@current/members/?limit=500")"
  if [ "$status" != "200" ]; then
    printf '__ERROR__organization member list returned HTTP %s (needs organization_member:read)' "$status"
    return 0
  fi
  missing="$(jq -r --argjson want "$emails" '
      [(.results // [])[] | .user.email // "" | ascii_downcase] as $have
      | [$want[] | select(. as $e | $have | index($e) | not)] | join(", ")' "$TMPDIR_APPLY/body")"
  if [ -n "$missing" ]; then
    printf '__ERROR__not a member of the PostHog organization: %s. Invite it, accept the invite, then re-run' "$missing"
    return 0
  fi
  jq -c --argjson want "$emails" --argjson ids "$ids" '
      $ids + [(.results // [])[] | select((.user.email // "" | ascii_downcase) as $e | $want | index($e)) | .user.id]
      | unique' "$TMPDIR_APPLY/body"
}

# ── Apply one project ───────────────────────────────────────────────────────────
apply_project() {
  local project_key="$1" project_id="$2" wants_alerts="$3"
  local created=0 skipped=0

  echo ""
  echo "── project ${project_key} (${project_id}) ─────────────────────────────────"

  if [ "$MODE" != "dry-run" ]; then
    if ! preflight "$project_id" "$project_key"; then
      record_failure "$project_key" "preflight" "scopes" "one or more scopes/endpoints unavailable — see the list above"
      echo "  preflight failed; SKIPPING this project but continuing the run."
      return 0
    fi
  fi

  # ---- dashboards -------------------------------------------------------------
  local d_count d_i d_name d_desc d_pinned d_prev d_key d_id d_live_name d_live_desc d_live_tags d_tags body
  d_count="$(jq -r '.dashboards | length' "$INSIGHTS")"
  d_i=0
  # `dashboard-name<TAB>id` map, flat file (bash 3.2 has no associative arrays).
  : > "$TMPDIR_APPLY/dash-ids.tsv"

  while [ "$d_i" -lt "$d_count" ]; do
    d_name="$(jq -r --argjson i "$d_i" '.dashboards[$i].name' "$INSIGHTS")"
    d_desc="$(jq -r --argjson i "$d_i" '.dashboards[$i].description' "$INSIGHTS")"
    d_pinned="$(jq -r --argjson i "$d_i" '.dashboards[$i].pinned' "$INSIGHTS")"
    d_prev="$(jq -c --argjson i "$d_i" '.dashboards[$i].previousNames // []' "$INSIGHTS")"
    d_key="$(jq -r --argjson i "$d_i" '.dashboards[$i].key // ""' "$INSIGHTS")"
    d_tags="$(jq -c --argjson i "$d_i" '.dashboards[$i].tags' "$INSIGHTS")"
    d_i=$((d_i + 1))

    if [ "$MODE" = "dry-run" ]; then
      echo "  PLAN  dashboard  '${d_name}'"
      continue
    fi

    d_id="$(find_object "$project_id" "dashboards" "$d_name" "$d_prev" "$d_key")"
    case "$d_id" in
      __OVERFLOW__)
        record_failure "$project_key" "dashboard" "$d_name" "the dashboards list hit the 500-row page cap — the key lookup can no longer be trusted; paginate before re-running"
        continue ;;
      __ERROR__*)
        record_failure "$project_key" "dashboard" "$d_name" "list failed (HTTP ${d_id#__ERROR__})"
        continue ;;
    esac

    local status
    if [ -n "$d_id" ]; then
      # A board that already exists still has to be RECONCILED. The first version of
      # this loop skipped outright, which meant an edited name or description in this
      # file never reached the live board and the two drifted apart with no signal —
      # the same class of silent divergence the insight drift check exists to catch.
      # Read the object itself. find_object left the LIST response in $body and may have
      # matched on a previous name, so the live name has to come from the object.
      status="$(api GET "/api/projects/${project_id}/dashboards/${d_id}/")"
      if [ "$status" != "200" ]; then
        record_failure "$project_key" "dashboard" "$d_name" "read-back for the reconcile check returned ${status}"
        continue
      fi
      d_live_name="$(jq -r '.name // ""' "$TMPDIR_APPLY/body")"
      d_live_desc="$(jq -r '.description // ""' "$TMPDIR_APPLY/body")"
      d_live_tags="$(jq -c '(.tags // []) | sort' "$TMPDIR_APPLY/body")"

      if [ "$d_live_name" = "$d_name" ] && [ "$d_live_desc" = "$d_desc" ] \
         && [ "$d_live_tags" = "$(printf '%s' "$d_tags" | jq -c 'sort')" ]; then
        echo "  skip  dashboard  '${d_name}' (id ${d_id})"
        skipped=$((skipped + 1))
        printf '%s\t%s\n' "$d_name" "$d_id" >> "$TMPDIR_APPLY/dash-ids.tsv"
        continue
      fi

      if [ "$MODE" = "verify" ]; then
        if [ "$d_live_name" != "$d_name" ]; then
          record_failure "$project_key" "dashboard" "$d_name" "DRIFT: live board is still named '${d_live_name}'. Re-run without --verify to rename it in place."
        else
          record_failure "$project_key" "dashboard" "$d_name" "DRIFT: the live description differs from the committed one. Re-run without --verify to overwrite."
        fi
        printf '%s\t%s\n' "$d_name" "$d_id" >> "$TMPDIR_APPLY/dash-ids.tsv"
        continue
      fi

      if [ "$d_live_name" != "$d_name" ]; then
        echo "  renam dashboard  '${d_live_name}' → '${d_name}' (id ${d_id})"
      else
        echo "  updat dashboard  '${d_name}' (id ${d_id}) — description changed"
      fi
      body="$TMPDIR_APPLY/dash.json"
      jq -n --arg n "$d_name" --arg d "$d_desc" --argjson p "$d_pinned" --argjson t "$d_tags" \
        '{name: $n, description: $d, pinned: $p, tags: $t}' > "$body"
      status="$(api PATCH "/api/projects/${project_id}/dashboards/${d_id}/" "$body")"
      if [ "$status" != "200" ] && [ "$status" != "201" ]; then
        record_failure "$project_key" "dashboard" "$d_name" "PATCH returned ${status} — $(body_snippet)"
        continue
      fi
      created=$((created + 1))
    elif [ "$MODE" = "verify" ]; then
      record_failure "$project_key" "dashboard" "$d_name" "MISSING on the live project"
      continue
    else
      body="$TMPDIR_APPLY/dash.json"
      jq -n --arg n "$d_name" --arg d "$d_desc" --argjson p "$d_pinned" --argjson t "$d_tags" \
        '{name: $n, description: $d, pinned: $p, tags: $t}' > "$body"
      status="$(api POST "/api/projects/${project_id}/dashboards/" "$body")"
      if [ "$status" = "201" ] || [ "$status" = "200" ]; then
        d_id="$(jq -r '.id' "$TMPDIR_APPLY/body")"
        echo "  new   dashboard  '${d_name}' (id ${d_id})"
        created=$((created + 1))
      else
        record_failure "$project_key" "dashboard" "$d_name" "POST returned ${status} — $(body_snippet)"
        continue
      fi
    fi
    printf '%s\t%s\n' "$d_name" "$d_id" >> "$TMPDIR_APPLY/dash-ids.tsv"
  done

  # ---- insights ---------------------------------------------------------------
  local i_count i_i i_name i_dash i_prev i_key i_tags i_id i_dash_id
  i_count="$(jq -r '.insights | length' "$INSIGHTS")"
  i_i=0
  while [ "$i_i" -lt "$i_count" ]; do
    i_name="$(jq -r --argjson i "$i_i" '.insights[$i].name' "$INSIGHTS")"
    i_dash="$(jq -r --argjson i "$i_i" '.insights[$i].dashboard' "$INSIGHTS")"
    i_prev="$(jq -c --argjson i "$i_i" '.insights[$i].previousNames // []' "$INSIGHTS")"
    i_key="$(jq -r --argjson i "$i_i" '.insights[$i].key // ""' "$INSIGHTS")"
    i_tags="$(jq -c --argjson i "$i_i" '.insights[$i].tags' "$INSIGHTS")"
    i_i=$((i_i + 1))

    if [ "$MODE" = "dry-run" ]; then
      echo "  PLAN  insight    '${i_name}'  → board '${i_dash}'"
      continue
    fi

    i_id="$(find_object "$project_id" "insights" "$i_name" "$i_prev" "$i_key")"
    case "$i_id" in
      __OVERFLOW__)
        record_failure "$project_key" "insight" "$i_name" "the insights list hit the 500-row page cap — the key lookup can no longer be trusted; paginate before re-running"
        continue ;;
      __ERROR__*)
        record_failure "$project_key" "insight" "$i_name" "list failed (HTTP ${i_id#__ERROR__})"
        continue ;;
    esac

    if [ -n "$i_id" ]; then
      # Drift check: is the LIVE object still the committed one? This is the check that
      # catches a fix made in the UI instead of in this repo — the failure mode that
      # makes a committed-JSON plane quietly stop describing reality.
      #
      # It covers NAME and DESCRIPTION as well as the query. Query-only was a hole with
      # teeth: the text an operator actually reads on the board is the name and the
      # description, so editing either in this file produced a run of clean `skip` lines
      # and changed nothing live. Anything reconciled here has to be compared here.
      local live_query committed_query live_name live_desc committed_desc live_tags get_status
      local live_filters committed_filters live_fta committed_fta
      get_status="$(api GET "/api/projects/${project_id}/insights/${i_id}/")"
      if [ "$get_status" != "200" ]; then
        record_failure "$project_key" "insight" "$i_name" "read-back for the drift check returned ${get_status}"
        continue
      fi
      # AECI-1054: a native insight (`queryNode`) has no HogQL string. PostHog fills its
      # own defaults into a stored query, so comparing whole objects would report drift on
      # every run. Instead, every leaf the committed node sets must hold the same value on
      # the live node, and every committed array must have the same length live (so a
      # series or property filter added in the UI is drift, and `properties: []` pins
      # "no filters"). Extra live object keys are PostHog's and are ignored. The comparison
      # result stands in for the query string, so the drift branches below are shared.
      local committed_node i_native
      committed_node="$(jq -c --arg k "$i_key" '.insights[] | select(.key == $k) | .queryNode // null' "$INSIGHTS")"
      if [ "$committed_node" != "null" ]; then i_native=1; else i_native=0; fi
      if [ "$i_native" = "1" ]; then
        live_query="$(jq -r --argjson c "$committed_node" '
            .query as $live
            | if ([$c | paths(scalars)] | all(. as $p | ($live | getpath($p)) == ($c | getpath($p))))
                 and ([$c | paths(arrays)] | all(. as $p | ($live | getpath($p) | length?) == ($c | getpath($p) | length)))
              then "match" else "differs" end' "$TMPDIR_APPLY/body")"
      else
        live_query="$(jq -r '.query.source.query // ""' "$TMPDIR_APPLY/body")"
      fi
      live_name="$(jq -r '.name // ""' "$TMPDIR_APPLY/body")"
      live_desc="$(jq -r '.description // ""' "$TMPDIR_APPLY/body")"
      live_tags="$(jq -c '(.tags // []) | sort' "$TMPDIR_APPLY/body")"
      if [ "$i_native" = "1" ]; then
        committed_query="match"
      else
        committed_query="$(jq -r --arg k "$i_key" '.insights[] | select(.key == $k) | .query' "$INSIGHTS")"
      fi
      committed_desc="$(jq -r --arg k "$i_key" '.insights[] | select(.key == $k) | .description' "$INSIGHTS")"
      # AECI-858: `filters` is compared whole (null when absent on both sides), so a
      # dateRange edit counts as drift too. The filterTestAccounts flag gets its own
      # --verify message below, because it is the one that fails silently.
      if [ "$i_native" = "1" ]; then
        # The node comparison above already covers its own filters. The flag sits on
        # query.source, not on query.source.filters, for a native query.
        live_filters="null"
        committed_filters="null"
        live_fta="$(jq -r '.query.source.filterTestAccounts // false' "$TMPDIR_APPLY/body")"
        committed_fta="$(jq -r --argjson c "$committed_node" '$c.source.filterTestAccounts // false' -n)"
      else
        live_filters="$(jq -cS '.query.source.filters // null' "$TMPDIR_APPLY/body")"
        committed_filters="$(jq -cS --arg k "$i_key" '.insights[] | select(.key == $k) | .filters // null' "$INSIGHTS")"
        live_fta="$(jq -r '.query.source.filters.filterTestAccounts // false' "$TMPDIR_APPLY/body")"
        committed_fta="$(jq -r --arg k "$i_key" '.insights[] | select(.key == $k) | .filters.filterTestAccounts // false' "$INSIGHTS")"
      fi
      if [ "$live_query" != "$committed_query" ] || [ "$live_name" != "$i_name" ] \
         || [ "$live_desc" != "$committed_desc" ] \
         || [ "$live_filters" != "$committed_filters" ] \
         || [ "$live_tags" != "$(printf '%s' "$i_tags" | jq -c 'sort')" ]; then
        if [ "$MODE" = "verify" ]; then
          if [ "$committed_fta" = "true" ] && [ "$live_fta" != "true" ]; then
            record_failure "$project_key" "insight" "$i_name" "DRIFT: filterTestAccounts is OFF on the live insight, so it counts internal users. Re-run without --verify to restore it."
          elif [ "$live_name" != "$i_name" ]; then
            record_failure "$project_key" "insight" "$i_name" "DRIFT: the live insight is still named '${live_name}'. Re-run without --verify to rename it in place."
          elif [ "$live_query" != "$committed_query" ]; then
            record_failure "$project_key" "insight" "$i_name" "DRIFT: the live query differs from the committed one (someone edited it in the UI, or this file changed). Re-run without --verify to overwrite."
          elif [ "$live_filters" != "$committed_filters" ]; then
            record_failure "$project_key" "insight" "$i_name" "DRIFT: the live query filters differ from the committed ones. Re-run without --verify to overwrite."
          else
            record_failure "$project_key" "insight" "$i_name" "DRIFT: the live description differs from the committed one. Re-run without --verify to overwrite."
          fi
          continue
        fi
        if [ "$live_name" != "$i_name" ]; then
          echo "  renam insight    '${live_name}' → '${i_name}' (id ${i_id})"
        else
          echo "  drift insight    '${i_name}' (id ${i_id}) — overwriting the live copy"
        fi
      else
        echo "  skip  insight    '${i_name}' (id ${i_id})"
        skipped=$((skipped + 1))
        continue
      fi
    elif [ "$MODE" = "verify" ]; then
      record_failure "$project_key" "insight" "$i_name" "MISSING on the live project"
      continue
    fi

    i_dash_id="$(awk -F'\t' -v n="$i_dash" '$1 == n {print $2; exit}' "$TMPDIR_APPLY/dash-ids.tsv")"
    if [ -z "${i_dash_id:-}" ]; then
      record_failure "$project_key" "insight" "$i_name" "its dashboard '${i_dash}' was not created, so it has nowhere to land"
      continue
    fi

    body="$TMPDIR_APPLY/insight.json"
    jq -n \
      --arg n "$i_name" \
      --arg d "$(jq -r --arg k "$i_key" '.insights[] | select(.key == $k) | .description' "$INSIGHTS")" \
      --arg q "$(jq -r --arg k "$i_key" '.insights[] | select(.key == $k) | .query' "$INSIGHTS")" \
      --arg disp "$(jq -r --arg k "$i_key" '.insights[] | select(.key == $k) | .display' "$INSIGHTS")" \
      --argjson t "$i_tags" \
      --argjson dash "$i_dash_id" \
      --argjson f "$(jq -c --arg k "$i_key" '.insights[] | select(.key == $k) | .filters // null' "$INSIGHTS")" \
      --argjson node "$(jq -c --arg k "$i_key" '.insights[] | select(.key == $k) | .queryNode // null' "$INSIGHTS")" \
      '{
         name: $n,
         description: $d,
         tags: $t,
         dashboards: [$dash],
         query: (if $node != null then $node
                 else { kind: "DataVisualizationNode", display: $disp,
                        source: ({ kind: "HogQLQuery", query: $q } + (if $f == null then {} else { filters: $f } end)) }
                 end)
       }' > "$body"

    local status
    if [ -n "$i_id" ]; then
      status="$(api PATCH "/api/projects/${project_id}/insights/${i_id}/" "$body")"
    else
      status="$(api POST "/api/projects/${project_id}/insights/" "$body")"
    fi
    if [ "$status" = "201" ] || [ "$status" = "200" ]; then
      i_id="$(jq -r '.id' "$TMPDIR_APPLY/body")"
      echo "  ok    insight    '${i_name}' (id ${i_id})"
      created=$((created + 1))
    else
      record_failure "$project_key" "insight" "$i_name" "write returned ${status} — $(body_snippet)"
    fi
  done

  # ---- alerts (prod only) -----------------------------------------------------
  #
  # ── Alert identity (AECI-1456) ──────────────────────────────────────────────────
  #
  # PostHog alerts have no `tags` and no `description`, so an alert cannot carry the
  # `aeci-key:` tag that dashboards and insights do. Its identity is the committed `key`,
  # carried on the live project by a one-to-one link:
  #
  #   key → insightKey → the `aeci-key:<insightKey>` tag → insight id → the alert on it
  #
  # Preflight holds the link one-to-one: no two committed alerts share an `insightKey`.
  # Match order for each committed alert:
  #
  #   1. live alerts on the resolved insight. More than one is a DUPLICATE: keep the one
  #      named as committed, else the oldest, and report every other one.
  #   2. if none, the live alert named as committed, then each `previousNames` entry.
  #      Only alerts no committed insight claims are eligible, so step 2 cannot steal
  #      another entry's alert.
  #
  # Before this, alerts were found by NAME, so a rename created a second alert and both
  # emailed (2026-10-22). Duplicates and orphans are REPORTED, never deleted: an
  # automatic delete of an alert is a silent loss of paging.
  if [ "$wants_alerts" != "true" ]; then
    echo "  ----  alerts skipped: '${project_key}' is not the production project (by design)."
  else
    local a_count a_i a_key a_name a_prev a_insight a_insight_key a_insight_prev a_id a_insight_id subscribers
    local status a_live a_live_name a_live_insight a_live_users a_live_interval a_live_enabled
    local a_want_interval a_want_enabled a_spec a_cands a_by a_count_live a_claimed a_matched
    local dup_id dup_name orphan_id orphan_name
    local live_alerts="$TMPDIR_APPLY/alerts-live.json" live_insights="$TMPDIR_APPLY/insights-live.json"
    local alert_insights="$TMPDIR_APPLY/alert-insights.tsv" matched="$TMPDIR_APPLY/alerts-matched.txt"
    local reported="$TMPDIR_APPLY/alerts-reported.txt"
    # The live insight id of an alert. `.insight` is an object on the alert endpoints we
    # have seen, but a bare id is accepted too. Compared as a string on both sides.
    local jq_iid='def iid: (.insight | if type == "object" then .id else . end) | if . == null then "" else tostring end;'
    # An alert's rules (condition, threshold, query config) in the shape alerts.json commits
    # them (AECI-1667). `threshold.configuration` only: PostHog wraps it in an object
    # carrying its own id, created_at and name. The configuration is compared EXACTLY,
    # null-valued keys dropped, so a bound added in the UI (`lower: 5`) reads as drift while
    # an unset `lower: null` does not. `pick($w)` keeps only the keys the committed side
    # has, at every depth; it is used for `condition` and `config` only, where PostHog adds
    # its own defaults. Both sides go through `norm`, which also canonicalises numbers.
    local jq_alert_rules='def rules: {condition: (.condition // null), threshold: {configuration: (.threshold.configuration // null)}, config: (.config // null)};
      def pick($w): if ($w | type) == "object" and type == "object" then with_entries(select(.key as $k | $w | has($k)) | .key as $k | .value |= pick($w[$k])) elif type == "number" then . + 0 else . end;
      def strip: walk(if type == "object" then with_entries(select(.value != null)) elif type == "number" then . + 0 else . end);
      def norm($w): {condition: (.condition | pick($w.condition)), threshold: {configuration: (.threshold.configuration | strip)}, config: (.config | pick($w.config))};'
    local a_want_rules a_live_rules a_meta_match a_rules_match
    : > "$alert_insights"
    : > "$matched"
    : > "$reported"
    subscribers="[]"
    if [ "$MODE" != "dry-run" ]; then
      subscribers="$(resolve_subscribers)"
      case "$subscribers" in
        __ERROR__*)
          record_failure "$project_key" "alerts" "subscribers" "${subscribers#__ERROR__}"
          echo "  alerts skipped: the subscriber list could not be resolved, and an alert"
          echo "  written without it would email nobody."
          echo "  summary [${project_key}]: ${created} written, ${skipped} already present"
          return 0 ;;
      esac

      # One GET each for the live alerts and the live insights, not one per alert. Read
      # after the insight loop above, so an insight created this run is in the list.
      for a_by in alerts insights; do
        status="$(api GET "/api/projects/${project_id}/${a_by}/?limit=500")"
        if [ "$status" != "200" ]; then
          record_failure "$project_key" "alerts" "${a_by} list" "GET returned ${status} — $(body_snippet)"
          echo "  alerts skipped: the live ${a_by} list could not be read."
          echo "  summary [${project_key}]: ${created} written, ${skipped} already present"
          return 0
        fi
        a_count_live="$(jq -r '(.results // []) | length' "$TMPDIR_APPLY/body")"
        if [ "$a_count_live" = "500" ]; then
          record_failure "$project_key" "alerts" "${a_by} list" "the ${a_by} list hit the 500-row page cap, so the alert lookup can no longer be trusted. Paginate before re-running."
          echo "  alerts skipped: the live ${a_by} list is truncated."
          echo "  summary [${project_key}]: ${created} written, ${skipped} already present"
          return 0
        fi
        if [ "$a_by" = "alerts" ]; then
          cp "$TMPDIR_APPLY/body" "$live_alerts"
        else
          cp "$TMPDIR_APPLY/body" "$live_insights"
        fi
      done
    fi

    a_count="$(jq -r '.alerts | length' "$ALERTS")"

    # Pass 1: resolve every alert's source insight FIRST (`key<TAB>insight id`, the id
    # empty when unresolved). Step 2 of the match needs the whole claimed set up front,
    # or the outcome would depend on the order of alerts.json.
    if [ "$MODE" != "dry-run" ]; then
      a_i=0
      while [ "$a_i" -lt "$a_count" ]; do
        a_key="$(jq -r --argjson i "$a_i" '.alerts[$i].key' "$ALERTS")"
        a_insight_key="$(jq -r --argjson i "$a_i" '.alerts[$i].insightKey' "$ALERTS")"
        a_insight="$(jq -r --arg k "$a_insight_key" '.insights[] | select(.key == $k) | .name' "$INSIGHTS")"
        a_insight_prev="$(jq -c --arg k "$a_insight_key" '(.insights[] | select(.key == $k) | .previousNames) // []' "$INSIGHTS")"
        a_i=$((a_i + 1))
        a_insight_id="$(find_in_list "$live_insights" "$a_insight" "$a_insight_prev" "$a_insight_key")"
        printf '%s\t%s\n' "$a_key" "$a_insight_id" >> "$alert_insights"
      done
      a_claimed="$(cut -f2 "$alert_insights" | jq -R . | jq -sc 'map(select(. != ""))')"
    fi

    a_i=0
    while [ "$a_i" -lt "$a_count" ]; do
      a_spec="$(jq -c --argjson i "$a_i" '.alerts[$i]' "$ALERTS")"
      a_key="$(printf '%s' "$a_spec" | jq -r '.key')"
      a_name="$(printf '%s' "$a_spec" | jq -r '.name')"
      a_prev="$(printf '%s' "$a_spec" | jq -c '.previousNames // []')"
      a_insight_key="$(printf '%s' "$a_spec" | jq -r '.insightKey')"
      a_want_interval="$(printf '%s' "$a_spec" | jq -r '.calculationInterval')"
      a_want_enabled="$(printf '%s' "$a_spec" | jq -r '.enabled')"
      # Display only. The link is the key above.
      a_insight="$(jq -r --arg k "$a_insight_key" '.insights[] | select(.key == $k) | .name' "$INSIGHTS")"
      a_i=$((a_i + 1))

      if [ "$MODE" = "dry-run" ]; then
        echo "  PLAN  alert      '${a_name}'  ← insight '${a_insight}'"
        continue
      fi

      # An alert whose source cannot be resolved is SKIPPED with a failure rather than
      # attached to a guess: an alert pointed at the wrong insight evaluates a real number
      # against the wrong threshold and looks perfectly healthy.
      a_insight_id="$(awk -F'\t' -v k="$a_key" '$1 == k {print $2; exit}' "$alert_insights")"
      if [ -z "$a_insight_id" ]; then
        record_failure "$project_key" "alert" "$a_name" "its source insight '${a_insight}' (key ${a_insight_key}) could not be resolved"
        continue
      fi

      # Step 1: live alerts on the resolved insight, the keeper first.
      a_matched="$(jq -R . "$matched" | jq -sc .)"
      a_cands="$(jq -c --arg iid "$a_insight_id" --arg n "$a_name" "${jq_iid}"'
          [(.results // [])[] | select(iid == $iid)]
          | sort_by(.created_at // "", (.id | tostring))
          | map(select((.name // "") == $n)) + map(select((.name // "") != $n))' "$live_alerts")"
      a_by="insight"
      a_live="$(printf '%s' "$a_cands" | jq -c '.[0] // empty')"
      printf '%s' "$a_cands" | jq -r '.[1:][] | "\(.id)\t\(.name // "")"' > "$TMPDIR_APPLY/alert-dupes.tsv"
      while IFS="$(printf '\t')" read -r dup_id dup_name; do
        [ -n "$dup_id" ] || continue
        printf '%s\n' "$dup_id" >> "$reported"
        record_failure "$project_key" "alert" "$a_name" "DUPLICATE: alert ${dup_id} '${dup_name}' also reads insight ${a_insight_id}. Delete it by hand."
      done < "$TMPDIR_APPLY/alert-dupes.tsv"

      # Step 2: no alert on the insight, so fall back to the name, then previousNames.
      if [ -z "$a_live" ]; then
        a_by="name"
        a_live="$(jq -c --arg n "$a_name" --argjson prev "$a_prev" \
            --argjson claimed "$a_claimed" --argjson taken "$a_matched" "${jq_iid}"'
            [(.results // [])[]
             | select(iid as $i | $claimed | index($i) | not)
             | select((.id | tostring) as $i | $taken | index($i) | not)] as $r
            | ($r | map(select((.name // "") == $n)) | .[0])
              // first($prev[] as $p | $r[] | select((.name // "") == $p))
              // empty' "$live_alerts")"
      fi

      if [ -n "$a_live" ]; then
        a_id="$(printf '%s' "$a_live" | jq -r '.id')"
        printf '%s\n' "$a_id" >> "$matched"
        a_live_name="$(printf '%s' "$a_live" | jq -r '.name // ""')"
        a_live_insight="$(printf '%s' "$a_live" | jq -r "${jq_iid}"' iid')"
        if [ "$a_by" = "name" ]; then
          # Found by name, so it reads some other insight (or none). Not re-pointed here:
          # the committed threshold and column were written for the committed insight.
          record_failure "$project_key" "alert" "$a_name" "MISLINKED: alert ${a_id} '${a_live_name}' was matched by name but reads insight '${a_live_insight}', not ${a_insight_id}. Point it at the committed insight in the UI, or delete it and re-run."
        fi
        # Reconcile every committed field: the name, who is emailed, how often it is
        # checked, whether it is on, and the rules (condition, threshold, query config).
        # The rules are compared in a normalised form (AECI-1667, see jq_alert_rules):
        # the threshold configuration exactly, condition and config projected onto the
        # committed keys, so fields PostHog adds never read as drift. `jq -S` makes key
        # order irrelevant.
        a_live_users="$(printf '%s' "$a_live" | jq -c '[(.subscribed_users // [])[] | if type == "object" then .id else . end] | sort')"
        a_live_interval="$(printf '%s' "$a_live" | jq -r '.calculation_interval // ""')"
        a_live_enabled="$(printf '%s' "$a_live" | jq -r '.enabled')"
        a_want_rules="$(printf '%s' "$a_spec" | jq -cS "${jq_alert_rules}"' rules | . as $s | norm($s)')"
        a_live_rules="$(jq -cnS --argjson live "$a_live" --argjson want "$a_want_rules" "${jq_alert_rules}"'
            $live | rules | norm($want)')"
        a_meta_match=0
        if [ "$a_live_users" = "$(printf '%s' "$subscribers" | jq -c 'sort')" ] \
          && [ "$a_live_interval" = "$a_want_interval" ] \
          && [ "$a_live_enabled" = "$a_want_enabled" ]; then
          a_meta_match=1
        fi
        a_rules_match=0
        [ "$a_live_rules" = "$a_want_rules" ] && a_rules_match=1
        if [ "$a_live_name" = "$a_name" ] && [ "$a_meta_match" = 1 ] && [ "$a_rules_match" = 1 ]; then
          echo "  skip  alert      '${a_name}' (id ${a_id})"
          skipped=$((skipped + 1))
          continue
        fi
        if [ "$MODE" = "verify" ]; then
          if [ "$a_live_name" != "$a_name" ]; then
            record_failure "$project_key" "alert" "$a_name" "DRIFT: the live alert ${a_id} is still named '${a_live_name}'. Re-run without --verify to rename it in place."
          fi
          if [ "$a_meta_match" != 1 ]; then
            record_failure "$project_key" "alert" "$a_name" "DRIFT: live subscribers ${a_live_users}, interval '${a_live_interval}', enabled ${a_live_enabled}; committed ${subscribers}, '${a_want_interval}', ${a_want_enabled}. Re-run without --verify to overwrite."
          fi
          if [ "$a_rules_match" != 1 ]; then
            record_failure "$project_key" "alert" "$a_name" "DRIFT: live threshold/condition/config ${a_live_rules}; committed ${a_want_rules}. Re-run without --verify to overwrite."
          fi
          continue
        fi
        body="$TMPDIR_APPLY/alert.json"
        jq -n \
          --arg n "$a_name" \
          --argjson users "$subscribers" \
          --arg interval "$a_want_interval" \
          --argjson enabled "$a_want_enabled" \
          --argjson spec "$a_spec" \
          '{
             name: $n,
             subscribed_users: $users,
             calculation_interval: $interval,
             enabled: $enabled,
             condition: $spec.condition,
             threshold: { configuration: $spec.threshold.configuration },
             config: $spec.config
           }' > "$body"
        status="$(api PATCH "/api/projects/${project_id}/alerts/${a_id}/" "$body")"
        if [ "$status" = "200" ]; then
          if [ "$a_live_name" != "$a_name" ]; then
            echo "  renam alert      '${a_live_name}' → '${a_name}' (id ${a_id})"
          fi
          if [ "$a_rules_match" != 1 ]; then
            echo "  updat alert      '${a_name}' (id ${a_id}) — threshold/condition/config reconciled"
          fi
          if [ "$a_meta_match" != 1 ]; then
            echo "  updat alert      '${a_name}' (id ${a_id}) — subscribers/interval/enabled reconciled"
          fi
          created=$((created + 1))
        else
          record_failure "$project_key" "alert" "$a_name" "PATCH returned ${status} — $(body_snippet)"
        fi
        continue
      fi
      if [ "$MODE" = "verify" ]; then
        record_failure "$project_key" "alert" "$a_name" "MISSING on the live project"
        continue
      fi

      body="$TMPDIR_APPLY/alert.json"
      jq -n \
        --arg n "$a_name" \
        --argjson insight "$a_insight_id" \
        --argjson users "$subscribers" \
        --argjson spec "$a_spec" \
        '{
           name: $n,
           insight: $insight,
           subscribed_users: $users,
           enabled: $spec.enabled,
           calculation_interval: $spec.calculationInterval,
           condition: $spec.condition,
           threshold: $spec.threshold,
           config: $spec.config
         }' > "$body"

      status="$(api POST "/api/projects/${project_id}/alerts/" "$body")"
      if [ "$status" = "201" ] || [ "$status" = "200" ]; then
        echo "  new   alert      '${a_name}' (id $(jq -r '.id' "$TMPDIR_APPLY/body"))"
        created=$((created + 1))
      else
        record_failure "$project_key" "alert" "$a_name" "POST returned ${status} — $(body_snippet)"
      fi
    done

    # Orphans: a live `AECi —` alert that no committed entry matched. Most likely an old
    # copy left by a rename made before AECI-1456. Reported, never deleted. A dry-run
    # makes no API calls, so it cannot see orphans.
    if [ "$MODE" != "dry-run" ]; then
      cat "$reported" >> "$matched"
      # A live alert carrying the name or a previousName of an entry whose insight did NOT
      # resolve is not an orphan: that entry is already a failure above, and "delete it
      # by hand" would be the wrong advice for it. Only those entries' names are exempt.
      # An entry whose insight resolved has had its chance to match, so a leftover copy
      # under its old name on another insight IS an orphan.
      jq -r --argjson taken "$(jq -R . "$matched" | jq -sc .)" \
          --argjson names "$(awk -F'\t' '$2 == "" {print $1}' "$alert_insights" | jq -R . | jq -sc . \
            | jq -c --slurpfile a "$ALERTS" '. as $u
                | [($a[0].alerts // [])[] | select(.key as $k | $u | index($k))
                   | .name, (.previousNames // [])[]]')" '
          (.results // [])[]
          | select((.name // "") | startswith("AECi —"))
          | select((.name // "") as $n | $names | index($n) | not)
          | select((.id | tostring) as $i | $taken | index($i) | not)
          | "\(.id)\t\(.name)"' "$live_alerts" > "$TMPDIR_APPLY/alert-orphans.tsv"
      while IFS="$(printf '\t')" read -r orphan_id orphan_name; do
        [ -n "$orphan_id" ] || continue
        record_failure "$project_key" "alert" "$orphan_name" "ORPHAN: live alert ${orphan_id} '${orphan_name}' matches no entry in alerts.json. Delete it by hand, or add it."
      done < "$TMPDIR_APPLY/alert-orphans.tsv"
    fi
  fi

  echo "  summary [${project_key}]: ${created} written, ${skipped} already present"
}

# ── Recreate recipes for anything the API cannot express ────────────────────────
#
# The contract is: nothing is silently missing. If the applier cannot make an API call,
# it prints the manual steps instead of pretending the plane is complete.
emit_recipes() {
  record_recipe ""
  record_recipe "RECREATE RECIPES — steps this applier deliberately does NOT perform"
  record_recipe "========================================================================"
  record_recipe ""
  record_recipe "1. ERROR TRACKING (exception autocapture) is a PRODUCT TOGGLE, not an API"
  record_recipe "   object. Enabling it needs the 'product_enablement:write' scope, which"
  record_recipe "   personal API keys do not carry. Until it is on, browser and Worker"
  record_recipe "   exception capture has nowhere to land."
  record_recipe "     -> ${APP_HOST}/project/<id>/settings/error-tracking  (both projects)"
  record_recipe ""
  record_recipe "2. INTERNAL-USER EXCLUSION is a project setting, and it is already on."
  record_recipe "     -> ${APP_HOST}/project/354071/settings/project  ->  Product analytics"
  record_recipe "        -> 'Filter out internal and test users'. The rule is the person"
  record_recipe "        property 'is_internal' is not set. The web app sets is_internal on"
  record_recipe "        admin-role sign-in (AECI-1053), so there is no email to add."
  record_recipe "        Do not remove that rule: committed insights rely on it."
  record_recipe ""
  record_recipe "3. NON-EMAIL ALERT DELIVERY (Slack / Discord / HTTPS webhook) is a"
  record_recipe "   cdp-functions object, not a field on the alert. Deliberately not wired:"
  record_recipe "   AECi has no Slack (CLAUDE.md), and email to \$SUPPORT_EMAIL is the"
  record_recipe "   established operator channel."
  record_recipe "     -> If that changes: integrations-channels-retrieve, then create a"
  record_recipe "        cdp-function filtered on the alert id."
  record_recipe ""
  record_recipe "4. LOG ALERTS (PostHog's other alert type) support 5/10/15/30/60-minute"
  record_recipe "   windows — TIGHTER than the hourly insight-alert floor this plane runs"
  record_recipe "   at. Not used yet, because our failure signals are metrics and the"
  record_recipe "   equivalent log lines are not yet emitted for every path. If the hourly"
  record_recipe "   cadence proves too slow for the Worker error-rate alert, this is the"
  record_recipe "   upgrade path that does NOT need the Boost add-on."
  record_recipe "     -> POST ${APP_HOST}/api/projects/354071/logs/alerts/  (max 20/project)"
  record_recipe "        {\"name\", \"filters\": {\"severityLevels\": [\"error\"],"
  record_recipe "         \"serviceNames\": [\"aeci-api\"]}, \"threshold_count\", \"window_minutes\"}"
  record_recipe ""
  record_recipe "5. DASHBOARD TILE LAYOUT is not managed here. Insights land on their board"
  record_recipe "   in creation order; drag them where you want them. Layout is presentation,"
  record_recipe "   it carries no contract, and pinning it in JSON would make every"
  record_recipe "   cosmetic tweak a repo change."
}

# ── Run ─────────────────────────────────────────────────────────────────────────
echo "AECi PostHog observability applier — mode: ${MODE}"
echo "  config:   $CONFIG"
echo "  host:     $APP_HOST"
if [ "$MODE" = "dry-run" ]; then
  echo "  key:      not required in --dry-run (no writes, no scope probes)"
elif [ -z "$API_KEY" ]; then
  echo ""
  echo "apply.sh: no personal API key found." >&2
  echo "  Set POSTHOG_PERSONAL_API_KEY or POSTHOG_CLI_API_KEY to a phx_ key with the" >&2
  echo "  §7 + §8.3 scope union (insight write, dashboard write, alert write, project" >&2
  echo "  read; plus error tracking write + organization read if the same key also does" >&2
  echo "  source-map upload). Create one at ${APP_HOST}/settings/user-api-keys." >&2
  echo "  --verify needs only the read half: project, dashboard, insight and alert read." >&2
  echo "  Run by hand, it cannot read the GitHub Actions secret: export the key first." >&2
  echo "  In CI, the scheduled check passes POSTHOG_CONFIG_VERIFY_KEY (AECI-1958)." >&2
  exit 2
else
  echo "  key:      ${API_KEY%%_*}_… (${#API_KEY} chars)"
fi

P_COUNT="$(jq -r '.projects | length' "$CONFIG")"
P_I=0
while [ "$P_I" -lt "$P_COUNT" ]; do
  PKEY="$(jq -r --argjson i "$P_I" '.projects[$i].key' "$CONFIG")"
  PID="$(jq -r --argjson i "$P_I" '.projects[$i].id' "$CONFIG")"
  PALERTS="$(jq -r --argjson i "$P_I" '.projects[$i].receivesAlerts' "$CONFIG")"
  P_I=$((P_I + 1))
  if [ -n "$ONLY_PROJECT" ] && [ "$ONLY_PROJECT" != "$PKEY" ]; then
    continue
  fi
  apply_project "$PKEY" "$PID" "$PALERTS"
done

emit_recipes

echo ""
cat "$RECIPES"

# ── Per-project failure summary ─────────────────────────────────────────────────
echo ""
echo "========================================================================"
FAIL_COUNT="$(wc -l < "$FAILURES" | tr -d ' ')"
if [ "$FAIL_COUNT" = "0" ]; then
  echo "RESULT: clean — no failures."
  if [ "$MODE" = "apply" ]; then
    echo ""
    echo "Next: paste the dashboard URLs into docs/OBSERVABILITY.md (spec §7)."
    P_I=0
    while [ "$P_I" -lt "$P_COUNT" ]; do
      PID="$(jq -r --argjson i "$P_I" '.projects[$i].id' "$CONFIG")"
      echo "  ${APP_HOST}/project/${PID}/dashboard"
      P_I=$((P_I + 1))
    done
  fi
  exit 0
fi

echo "RESULT: ${FAIL_COUNT} failure(s). Per-project summary:"
# A `while read` over a sorted key list rather than an associative array — bash 3.2 again.
cut -f1 "$FAILURES" | sort -u > "$TMPDIR_APPLY/failed-projects.txt"
while IFS= read -r pkey; do
  [ -n "$pkey" ] || continue
  echo ""
  echo "  [${pkey}]"
  awk -F'\t' -v p="$pkey" '$1 == p { printf "    %-10s %s\n                 %s\n", $2, $3, $4 }' "$FAILURES"
done < "$TMPDIR_APPLY/failed-projects.txt"
echo ""
echo "The run COMPLETED — everything above this line that did not fail was applied."
echo "Fix the JSON (never the UI) and re-run; the applier is idempotent by stable key."
exit 1
