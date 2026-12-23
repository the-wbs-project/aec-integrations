# Local development

How to build, run and debug AECi on a workstation, including inside parallel Conductor
workspaces. Moved out of `CLAUDE.md` on 2026-09-23. Local tracing has its own doc,
[`local-tracing.md`](./local-tracing.md). Deploy-side version gating is in
[`CICD_PLAN.md`](./CICD_PLAN.md) §9.2.

## 1. Commands

```bash
pnpm install
pnpm dev
pnpm typecheck
pnpm lint
pnpm lint:fix
pnpm format
pnpm format:check
pnpm test
pnpm test:unit
pnpm test:e2e
pnpm build
```

| Command | What it does |
|---|---|
| `pnpm install` | Install dependencies. |
| `pnpm dev` | Boots the AECi app: SSR Worker on `:8788` and private API Worker on `:8787`, bound. Alias for `pnpm dev:bound`. Uses `.dev.vars` for secrets and the workspace's local Postgres database (§1a). |
| `pnpm typecheck` | Type check across the monorepo. |
| `pnpm lint` | The `AGENTS.md` size gate (`scripts/check-agents-md-size.mjs`), the `NOTIFICATIONS.md` drift check, the `alerts.json` runbook-pointer gate (`scripts/check-alert-runbook-pointers.mjs`), ESLint across all packages, the `apps/web` source-constraint guards, and Prettier `--check`. |
| `pnpm lint:fix` | ESLint `--fix` across all packages plus Prettier `--write`. |
| `pnpm format` | Prettier `--write .` |
| `pnpm format:check` | Prettier `--check .` |
| `pnpm test` | Unit plus integration tests. |
| `pnpm test:unit` | Vitest only. |
| `pnpm test:e2e` | Playwright against local `wrangler dev`. |
| `pnpm build` | Build for deployment. |

Local secrets live in `.dev.vars`, one per Worker package. They are not committed.
`.dev.vars.example` shows what is required.

## 1a. The local database (Postgres, AECI-2631)

> DRAFT for the Postgres move (AECI-2594), pending the go ruling AECI-2600.

The app database is Postgres. Locally it is one shared Postgres server per machine with one
database per workspace. The API Worker reaches it through its `HYPERDRIVE` binding, as it does
on a deployed tier. There is no manual step: `pnpm dev:agent` and `pnpm dev:conductor` start the
server, create the workspace database, migrate it and seed it.

**The server.** It is the `embedded-postgres` binary from the workspace's `node_modules`,
started on demand with `pg_ctl`. It keeps running after the stack stops, so the next boot and
every other workspace reuse it.

| Setting | Value |
|---|---|
| Data, log and state (macOS) | `~/Library/Caches/aeci/local-pg/<major>/` |
| Data, log and state (other) | `$XDG_CACHE_HOME/aeci/local-pg/<major>/`, default `~/.cache/...` |
| Override the location | `AECI_LOCAL_PG_HOME` |
| Address | `127.0.0.1` only, no socket file |
| Port | `54320`, or a free port when that one is taken. `AECI_LOCAL_PG_PORT` overrides it |
| User and password | `postgres` / `aeci-local`. A fixed local password, not a secret |
| Locale | `AECI_PG_LOCALE`, `C` by default. The collation ruling is open (AECI-2596) |

The data never sits in a repo. `server.json` beside the data records the port, so every
workspace finds the same server.

**The database.** Each workspace gets its own database, named from the workspace's real path:
`aeci_<folder>_<8 hex of the path's hash>`, for example `aeci_lahore_3f2a9c1d`. Two workspaces
never share one, so they boot side by side. The database comment records the workspace path.

**What a boot does.**

1. The launcher (`scripts/dev-launch.sh` or `scripts/dev-conductor.sh`) runs
   `apps/api/scripts/local-pg.ts env`. That starts the server if it is down, creates the
   workspace database if it is missing, and exports four variables: the three
   `AECI_PG_URL_LOCAL_{MIGRATOR,APP,READONLY}` strings and
   `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`.
2. The API's `dev:preview` runs `db:setup:local`. It applies `apps/api/migrations-pg/` with
   `scripts/pg-migrate.ts`, then the seeds in one transaction, then the local admin and vendor
   grants. Every step is idempotent, so a second boot changes nothing but fixture timestamps
   that are relative to now.
3. `wrangler dev` starts under `local-pg.ts exec`. It finds the Hyperdrive variable and connects
   the `HYPERDRIVE` binding straight to the workspace database. Wrangler prints `Found a
   non-empty CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE variable`.

When `AECI_PG_URL_LOCAL_MIGRATOR` is already set, as CI's `.github/actions/local-postgres` sets
it, every step uses that server instead and starts nothing.

**Commands.** Run them from `apps/api`, or prefix them with `pnpm --filter @aeci/api`.

| Command | What it does |
|---|---|
| `pnpm db:setup:local` | Start the server if needed, create, migrate and seed this workspace's database |
| `pnpm db:migrate:local` | The same, migrations only |
| `pnpm db:seed:local` | Apply every seed file in one transaction, then the grants |
| `pnpm db:seed:<name>:local` | Apply one seed file, for example `db:seed:catalog:local` |
| `pnpm db:reset:local` | Drop this workspace's database and set it up again |
| `pnpm db:psql:local` | Open `psql` on this workspace's database. Needs the Postgres client |
| `pnpm db:local-pg status` | Where the server lives, whether it runs, and this workspace's database |
| `pnpm db:local-pg list` | Every workspace database, marked when its workspace folder is gone |
| `pnpm db:local-pg url --role app` | Print one connection string |
| `pnpm db:local-pg query "<sql>" [params]` | Run one statement and print its rows as JSON |
| `pnpm db:local-pg drop` | Drop this workspace's database |
| `pnpm db:local-pg prune` | Drop every database whose workspace folder no longer exists |
| `pnpm db:local-pg stop` | Stop the shared server |
| `pnpm db:seed-parity` | Compare the Postgres seeds against the archived SQLite seeds, table by table |

**Stopping the server.** Stopping the stack leaves the server running. To stop it, run the
command below. It stops the server for every workspace, and the next boot starts it again.

```bash
pnpm --filter @aeci/api db:local-pg stop
```

To remove it entirely, stop it and delete the data directory that `db:local-pg status` prints.

**Archiving a workspace.** Archiving deletes the workspace folder but not its database.
`scripts/conductor-archive.sh` drops it. Conductor runs it when the repository's
`[scripts] archive` setting names it:

```toml
[scripts]
archive = "bash scripts/conductor-archive.sh"
```

That setting lives in Conductor, not in this repo. A database left by a workspace archived
without the hook is removed by `pnpm --filter @aeci/api db:local-pg prune`.

**Troubleshooting.**

- `could not start the local Postgres server`: read the log path that `db:local-pg status`
  prints. A data directory from another major version lives beside it, under its own major.
- `No @embedded-postgres/<platform> binaries`: run `pnpm install` in the workspace.
- A port clash on `54320` is handled: the server takes a free port and records it.
- To start clean, stop the server and delete its data directory. Every workspace database is
  lost and is recreated on the next boot.

## 2. SSR to API service binding in local dev

The SSR Worker calls the private API Worker over a service binding (`env.API`). In local dev,
wrangler's cross-Worker registry resolves the binding only when both Workers are running and
the API Worker's registered name matches the SSR Worker's `service` value. The bound name is
`aeci-api`, which is the API Worker's top-level `name`. Both Workers run the top-level
wrangler block with no `--env`. That block is the local-dev config, and its `ENV` var is
`development`. The per-PR preview tier and its `env.preview` blocks were retired on 2026-10-10
(AECI-1268).

Local Algolia reads fold onto the `staging_*` indexes, because any `ENV` that is not staging,
demo or production folds onto staging. Local Workers never write to them. The write guard
(`apps/api/src/lib/algolia-write-guard.ts`) turns the sync cron, the orphan sweep, the promote
hook and the owner-write tail into no-ops. To write `staging_*` on purpose, set
`ALGOLIA_ALLOW_LOCAL_WRITES=true` in `apps/api/.dev.vars`. It is ignored on deployed tiers.
Detail: `docs/CICD_PLAN.md` §7.5, `apps/api/.dev.vars.example`.

```bash
pnpm dev:bound
```

`pnpm dev:bound` boots the API on `:8787` (as `aeci-api`) and the SSR Worker on `:8788`
in parallel. It runs `pnpm -r --parallel --filter @aeci/api --filter @aeci/web run dev:preview`.

- Running only one of the two Workers leaves the binding unresolved, and the SSR `/api/health`
  proxy fails.
- The legacy single-Worker scripts `pnpm dev:web` and `pnpm dev:api` remain for solo-Worker
  iteration.

## 3. Parallel Conductor workspaces: `dev:conductor` vs `dev:agent`

Many Conductor workspaces run in parallel. Naively they collide two ways.

1. **Ports.** The symptom is `Address already in use` on `8788/8787`.
2. **Wrangler's local dev registry.** It is keyed by worker name (`aeci-web`,
   `aeci-api`), not port. This clash is the nastier one. A second workspace registering
   the same names makes the first `wrangler dev` exit immediately, and pnpm `--parallel` then
   SIGTERMs its sibling. The symptom is `web: Done` plus `api: … signal "SIGTERM"`, with no
   "Address already in use".

Both clashes are fixed.

### 3.1 Ports

Two scripts split the lanes.

- **`pnpm dev:conductor`** pins SSR `8788` and API `8787`, always (`scripts/dev-conductor.sh`).
  It reclaims those ports if a stale or previous session is holding them. This pair is reserved
  for the human's primary workspace, whose preview button and URL point at `localhost:8788`.
  Exactly one workspace should use it.
- **`pnpm dev:agent`** is for every other (agent) workspace. It auto-scans for a free pair
  starting at `8790/8789` (`scripts/dev-launch.sh`), stepping up in twos, so it never touches
  the reserved conductor pair. It prints the URL it chose.

**`dev:agent` claims its pair before it binds (AECI-2007).** A port that nothing listens on is
not yet free. The build and the API's database setup take a minute or more before wrangler binds, so
two launchers that scan in the same second used to both pick `8790`. The second stack then failed,
or `/_version` briefly answered for the other workspace.

- Each launcher now claims its SSR and API ports with a lock before the build. The lock is one
  symlink per port in `$TMPDIR/aeci-dev-ports`. Set `AECI_DEV_LOCK_DIR` to use another directory.
- Creating the link either succeeds or fails, so only one launcher wins a port. The link names the
  launcher's pid and workspace.
- The scan skips a pair another live launcher holds and prints a `· dev:agent` line saying whose
  it is.
- A link whose launcher has died is taken over. The launcher removes its own links when it exits,
  on Ctrl-C and on `SIGTERM` too. If a `· dev:agent` line names a pid that is not a launcher, the
  pid was reused after a crash: delete that port's link from the lock directory.
- A pinned pair takes the same lock. If another live launcher holds it, the launcher stops before
  the build and names the holder.
- Agents that run in parallel and need a fixed URL should pin their own pair with
  `AECI_WEB_PORT` and `AECI_API_PORT`, one distinct pair per agent. The lock then catches a clash
  at once instead of a minute into the boot.
- Only `dev:agent` takes the lock. A stack started another way, or by a launcher older than this
  change, is still caught by the port check and the retry below.

**`dev:agent` retries a lost port race (AECI-2014).** The API sets up its local database before
wrangler binds. A sibling workspace can take the chosen port in that gap. When
wrangler then fails with `Address already in use`, the launcher prints a `↻ dev:agent` line,
re-scans from the next pair up, and relaunches without rebuilding.

- It tries at most three times in total. Set `AECI_DEV_RETRIES` to change the bound.
- A pinned pair (`AECI_WEB_PORT` set by the caller) never retries. It exits with a hint.
- Read the **last** `▶ dev:agent →` line for the live pair. After a retry, earlier lines are stale.
- The full output of the current attempt is also in `.wrangler/dev-launch.log`.
- Stopping the launcher stops the whole stack. It forwards Ctrl-C and `SIGTERM` to every
  `workerd` it started.
- `scripts/dev-launch.test.mjs` covers the scan, the lock, the retry, the bound, the pinned case
  and teardown, with fake `pnpm` and `lsof`. It runs in `pnpm test:scripts`.

The port override is plumbed through `AECI_WEB_PORT` and `AECI_API_PORT`. Each app's
`dev:preview` honors its port; Playwright uses `AECI_WEB_PORT` to find the SSR Worker.
The ports default to `8788/8787`, and each workspace gets its own registry too.

**Running e2e in an agent workspace needs one variable.** Boot with `pnpm dev:agent`, then set
`AECI_WEB_PORT` to the web port it printed:

```bash
AECI_WEB_PORT=8790 pnpm test:e2e
```

Playwright finds the running stack on that port and reuses it. The config and every spec take
their origin from `apps/web/e2e/base-url.ts`, so none of them falls back to 8788 (AECI-1449).
Most specs reach the API through the SSR Worker. The browser-evidence spec also reads the
workspace's local database with `apps/api/scripts/local-pg.ts query` (§1a). Run it with the same
`AECI_LOCAL_PG_*` settings the stack used, if you changed any.
Set `PLAYWRIGHT_BASE_URL` to target a deployed tier or an already-running stack without
Playwright managing its server; local-only specs such as browser evidence then skip.

If nothing answers on a non-default `AECI_WEB_PORT`, the run stops at once with a message. It does
not boot `pnpm dev:bound` itself, because the API Worker would default to the reserved 8787
(AECI-1955). Restart `pnpm dev:agent` and use the port it prints. Playwright can boot
`dev:bound` on the default 8788; CI starts the stack separately and sets `PLAYWRIGHT_BASE_URL`.

**An agent that needs to boot the app in a workspace uses `pnpm dev:agent`.** It does not use
`pnpm dev:conductor`, `pnpm dev` or `pnpm dev:bound`. Leave the constant pair for the human.

### 3.2 Registry

`dev:bound` sets `WRANGLER_REGISTRY_PATH=$PWD/.wrangler/registry`. That gives each workspace
its own isolated dev registry, which is gitignored. Both Workers in a workspace share it, so the
`env.API` service binding still resolves. No two workspaces share names, so there is no
cross-workspace SIGTERM and no binding cross-talk.

Wrangler reads `WRANGLER_REGISTRY_PATH` and falls back to `~/.config/.wrangler/registry` only
when it is unset. `dev:agent` runs `dev:bound`, so two agent stacks in two workspaces never
share a registry. Two stacks started from the same workspace do share one, and they collide on
names. Use one stack per workspace.

### 3.2a `Worker "dev-registry-proxy" not found` (AECI-2066)

The symptom: the SSR Worker logs `[ServerApiError]: Worker "dev-registry-proxy" not found. Make
sure it is running locally.` After that, `/api/health` answers 503 and pages fail with 404 or
503. The stack does not recover on its own.

The registry was not the cause. A wrangler older than 4.156 broke the binding after a `workerd`
crash. Wrangler restarts a crashed `workerd` on its own. On that restart, its bundled miniflare
routed the `env.API` binding to its own internal proxy Worker, named `dev-registry-proxy`,
instead of to `aeci-api`. No Worker has that name, so every call failed until the stack was
restarted. Upstream fixed it in miniflare `5.20261023.3-beta` (workers-sdk #16327), which ships
with wrangler 4.156.0. The repo pins wrangler `^4.170.0`.

- The crash itself is still possible on a loaded machine. Look for `The Workers runtime crashed
  unexpectedly and is being restarted` in `.wrangler/dev-launch.log`.
- With the fixed wrangler, the binding works again once the runtime has restarted.
- If you still see the message, check the version with `pnpm --filter @aeci/web exec wrangler
  --version`, then restart the stack.

### 3.3 Freshness (stale `dist`)

`dev:bound` runs each app's `dev:preview`, which serves a prebuilt `dist/` with no build step.
The legal and content `.md` files are inlined into that bundle at build time, so a stale `dist/`
silently serves old content on launch.

- Both `dev:conductor` and `dev:agent` rebuild the web bundle and clear the local SSR cache
  before booting. The cache is `apps/web/.wrangler/state/v3/cache`, which is Cache API only,
  with no database or KV.
- The rebuild makes every launch reflect current source.
- Set `DEV_SKIP_BUILD=1` for a fast restart when the bundle is already current.
- Bare `pnpm dev` and `pnpm dev:bound` skip the rebuild. They still serve whatever is in `dist/`.

### 3.4 Recovering from orphaned `workerd` processes

If launches start failing with the SIGTERM symptom, the cause is almost always orphaned
`workerd` processes from a prior run that Conductor did not clean up. Find them with the first
command below, then `kill` the PIDs. Re-running `dev:conductor` also works, because it reclaims
its own pair.

```bash
lsof -nP -iTCP -sTCP:LISTEN | grep workerd
```

After a `kill -9`, a stale `.wrangler/registry` folder breaks the service binding with "Network connection lost", and deleting that folder fixes it.

## 4. Local tracing

Wrangler (pinned `^4.170.0`) captures OpenTelemetry traces for every local Worker invocation.
They cover the handler lifecycle, outbound `fetch()`, and binding calls (KV, R2, Queues,
Workflows). There is no SDK, no config and no code change. The traces are exposed over a
read-only SQL endpoint, so the debug loop for a local failure is to query the runtime rather than add a
log, rebuild and re-curl (AECI-548).

[`local-tracing.md`](./local-tracing.md) is the source of truth for the endpoint, schema,
guardrails and recipes. The short version:

- Derive the URL from the port your session actually bound. Never hardcode `8787`, which
  belongs to the human's `dev:conductor`.
- Two Workers means two trace stores, one per port. All database spans live on the API store.
- Failures are not in `spans.outcome` or `spans.error`. Filter on the `error.type` and
  `http.response.status_code` attributes instead.
- Opt out with `X_LOCAL_OBSERVABILITY=false`.

### 4.1 Which Cloudflare account remote commands hit (AECI-1161)

Local dev reads the workspace's local Postgres database (§1a) and touches no Cloudflare account. Any `wrangler` command with `--remote`, and any `wrangler deploy`, reaches the account named by `account_id` at the top of each `wrangler.jsonc`. From the 2026-10-04 cutover that is The WBS Project (`004dc1af737b22a8aa83b3550fa9b9d3`), and the KV ids in those files are the new ones. The Hyperdrive ids are placeholders until the configs exist (AECI-2642). Sign wrangler in as a user with access to that account. Staging and agent URLs are `aeci-*.thewbsproject.workers.dev`, behind the Access app in [`access.md`](./access.md). Before the cutover they were `*.aec-integrations.workers.dev` on the old account. [ADR 0036](./adr/0036-move-to-the-wbs-project-cloudflare-account.md).

### 4.1 The raw page-view store is not bound locally (AECI-1384)

The `PAGE_VIEW_RAW` Pipelines binding exists in the staging and production blocks only. Locally it is
absent, so `writeRawEnvelope` counts the capture as `aeci.pageviews.raw{outcome:skipped}` and sends
nothing. Miniflare's local `send()` would silently discard the records anyway, so binding it locally
would prove nothing. To check what an envelope contains, run the API specs (`page-views.raw.spec.ts`) or
read the `RawPageViewEnvelope` builder tests. `PAGE_VIEW_IP_HASH_SECRET` is optional in `.dev.vars`: without
it `ip_hash` is null and the tag reads `ip_hash:no_secret`. Never an unkeyed hash. ADR 0041.

### 4.1a The `page_views` archive is not bound locally (AECI-1228)

`PAGE_VIEWS_ARCHIVE` is bound on staging and production only. Locally the 03:00 job's archive step
reports `aeci.pageviews.archive{outcome:skipped}` and the prune's archive gate is off, as on demo. The
specs cover the path with an in-memory bucket (`page-views-archive.spec.ts`, `scheduled.spec.ts`). To
run it under `pnpm dev:agent`, add a temporary `PAGE_VIEWS_ARCHIVE` entry to the base block's
`r2_buckets` and set `PAGE_VIEWS_ARCHIVE_AGE_DAYS` in `.dev.vars`. Miniflare then keeps the objects in
local R2 state. Do not commit that entry. ADR 0050.

### 4.2 The ownership-sync queue IS bound locally (AECI-1418)

Unlike the scheduled-job queues, `OWNERSHIP_SYNC_QUEUE` is declared in the local-dev block as
`aeci-ownership-sync-local`, and `wrangler dev` runs both its producer and its consumer. A local
claim approval, seat provision, proposal decision or return enqueues a message, and the local
consumer delivers it a moment later. With `REVIEW_APP_OWNERSHIP_URL` and `_TOKEN` empty in
`apps/api/.dev.vars`, which is the default, each delivery writes an `unconfigured` row to the local
`ownership_sync_deliveries` table and nothing leaves the machine. To exercise the HTTP path, point the
URL at a mock receiver on localhost. Never point it at the real review app from a workspace.
`ops:backfill-ownership-sync -- --local` dry-runs against the local Postgres named by `AECI_PG_URL_LOCAL_READONLY`. `--apply` is refused locally,
because the local queue cannot be published to from outside `wrangler dev`.

### 4.3 Turnstile is off locally unless you add test keys (AECI-1457)

With `TURNSTILE_SITE_KEY` empty in `apps/web/.dev.vars` and `TURNSTILE_SECRET_KEY` empty in
`apps/api/.dev.vars`, which is the default, no Turnstile script loads and `turnstile_verdict` stays
null. To exercise the in-app path, set Cloudflare's invisible-mode test keys. Site key
`1x00000000000000000000BB` with secret `1x0000000000000000000000000000000AA` stores `pass`. The same
site key with secret `2x0000000000000000000000000000000AA` stores `fail`. Site key
`2x00000000000000000000BB` never mints a token, so the beacon carries none and the row stays null. The
`…AA` and `…AB` site keys are the visible-widget variants. Siteverify is a real outbound call even with
test keys, and the test secret returns no `cdata`, so a landing verdict stores `unknown`. The landing
path does not fire locally anyway, because `wrangler dev` sends no inbound `cf-ray`, so the gateway
stamps no `Server-Timing: cfray`. The unit specs cover it with an injected header. ADR 0049.

The test keys keep working after AECI-1581. `wrangler dev` fills `request.cf`, so the gateway can stamp
`Server-Timing: geo;desc="eu"` locally. A developer whose location is excluded sees Turnstile off, even
with test keys, because `turnstileSiteKey()` then returns null.

### 4.4 The browser report is on locally but needs a ray (AECI-1714)

`BROWSER_EVIDENCE_ENABLED` is `"true"` in the top-level block of `apps/web/wrangler.jsonc`, so every
local page carries `window.__AECI_BROWSER_EVIDENCE__`. The tracker still posts nothing by default,
because it needs the `Server-Timing: cfray` ray and `wrangler dev` sends no inbound `cf-ray`. Send the
header yourself to exercise it. The gateway stamps whatever valid ray the request carries, and the API
stores it as `cf_ray`. `apps/web/e2e/browser-evidence.spec.ts` does this, and reads the row back from
the workspace's local Postgres database with `apps/api/scripts/local-pg.ts query` (§1a). The same `geo` hold
as Turnstile applies, so a developer in a held region sees nothing posted. Per-tier values:
`docs/environments.md` "Browser report per tier".

## 5. Version reporting (AECI-74)

`GET /api/version` reports the API Worker's `{ sha, deployedAt, environment }`, proxied through
the SSR Worker. `GET /_version` is served by the SSR Worker itself
(`apps/web/src/server/routes/version.ts`, AECI-92) and reports the SSR Worker's own
`COMMIT_SHA`. The two exist because `/api/version` alone cannot catch a stale SSR deploy.
The browser reads `/_version` too: `AppUpdateService` compares it with the page's
`<meta name="aeci-build">` stamp to notice a deploy (AECI-1493). The stamp is left out when
`COMMIT_SHA` is absent or `unknown`, and the check is off without it. A restarted `dev:agent` on
a new commit therefore shows the "new version" banner in a tab opened before the restart.

`COMMIT_SHA` and `DEPLOYED_AT` are injected with `wrangler --var`. They override the
`"unknown"` and epoch placeholders declared in each Worker's `wrangler.jsonc`. Both Workers'
`dev` and `dev:preview` scripts derive them from `git rev-parse HEAD` and
`date -u +%Y-%m-%dT%H:%M:%S.000Z`.

**Any new `wrangler dev` or `wrangler deploy` invocation that targets either Worker must pass
both flags.** Otherwise that Worker's version endpoint reports `sha: "unknown"`.

```bash
wrangler deploy --env staging \
  --var COMMIT_SHA:"$GITHUB_SHA" \
  --var DEPLOYED_AT:"$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
```

The deploy gates that check both endpoints (`deploy.yml`, `promote-to-prod.yml`,
`refresh-staging.yml`, via `scripts/verify-version.sh`) are described in
[`CICD_PLAN.md`](./CICD_PLAN.md) §9.2. CI wiring landed in AECI-71 and the dual SSR plus API
gate in AECI-92.

## 6. Checked-in agent skills

Shared Claude Code skills live in `.agents/skills/`, checked into the repo so every contributor,
and CI agents, get them automatically. Commit any changes under `.agents/skills/`.

- **`spec-anchor`** is a local skill with two jobs.
  - Anchor: it fetches the Linear issue, resolves its `**Spec section:**` line with a two-pass
    scan, and loads that section and its companion docs. The grammar authors write is in
    [`linear-issue-conventions.md`](./linear-issue-conventions.md).
  - Check (step 4.5, AECI-550): once a plan exists, it reviews the plan against that contract
    before any code is written. Findings are rated CRITICAL, MAJOR or MINOR. It is advisory,
    not blocking.
  - Two rules keep it usable rather than noisy. The precedence chain is `AGENTS.md`
    constraints, then ADRs, then the superseding spec, then the companion doc, then
    `STAGE_1_SPEC.md` last. Verify-before-flag means every finding must cite a doc and a code
    artifact, so a stale doc yields an advisory MINOR instead of a false blocker.
  - Issues with no `§X.Y` anchor use the n/a ladder.
  - It is the pre-implementation half of [`CODE_REVIEW_CHECKLIST.md`](./CODE_REVIEW_CHECKLIST.md).
- **`self-review`** is a local skill: the pre-submit review of your own diff. It applies
  [`CODE_REVIEW_CHECKLIST.md`](./CODE_REVIEW_CHECKLIST.md), fixes doc findings in place, and
  returns findings or "Approved". Any agent or sub-agent that writes code on its own runs it
  before reporting done. An orchestrator puts it in every coding sub-agent's prompt.
- **`pbakaus/impeccable`** is the design skill. It is one skill with 23 sub-commands: `craft`,
  `shape`, `teach`, `document`, `critique`, `audit`, `polish`, `bolder`, `quieter`, `distill`,
  `harden`, `onboard`, `animate`, `colorize`, `typeset`, `layout`, `delight`, `overdrive`,
  `clarify`, `adapt`, `optimize`, `extract` and `live`. It lives at `.agents/skills/impeccable/`
  and reads `PRODUCT.md` and `DESIGN.md` at the repo root. Refresh it with
  `npx impeccable skills update`, or reinstall with `npx -y impeccable skills install --force`.
- **`angular-developer`** is the official Angular skill from `angular/skills`. It loads
  version-specific Angular best practices on demand from a bundled `references/` library:
  signals and reactivity, forms, DI, routing, SSR, ARIA, animations, styling, testing and CLI.
  It auto-triggers when you create or modify Angular code in `apps/web/`, and pairs with the
  `angular-cli` MCP server. Added in AECI-131.
- **`angular-new-app`** is the official Angular skill for scaffolding a new Angular app with the
  CLI. It is rarely needed in this established monorepo but is kept for parity with the
  upstream set.

The two Angular skills are installed with the command below. It is the same openskills CLI as
`pnpm skills:update`. It writes the skill dirs under `.agents/skills/`, the `.claude/skills/`
symlinks, and `skills-lock.json` entries. It must not re-hydrate the removed marketing bundle.

```bash
npx skills add https://github.com/angular/skills
```

The `coreyhaines31/marketingskills` bundle (about 39 marketing, SEO and CRO skills) is removed
from the tree. Restore it for marketing work with `pnpm skills:update`. It must never clobber
`impeccable/`. A same-named skill in the bundle is a bug.

## 7. MCP servers

Three of the four servers below (`angular-cli`, `aeci-review`, `linear`) are wired in the
repo-root `.mcp.json` and pre-approved in `.claude/settings.json`. Mobbin is not in `.mcp.json`;
it is configured at the user level, so it is available per machine, not per checkout.

### 7.1 Angular CLI (`angular-cli`)

- Pre-approved through `enabledMcpjsonServers` in `.claude/settings.json` (AECI-131), so it
  connects automatically.
- It runs the workspace's Angular v22 CLI from `apps/web`:
  `sh -c 'cd "$CLAUDE_PROJECT_DIR/apps/web" && exec npx -y @angular/cli mcp -E all'`. This is
  because `@angular/cli` is a dependency of `apps/web`, not the repo root, so `ng` only
  resolves there.
- It registers the stable read tools `get_best_practices`, `search_documentation`,
  `list_projects`, `onpush_zoneless_migration` and `ai_tutor`. It also registers the
  experimental `run_target` (build, test, lint, e2e) and the `devserver.start`,
  `devserver.stop` and `devserver.wait_for_build` tools. The experimental tools can build and
  serve `apps/web`, so invoke them deliberately.
- Before writing, modifying or analyzing any Angular code, call `get_best_practices` once per
  session.
- For any Angular API question (signals, control flow, forms, router, SSR, zoneless), call
  `search_documentation` before answering from training data.
- Use `list_projects` to orient before generating files. It discovers `apps/web/angular.json`.
  Pass that workspace `path` to `run_target` and the devserver tools.
- Prefer the `angular-developer` skill over training-data recall for Angular patterns.

### 7.2 Linear (`linear`)

- Remote HTTP at `https://mcp.linear.app/mcp`, pre-approved in `enabledMcpjsonServers`.
- Auth is `Authorization: Bearer ${LINEAR_API_KEY}`. The token is injected from the Conductor
  keychain (`.conductor/settings.local.toml`, `[environment_variables]`) and never committed.
- Tools cover issues (`list_issues`, `get_issue`, `save_issue`, `list_issue_statuses`,
  `list_issue_labels`), comments (`list_comments`, `save_comment`), projects, cycles, documents
  and releases.
- The team prefix is `AECI`. The `spec-anchor` skill uses this server to fetch an issue and read
  its `**Spec section:**` line, and assumes it is connected.
- Keep the tracker current without asking. The default is to write: file issues for work you
  discover, assign to `chrisw@thewbsproject.com`, move status to match reality (In Progress at
  workspace start, In Review and Done as the PR moves), and comment findings on the issue you are
  working (verification results, blockers, deferred scope). A stale tracker costs more than an
  unnecessary comment.
- Confirm first only when the write lands on someone else's work or destroys context: editing or
  reassigning an issue another person owns, closing an issue you did not do the work for,
  deleting comments, or restructuring projects or cycles.

### 7.3 AECi review app (`aeci-review`)

- Remote HTTP at `https://review.aecintegrations.com/mcp`, pre-approved in
  `enabledMcpjsonServers`. Auth is `Authorization: Bearer ${AECI_MCP_TOKEN}`, also injected from
  the Conductor keychain.
- It is the curation and review application upstream of this repo, the system described in
  [`REVIEW_APP_PROMOTE_API.md`](./REVIEW_APP_PROMOTE_API.md) that pushes promoted products into
  the AECi API via `POST /api/promote`. It exposes vendors, products, integrations, claims and
  attestations, and taxonomy.
- Use it to inspect real production catalog shape when building or debugging a surface that
  renders it: `list_products`, `get_product`, `find_product`, `list_vendors`, `get_vendor`,
  `list_integrations`, `get_integration`, `list_claims`, `get_claim`, `list_taxonomy`, and the
  scoring and demand tools (`compute_product_score`, `compute_vendor_score`,
  `compute_product_search_demand`, `compute_product_reddit_mentions`). Prefer it over inventing
  fixture data.
- Treat the write tools as production actions. `create_*`, `update_*`, `add_attestation` and
  especially `promote_product` mutate the live curation database. `promote_product` also pushes
  rows into the live AECi database and purges edge cache. Never call them to try something out.
  Confirm with the user first, and default to the read tools.

### 7.4 Mobbin (`mobbin`)

- A visual reference library of real shipping apps: flows, screens and component patterns from
  production iOS, Android and web products.
- Use it on any UI-touching issue. During `/impeccable shape` or equivalent, pick the named
  anchor references for a surface. During `/impeccable craft` or component-level work, look up
  patterns from the same anchor site already chosen for that surface.
- Auth: the surfaced tools are `mcp__mobbin__authenticate` and
  `mcp__mobbin__complete_authentication`. Call `authenticate` first, then
  `complete_authentication`. Additional Mobbin tools become callable in the same session after
  auth completes.
- The anchor-site rule binds here. Its source of truth is `DESIGN.md`, "Named Rules", "The
  Anchor-Site Rule".

## 8. Stripe webhooks locally (AECI-1499)

No Stripe dashboard endpoint points at a local Worker. The Stripe CLI forwards the staging
sandbox's events to your API Worker instead, and signs each one with its own secret.

Before you start, put an `sk_test_…` key from the **aeci-staging sandbox** in
`apps/api/.dev.vars` as `STRIPE_SECRET_KEY`. Never use a live key locally. Local dev shares
the staging sandbox, so the portal configuration ids in `apps/api/wrangler.jsonc` match it.

1. Boot the app with `pnpm dev:agent` and note the API port it prints. The example below
   uses `8789`; replace it with the port your session printed.
2. Log the CLI in to the staging sandbox with `stripe login`, then start the forwarder:

   ```bash
   stripe listen --forward-to localhost:8789/api/webhooks/stripe
   ```

3. `stripe listen` prints `Your webhook signing secret is whsec_…` when it starts. Copy that
   value into `apps/api/.dev.vars` as `STRIPE_WEBHOOK_SECRET`. It is **not** the secret of
   any dashboard endpoint, and a dashboard secret makes every forwarded event fail its
   signature check (401).
4. Restart the API Worker so it reads the new `.dev.vars`. The CLI keeps the same secret
   across restarts of `stripe listen` on one machine, so this is usually a one-time step.
5. Send a test event from a second terminal:

   ```bash
   stripe trigger invoice.payment_failed
   ```

A `stripe trigger` fixture carries no `billing_account_id`, so the route answers
`200 { outcome: 'unlinked' }`; a 404 from the forwarder means the wrong port. Per-tier
secrets and the checkout gate are in `environments.md` §Stripe secrets per tier.

## 9. Signed-in e2e and a11y locally (AECI-2064)

The signed-in Playwright specs mint a real Supabase session for two test accounts. They cover
the admin, account, review and vendor portal surfaces, and the accessibility nightly. Without
the credentials, `mintSessionCookies` in `apps/web/e2e/auth-session.ts` returns null and every
one of those specs **skips**. A skipped suite looks like a pass, so check for it.

**The one way to supply them is the Conductor keychain.** `.conductor/settings.local.toml`
lists four keys as `conductor-keychain`. Conductor sets them in every workspace's environment,
cloud ones included.

| Key | Account | Local profile (`apps/api/seed/auth-fixtures.sql`) |
| --- | --- | --- |
| `SUPABASE_TEST_USER_EMAIL` / `SUPABASE_TEST_USER_PASSWORD` | `test@thewbsproject.com` | `role='admin'` |
| `SUPABASE_VENDOR_TEST_USER_EMAIL` / `SUPABASE_VENDOR_TEST_USER_PASSWORD` | `vendor@thewbsproject.com` | `role='vendor_admin'`, fixture vendor `...061` |

The values are the same as the GitHub secrets of the same names that `deploy.yml` uses.

Leave the four keys empty in `apps/web/.dev.vars`. An environment value wins over that file in
both consumers:

- `apps/web/playwright.config.ts` fills a key from `.dev.vars` only when the environment has
  none. The a11y nightly config imports the same code.
- `apps/web/scripts/mint-dev-session.mjs` runs under `node --env-file=.dev.vars`, which never
  overrides a variable that is already set.

Do not put the passwords in the main checkout's `.dev.vars` either. Conductor copies that file
into every workspace, which is how the empty values spread in the first place.

**Check that it works.** Run `pnpm dev:agent` and note the web port it prints. Then run the
signed-in specs against that port. The example uses `8790`; replace it with your port.

```bash
AECI_WEB_PORT=8790 pnpm --filter @aeci/web test:e2e authed-console vendor-dashboard
```

The specs run and pass, and no `[auth-session] Missing env` line prints. That line, or a
`Sign-in failed` line, means a keychain entry is missing or wrong. Outside Conductor, set the
four keys in your shell or in `apps/web/.dev.vars`. Account and seed detail:
`environments.md` "Local dev: Supabase auth (Phase 5)", step 5.
