# AEC Integrations — CI/CD Plan

**Referenced by:** `STAGE_1_SPEC.md` §16 (Build Order), §24 (Development Workflow)
**Version:** 1.1
**Date:** May 2026 — **last reconciled against the live pipeline 2026-08-14**
**Platform re-evaluation:** Cloudflare CI on Workflows assessed and declined 2026-08-14 (AECI-555) — §1, §13.4

> **Reconciliation note (2026-08-14).** §2, §3.2, §3.3, §3.4, §4.1 and §9.1 were written
> pre-launch and had drifted from what the workflows actually do. Corrected in this pass:
> the Supabase-project topology (one shared project, not per-env), production's Access +
> indexing state (launched — public and indexable), `deploy-staging`'s real step list (D1
> migrations, no deploy marker, no Playwright smoke, no approval-request step), and the
> removal of every Slack reference. Claims below were verified against
> `.github/workflows/*.yml`, `apps/web/wrangler.jsonc`, and live HTTP probes.

> **Draft for the Postgres flip (AECI-2594), pending the go ruling AECI-2600. Production runs on D1 until the cutover (`docs/runbooks/postgres-cutover.md`).** This plan describes the flip branch. The app database is Postgres on PlanetScale. Each Worker reaches it through a `HYPERDRIVE` binding. CI and ops scripts reach it over direct `AECI_PG_URL_<TIER>_<ROLE>` connection strings (ADR 0065).

---

## 1. Platform: GitHub Actions

GitHub Actions is the CI/CD platform. Cloudflare Workers Builds is rejected for reasons below.

**Why GitHub Actions:**
- Already using GitHub for source control
- Native integration with Wrangler for Cloudflare deploys via `cloudflare/wrangler-action`
- Linear's GitHub integration triggers off PR/commit events
- Massive ecosystem of pre-built actions (axe-core, Lighthouse CI, Playwright)
- Generous free tier (unlimited for public repos; 2,000 minutes/month for private)
- Mature secret management with environment scoping

**Why not Cloudflare Workers Builds:**
- Designed for simple build-and-deploy workflows
- Less flexible for the multi-step pipeline we need (lint, type check, test, build, deploy, smoke test)
- Smaller ecosystem of reusable steps
- Workers Builds is fine for "deploy on push" projects — we need more

**Why not Cloudflare CI on Workflows (re-evaluated 2026-08-14 — AECI-555):**

A different Cloudflare product from Workers Builds above: CI pipelines written in **TypeScript** via
[`@cloudflare/ci`](https://github.com/cloudflare/ci) instead of YAML, running as Cloudflare
Workflows — durable execution, retry-with-state, **restart from a specific step**, and dependency
caching snapshotted to R2 ([announcement](https://blog.cloudflare.com/ci-workflows/)). Genuinely
attractive; declined for now on five counts:

1. **Monorepo support has not shipped** — still roadmap item #3 ("Monorepos: simplified management
   for multi-Worker deployments using one CI pipeline"). We are a pnpm monorepo with two Workers.
2. **Triggers are Artifacts-push-only** (`cf.artifacts.repo.pushed`). Push events "from any version
   control system, not just Artifacts" are roadmap item #4 — so today the repo would have to *live*
   in Cloudflare Artifacts, taking Linear's GitHub integration, branch protection, and the §8
   required-check gate with it. This is a larger cost than "code lives there" suggests.
3. **Artifacts is still closed beta** — access is request-gated.
4. **No pricing announced.**
5. **The ten workflows here encode load-bearing logic** — the dual SSR+API SHA gate (§9.2), the
   demo→prod promotion ordering (§3.3), the schema-drift gate (§5.5), reconcile-counts. Porting that
   onto a closed beta for a *live production site* is a bad trade.

The one feature worth wanting — restart-from-step — turns out to be adequately approximated by
GitHub Actions' job-scoped re-runs given how this pipeline is already structured. **§13.4** carries
that analysis and the dated re-check log. Revisit when Artifacts is GA **and** monorepos have
shipped.

---

## 2. Environments

> **Current state (deviation from spec) — set 2026-05-18, updated 2026-05-26.**
> - **Cloudflare account (AECI-1161, [ADR 0036](./adr/0036-move-to-the-wbs-project-cloudflare-account.md)).** Every environment deploys to The WBS Project account from the 2026-10-04 cutover. The config PR that changes `account_id` in the wrangler files merges only after the cutover. Staging deploys from `main` on every merge, and its custom domain cannot bind on the WBS account until the zone has moved, so an early merge would break the staging deploy. Runbook: `scripts/ops/2026-09-wbs-account-move/README.md`.
> - **Staging** is auto-deployed on merge to `main` via `.github/workflows/deploy.yml` `deploy-staging` job, gated by `vars.STAGING_ENABLED`.
> - **Demo** is promoted manually via `.github/workflows/promote-to-demo.yml` — `workflow_dispatch` with an optional `commit_sha` input; blank promotes whatever staging runs (AECI-879 dropped the typed `confirm=PROMOTE` box; the dispatch is the confirmation). The public showcase tier, inserted between staging and production; it shares the prod Supabase project (touches no Postgres). It is gated on Lighthouse: the SHA needs a `lighthouse: success` commit status, or the promote measures it first (§11c).
> - **Production** is promoted manually via `.github/workflows/promote-to-prod.yml` (AECI-78) — `workflow_dispatch` with an optional `commit_sha` input (blank promotes whatever demo runs). The human step is Chris's approval on the `production` GH Environment, whose required reviewer is Chris (AECI-1239). There is no typed confirm input. It promotes from **demo** (the immediate upstream tier). There is intentionally **no auto-deploy to demo or production**.
> - **Per-PR previews are retired (AECI-1268, 2026-10-10).** `pr-preview.yml` is deleted. Human review and Algolia use staging. See §2.1.

Three permanent deployed environments, all on Cloudflare, plus local:

| Environment | URL pattern | Triggered by | Auto/Manual | Data |
|---|---|---|---|---|
| **Staging** | `staging.aecintegrations.com` | Merge to `main` | Auto | Staging Postgres database (shared non-prod cluster) |
| **Demo** | `demo.aecintegrations.com` | Manual, after staging | Manual | Demo Postgres database (shared non-prod cluster) |
| **Production** | `aecintegrations.com` + `www.` (public, canonical) | Manual approval, after demo | Manual | Production Postgres cluster |

> **The promotion chain has three deployed tiers.** A temporary `stage2` tier sat outside it 2026-08 → 2026-09 (AECI-637) and was torn down under **AECI-808** — no `promote-to-stage2.yml` ever existed, and no GH Environment or secret named it. `docs/environments.md` §10 keeps the bootstrap procedure as the pattern for any future throwaway tier.

> **One Supabase project, one app database per tier.** Per **ADR 0017** every tier shares a *single*
> Supabase project (`ktuhnlypztujpsseujzx`, verified in every `env.*` block of both
> `wrangler.jsonc` files) and Supabase is **auth only** — hence the single un-suffixed
> `SUPABASE_ANON_KEY` / `SUPABASE_SERVICE_ROLE_KEY` (§7.1). The application database is
> PlanetScale Postgres (ADR 0065) and *that* is what is per-tier. Staging and demo share one
> single-node cluster, one database each, pending Chris's ruling (ADR 0065 §2.1 item 3). Earlier revisions of this table said
> "Staging Supabase project" / "Production D1 + Supabase", implying per-env Supabase projects;
> they do not exist.

### 2.1 Preview environment (retired 2026-10-10, AECI-1268)

The per-PR preview tier is gone. Chris ruled to use staging for human review and for Algolia. `pr-preview.yml`, the `migrate-preview` job and the two parked preview-URL jobs (`e2e-tests-preview`, `integration-runner-preview`) are deleted. Required checks are unchanged: Lint & typecheck, Unit tests, Build SSR Worker.

E2E and axe run **on every PR** against a local `dev:bound` server in `deploy.yml`. Lighthouse has its own workflow ([`lighthouse.yml`](../.github/workflows/lighthouse.yml)). It runs nightly and as the demo promote gate (§11c), against the local config.

- **Local dev** runs the top-level block of each `wrangler.jsonc` with no `--env`. Its `ENV` is `development`. The `dev:preview` package scripts kept their names but no longer pass `--env preview`.
- **The top-level API block keeps** the names `aeci-uploads-preview` (R2), `aeci-promote-preview` (Workflow) and the two preview KV ids as local-only names, so existing `.wrangler/state` carries over. Its `HYPERDRIVE` id is all zeros. Local dev connects it to the workspace's local Postgres database (`docs/local-dev.md` §1a).
- **Local SSR is uncached.** The top-level web block has no `exports` cache block.
- **PostHog:** the top-level blocks carry the committed `phc_` token for `aec-integrations-dev` (525793), so local still reports analytics, now with `env=development`.
- **Algolia:** there is no preview index set. Local and the Lighthouse run read `staging_*` (§7.5). The Algolia write guard (§7.5) stops a local Worker writing to them.
- **Cleanup:** the remote preview resources are deleted by hand. The checklist is `docs/environments.md` "Operator steps after merge (AECI-1268)".

### 2.2 Staging environment

Mirror of production, but with test data and isolated from real users.

- Always reflects the latest `main` branch
- Own Postgres database, reached through the `HYPERDRIVE` binding; shares the single Supabase **auth** project with every other tier (ADR 0017)
- Algolia connects to dedicated staging indexes (`staging_*`; physical naming per §7.5)
- PostHog under the non-prod project `aec-integrations-dev` (525793), separated from the other non-prod tiers by `$host` / `env`
- Resend sends real emails, but every app email goes to `support@aecintegrations.com`, with the intended recipient in the subject (`docs/email.md` §Tier delivery policy, 2026-10-09)
- Linear creates real issues in a "Staging Test" project
- Used for smoke tests, manual QA, and demos
- **Network-level access control:** staging sits behind Cloudflare Access (email-allowlist OTP for humans, service token for CI) — verified 2026-08-14: `https://staging.aecintegrations.com/` still 302s to the Access login. The demo tier is behind the same Access app since 2026-10-29 (AECI-1530, so Turnstile can be tested there), and **production is public** (see §2.4 — the pre-launch Access gate is gone). See [`access.md`](./access.md) for the runbook (allowlist management, service-token rotation, lockout recovery).

### 2.3 Demo environment

The showcase tier (`demo.aecintegrations.com`), inserted between staging and production. Promoted from staging via [`promote-to-demo.yml`](../.github/workflows/promote-to-demo.yml) — see `docs/environments.md` → "Promote-to-demo runbook".

- Gated by Cloudflare Access from 2026-10-29 (AECI-1530), on the same app and allowlist as staging, so Turnstile can be tested there. A separate bypass app covers `/api/webhooks/*` so the Stripe and Resend webhooks still arrive (`docs/access.md`). It was public before that. `ALLOW_INDEXING="false"` (no-index), unlike production.
- **Shares the prod Supabase auth project** (one admin login works on demo + prod; the app DB is PlanetScale Postgres per ADR 0065), but has its **own** database, KV, queues (`aeci-*-demo`), and Algolia (`demo_*`) index set.
- `ENV=demo` → PostHog `env` dimension `demo`, `demo_*` Algolia prefix. Recognised as a public site by `isPublicSite()` alongside production (blocks `/preview/*` etc.).
- **PostHog: the non-prod project** (`aec-integrations-dev`, 525793) since AECI-640. Before that, `promote-to-demo.yml` pushed `POSTHOG_KEY_PRODUCTION` to the demo Worker, so synthetic demo traffic landed in the **production** project and skewed every production number. Events in 354071 from before that change carry mixed tiers — filter by `$host` when reading history.
- Touches no Supabase on promote. `promote-to-demo.yml` is the light sibling of promote-to-prod.

### 2.4 Production environment

The real site. **Launched** — the AECI-247/277 apex cutover is done, so production serves the public apex `aecintegrations.com` and `www.aecintegrations.com` (the bare apex 301s to `www.`, which is canonical per ADR 0011 as amended 2026-07-05), and nothing else since **AECI-807** retired the internal `prod.aecintegrations.com`. Promoted from **demo** via manual approval — see `docs/environments.md` → "Promote runbook" for the operator flow.

- Deployed only after the demo deployment is verified (the pre-promotion check asserts demo is at the SHA)
- Manual approval gate in GitHub Environments (Chris clicks "Approve" button on the `deploy-prod-workers` job in `.github/workflows/promote-to-prod.yml`). Active since AECI-1239 (2026-10-14); before that the environment had no reviewer and promotes ran unattended.
- Own Postgres cluster, reached through the `HYPERDRIVE` binding; shares the single Supabase auth project (ADR 0017)
- Production Algolia indexes (`production_*`)
- PostHog under the production project `aec-integrations` (354071), with deployment markers — the live alerting plane (ADR 0024; the Datadog plane was retired at AECI-651)
- **PostHog: the only tier on the production project** `aec-integrations` (**354071**). Every other tier reports to `aec-integrations-dev` (525793), which is what makes a production number a production number
- **Public and indexable.** `ALLOW_INDEXING="true"` (`apps/web/wrangler.jsonc` `env.production`) — no `X-Robots-Tag: noindex`, and `robots.txt` / `sitemap.xml` are crawlable
- Resend sends to real users
- Linear is the live vendor request destination

> **Production is NOT behind Cloudflare Access.** Verified 2026-08-14 by direct probe:
> `https://www.aecintegrations.com/` returns **HTTP 200** with no Access redirect (staging, by
> contrast, still 302s to the Access login). Earlier text here said "Cloudflare Access-gated
> until launch (ADR 0017)"; launch has happened.
>
> **The `prod.aecintegrations.com` half of this note is CLOSED (AECI-807, 2026-09).** The same
> probe found `prod.` publicly reachable too, contradicting the `env.production` comment that
> justified a single `ALLOW_INDEXING="true"` with "the `prod.` host stays crawler-free via
> Cloudflare Access". Because canonicals follow the serving origin (ADR 0011), `prod.` was not a
> passive duplicate — it asserted **itself** as canonical for every URL it served. The hostname
> is retired: the route is off `env.production`, the promote smoke gate polls `www.`, and the
> WAF host sets drop it (`scripts/ops/2026-09-waf-prod-host-removal/`). Two facts worth keeping:
> the `ALLOW_INDEXING` gate is **per-ENV, not per-host**, so any hostname routed to
> `env.production` is opted into indexing with no separate decision; and removing a route does
> **not** reap the Custom Domain, which is a dashboard deletion.

---

## 3. Pipeline

### 3.1 On every PR push

Runs in parallel where possible to minimize wall time. Goal: under 10 minutes total.

> **The PR lane is base-branch-agnostic — every PR runs the full gate regardless of what it
> targets.** `deploy.yml` and `integration-db-tests.yml` intentionally carry **no `branches:`
> filter** on their `pull_request` trigger, matching `drift-check.yml`.
> This is load-bearing under the ADR 0019 branch model (§10): `branches:` on `pull_request`
> filters by **base** branch, so the former `branches: [main]` made this entire suite invisible
> to any PR targeting a long-lived integration branch (`stage-2`, `admin-panel`) or an epic
> branch (`aeci-513`) — i.e. to most of the work in flight. It went unnoticed until PR #521
> (the AECI-513 vendor-portal epic, ~13k lines into `stage-2`) merged having run **only**
> `pr-preview` (since deleted, AECI-1268): no lint, no typecheck, no unit tests, no build, no E2E. Omitting the filter
> rather than listing branches means epic branches are covered as they come and go, with no
> list to maintain. It is safe because `deploy-staging` is independently gated on
> `push` + `refs/heads/main` (plus `vars.STAGING_ENABLED`), so a non-`main` PR runs
> `lint-and-types` / `unit-tests` / `build-web` / `e2e-and-integration` and **deploys nothing**.
> The `pull_request` trigger carries **no `paths-ignore`** (removed — a docs-only skip starved the
> required checks and deadlocked the merge; see the §8 resolution note): the three required jobs run
> on every PR, and the docs-only cost control lives on the non-required `e2e-shard` jobs and their
> `e2e-and-integration` gate via the `changes` job. The `push` docs-only filter is an ordered `paths` list since AECI-1270:
> `'**'`, `'!**/*.md'`, `'!docs/**'`, then `'apps/web/src/content/**'` back in, so a Markdown-only
> help-center edit deploys staging and re-pushes the docs search index. Later patterns override
> earlier ones, so the order is load-bearing. The `paths` (auth/JWKS input set) filter is unchanged.

> **One exception since 2026-10: PRs into `batch/**` take a lite lane.** A sub-agent PR into a
> batch branch (§10a) runs `deploy.yml` with lint, typecheck and unit tests scoped to the packages
> it changed plus their dependents. E2E is skipped. `Build SSR Worker` builds only when apps/web
> is in scope. `integration-db-tests.yml` skips these PRs through
> `branches-ignore: ['batch/**']`. `drift-check.yml` still runs, because it is cheap and
> migration-relevant. The batch → `main` PR runs the full lane once for the whole batch.
> `integration-pg.yml` (AECI-2634) skips these PRs too, but also runs on every push to
> `batch/postgres`, so each merged sub-PR runs the Postgres lane before the batch → `main` PR.
>
> `scripts/ci/lane-plan.mjs` makes the call. It picks the lite lane only when the base starts with
> `batch/` and every changed file sits under `apps/<x>/` or `packages/<x>/` or is Markdown. Any
> other file forces the full lane. That covers `pnpm-lock.yaml`, the root `package.json`, tsconfig,
> ESLint and Prettier config, `.github/**`, `scripts/**`, and the `docs/*.json` vocabularies the API
> specs read. The affected set comes from `pnpm ls --filter "...[HEAD^1]"`, so a change to
> packages/shared selects every app.
>
> The diff is `git diff --name-status --no-renames HEAD^1 HEAD`. With `--no-renames`, a rename
> shows as a delete of the old path plus an add of the new one. **Any deleted file forces the full
> lane.** A deletion can remove a whole package or a file another package reads, and pnpm cannot
> see that losing side.
>
> Some specs read another package's files by relative path. pnpm cannot see those edges, so
> `HIDDEN_READERS` in `lane-plan.mjs` adds them by hand:
>
> | A change under | Also selects | Why |
> |---|---|---|
> | `docs/` | apps/api | The notifications registry spec checks every `docs/X.md §Y` pointer |
> | `apps/agent/` | apps/api | The count-lockstep spec scans agent source |
> | `apps/api/migrations-pg/` | apps/agent | Its test database is cloned from the api migrations |
> | `apps/api/src/test/pg-server` | apps/agent | Its tests reuse the api's embedded Postgres server module |
> | `apps/api/src/`, `apps/web/src/` | packages/shared | The version-diff consult-sites spec scans both trees |
> | `apps/api/eslint.config.mjs` | apps/web | `eslint-config.spec.ts` resolves the api ESLint config for api fixture files |
>
> A new spec that reads across packages needs a row in that table.
>
> **A planning error falls back to the full lane.** If git or pnpm fails while planning the lite
> lane, the script prints a `::warning::` annotation and returns the full plan. A merge-ref
> checkout without a second parent also takes the full lane.
>
> Each job runs the plan itself rather than reading a shared plan job. A job whose `needs:` failed
> is skipped, and GitHub counts a skipped required check as passing. In-job planning means a broken
> plan can never turn a job silently green. In the lite lane the unit and build jobs still run and
> report success. They skip their steps, not the job. The root `scripts/*.test.mjs` tests run in
> both lanes, because some read files a lite-lane PR can change, such as `docs/NOTIFICATIONS.md`.

**Job: `changes`** (~10 s) — *non-required, advisory*
1. **Checkout** — REQUIRED, not incidental. `dorny/paths-filter` reads the changed-file list from
   the GitHub API on `pull_request`, but shells out to **git** on `push`. Without a working copy
   the push lane dies on `git branch --show-current` → `fatal: not a git repository` → exit 128.
2. `dorny/paths-filter@v3` with `base: ${{ github.event_name == 'push' && github.ref_name || '' }}`
   — on `push`, naming the pushed branch makes the action diff against `github.event.before` (the
   commits the push actually added). Its default base is the repo **default** branch, which on a
   long-lived integration branch (`stage-2`, `admin-panel`) diffs the whole branch against `main`
   and reports `code: true` forever. On `pull_request` the action ignores `base` entirely.
3. `predicate-quantifier: 'every'` over two filters. `non_docs` is `'**'`, `'!**/*.md'`,
   `'!docs/**'`. `content` is `'apps/web/src/content/**'`, the shipped Markdown (legal pages, help
   center). Together they match the `push` trigger's ordered `paths` list.
4. Outputs `code` — `'false'` only when both filters answered `'false'`. Any other result,
   including an empty output from a failed step, is `'true'`.

> **The filter never skipped anything before AECI-748.** The action's default quantifier is `some`:
> a file matches when *any* pattern matches it, so `'**'` alone matched every file and `code` was
> always `'true'`. Docs-only PRs ran the full E2E lane. `every` fixes that but cannot re-include a
> path, which is why `content` is a second filter rather than a fourth pattern.

> Only the E2E jobs read this output (`e2e-shard` and its `e2e-and-integration` gate, AECI-2026), and both **fail open** (`!= 'false'`, not
> `== 'true'`) — see §10. The three required jobs never `needs:` it.

**Job: `lint-and-types`** (~2 min)
1. Checkout
2. Setup Node 24 with cache
3. `pnpm install --frozen-lockfile`
4. `pnpm run lint` (AGENTS.md size gate + NOTIFICATIONS.md drift check + alerts.json runbook-pointer gate + ESLint ×4 packages + `apps/web/scripts/check-source-constraints.mjs` + Prettier)
5. `pnpm run typecheck` (`tsc --noEmit` across the monorepo)

In the lite lane, step 4 narrows only the per-package ESLint pass to the affected packages. The
AGENTS.md size gate, the NOTIFICATIONS.md drift check, the alerts.json runbook-pointer gate
(`scripts/check-alert-runbook-pointers.mjs`) and the whole-repo Prettier check still run.
Step 5 runs `typecheck` for the affected packages. apps/web has had a `typecheck` script since
AECI-1652 (`tsc -p tsconfig.spec.json --noEmit`, the spec + e2e graph), so both lanes check it.
Its app code is still covered by `ng build` in the Build SSR Worker lane.

This job is where the non-negotiable constraints are enforced (AECI-549), not just style: the data-layer driver ban (Drizzle over `pg` only; the D1 and SQLite drivers are banned), zoneless, light-theme-only, and the `Vary` discipline all fail here. Because `lint-and-types` is a required check on `main`, a PR cannot merge while violating one. See `ANGULAR_STYLE_GUIDE.md` §24 for the rule-to-constraint map.

**Jobs: `unit-api` (two shards), `unit-api-coverage`, `unit-web`, and the `unit-tests` gate** (split 2026-10, sharded AECI-1709)

The unit lane is five runners in four jobs. Measured 2026-10-03 to 10-06, the single job took 7.4 min median on a
PR. apps/api's vitest suite (368 s) was the floor, and it shared a 4-vCPU runner with apps/web's
vitest and `ng test` (207 s) under one `pnpm -r`. Each now has its own runner.

| Job | Check name | Runs |
|---|---|---|
| `unit-api` (matrix `shard: [1, 2]`) | `Unit tests (api 1/2)`, `Unit tests (api 2/2)` | apps/api vitest, `--shard=N/2`. On push, with coverage and `--reporter=blob`; each shard uploads `apps/api/.vitest-reports` as `blob-api-N` |
| `unit-api-coverage` | `Unit tests (api coverage)` | Sets up and plans on PRs; coverage steps run only on push. Downloads both blobs and runs `vitest run --merge-reports --coverage`, then the coverage advisory. Re-reports the shards' results, so a red shard turns it red too |
| `unit-web` | `Unit tests (web + shared)` | root `scripts/*.test.mjs`, apps/web vitest + `ng test`, packages/shared, apps/agent |
| `unit-tests` | `Unit tests` (**required**) | Nothing. Passes only when `unit-api`, `unit-api-coverage` and `unit-web` all report `success` |

The gate has `if: always()` and checks each `needs.<job>.result` explicitly. Without that, a red
unit job would skip the gate, and a skipped required check counts as passing. Every job that waits
on unit work (`deploy-staging`) still `needs: [unit-tests]`, so it waits on all of them. A matrix
job reports one result, `failure` if either shard failed. `fail-fast: false` keeps a red shard from
cancelling its sibling. `unit-api-coverage` runs even if a shard fails, unless the workflow is
cancelled.
`unit-web` excludes the workspace root by name. The root's own `test:unit` script recurses into
every package, apps/api included.

**Coverage, push only.** Since 2026-10 a push runs each suite **once** with coverage on, instead
of a test run followed by a second coverage run. That saves about 5 min on every push to `main`.
The vitest thresholds are zeroed on the command line (`COVERAGE_ARGS` in `deploy.yml`), so the exit
code reflects test failures only. `scripts/ci/coverage-advisory.mjs` then compares each package's
totals with the `thresholds` block in its `vitest.config.ts`. A miss becomes a warning annotation
and a row in the job summary. Coverage stays **reported, not gated** (`TESTING_STRATEGY.md` §3.3).
The artifacts are `coverage-api` and `coverage-web`. apps/api's coverage is one report merged from
the two shard blobs by `unit-api-coverage`. The blob upload sets `include-hidden-files: true`,
because upload-artifact skips dot directories by default and the merge would then find nothing.
PRs skip coverage entirely (AECI-917). There is no Codecov integration today.

> **AECI-1709 (2026-11):** apps/api's suite runs as two shards on PR and push. Before, one runner
> ran it with coverage on push in about 920 s on slow runs. The vitest main process was starved for
> CPU, a worker's `onTaskUpdate` RPC timed out after 60 s, and vitest counted that unhandled error
> as a failure with every test green. It failed 2 of 3 `main` runs and blocked staging. Sharding
> halves the files, collect time and coverage work on each runner. If the timeout comes back on a
> shard, the next step is a `maxWorkers` cap in `apps/api/vitest.config.ts` when `CI` is set, so the
> main process keeps a core. Do not set `dangerouslyIgnoreUnhandledErrors`: it would hide real
> unhandled errors.

**Job: `integration-pg`** (AECI-2634, draft for the Postgres move; its own workflow `integration-pg.yml`) — *non-blocking until Chris adds it to branch protection*
1. Checkout. A PR that changes only `docs/`, `apps/web/` or Markdown skips the rest at step level, so the check always reports
2. Install, then start Postgres with `.github/actions/local-postgres`
3. Run `test:integration:pg:ci` with `AECI_TEST_PG_URL` pointing at that server. The lane builds its own database from `migrations-pg/`
4. Fail on a 0-collected or skipped result

Triggers: every PR except one into `batch/**`, every push to `batch/postgres` and `chris-walton-wbs/pg-flip-draft`, and `workflow_dispatch`. What it proves: `TESTING_STRATEGY.md` §6.6.

**Job: `integration-db-tests`** (~3 min, AECI-90; its own workflow `integration-db-tests.yml`, extracted from `deploy.yml`) — *non-blocking*
1. Checkout, install
2. Boot a full local Supabase stack on the runner (`supabase start`)
3. Map `supabase status -o env` → the spec env vars; mint a
   `SUPABASE_TEST_USER_JWT`
4. Run the `apps/api` `src/integration/**` lane — since the Supabase Postgres decommission a **single** spec,
   `user-auth.jwks.spec.ts` (live ES256 JWKS regression guard for
   `requireUserAuth()`; auth is retained on Supabase) — via `test:integration:ci`.
   No ORM client-generation step is needed (Drizzle requires none; Prisma was removed in AECI-278).
5. Fail on a **0-collected or silently-skipped** result (the spec
   `describe.skipIf`s on env, so a misconfigured job would skip-and-pass). Not in
   `deploy-staging`'s `needs` yet — promote to a required check once stable. See
   `TESTING_STRATEGY.md` §6.5.

> **ADR 0016 / AECI-234:** the reviews/profiles authorization deny-matrix is **not** in this
> job. With no RLS on app tables it is an app-layer **no-leakage matrix in the unit lane**
> (`apps/api/src/routes/reviews.authz-matrix.spec.ts` / `profiles.authz-matrix.spec.ts`), run by
> the `unit` job on every PR. The Postgres/PostgREST suites this lane once planned (RLS deny
> matrices, GDPR delete trigger, Airtable bulk migrate, count/backfill checks) were removed in
> PR #359 and the references pruned in AECI-265; only the auth/JWKS spec remains.

**Job: `build`** (~3 min)
1. Checkout, install
2. `pnpm --filter @aeci/web build:stats` (the Angular SSR production build plus `--stats-json`, AECI-2033). Both `build` and `build:stats` end with `scripts/build-third-party-notices.mjs` (AECI-2272). It joins the hand-written notices with Angular's generated `dist/3rdpartylicenses.txt` into `dist/browser/third-party-notices.txt`. It fails the build when the generated file is missing or an entry has no license name or text.
3. Bundle size check against budget (defined in `TESTING_STRATEGY.md`)
4. `check:zod-free-routes`: fail when a public route that needs no zod imports the zod chunk (`TESTING_STRATEGY.md` §10.2)
5. Upload build artifact for downstream jobs

The real job is `build-web` (check `Build SSR Worker`). In the lite lane it builds only when
apps/web is in scope. It stays in that lane because it is cheap and catches template and build
breaks that lint and unit tests miss. It exposes `outputs.lane`, which `e2e-shard` and its `e2e-and-integration` gate read
to skip themselves in the lite lane.

**Per-PR preview deploy** — retired 2026-10-10 (AECI-1268). `pr-preview.yml` is deleted and no PR deploys a Worker. A PR runs lint, typecheck, unit tests, build, and E2E plus axe against a local `dev:bound` server. Migration safety on a PR is the schema drift check (`drift-check.yml`). Review happens on staging after merge.

**Job: `e2e-tests`** (as originally planned against a preview URL; never built that way)
1. Run the Playwright E2E suite against the local `dev:bound` server
3. Capture screenshots and traces on failure
4. Upload Playwright report as artifact

> The local E2E suite runs against `dev:bound` on code PRs and gates the staging deploy,
> but is not a required merge check. The parked preview-URL job was deleted in AECI-1268.
>
> **AECI-2026 (2026-11): E2E runs as four shards.** The redesign (AECI-1720) doubled the suite
> from 582 to 1,081 tests. On one runner and one worker, Playwright took 21.3 min and the push
> lane took 25 to 30 min to reach staging. The work now splits into three jobs:
>
> | Job | Check name | What it does |
> |---|---|---|
> | `e2e-shard` (matrix `shard: [1, 2, 3, 4]`) | `E2E (shard N/4)` | Runs in the Playwright container image (AECI-2372, below). Starts its own local Postgres (`.github/actions/local-postgres`), boots its own `dev:bound`, runs `playwright test --shard=N/4 --reporter=github,blob`, uploads `blob-e2e-N`. Shard 1 also runs the edge-cache script. `fail-fast: false`, `timeout-minutes: 15` |
> | `e2e-and-integration` | `E2E + axe + edge-cache (local)` | The gate. Same `if:` as the shards, plus `!cancelled()`. Fails unless the shards' result is `success`. `deploy-staging` needs this job |
> | `e2e-report` | `E2E report (merge shards)` | Merges the blobs into one HTML report, uploaded as `playwright-report`. Nothing needs it, and the gate does not wait for it |
>
> **AECI-2372 (2026-12): the shards run in the Playwright container image.** Each shard ran
> `playwright install --with-deps chromium` on a browser-cache miss and `install-deps` on a hit.
> Both run apt against `azure.archive.ubuntu.com`. On 2026-12-04 a slow mirror made that step take
> 9 to 13.5 minutes, and three shards hit the 15-minute limit. The browser cache did not help: its
> key read `env.ImageOS`, which is empty on `ubuntu-26.04`, so it logged as `playwright-Linux--<hash>`.
> Now each shard runs in `mcr.microsoft.com/playwright:v<version>-resolute`, the official image for
> our exact `@playwright/test` version on Ubuntu 26.04. It ships Chromium at `/ms-playwright` and
> every package Chromium needs, so no step installs a browser and the browser cache is gone.
> Container notes:
>
> - The image ships Node 26. `setup-node` puts `NODE_VERSION` (24) first on `PATH`, as in every
>   other job. The pnpm store cache works as before, under the container's own path.
> - Steps run as root. Git refuses the host-owned workspace, so a step adds it to
>   `safe.directory` before `dev:preview` runs `git rev-parse HEAD`. Chromium runs without its
>   sandbox, which is Playwright's default. `--ipc=host` avoids the small Docker `/dev/shm`.
> - A container job's default shell is `sh`, not `bash`. Each job sets `defaults.run.shell: bash`,
>   because its run blocks use `[[ ]]`, `<<<` and `(( ))`.
> - The font guard's two fonts come without apt. Noto Serif is the same Ubuntu
>   `fonts-noto-core` .deb apt installed, fetched from `archive.ubuntu.com` and pinned by
>   sha256. Roboto v3.016 is pinned by sha256 as before. The image has no `unzip`, so Python's
>   `zipfile` unpacks it.
> - `scripts/playwright-image-pin.test.mjs` runs in the unit lane. It fails when an image tag
>   differs from the exact version in `apps/web/package.json`, when the lockfile disagrees, when
>   any workflow runs `playwright install`, or when a workflow reads `env.ImageOS`.
>
> The pull is the setup step now: "Initialize containers" in the job log. The PR that made the
> change measured it per shard (see AECI-2372). The accessibility nightly and `legal-pdf.yml`
> use the same image (§11a-ter, §11a-quater).
>
> **AECI-2409 (2026-12, history on D1): CI prepares the migrated database before boot.** Every job that boots
> `dev:bound` (the E2E shards, the accessibility nightly, the Lighthouse shards) waited for
> `/api/health` while the boot migrated and seeded a fresh local D1. That took 57 to 87 s of a
> 90 s wait. Wrangler starts a Miniflare per migration and a wrangler process per seed file, so
> the cost was startup, not SQL. Two changes:
>
> - `.github/actions/local-d1` restores the migrated database from the Actions cache, keyed on
>   the migrations, `apps/api/wrangler.jsonc` and the lockfile. On a miss it migrates in its own
>   step and saves the result. Only the migrated state is cached. Boot still checks migrations,
>   which is a no-op, and runs the seeds every time.
> - `db:seed:local` applies the seed files in one wrangler call (`docs/migrations.md`).
>
> **On the flip branch (AECI-2632, draft):**
> `.github/actions/local-postgres` replaces `local-d1` in the same four places. It starts the
> `postgres:18` image with `docker run` on 127.0.0.1 (a composite action cannot declare a service
> container, and the runner's own PostgreSQL 16 has no built-in `C.UTF-8`). It exports
> `AECI_PG_URL_LOCAL_*` and wrangler's `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`,
> then creates the database under `AECI_PG_LOCALE` (unset means `C`, provisional pending
> AECI-2596) and applies the baseline and the three reference seeds with
> `apps/api/scripts/pg-migrate.ts`. There is no cache: the baseline is one migration. On a
> commit older than the runner (the Lighthouse demo gate) it starts nothing. `launch-checks.yml`
> names its health step "API health (database answers)".
>
> `scripts/ci/boot-dev-bound.sh` boots and waits. Its 90 s wait is wall-clock seconds. The old
> loop counted passes of up to 3 s each.
> `lighthouse.yml` checks out the measured commit, which the demo promote gate can date from
> before these helpers. It takes both from its own revision (`github.workflow_sha`) in a sparse
> checkout at `.ci-helpers/`.
>
> **AECI-2027 (2026-11): the suite itself got smaller.** An audit cut redundant and misplaced
> tests, from 1,083 tests to 838. The first sharded run on `main` (run `45148898743`) spent
> 1,052 s of test time across the four shards. That run is the baseline to compare against.
> The rules that keep the suite small are in `TESTING_STRATEGY.md` §7.3.
>
> Playwright deals out single tests by count (`fullyParallel`), not by time, so one shard can run
> longer than the rest. The crawl assertions in `internal-link-graph.spec.ts` run as a serial
> group on one shard, but Playwright picks which. Only that shard uploads its
> `internal-link-graph-report-N` file. Each shard keeps CI's single worker. `workers: 2` inside a shard is the next step if the
> lane is still too slow. Expected push lane: about 3.5 min to `build-web`, about 7.5 min per
> shard, about 3 min of deploy. Its Playwright step also
> passes `SUPABASE_URL` / `SUPABASE_ANON_KEY` / `SUPABASE_TEST_USER_EMAIL` /
> `SUPABASE_TEST_USER_PASSWORD` (AECI-235) so `authed-console.spec.ts` can mint a real
> admin session and console-check the auth-gated Phase 5 pages — warn-and-skip when the
> `SUPABASE_TEST_USER_*` secrets are unset. See `TESTING_STRATEGY.md` §7.6.

**Job: `accessibility`** (~2 min)
1. Run axe-core via Playwright against key pages on the local server
2. Fail if any violations above "moderate" severity
3. Comment on PR with summary if violations found

**Job: `lighthouse`** — not built as planned. Lighthouse never runs on PRs. It runs nightly and as the demo promote gate, in its own workflow. See §11c.

**Aggregate PR result:**
- All checks green: PR is mergeable
- Any check failed: merge blocked, PR comment shows failure details

### 3.2 On merge to `main` (and to the long-lived integration branches)

Re-runs all PR checks against the merged code (in case of merge conflicts), then deploys to staging.

> **This IS wired.** An older callout here said "Merges to `main` re-run CI only; no environment
> is deployed" — that was true only while `deploy-staging` was gated off. The repo variable
> `STAGING_ENABLED` has been `true` since 2026-05-28 (verified 2026-08-14 via `gh variable
> list`), so every merge to `main` deploys staging.

> **Which branches get a post-merge run.** Unlike the PR lane (§3.1, base-branch-agnostic), the
> `push` trigger *does* keep an explicit branch list — `[main]` today (AECI-1073 dropped the
> retired `stage-2` and `admin-panel` entries): the production line plus any long-lived
> integration branch of §10. A post-merge run only earns
> its cost on branches that accumulate merges, where it catches what PR-time gating structurally
> cannot — a squash-merge whose result differs from every PR head (a semantic conflict between
> two PRs that landed in sequence). Feature and epic branches are already covered by their own PR
> run, so listing them here would only double-bill. **Maintenance:** add a branch to
> `deploy.yml`'s `push.branches` when a new long-lived integration branch is opened, and remove
> it once that branch merges up and is retired. Only the `main` entry deploys anything —
> `deploy-staging` is separately gated on `github.ref == 'refs/heads/main'`, so a push to
> any other listed branch runs the test jobs and stops.

**Job: `deploy-staging`** — the actual step order in `deploy.yml`, verified 2026-08-14:
1. All PR checks repeat (lint, types, tests, build) — via `needs:` (explicit `needs: [lint-and-types, unit-tests, build-web, e2e-and-integration]` since AECI-917; previously lint/unit were inherited through `build-web`)
2. `scripts/require-secrets.sh` preflight — refuse to deploy a half-provisioned staging
3. Provision the staging queues — the scheduled-job set (`aeci-algolia-sync-staging`, `aeci-algolia-drift-staging`, `aeci-stats-staging`, `aeci-reconcile-staging`, `aeci-data-quality-staging`, the AECI-302 `aeci-attestation-notify-staging`, the AECI-1210 `aeci-vendor-snapshot-staging`, the AECI-1236 `aeci-gsc-inspect-staging`, the AECI-1345 `aeci-traffic-classify-staging`, the AECI-1503 `aeci-stripe-reconcile-staging`, and the AECI-1618 `aeci-brand-assets-staging`) plus the WC-5 `aeci-cache-purge-staging` purge queue and its AECI-2053 dead-letter queue `aeci-cache-purge-dlq-staging`, the AECI-1418 `aeci-ownership-sync-staging` queue the AECI-1620 `aeci-legal-notice-staging` queue, the AECI-2260 `aeci-page-view-ingest-staging` queue with its `aeci-page-view-ingest-dlq-staging` dead-letter queue, and the AECI-1060 `aeci-link-check-staging` queue with its `aeci-link-check-dlq-staging` dead-letter queue; idempotent
4. Apply the **Postgres** migrations and upsert the three reference seeds: `pnpm exec tsx scripts/pg-migrate.ts --env staging --apply` from `apps/api`, as the `migrator` role (`staging` environment secret `AECI_PG_URL_STAGING_MIGRATOR`, AECI-2633). *(Not Supabase: the `supabase db push` path was decommissioned in AECI-278. See §5.)*

The former independent `migrate-preview` job (AECI-828) was deleted on 2026-10-10 (AECI-1268) with the preview tier.
5. `wrangler deploy --env staging` for the API Worker, then push its runtime secrets (`REVIEW_APP_TOKEN`, Algolia, `ANTHROPIC_API_KEY`, `RESEND_API_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `CF_ANALYTICS_API_TOKEN` — the optional ones warn-and-skip)
   - **5b — PostHog source maps** (`scripts/ci/posthog-sourcemaps.sh`, AECI-646) — runs **after the build and before the SSR deploy**, and that order is load-bearing: `posthog-cli sourcemap inject` rewrites the built JS to add the `//# chunkId=…` comment PostHog matches on, so deploying the pre-inject bundle would upload maps that can never be matched. Angular's `production` configuration emits **hidden** maps (no `sourceMappingURL` comment in the served JS), and **every exit path of the script deletes the `.map` files** — including the warn-skip when `POSTHOG_CLI_API_KEY` is absent. That deletion is the safety property, not a tidy-up: `dist/browser` is uploaded verbatim as Worker assets, so a surviving `.map` would publish the whole app source at a guessable URL.
6. `wrangler deploy --env staging` for the SSR Worker, then push its public config (`SUPABASE_ANON_KEY`, Algolia public config). **No observability push step at all** — AECI-640 deleted the four PostHog ones and AECI-651 deleted the Datadog RUM credential push; the publishable `phc_` token is a committed `vars.POSTHOG_PROJECT_KEY` in `wrangler.jsonc`
   - **6b — PostHog deploy marker** (`scripts/ci/posthog-deploy-marker.sh`, `deploy_kind: deploy`, non-prod project) — see §9.1
7. `scripts/verify-worker-secrets.sh` — assert the staging API Worker has the required set
8. Smoke test: poll until **both** Workers report the deployed SHA and `/api/health` is `db:ok` (`scripts/verify-version.sh` + `verify-health.sh`, §9.2). This is a version/health poll, **not** a Playwright suite
9. Update Algolia staging index settings (AECI-137; as of AECI-175 this also links +
   configures each primary's sort **replicas** — needs the management key scoped to the
   replicas, see §7.4/§7.5. Since AECI-636 PR-B those are the two `name_asc` replicas only.
   The apply detaches the retired `*_integration_count_desc` pair without deleting it, per
   `SEARCH_RANKING.md` §5a), then run the **report-only**
   Algolia ↔ database index-drift check (AECI-140, `scripts/reconcile-algolia-drift.ts`, as the `readonly` role `AECI_PG_URL_STAGING_READONLY`,
   `continue-on-error`) — surfaces drift via the `aeci.algolia.index_drift` gauge without
   blocking the deploy. The scheduled (daily 09:00 UTC = 04:00 EST) drift check runs as the API Worker
   cron (`apps/api/src/scheduled.ts`, §23.1); this step is the immediate post-deploy check.

> **Three steps this section used to list do not exist.** There was **no Datadog deployment
> marker** on `deploy-staging` — Datadog markers were posted only by `promote-to-prod.yml` and
> `promote-to-demo.yml` (§9.1). *(The **PostHog** marker is different: since AECI-640 it runs on
> all four deploy paths, staging included — steps 5b/6b above.)* There is **no Slack notification** anywhere in the repo (§3.3).
> And there is **no "open GitHub Environment approval request" step** — promotion is a separate
> manual `workflow_dispatch` (§3.3), not something staging queues up.

### 3.3 On manual production approval

Production deploys run via `.github/workflows/promote-to-prod.yml` (AECI-78). See `docs/environments.md` → "Promote runbook" for the operator flow.

Triggered by Chris (workflow_dispatch with an optional `commit_sha` input). The `deploy-prod-workers` job targets the `production` GH Environment, which waits for Chris's approval (AECI-1239). Promotes from the **demo** tier (chain: staging → demo → production). Two jobs in order:

**Job: `pre-promotion-checks`**
1. Pick the commit with `scripts/resolve-promote-sha.sh`: blank `commit_sha` → the SHA both demo Workers report (refused if they disagree); otherwise it must match `^[0-9a-f]{40}$`. Exposed as the job output `sha`, which every later step reads.
2. Checkout at the chosen SHA
3. Assert **demo** reports the same SHA on **both** `demo.aecintegrations.com/api/version` (API Worker) and `/_version` (SSR Worker, AECI-92) via `scripts/verify-version.sh`, else fail with `demo is not at <input> on both Workers (API + SSR), refusing to promote` (the script logs the actual per-Worker SHAs). `/api/version` alone is proxied raw to the API Worker, so it can't catch a stale SSR deploy.
4. `scripts/require-secrets.sh` — refuse to promote if a required prod secret is missing (before the approval gate, so nothing is deployed)
5. Write the approver's summary: production's current SHA, the chosen SHA, and a compare link

**Job: `deploy-prod-workers`** (targets GH Environment `production`, the approval gate; Chris is the required reviewer, AECI-1239)
1. Provision the prod scheduled-job queues — six as of AECI-302 (`aeci-{algolia-sync,algolia-drift,stats,reconcile,data-quality,attestation-notify}-production`), plus `aeci-gsc-inspect-production` since AECI-1236 `aeci-traffic-classify-production` since AECI-1345 `aeci-stripe-reconcile-production` since AECI-1503 and `aeci-brand-assets-production` since AECI-1618 — **and the WC-5 cross-Worker `aeci-cache-purge-production` queue** with its AECI-2053 dead-letter queue `aeci-cache-purge-dlq-production`, plus the AECI-1418 `aeci-ownership-sync-production`, AECI-1620 `aeci-legal-notice-production` AECI-2260 `aeci-page-view-ingest-production` / `aeci-page-view-ingest-dlq-production` and AECI-1060 `aeci-link-check-production` / `aeci-link-check-dlq-production` queues (idempotent; before both Worker deploys, because the cache-purge consumer is on the SSR Worker; the ownership-sync and legal-notice consumers are on the API Worker)
2. Record the pre-migration time for the failure runbook. Then apply the app DB's pending **Postgres** migrations and upsert the three reference seeds: `pnpm exec tsx scripts/pg-migrate.ts --env production --apply --allow-production` from `apps/api`, as the `migrator` role (`production` environment secret `AECI_PG_URL_PRODUCTION_MIGRATOR`, AECI-2633). It retries transient connection errors only, and a re-run applies only what is pending. The taxonomy cache tags are purged after the SSR deploy. This is the **only** data migration; the promote touches no Supabase Postgres (auth is the single shared project, ADR 0017, whose auth-only baseline is maintained out of band). No pg_dump → R2 snapshot, no `supabase db push`, no drift/RLS gate (mirrors `promote-to-demo.yml` — AECI-256/278)
3. Deploy `apps/api` with `--env production --var COMMIT_SHA --var DEPLOYED_AT`, then push the Worker runtime secrets
4. **Inject + upload the PostHog source maps** (`scripts/ci/posthog-sourcemaps.sh`, prod project `354071`) and then **assert `apps/web/dist/browser` holds no `.map` file** — the one source-map step that fails the promote rather than warn-skipping (§9.1a). Then deploy `apps/web` with `--env production --var COMMIT_SHA --var DEPLOYED_AT` and push the Worker runtime secrets
5. Post the deployment marker — the PostHog annotation + `deployment` event (§9.1). (A Datadog `/api/v1/events` marker ran alongside it until AECI-651.)
6. Poll both `www.aecintegrations.com/api/version` (API Worker) and `/_version` (SSR Worker, AECI-92) until **both** return the promoted SHA **and** `/api/health` is `db:ok` (60s budget) via `scripts/verify-version.sh` + `scripts/verify-health.sh`; a smoke failure auto-rolls-back both Workers
7. Apply the Algolia production index settings and push the docs search index
8. **Crawler check** (AECI-840): `scripts/check-ssr-listings.sh https://www.aecintegrations.com` asks whether five listing pages ship product links in the raw HTML. Blocking, and not a rollback trigger (§9.2)
9. Write summary (commit, DEPLOYED_AT, actor)

**After the job: operator steps the release may need.** A release that changes the ownership record's shape should get a full ownership re-send before the next 04:00 UTC run, or `review_mirror_drift` pages once. That run then re-sends the stale vendors itself (AECI-1651). The workflow does not run the re-send. The checklist is `environments.md` "Promote runbook" → "After the promote" (AECI-1650).

The **demo** tier is deployed by the light sibling [`promote-to-demo.yml`](../.github/workflows/promote-to-demo.yml): pick the commit (blank `commit_sha` → staging's SHA, else it must match `^[0-9a-f]{40}$`) and check that a Lighthouse override carries a reason → assert **staging** is at the SHA → Lighthouse gate (reuse a `lighthouse: success` status on the SHA, else measure it now through `lighthouse.yml`; §11c) → (GH Environment `demo`) provision `aeci-*-demo` queues (the ten-queue scheduled-job set, incl. the AECI-302 `aeci-attestation-notify-demo`, the AECI-1210 `aeci-vendor-snapshot-demo`, the AECI-1236 `aeci-gsc-inspect-demo`, the AECI-1345 `aeci-traffic-classify-demo` and the AECI-1503 `aeci-stripe-reconcile-demo`, + the WC-5 `aeci-cache-purge-demo` queue and its AECI-2053 dead-letter queue `aeci-cache-purge-dlq-demo`, the AECI-1418 `aeci-ownership-sync-demo` queue, the AECI-1620 `aeci-legal-notice-demo` queue and the AECI-2260 `aeci-page-view-ingest-demo` / `aeci-page-view-ingest-dlq-demo` queues and the AECI-1060 `aeci-link-check-demo` / `aeci-link-check-dlq-demo` queues) → apply the demo database's Postgres migrations and reference seeds (`scripts/pg-migrate.ts --env demo --apply` with `AECI_PG_URL_DEMO_MIGRATOR`, AECI-2633) → deploy `aeci-{api,web}-demo` → push demo Worker secrets → smoke `demo.aecintegrations.com` → auto-rollback on smoke failure → Algolia demo index settings → the blocking crawler check (`scripts/check-ssr-listings.sh` with the Access service token, AECI-840, §9.2). The `demo` GH Environment has no required reviewer by default (add one to gate it). It touches no Supabase (demo shares the prod Supabase project, which production owns).

Algolia index updates **are** wired (step 9 of `deploy-staging` above, and the equivalent in both promote workflows). **Slack was dropped from the project entirely**, not deferred — there is no Slack integration anywhere in `.github/workflows/` or `scripts/` (the only mention was a comment recording that an alert-grade Datadog *event* replaced it on rollback — removed with the Datadog leg at AECI-651). Release-tag automation remains unbuilt — see §3.4.

### 3.4 On release tag (e.g. `v1.0.0`) — **NOT IMPLEMENTED**

> **Aspirational, not wired.** There is no release/tag workflow in `.github/workflows/`
> (verified 2026-08-14), so pushing a `vX.Y.Z` tag today triggers nothing. Release tags are cut
> by hand from `main` after a validated prod promote and serve as break-glass branch points
> (§10). The list below is the design if this is ever built; the Slack line is void regardless,
> per §3.3.

- Would be the same as production approval, but also:
  - Generate a changelog from commit messages since the previous tag
  - Create a GitHub Release with the changelog
  - ~~Post release notes to Slack~~ (no Slack in this project)

---

## 4. Deployment mechanics

### 4.1 Wrangler

Wrangler is the only deployment tool. Single source of truth for Worker configuration.

**Configuration files:**
- `wrangler.jsonc` per Worker package (e.g., `apps/web/wrangler.jsonc`, `apps/api/wrangler.jsonc`), with environment overrides under `env.staging`, `env.demo`, `env.production`. The top-level block is the local-dev config, run with no `--env`. JSONC is preferred over TOML because it allows comments and matches the validated pattern in `apps/web/wrangler.jsonc` and `apps/api/wrangler.jsonc`.
- Compatibility date locked per environment to prevent surprise Worker runtime changes
- SSR Worker requires `"compatibility_flags": ["nodejs_compat"]` — needed for `@angular/ssr` runtime Node polyfills. This is unrelated to database access; see `DATABASE_SCHEMA.md` §1a.
- API Worker sets `"compatibility_flags": ["temporal"]` in all four blocks (AECI-2336). It turns on the `Temporal` API for `src/lib/business-days.ts` without moving the 2026-07-10 compatibility date. `src/lib/business-days.spec.ts` pins it.
- API Worker sets `nodejs_compat` in every block for the DB path. It reaches Postgres through its `HYPERDRIVE` binding with Drizzle's `node-postgres` driver over `pg`, which needs sockets, `Buffer` and `AsyncLocalStorage` (ADR 0065, AECI-2620). No Accelerate.
- Custom domain routing uses `routes` with `"custom_domain": true` per the `apps/web/wrangler.jsonc:78-85` pattern, not zone-level `route` strings.

**Pattern (SSR Worker — `apps/web/wrangler.jsonc`):**
```jsonc
{
  "name": "aeci-ssr",
  "main": "dist/server/server.mjs",
  "compatibility_date": "2026-07-10",
  "compatibility_flags": ["nodejs_compat"],
  "assets": { "binding": "ASSETS", "directory": "./dist/browser" },
  "observability": { "enabled": true },
  "env": {
    "staging": {
      "vars": { "ENV": "staging" },
      "routes": [{ "pattern": "staging.aecintegrations.com", "custom_domain": true }]
    },
    "demo": {
      "vars": { "ENV": "demo" },
      // public showcase tier; shares the prod Supabase auth project
      "routes": [{ "pattern": "demo.aecintegrations.com", "custom_domain": true }]
    },
    "production": {
      "vars": { "ENV": "production", "ALLOW_INDEXING": "true" },
      // Post-apex-cutover (AECI-247/277): the app IS the public site. The bare
      // apex 301s to www. in the SSR Worker's gateway, ahead of the cache.
      // Every route here shares the one ALLOW_INDEXING above — which is why AECI-807 removed a third entry,
      // `prod.aecintegrations.com`, rather than trying to exempt it.
      "routes": [
        { "pattern": "aecintegrations.com", "custom_domain": true },
        { "pattern": "www.aecintegrations.com", "custom_domain": true }
      ]
    }
  }
}
```

The multi-locale Angular build emits a single `server.mjs` that dispatches by URL prefix (`/`, `/es`, etc.) — no per-locale deploys, no per-locale Workers. The deploy command is just `wrangler deploy --env <env>`. See `STAGE_1_SPEC.md` §7a.3a.

### Operating notes (moved from CLAUDE.md, 2026-09-23)

- The `nodejs_compat` flag on the SSR Worker is the validated pattern in `apps/web/wrangler.jsonc`. CLAUDE.md cited it as line 43. As of 2026-09-23 the flag sits at line 73, with the explanation in the file's header note.
- On the flip branch the API Worker needs `nodejs_compat` too, for `pg` (AECI-2620). It reaches Postgres through its `HYPERDRIVE` binding with Drizzle. One `pg` client per invocation, connected lazily, no pool.

### 4.2 Service bindings

The SSR Worker calls the API Worker via service binding, configured per environment:

```toml
[[env.production.services]]
binding = "API"
service = "aeci-api-production"
```

The API Worker is private — has no route, only callable via the service binding. This pattern is identical across environments.

### 4.3 Atomic deploys

Both Workers (SSR and API) deploy together as a single pipeline step. If either fails to deploy, the other is rolled back. This prevents an inconsistent state where the SSR Worker is calling a stale API Worker (or vice versa).

Implementation: deploy API Worker first, run health check, deploy SSR Worker, run smoke tests. If smoke tests fail, rollback both.

### 4.4 Workers that are deliberately NOT deployed by CI

One Worker in this repo is **hand-deployed**. (A second, `apps/datatool`, is deleted on the flip branch, AECI-2637.) No job builds, deploys or version-gates them. They are **not** outside the PR suite: `apps/*` is a pnpm workspace glob and the root `pnpm lint` / `pnpm typecheck` / `pnpm test:unit` are `pnpm -r` fan-outs, so the required `Lint & typecheck` and `Unit tests` checks run each package's own `lint`, `typecheck` and `test:unit`, and the root Prettier `format:check` covers their files. A failure there blocks a merge to `main`. Both are internal tools behind Cloudflare Access, neither serves public traffic, and neither is part of the atomic SSR+API deploy in §4.3.

| Worker | What it is | Deploy |
| --- | --- | --- |
| `apps/agent` | Catalog question-answering **spike** on Flue (ADR 0034). Reads Postgres through its own read-only `HYPERDRIVE` binding (AECI-2637), writes only its own R2 corpus. | `pnpm --filter @aeci/agent deploy` / `deploy:production` |

The datatool's copy, prune, seed and reindex now live in `apps/api` scripts: `ops:tier-copy` and the dispatch-only `tier-copy` workflow, `ops:prune-integrations`, `db:seed-reviews` and `ops:algolia-full-reindex` (`docs/environments.md` "Refresh-staging runbook").

The deploy scripts pass `--var COMMIT_SHA` and `--var DEPLOYED_AT` per the AECI-74 convention, so a hand deploy still reports a real SHA.

**`apps/agent` deploys differently from every other Worker here, and this is the part that bites.** Its build is Vite, not bare wrangler: Flue's plugin contributes `main` and one Durable Object binding per agent, and `@cloudflare/vite-plugin` writes the merged result to `dist/aeci_agent/wrangler.json`. So `wrangler deploy` reads that **emitted** file with `-c`, not the hand-authored `apps/agent/wrangler.jsonc` (which declares no `main` and cannot be deployed). The tier is chosen at **build** time by `CLOUDFLARE_ENV`, not at deploy time by `--env` — `CLOUDFLARE_ENV=production vite build` is what flattens `env.production` in. Passing `--env production` to a preview build does not switch tiers.

The cost of staying out of the deploy pipeline is real and accepted for a spike: **a change that breaks either Worker's build or deploy config passes the PR suite**, because no job runs `vite build` for `apps/agent` or a `wrangler deploy --dry-run` for either. Run `pnpm --filter @aeci/agent deploy:dry-run` (and `:production`) before merging a change to its `vite.config.ts` or `wrangler.jsonc`, and re-deploy by hand afterwards. Wiring `apps/agent`'s build and deploy into `deploy.yml` is the first thing to do if the spike graduates.

---

## 5. Database migrations

The application database is **PlanetScale Postgres**, with migrations generated by **drizzle-kit** and applied by **`apps/api/scripts/pg-migrate.ts`** (`db:migrate:pg`, ADR 0065, AECI-2633). The full workflow is `docs/migrations.md` §0. The 164 SQLite migrations that built D1 are archived read-only in `apps/api/migrations-sqlite-archive/`.

### 5.1 Migration source

The schema source of truth is the Drizzle schema `apps/api/src/db/schema.ts`. Migration SQL is generated by `pnpm --filter @aeci/api db:generate` (drizzle-kit) into `apps/api/migrations-pg/`, committed alongside the schema change. It is applied by `apps/api/scripts/pg-migrate.ts`: locally via `pnpm db:migrate:local`, in CI via `deploy.yml` and `refresh-staging.yml` (**staging**) / `promote-to-demo.yml` (**demo**) / `promote-to-prod.yml` (**production**). The manual `apps/api` `deploy:<env>` scripts go through `scripts/api-manual-deploy.sh` (merged-revision guard, then `pg-migrate.ts --check` as the no-pending-migrations guard before deploy). Every path that deploys the API Worker, and whether it migrates first, is listed in `docs/migrations.md` §0 "Every path that deploys the API Worker" (AECI-2069). There is no `DATABASE_URL` / `DIRECT_URL` / `supabase db push`. Prisma was removed entirely (AECI-278).

> **The runner (AECI-2633).** `pg-migrate.ts` replaced `scripts/d1-apply-migrations.sh` on every path. It applies the Drizzle Postgres migrations in `apps/api/migrations-pg` (a `--migrations` flag overrides the folder) over a direct connection as the migrator role, under a session advisory lock, all pending migrations in one transaction. Then it upserts the three reference seeds. It is a dry run without `--apply`, and `--check` exits 3 when anything is pending. The connection string is a per-tier GitHub environment secret: `AECI_PG_URL_STAGING_MIGRATOR` (environments `staging` and `staging-refresh`), `AECI_PG_URL_DEMO_MIGRATOR` (`demo`) and `AECI_PG_URL_PRODUCTION_MIGRATOR` (`production`). The Worker never holds one: it uses its Hyperdrive binding. Lint refuses any `AECI_PG_URL_*` name outside a `scripts/` folder (`eslint.config.base.mjs`). Ops scripts reach Postgres through the shared helper `apps/api/scripts/lib/pg-script.ts`, which reads `AECI_PG_URL_<TIER>_<ROLE>` (roles `app`, `migrator`, `readonly`), refuses production without `--allow-production` and never prints the string.

### 5.2 Forward-only

Migrations are forward-only. No automated rollback. If a migration is bad:

- The migration was reviewed in the PR and shouldn't have merged
- If it lands in staging and breaks something, write a new migration to fix it
- Never edit a committed migration after the fact

### 5.3 Migration ordering

- Migrations apply to **staging** at merge-to-main (`deploy.yml` `deploy-staging`) and on every `refresh-staging` dispatch. The separate preview apply (`migrate-preview`) was retired in AECI-1268
- Migrations apply to demo at the demo promote
- Migrations apply to production at production approval
- Migrations are always applied **before** the new API Worker code is deployed, on every path. The manual scripts refuse to deploy while any migration is still pending, including after a declined Wrangler prompt. Code that reads a new column or table fails every query until its migration runs (AECI-2069)
- Migrations that can't be safely run with old code still deployed require feature flags or a two-phase migration:
  1. Phase 1: Migration adds new column (nullable), code reads old + new
  2. Phase 2: Code writes only to new column; backfill old data
  3. Phase 3: Migration drops old column

### 5.4 No RLS policies on app tables

The app database has no PostgREST and no row-level security. Authorization for app tables is **app-layer only** — the Worker request guard (`docs/AUTH_AND_RLS.md` Layer 1). The three Postgres roles (`app`, `migrator`, `readonly`, AECI-2642) separate who may run DDL and who may write. They do not decide which rows a user sees. The former Postgres GRANT/RLS migration and its `scripts/verify-rls.sql` hard-stop gate were **deleted with the Postgres-app-DB decommission (AECI-278)**; there is no Postgres schema/RLS drift gate anymore. The live PR gate is the drizzle-kit schema-drift check (`drift-check.yml`, AECI-264). App-layer visibility (promoted-only, approved-only, own-row) is covered by the no-leakage authz-matrix specs (`apps/api/src/routes/*.authz-matrix.spec.ts`).

### 5.5 Schema-drift gate

`drift-check.yml` (AECI-264) runs on any PR touching `apps/api/src/db/schema.ts`, `apps/api/drizzle.config.ts`, or `apps/api/migrations-pg/**`: it re-runs `db:generate` and fails if that leaves `apps/api/migrations-pg/` dirty (you edited the schema but didn't commit the generated migration). It then applies every migration to an empty embedded Postgres (`scripts/pg-baseline-check.ts`).

---

## 6. Rollback strategy

### 6.1 Worker rollback

Wrangler stores deployment history. To roll back:

```bash
wrangler deployments list --env production
wrangler rollback --env production --message "Reverting due to bug X"
```

Takes effect within seconds globally. Use case: a deploy introduced a critical bug, you want the previous version live immediately.

### 6.2 Database rollback

Not supported. Migrations are forward-only.

If a migration broke something, you write a new migration that fixes it (could be a revert if the original was additive). Workers may need to be rolled back to a version compatible with the database state.

The last resort is a PlanetScale point-in-time restore (`docs/runbooks/postgres-restore-repoint.md`, and `docs/environments.md` "Recovering from a bad promote"). It reaches back about **2 days**, not D1's 30 (ADR 0065 §4.2). A restore creates a new database, so Hyperdrive must be repointed at it. Every write after the restore point is lost. A restore also brings back deleted rows, including saved software lists. Before any restore, follow the re-run of recorded deletions in `docs/runbooks/legal.md` (AECI-2220). Its first step must run before the restore.

### 6.3 Cache invalidation on rollback

After any rollback, purge the affected cache **tags** via `POST /admin/purge` with a tag list (see `CACHE_STRATEGY.md` §5 for the endpoint shape, tag vocabulary, and auth). Purge the tags for any pages the rolled-back code rendered; for a drastic rollback, use the coarse route-class tags (`route:detail` / `route:index` / `route:browse`) to repaint whole page classes at once.

Use `wrangler tail` to monitor cache miss rates climbing back to normal after the purge. (The `invalidateForEntity()` / URL-invalidation-map approach in `STAGE_1_SPEC.md` §9.3 is superseded — see `CACHE_STRATEGY.md`.)

---

## 7. Secrets management

### 7.1 GitHub Actions secrets

Stored in GitHub Settings → Secrets and Variables → Actions. Scoped per environment via GitHub Environments.

**Required secrets per environment:**

| Secret | Purpose | Environments |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | Wrangler auth + queue provisioning. Scope: the **Workers Scripts edit** `wrangler deploy` requires, **`Account → Queues → Edit`** (ADR 0013 + ADR 0020 §3 — the deploy provisions + binds the scheduled-job queues **and the WC-5 `aeci-cache-purge-{env}` cross-Worker purge queue**; without it `wrangler queues create` and the consumer-binding deploy fail), **and — since AECI-955 — `Account → Workers R2 Storage → Edit`** (the API Worker binds `UPLOADS`, and `wrangler deploy` resolves every `r2_buckets` entry against the API *before* it uploads, so without this grant every tier's deploy fails outright). **Diagnosing that one: `Authentication error [code: 10000]` on `/r2/buckets/<name>` is the TOKEN, not a missing bucket.** The cheap disambiguator is `wrangler r2 bucket list`, which names no bucket at all — if that also returns 10000, the token cannot see R2 and creating buckets will not help. The former **`Zone.Cache Purge`** grant is no longer needed — the HTTP purge transport was retired in WC-10 (AECI-324) and native `ctx.cache.purge()` needs no token — so it can be dropped on the next rotation. **On the WBS account it also needs three zone grants on `aecintegrations.com`: `Zone → Zone → Read`, `Zone → Workers Routes → Edit` and `Zone → DNS → Edit`.** `wrangler deploy` binds each tier's custom domain through `/zones/…/workers/routes` and creates its DNS record. Without these grants the promote uploads the Worker, then fails with `No access to the specified resource`. That stopped the first demo promote at the 2026-10-04 cutover (AECI-1166). **Unverified on the flip branch:** whether `wrangler deploy` needs a Hyperdrive grant to bind `HYPERDRIVE`. The proof deploy (AECI-2644) answers it. The D1 grant goes when D1 is deleted (AECI-2649). Keep it as narrow as these need; issue a new token at the same scope and rotate rather than broadening reactively. | All |
| `CLOUDFLARE_ACCOUNT_ID` | Account identifier. **`004dc1af737b22a8aa83b3550fa9b9d3` (The WBS Project) from the 2026-10-04 cutover** (AECI-1161); it was `e62ec9d8012c3e0c225f8e4dbab76b79`. The wrangler files carry the same `account_id`, so the secret and the files must change together. Swapped on 2026-10-01, when the config PR merged, with `CLOUDFLARE_API_TOKEN`, `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`. `CF_ZONE_ID` and `CF_ANALYTICS_API_TOKEN` were swapped on 2026-10-04, once the zone was Active on WBS. Each was re-minted on the new account. | All |
| `CF_ZONE_ID` | Zone ID for `aecintegrations.com` (single shared value — one zone). **Re-minted on the WBS account at the cutover.** Pushed to the **API Worker only** by `deploy.yml` / `promote-to-demo.yml` / `promote-to-prod.yml`, as the zone the AECI-262 WAF firewall-event analytics poll queries — paired with `CF_ANALYTICS_API_TOKEN` (see `docs/waf-rate-limits.md` §5). It no longer backs cache purge: `/admin/purge` is native `ctx.cache.purge()` since WC-6 and the HTTP purge token was retired in WC-10. Graceful warn-and-skip. (Earlier drafts of this table called it `CLOUDFLARE_ZONE_ID`; the live secret name is `CF_ZONE_ID`.) | All |
| `CF_PURGE_API_TOKEN` | **RETIRED (WC-10 / AECI-324).** Was the `Zone.Cache Purge`-scoped token behind the ADR 0028 HTTP purge. Native Workers Cache made a zone purge inert, so invalidation moved to the `aeci-cache-purge-{env}` Queue (WC-5) and in-process `ctx.cache.purge()` (WC-6). No workflow pushes it; delete it from the GH repo secrets and from each Worker. | — |
| `ADMIN_PURGE_TOKEN` | Long-lived bearer the **caller** of `POST /admin/purge` presents (CI's post-seed taxonomy purge + manual incident purges). Single shared un-suffixed value; pushed to the **web Worker only** by the same three workflows, so the token CI presents and the token the Worker checks are the same secret by construction. Graceful warn-and-skip: absent → the endpoint 401s. | All |
| `CF_ANALYTICS_API_TOKEN` | **Single shared** (un-suffixed, like `SUPABASE_ANON_KEY` — the token is zone-scoped and the zone is shared) Cloudflare token for the hourly WAF firewall-event poll (AECI-262 / §15.1): reads the zone's `firewallEventsAdaptiveGroups` over the GraphQL Analytics API and emits `aeci.waf.ratelimit.blocked`. Scope: **`Zone Analytics: Read` on `aecintegrations.com`** (the WBS zone after the 2026-10-04 cutover) — a *different* scope than the `Zone.Cache Purge` purge token, so it is its own secret. Pushed to the API Worker as `CF_ANALYTICS_API_TOKEN` by `deploy.yml` (staging) / `promote-to-demo.yml` (demo) / `promote-to-prod.yml` (production), all **graceful warn-and-skip**. Reuses the env's `CF_ZONE_ID`. **Optional + fail-safe:** absent → the poll logs `outcome:skipped_no_creds` and no-ops. See `docs/waf-rate-limits.md` §5. From 2026-12-04 it also carried `Account Analytics: Read` on the account, for the weekly D1 query-cost report (AECI-2264). AECI-2635 replaced that report with a `pg_stat_statements` read and removed the `CF_ACCOUNT_ID` and `D1_INSIGHTS_DATABASE_ID` vars, so the scope can be dropped from the token. | All |
| ~~`POSTHOG_QUERY_API_KEY`~~ | **Retired at AECI-1466.** Was the PostHog **personal** `phx_` key (scope `query:read`) behind the daily digest's PostHog lower bound (AECI-660). AECI-1460 deleted its only readers on 2026-10-23, and AECI-1466 removed the push from `deploy.yml` / `promote-to-demo.yml` / `promote-to-prod.yml` and the field from `apps/api/src/env.ts`. The GH secrets `POSTHOG_QUERY_API_KEY_NONPROD` / `_PRODUCTION` and the Worker secret on each tier are deleted by hand (`wrangler secret delete POSTHOG_QUERY_API_KEY --env <env>`). | — (retired) |
| ~~`POSTHOG_PROJECT_ID`~~ | **Retired at AECI-1466.** Was the numeric project id paired with `POSTHOG_QUERY_API_KEY`. Same removal, same hand-delete of `POSTHOG_PROJECT_ID_NONPROD` / `_PRODUCTION` and the Worker secret. Not the `POSTHOG_PROJECT_ID_PROD` / `_NONPROD` repo **variables** below, which are live. | — (retired) |
| `PEERINGDB_API_KEY` | PeeringDB API key (free account) for the weekly `asn_registry` refresh (AECI-661). **Optional + fail-open:** absent → the fetch stays anonymous, exactly as before. Worth setting because anonymous whole-list reads are throttled hard: production's only run of that job (2026-08-23) came back `429` and `asn_registry` has held 0 rows since, so every read-time ASN annotation silently resolves to nothing. Un-suffixed (the upstream is env-independent). That 429 was **transient, not a standing block** — an anonymous whole-list read verified clean on 2026-08-26 — so the durable fix is the query shape (`?asn__in=` batches over the ASNs actually seen), not the key. | staging, demo, production |
| `SUPABASE_ACCESS_TOKEN` — **orphaned** | Was for the Supabase CLI app-DB migrations; the Postgres `supabase db push` machinery was decommissioned (AECI-278). Only manual auth-baseline reconciliation uses the CLI now. | — |
| `SUPABASE_DB_URL` / `DIRECT_URL` — **retired** | The Supabase Postgres app-DB `supabase db push` path is gone (AECI-278). | — |
| `DATABASE_URL` — **retired** | Prisma Accelerate was removed (AECI-253/278). A Worker reaches the app DB through its `HYPERDRIVE` binding and holds no DB connection secret. | — |
| `AECI_PG_URL_<TIER>_<ROLE>` (draft, AECI-2633, AECI-2636) | Direct Postgres connection strings for CI and ops scripts, never pushed to a Worker. Roles `APP`, `MIGRATOR`, `READONLY`. Migrator strings are environment secrets in `staging`, `staging-refresh`, `demo` and `production` for `pg-migrate.ts`. Readonly strings feed `deploy.yml`'s drift step, `reconcile-counts.yml` (repository secrets), `promote-strand-audit.yml` and `tier-copy.yml`. The `tier-copy` environment holds no production write string. The roles and strings are created in AECI-2642. | `docs/environments.md` §Secrets |
| `SUPABASE_SERVICE_ROLE_KEY` | GoTrue Admin API key for the **split-identity seams** (register: `AUTH_AND_RLS.md` §3.1 — `auth.users` email reads, GDPR erasure of the `auth.users` row, vendor-claimant lookup + provisioning). **Single shared, un-suffixed key** — one Supabase auth project backs every env (ADR 0017), like `SUPABASE_ANON_KEY` / `RESEND_API_KEY` / `CF_ANALYTICS_API_TOKEN`. Pushed to the **API Worker** as `SUPABASE_SERVICE_ROLE_KEY` by `deploy.yml` (staging), `promote-to-demo.yml` (demo), and `promote-to-prod.yml` (production) — reconciling CI with ADR 0016 §6 (AECI-530). **Optional + fail-open on every env** (prod included — warn-and-skip, never in `REQUIRED_WORKER_SECRETS`): absent → reviewer emails read `null`, the erasure `auth.users` delete is silently skipped, and vendor-claim resolution reports `unavailable`. **API Worker only, and deliberately NOT on local dev (the per-PR preview tier it was also withheld from was retired, AECI-1268)** (§7.2). Not involved in sign-in. Unrelated to `integration-db-tests`, which mints its own key from a local `supabase start` stack. See `environments.md` §Secrets. | staging, demo, production (optional) |
| `SUPABASE_ANON_KEY` | Public Supabase key | All |
| `ALGOLIA_ADMIN_KEY` | **Single shared management** key (one value, every env) — search + index-mutation ACLs; one Algolia app spans all envs and the key reaches every index (`--env` is only an index-name prefix). Sync pipeline (3.5/3.6) + CI. Pushed to the API Worker as `ALGOLIA_ADMIN_KEY` by `deploy.yml` / `promote-to-prod.yml` / `promote-to-demo.yml`. The former `_STAGING`/`_PRODUCTION` secrets are retired. | All |
| `ALGOLIA_SEARCH_KEY` | **Single shared search-only** key (`['search']`, one value every env), client-exposed (InstantSearch, 3.9). **Must be scoped to cover every env's indexes + sort replicas** it serves (`staging_*`/`production_*`/`demo_*`; AECI-175 — `connectSortBy` queries a replica directly) — it's one shared value now, so an env-scoped key breaks the others. Pushed to the web Worker (with `ALGOLIA_APP_ID`) by `deploy.yml` (staging — recommended/warn-and-skip), `promote-to-prod.yml` (production — required/fail-closed), `promote-to-demo.yml` (demo). The former `_STAGING`/`_PRODUCTION`/`_PREVIEW`/`_DEMO` secrets are retired. | All |
| `ALGOLIA_SEARCH_KEY` (Lighthouse use) | The same shared `ALGOLIA_SEARCH_KEY` above. Consumed by [`lighthouse.yml`](../.github/workflows/lighthouse.yml) (AECI-188), which writes it into `apps/web/.dev.vars` so every Lighthouse run (nightly, promote gate, manual; §11c) measures `/search` with the real InstantSearch SDK against the `staging_*` indexes (the local config folds onto `staging`, AECI-1268; populated by staging's own sync); the workflow hard-fails without it, so the shared key **must** keep covering `staging_*`. | CI (lighthouse.yml) |
| `ALGOLIA_APP_ID` | Algolia application id. **Single value shared across all envs** (one app; only indexes/keys differ). Pushed to both Workers. | All |
| ~~`POSTHOG_KEY_STAGING` / `_PRODUCTION`~~ — **retired (AECI-640)** | **No longer read by any workflow.** The publishable `phc_` project token is now a committed per-env `vars.POSTHOG_PROJECT_KEY` in both `wrangler.jsonc` files, and all four CI push steps are deleted. The token ships in the served HTML on every page, so keeping it a secret bought nothing and cost the weeks-dark prod analytics of AECI-326. **Operator action: delete both GH secrets.** | — |
| `POSTHOG_CLI_API_KEY` | Personal `phx_` key. **CI-only — never a Worker secret** (a personal key reaches the whole org). Used by `posthog-sourcemaps.sh` (§9.1a) and the deploy marker's annotation leg (§9.1). Needs the union of `error tracking write` + `organization read` and insight/dashboard/alert write + project read (for the AECI-647 `apply.sh`). Optional + warn-and-skip everywhere. Not in `RECOMMENDED_SECRETS` — the scripts self-warn, which is the right gate for a step that must never block a deploy. | CI (all deploy paths) |
| `POSTHOG_CONFIG_VERIFY_KEY` | Personal `phx_` key with read scopes only (project, dashboard, insight, alert read). Used only by `posthog-config-verify.yml`, the daily `apply.sh --verify` check (AECI-1958). Kept apart from `POSTHOG_CLI_API_KEY` so the check cannot write. Absent, the job exits 2 and shows red. Not provisioned yet. | CI (scheduled check) |
| ~~`DATADOG_API_KEY`~~ | **Retired at AECI-651** — no longer read by any workflow. Delete from GH secrets (manual, WC-10 precedent). | — |
| ~~`DATADOG_APP_KEY`~~ | **Retired at AECI-651.** Same. | — |
| `RESEND_API_KEY` | Resend key for transactional email (AECI-240, §11.1). **Single shared, un-suffixed key** — one Resend account/key spans every env (like `SUPABASE_ANON_KEY`); pushed to the API Worker as `RESEND_API_KEY` by `deploy.yml` (staging), `promote-to-demo.yml` (demo), and `promote-to-prod.yml` (production). **Optional + fail-open on every env** (warn-and-skip): a missing key makes every send a silent `'skipped'` and the triggering action still succeeds. Pairs with the `EMAIL_FROM` var (sender). See `docs/email.md`. Also read directly by the nightly Lighthouse alert job in `lighthouse.yml` (§11c), which emails support@ when it files a new regression issue. | staging, demo, production |
| `LINEAR_API_KEY` | Linear personal API key for the form→Linear pipeline (AECI-211, §6.4); pushed to the API Worker as `LINEAR_API_KEY` by `promote-to-prod.yml` **only** (AECI-851). **Single shared, un-suffixed key.** **REQUIRED + fail-closed on production** — the one runtime-fail-open key that still blocks a promote, because the absent-key path emits **no metric and no log**: `createLinearIssueForRequest()` returns before its first emission, so a vendor claim routes to nobody and the only signal is the 60-minute reconciliation-sweep email. Preflighted in `REQUIRED_SECRETS`, then re-asserted on the live Worker in `REQUIRED_WORKER_SECRETS`. **Production only, deliberately** — the board constants in `apps/api/src/lib/linear.ts` are hardcoded to the one live "Vendor Requests" project, so a staging/demo/preview Worker files fixture claims as real issues (`AECI-638` "Claim: Fixture Procore" is what that looks like). `apps/api/src/linear-secrets-ci.spec.ts` asserts both halves. The nightly Lighthouse alert job in `lighthouse.yml` (§11c) also reads the GH secret directly to file and comment on `lighthouse-regression` issues. So does the accessibility nightly's alert job in `a11y-nightly.yml` (§11a-quater), for `a11y-nightly-regression` issues. Neither pushes it to a Worker. ⚠️ **This row previously read `LINEAR_API_TOKEN` / "All", a name that exists nowhere in the code** — which is part of why prod ran with no key from the 2026-07 apex cutover to 2026-09-10. | production |
| `LINEAR_WEBHOOK_SIGNING_SECRET` | HMAC-SHA256 signing secret for the inbound Linear webhook (AECI-212, §6.5, `POST /api/webhooks/linear`); pushed to the API Worker by `promote-to-prod.yml` **only** (AECI-851). **Single shared, un-suffixed.** **Recommended + warn-and-skip**, the opposite call from the row above: this one **fails closed** (every delivery rejected 401 before any write) and emits `aeci.webhooks.linear.hmac_failure`, which has its own alert — so its absence is loud, not silent. A prod webhook may not be registered in Linear at all, in which case the secret is moot and must not block a promote. Previously named `LINEAR_WEBHOOK_SECRET` here, which matches nothing in the code. | production |
| `RESEND_WEBHOOK_SECRET_STAGING` / `_DEMO` / `_PRODUCTION` | Svix signing secret of that tier's Resend delivery-webhook endpoint (AECI-1222, `POST /api/webhooks/resend`), pushed to the API Worker as `RESEND_WEBHOOK_SECRET` by `deploy.yml` / `promote-to-demo.yml` / `promote-to-prod.yml`. **Suffixed per tier**, because each Resend endpoint has its own secret. **Required on production since AECI-1438** (`REQUIRED_SECRETS` and `REQUIRED_WORKER_SECRETS`, and the push step fails rather than skips), because the warn-and-skip hid a secret that was never created. `apps/api/src/resend-webhook-secrets-ci.spec.ts` gates it. **Recommended + warn-and-skip on staging and demo**, whose endpoints are not registered. Not on PR previews. | staging / demo / production (required) |
| `TURNSTILE_SECRET_KEY_STAGING` / `_DEMO` / `_PRODUCTION` | Secret of that tier's Invisible Turnstile widget (AECI-1457, ADR 0049), pushed to the API Worker as `TURNSTILE_SECRET_KEY` by `deploy.yml` / `promote-to-demo.yml` / `promote-to-prod.yml`. **Suffixed per tier**, because each tier has its own widget. **REQUIRED + fail-closed on every tier (ruling 2026-10-29)**: in each workflow's `REQUIRED_SECRETS`, and the push step fails rather than skips. Staging and production also re-assert it in `REQUIRED_WORKER_SECRETS`; demo has no postflight secret check. `apps/api/src/turnstile-secrets-ci.spec.ts` gates all three. Whether Turnstile runs is the web Worker's committed `TURNSTILE_SITE_KEY` (required on staging, demo and production, `apps/web/src/turnstile-site-key.spec.ts`). EU, EEA, UK and Swiss visitors skip it until the AECI-1458 ruling (AECI-1581). Not on PR previews. | staging / demo / production (required) |
| `STRIPE_SECRET_KEY_STAGING` / `_DEMO` / `_PRODUCTION` and `STRIPE_WEBHOOK_SECRET_STAGING` / `_DEMO` / `_PRODUCTION` | The tier's Stripe secret API key and the signing secret of its Stripe webhook endpoint (AECI-1499, epic AECI-1339). Pushed to the API Worker as `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` by `deploy.yml` / `promote-to-demo.yml` / `promote-to-prod.yml`. **Suffixed per tier**, because each tier has its own Stripe account (two sandboxes and the live account). **Recommended + warn-and-skip on every tier, production included**, and never in `REQUIRED_WORKER_SECRETS`: production checkout is gated by the committed var `STRIPE_CHECKOUT_ENABLED` (on since December 17, 2026), not by a missing secret. `apps/api/src/stripe-secrets-ci.spec.ts` gates the wiring. The staging pair is stored unsuffixed today and must be re-set under `_STAGING` (`environments.md` §Stripe secrets per tier). Not on PR previews. | staging / demo / production |
| `REVIEW_APP_OWNERSHIP_URL_PRODUCTION` / `REVIEW_APP_OWNERSHIP_TOKEN_PRODUCTION` | Base URL and bearer for the review app's ownership receiver (AECI-1418, `REVIEW_APP_PROMOTE_API.md` §4d). Pushed to the API Worker as `REVIEW_APP_OWNERSHIP_URL` / `_TOKEN` by `promote-to-prod.yml`. **REQUIRED + fail-closed on production** (AECI-1427, ruling D4): in `REQUIRED_SECRETS` and in `REQUIRED_WORKER_SECRETS`. The `_STAGING` and `_DEMO` pairs stay unset and warn-and-skip. | production |
| `INDEXNOW_RUNNER_TOKEN_PRODUCTION` | Bearer for the IndexNow runner's internal routes (AECI-1476, `POST /api/internal/indexnow/batch` and `…/result`). Read by **two** workflows from the same secret: `promote-to-prod.yml` pushes it to the API Worker as `INDEXNOW_RUNNER_TOKEN`, and [`indexnow-send.yml`](../.github/workflows/indexnow-send.yml) (§11a-bis) presents it. **Recommended, not required**: without it the routes 401, the send run goes red and the `aeci.indexnow.batch` heartbeat stops. `apps/api/src/indexnow-runner-secrets-ci.spec.ts` keeps the wiring in step. Generate with `openssl rand -hex 32`. | Production |
| `OUTBOUND_CLICKS_INGEST_TOKEN_PRODUCTION` | Bearer for the outbound click ingest route (AECI-940, `POST /api/internal/outbound-clicks/day`). Read by **two** workflows from the same secret: `promote-to-prod.yml` pushes it to the API Worker as `OUTBOUND_CLICKS_INGEST_TOKEN`, and [`outbound-clicks-export.yml`](../.github/workflows/outbound-clicks-export.yml) (§11a-bis-2) presents it. **Recommended, not required**: without it the route 401s, the export run goes red and the `aeci.outbound_clicks.ingest` heartbeat stops. It is in `RECOMMENDED_SECRETS`. Generate with `openssl rand -hex 32`. | Production |
| `POSTHOG_OUTBOUND_CLICKS_API_KEY` | Personal `phx_` key, scope "query read" only, production project only (AECI-940). **CI-only, never a Worker secret.** Read by `outbound-clicks-export.yml` alone. Not in `RECOMMENDED_SECRETS`: no deploy needs it, and the export fails loudly when it is empty. Optional repo variable `POSTHOG_PROJECT_ID_PROD` (default 354071) names the project. | CI (the export) |
| `LINEAR_DOCS_MIRROR_API_KEY` | Linear API key for [`mirror-docs-to-linear.yml`](../.github/workflows/mirror-docs-to-linear.yml) (AECI-1549), §11b. The workflow overwrites each Linear Document mapped in `docs/linear-docs.json` through the GraphQL `documentUpdate` mutation, sent as a bare `Authorization` header. **CI-only, never pushed to a Worker.** **Separate from `LINEAR_API_KEY` above** so the production Worker's key and this one rotate and revoke independently. **Owner: chrisw@thewbsproject.com.** **Do not use a personal API key.** A personal key acts as Chris with every team he can see, and it dies or changes owner when his account does. Use a non-human identity limited to the AECi team instead, as in the key setup below. Scope: the narrowest Linear offers that can still update a document. Read access alone is not enough. The secret was set on 2026-10-29. Record the identity and scope chosen here. **Required + fail-closed:** absent, the mirror exits 2 and the run goes red. It never blocks a merge, because the workflow runs only after one. | CI (`mirror-docs-to-linear.yml`) |
| `ANTHROPIC_API_KEY_STAGING` / `_PRODUCTION` | Anthropic key for review toxicity scoring (Claude Haiku, AECI-258); pushed to the API Worker as `ANTHROPIC_API_KEY`. **Optional + fail-open on every env** (prod included — warn-and-skip, NOT fail-closed): a missing key stores `toxicity_score=null` and the review still enters the moderation queue. Previews reuse the `_STAGING` value. Supersedes the sunsetting `PERSPECTIVE_API_KEY`. **GDPR:** confirm zero-data-retention (ZDR) is enabled on the Anthropic org before provisioning a real key — the Messages API has no per-request no-store control, so otherwise scored review bodies are retained ~30 days outside the §8 erasure boundary. | staging, production |
| `BRANDFETCH_CLIENT_ID` | Logo CDN | All |
| ~~`AIRTABLE_TOKEN`~~ | **RETIRED 2026-09-08 (AECI-796). Do not mint this PAT.** It was a read-only Airtable PAT for the curation base `appy81IdGJY6Fngf9`, consumed only by [`promote-strand-audit.yml`](../.github/workflows/promote-strand-audit.yml). It was **never provisioned**, and the workflow skipped green without it, so all 25 scheduled runs between 2026-08-13 and 2026-09-06 reported success having audited nothing. The secret was also not the fix: the review app moved off Airtable onto its own D1, so the base is decommissioned and there is nothing to authenticate against. The reading script was deleted; the successor transport is `AECI_MCP_TOKEN` below. | — (retired) |
| `AECI_MCP_TOKEN` | **Single shared** bearer for the review app's MCP endpoint (`https://review.aecintegrations.com/mcp`) — the same credential `.mcp.json` uses for the `aeci-review` server, and the successor to `AIRTABLE_TOKEN` above. Consumed by [`promote-strand-audit.yml`](../.github/workflows/promote-strand-audit.yml) (§11a) to read the curation catalog, and by the operator-run retraction consumer `scripts/ops/2026-09-retraction-consumer/consume.mjs` (AECI-882). **Never pushed to a Worker** — no runtime code in this repo talks to the review app; both consumers are ops scripts, which is why the retraction consumer lives under `scripts/ops/` rather than becoming a `pnpm ops:*` CLI in `apps/api`. **No longer read-only on our side, and the difference is deliberate:** the audit's client refuses every tool outside a read-only allow-list, while the consumer's client carries **two** allow-lists behind two separate methods — `callTool` serves reads (`list_retractions`) and `callWriteTool` serves exactly one write (`confirm_retractions`). A typo on the read path cannot reach the write, and neither path can reach `promote_product` or the `create_*`/`update_*` family. The write itself is gated again in the caller: it is reachable only from a function that requires proof the D1 rows were deleted and verified first. **The consumer's `--ruling` mode (AECI-916) never reaches the write at all**, so the token is read-only for the whole of such a run — it still needs the read, because the feed is queried to prove it is empty before a ruling cohort is allowed to touch anything. **Required + fail-closed:** absent → the job exits 2 and goes red, deliberately. An unchecked audit is not a pass — that distinction is the whole point of AECI-796. | CI (promote-strand-audit.yml) |

**Repository variables.** Stored in GitHub Settings → Secrets and Variables → Actions → Variables. These are not secret. Workflows read them as `vars.NAME`.

| Variable | Purpose | Read by |
|---|---|---|
| `STAGING_ENABLED` | Gates the `deploy-staging` job. `true` since 2026-05-28 (§3.2). Any other value stops staging deploys on merge. | `deploy.yml` |
| `PREVIEW_URL` | Retired (AECI-1268). It fed the parked preview-URL jobs, which are deleted. Delete the variable if it still exists. | none |
| `POSTHOG_PROJECT_ID_NONPROD` | PostHog non-prod project id for source maps and deploy markers. Optional: the workflows fall back to `525793`. | `deploy.yml`, `promote-to-demo.yml` |
| `POSTHOG_PROJECT_ID_PROD` | PostHog prod project id for source maps, deploy markers and the liveness sweep. Optional: the workflows fall back to `354071`. | `promote-to-prod.yml`, `posthog-liveness-sweep.yml` |
| ~~`LINEAR_NOTIFICATIONS_DOC_ID`~~ / ~~`LINEAR_PRICING_RULES_DOC_ID`~~ | **Retired at AECI-1549**, never set. Each held one mirrored doc's Linear Document id. `docs/linear-docs.json` holds every id now, so adding a doc needs no settings change. Delete either variable if it exists. | none |

**The doc mirror (AECI-1549).** `docs/linear-docs.json` maps each mirrored Markdown file to one Linear Document, by title and UUID. [`mirror-docs-to-linear.yml`](../.github/workflows/mirror-docs-to-linear.yml) mirrors every mapped doc on each push to `main` that changes Markdown or the mapping (§11b). Today it maps `docs/BOT_TRAFFIC_CLASSIFICATION.md`, `docs/NOTIFICATIONS.md` and `docs/PRICING_RULES.md`. It replaced one workflow and one repo variable per doc, which is how the pricing mirror's first run failed on a variable nobody had set.

**Adding a doc** is one command and a PR.

1. From a workspace, create the Linear Document. The command creates it in the AECi team with the doc's content, then writes its id into the mapping. It uses `LINEAR_DOCS_MIRROR_API_KEY` when set, else the `LINEAR_API_KEY` Conductor puts in the workspace environment.

```bash
pnpm docs:linear add docs/EXAMPLE.md --title "Example"
```

2. If the Linear Document already exists, register it instead. `--id` takes its UUID or the short id at the end of its URL. The command reads the document and records its UUID and title.

```bash
pnpm docs:linear add docs/EXAMPLE.md --id 88c8005a9a19
```

3. Commit `docs/linear-docs.json` with the doc. `scripts/mirror-docs-to-linear.test.mjs` runs on the PR and fails on a mapped path that does not exist, an id that is not a UUID, or a duplicate id. So a renamed or deleted doc must update the mapping in the same PR.
4. Merge. The push mirrors every mapped doc, the new one included.

**Removing a doc** is deleting its entry. The Linear Document stays as it was. Archive it in Linear by hand.

**Checking locally.** `pnpm docs:linear sync --dry-run` builds every payload and calls nothing. `add` also takes `--dry-run`.

**The key, set up once.** The secret was set on 2026-10-29. To rotate it, or if it is lost:

1. Create a non-human identity. Do not use a personal API key from Chris's account. Pick one of these two.
   - **Preferred: a dedicated Linear bot member.** Invite a member such as `aeci-bot@thewbsproject.com` as a Member, not an Admin. Add it to the AECi team only. Signed in as that member, create an API key with write access, restricted to the AECi team if Linear offers the restriction. Name it "GitHub doc mirror". The script sends this key as a bare `Authorization` header, so nothing else changes.
   - **Alternative: a Linear OAuth app with `actor=application`.** The app acts as itself, not as a person, and is installed for the AECi team only. Two catches. The script sends the secret as a bare `Authorization` header, but an OAuth token needs the `Bearer ` prefix, so `scripts/mirror-docs-to-linear.mjs` must change first. A client-credentials token also expires, so it needs a rotation plan before it goes in a secret.
2. Set the secret. The command prompts for the value. Paste the key from step 1.

```bash
gh secret set LINEAR_DOCS_MIRROR_API_KEY --repo the-wbs-project/aec-integrations
```

3. Run the mirror once by hand, then watch it. Like a push, it mirrors every mapped doc.

```bash
gh workflow run mirror-docs-to-linear.yml --repo the-wbs-project/aec-integrations --ref main
```

```bash
gh run watch --repo the-wbs-project/aec-integrations
```

4. Open each Linear Document. Check that the header names a commit, and that the tables render as tables. Then record the key's identity and scope in the `LINEAR_DOCS_MIRROR_API_KEY` row above.

**The `GITHUB_TOKEN` scope.** `deploy.yml`, `lighthouse.yml` and `a11y-nightly.yml` set a top-level `permissions: contents: read`. `axe-record.yml` sets `permissions: {}`. A job that needs more grants it in its own block:

| Workflow | Job | Extra scope | Why |
|---|---|---|---|
| `deploy.yml` | `changes` | `pull-requests: read` | `dorny/paths-filter` lists the PR's files through the pulls API |
| `lighthouse.yml` | `resolve` | `statuses: read` | Reads the existing `lighthouse` status |
| `lighthouse.yml` | `lighthouse` | `statuses: write` | Posts the `lighthouse` status |
| `a11y-nightly.yml` | `resolve` | `statuses: read` | Reads the existing `a11y-nightly` status |
| `a11y-nightly.yml` | `suite` | `statuses: write` | Posts the `a11y-nightly` status |
| `a11y-nightly.yml` | `confirm-alert` | `statuses: write` only | Rewrites a nightly failure to `(nightly)` after the alert lands. It has no `contents: read` and no Linear key |
| `axe-record.yml` | `record` | `contents: write`, `actions: read` | Reads a finished `deploy` or `a11y-nightly` run's jobs and artifacts, then pushes one line to the unprotected `axe-records` branch, never `main` (AECI-1682, §11a-quater) |
| `promote-to-demo.yml` | `lighthouse-lookup` | `statuses: read`, `actions: read` | Reads the status, then the run it links to |
| `promote-to-demo.yml` | `lighthouse-measure` | `statuses: write` | Ceiling for the called `lighthouse.yml` jobs, which post the status |

Artifacts and `actions/cache` use the runner's own runtime token, so no job needs `actions` scope for them.

### 7.2 Worker secrets

For runtime use, secrets are pushed to Worker secrets via Wrangler:

```bash
wrangler secret put DD_API_KEY --env production
```

GitHub Actions does this via the `cloudflare/wrangler-action` step, pulling from GitHub Actions secrets.

> **The ownership receiver pair (AECI-1418).** `REVIEW_APP_OWNERSHIP_URL` and `REVIEW_APP_OWNERSHIP_TOKEN` go to the API Worker on each tier, pushed by `deploy.yml`, `promote-to-demo.yml` and `promote-to-prod.yml` from `REVIEW_APP_OWNERSHIP_{URL,TOKEN}_{STAGING,DEMO,PRODUCTION}`. Both or neither is pushed. **On production both are required (AECI-1427, ruling D4).** They are in `REQUIRED_SECRETS` in the preflight and in `REQUIRED_WORKER_SECRETS` after deploy, the same as `LINEAR_API_KEY` (the AECI-851 lesson), and the push step fails rather than skips. On staging and demo they stay recommended and warn-and-skip. Absent there, every ownership delivery is acked `unconfigured` with a warning. Staging has no receiver because the review app has only a production one. Demo stays unconfigured by ruling D5 (2026-10-20). `apps/api/src/wrangler-ownership-sync.spec.ts` gates the queue, the push steps, the preflight mapping and the production required lists. Operator checklist: `environments.md` "Ownership receiver per tier".

> **The Supabase service-role key goes to the API Worker only.** It is a real runtime secret there — `apps/api/src/lib/supabase-admin.ts` (the single module allowed to read it) uses it for the GoTrue Admin API split-identity seams registered in `AUTH_AND_RLS.md` §3.1, per ADR 0016 §6. It must **never** reach the **web Worker**: that Worker's auth path uses `SUPABASE_URL` + the publishable anon key, it renders its config into client HTML, and `apps/web/src/supabase-bootstrap-inject.spec.ts` is the standing regression guard that the bootstrap never serializes a service-role value. The API Worker still verifies **user JWTs** with public JWKS material only — the service-role key is for Admin-API calls, never for token verification.
>
> It was also **deliberately never pushed to per-PR preview Workers**, a tier retired on 2026-10-10 (AECI-1268). The key is the *project-wide* auth key, and under ADR 0017 a single Supabase project backs every environment including production — with seams that **delete** (`DELETE /auth/v1/admin/users/:id`) and **create** (`POST /auth/v1/admin/users`) identities. GoTrue has no scoped admin credential, so the exposure cannot be narrowed per tier. Local dev keeps the degraded behaviour by design. See `environments.md` §Secrets.

### 7.3 Local development

Local secrets live in `.dev.vars` at the root of each Worker package. **Never committed.** A `.dev.vars.example` template is committed showing required keys with placeholder values.

`pnpm dev` or `wrangler dev` reads `.dev.vars` automatically.

The API Worker reaches the app DB through its `HYPERDRIVE` binding — there is **no** `DATABASE_URL` / `DIRECT_URL` (Prisma was removed, AECI-278). Locally that binding points at one database per workspace on a shared embedded Postgres server. `pnpm dev:agent` starts the server if it is down, creates the database, and exports `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`; `db:setup:local` migrates and seeds it (`docs/local-dev.md` §1a); `.dev.vars` only needs the **Auth** values (`SUPABASE_URL` + the anon key) and the other runtime secrets (`DD_*`, Algolia, etc.). See `docs/environments.md` → "Local dev: running the API Worker (Postgres)".

> **Leave `POSTHOG_PROJECT_KEY` empty locally.** It is an *optional* override in
> `apps/web/.dev.vars.example`, not a secret to go fetch: an absent project key is a total
> no-op on every PostHog pipe by design, so local runs neither send telemetry nor pollute a
> real project. Set it only when you are specifically verifying the transport, and point it
> at the non-prod project (`aec-integrations-dev`, 525793) when you do.

### 7.4 Rotation

Documented procedure, executed annually or on suspected compromise:

1. Generate new credential at the source (Supabase, Algolia, etc.)
2. Update GitHub Actions secret
3. Trigger a deploy to push the new secret to Worker secrets
4. Verify the new secret is active
5. Revoke the old credential at the source

For the API keys with dev/prod separation (Algolia, Datadog), rotate independently per environment.

**Supabase service-role key (shared — all environments at once).** Under ADR 0017 a *single* Supabase auth project backs every environment, so `SUPABASE_SERVICE_ROLE_KEY` is one physical credential behind one un-suffixed GH secret. There is no per-env rotation: **generating a new service-role key in the Supabase dashboard invalidates the old one for staging, demo, *and* production simultaneously**, and every Worker still holding the old value starts failing its Admin-API calls immediately. Sequence it deliberately:

1. Rotate the key in the Supabase dashboard (Project Settings → API) and `gh secret set SUPABASE_SERVICE_ROLE_KEY` with the new value.
2. Re-run **all three** deploy paths so every Worker picks it up: `deploy.yml` (staging — push to `main`, or re-run the last `deploy-staging`), then `promote-to-demo.yml`, then `promote-to-prod.yml`.
3. Between step 1 and the last re-run there is a **degraded window**, not an outage — every seam fails open (reviewer emails read `null`, the erasure `auth.users` delete is skipped, vendor-claim approval 503s). Accept the window or drain it quickly; nothing fails closed and no deploy is blocked.

Local dev is unaffected — it never carries the key (§7.2). Note the GDPR consequence of the window: account erasures processed during it leave orphaned `auth.users` rows that need the manual cleanup in `AUTH_AND_RLS.md` §8 step 4. Since AECI-531 each one logs at error and fires the `erasure-auth-delete-orphaned` alert, so the window is visible.

**Algolia (shared keys, AECI-1270).** The app-wide root admin key stays operator-held and is used _only_ to run the provision script — it is never a GitHub or Worker secret, so it does not rotate through this pipeline. GitHub holds one `ALGOLIA_SEARCH_KEY` and one `ALGOLIA_ADMIN_KEY` for every tier, so those secrets carry the **shared** keys, which rotate together:

1. `node scripts/algolia/provision.mjs --shared --rotate` — ensures `staging_docs` and `production_docs` exist, mints fresh `aeci:search:shared` and `aeci:management:shared` keys and deletes the old ones. Their scope is `sharedSearchKeyParams` / `sharedManagementKeyParams`: every tier's indexes, replicas and both docs indexes, each by name, never `*`.
2. `gh secret set ALGOLIA_SEARCH_KEY` and `gh secret set ALGOLIA_ADMIN_KEY` with the printed values, then `wrangler secret put ALGOLIA_SEARCH_KEY --env <env>` (web) and `ALGOLIA_ADMIN_KEY --env <env>` (API) for staging, demo and production. Each deploy also re-pushes the GitHub values onto its Workers.
3. Redeploy staging, then promote demo and production.

The per-env mode below still works and mints `aeci:<role>:<prefix>` keys scoped to one tier. Do not put a per-env key in the shared GitHub secrets: the other tiers would lose their indexes. Use it only for a tier-scoped key you hold outside GitHub. The original per-env steps:

1. `node scripts/algolia/provision.mjs --env <env> --rotate` — mints fresh search + management keys for that env and deletes the old ones (the index scope follows `searchKeyParams`/`managementKeyParams`, which include the docs index the tier reads, and on the management key only on writer tiers).
2. Re-set the affected secrets with the printed values. ⚠️ Rotating per-env and setting the result as the shared GitHub secret breaks every other tier. Use `--shared` for the GitHub secrets.

**One-time scope widening (AECI-175).** The sort replicas (§7.5) widened both keys' index scope to include the replica names. Before the first deploy that runs the AECI-175 apply step in an env, **re-provision that env's keys** (`pnpm algolia:provision --env <env>` — or `--rotate`) and re-push the secrets per the two steps above, or the CI `setSettings` on a replica will 403 and the browser key will 401 on a replica query. This is a one-off per env; routine rotation (above) already carries the wider scope. *(AECI-636 PR-B, 2026-09-22: retiring the two "Most integrations" replicas needs no re-provision. A key scoped to an index name that no longer exists is harmless.)*
3. Redeploy that env so the Workers pick up the new secrets.

`ALGOLIA_APP_ID` is not a credential and does not rotate. Rotating the root admin key itself is a dashboard operation (Algolia → API Keys) followed by re-exporting it locally before the next provision run.

### 7.5 Algolia topology (AECI-134)

**One application, per-env indexes.** A single AECi Algolia app (one `ALGOLIA_APP_ID`, shared) holds three index sets, one per deployed environment. Physical names are `<prefix>_<entity>`:

| Prefix | Indexes | Used by |
|---|---|---|
| `staging` | `staging_products`, `staging_vendors`, `staging_integrations` | staging, plus local `pnpm dev:bound` (`ENV=development`), the Lighthouse run, and any unknown `ENV` label (all fold here, read-only by default) |
| `demo` | `demo_products`, `demo_vendors`, `demo_integrations` | demo (`ENV=demo`) |
| `production` | `production_products`, `production_vendors`, `production_integrations` | production |
| docs (AECI-1270) | `staging_docs`, `production_docs` | `staging_docs`: staging and anything that folds onto staging. `production_docs`: production **and demo** |

The prefix is derived from the Worker `ENV` label (matching the Datadog tags + `/api/version` convention); `development`, and any label that is not staging, demo or production (for example a stale `ENV=preview` in a local `.dev.vars`), folds onto `staging`, so local runs **read** `staging_*`. There is no fourth set. The preview set (`preview_*`) was retired on 2026-10-10 (AECI-1268). `demo` and `production` keep separate sets so the showcase never reads or writes the live `production_*` entity indexes. **One exception: the docs index (AECI-1270).** Demo reads `production_docs` (`docsIndexNameFor`) because the docs are the same Markdown on every tier, and a `demo_docs` would only spend an index slot. Demo never writes it: `docsIndexWriterFor` throws for demo and development, and `push-docs.mjs` accepts only `staging|production`. The docs index helpers sit beside `INDEX_ENTITIES`, never inside it, so the database-to-Algolia sync, the drift check, the orphan sweep and `applyIndexSettingsTo` never touch it. Its records are pushed by `scripts/algolia/push-docs.mjs` in `deploy.yml` (deploy-staging, warn-and-skip on missing secrets) and `promote-to-prod.yml` (deploy-prod-workers, red without rollback, like the settings step), each after the settings step. `promote-to-demo.yml` has no push step. The names and the key shapes are defined once in `packages/shared/src/algolia.ts` and consumed by the Workers and the provision script alike.

**Algolia write guard (AECI-1268).** One shared admin key reaches every index, and a developer's `apps/api/.dev.vars` holds it. `apps/api/src/lib/algolia-write-guard.ts` therefore makes every Worker Algolia mutation a no-op, with one warning per isolate, whenever `ENV` is not `staging`, `demo` or `production`. That covers local, unset and stale labels. It covers the daily sync cron (`runAlgoliaSync`, job outcome `skipped`, reason `local_writes_disabled`), the orphan-sweep half of the drift cron, the promote post-commit `algolia-sync` hook, and `syncOwnerWriteSearch` (the tail of the owner writes). The drift measurement half is a read and still runs. Set `ALGOLIA_ALLOW_LOCAL_WRITES=true` in `apps/api/.dev.vars` to opt in. Operator scripts take an explicit named tier and are not guarded. `provision.mjs`, `apply-settings.mjs` and `purge-algolia-orphans` accept only `staging|demo|production`. `reconcile-algolia-drift --local` reads `staging_*` and refuses `--apply` unless `ALGOLIA_ALLOW_LOCAL_WRITES=true`.

**Three kinds of key per app.** GitHub carries the **shared** pair since AECI-1270 (below the list):

- **Root admin key** — app-wide, all ACLs. **Operator-held**; used _only_ to run `scripts/algolia/provision.mjs`. Never a GitHub or Worker secret.
- **Search-only key** (per env) — ACL `['search']`, scoped to that env's three indexes, the docs index it reads (AECI-1270), **and their sort replicas** (AECI-175: `<prefix>_products_name_asc`, etc. — `connectSortBy` queries replicas directly; since AECI-636 PR-B the live replicas are the two `name_asc` ones only). → web Worker `ALGOLIA_SEARCH_KEY`. Client-exposed (rendered into the SSR HTML as `window.__AECI_ALGOLIA__` for InstantSearch, 3.9).
- **Management key** (per env) — ACL `search + browse + addObject + deleteObject + editSettings + listIndexes`, scoped to that env's three indexes, its docs index on a writer tier only (staging, production; AECI-1270), **and their sort replicas** (so the apply step can configure each replica's `ranking`); excludes the destructive/global ACLs (`deleteIndex`, `usage`, `logs`, …). → API Worker `ALGOLIA_ADMIN_KEY`. Server-only; used by sync from 3.5.

The replica index names (`<prefix>_<entity>_<sort>`) are defined alongside the base names in `packages/shared/src/algolia.ts` (`replicaNamesFor`, two names per env since AECI-636 PR-B: `<prefix>_products_name_asc` and `<prefix>_vendors_name_asc`); the standard replicas auto-mirror their primary's records, so sync still pushes only to the base indexes (see `SEARCH_RANKING.md` §5a).

- **Shared keys** (AECI-1270) — `aeci:search:shared` and `aeci:management:shared`, minted by `provision.mjs --shared`. The same ACLs as the per-env pair, scoped to every tier's indexes and replicas plus `staging_docs` and `production_docs`, each listed by name, never `*`. These are the values in the GitHub secrets `ALGOLIA_SEARCH_KEY` / `ALGOLIA_ADMIN_KEY` and so on every tier's Workers. The shared management key can write `production_docs` from any tier. Only code stops demo: `docsIndexWriterFor`.

All keys are standalone (`addApiKey`, not derived/secured keys). The shared pair rotates as one (§7.4). The search and management keys are minted by the provision script; the operator pushes them to the Workers via `wrangler secret put`. **The management/admin key must never reach the browser** — it is deliberately absent from the web Worker's `WebEnv`, and a unit test (`apps/web/src/algolia-bootstrap-inject.spec.ts`) enforces that the bootstrap injection never serializes it.

Scope is provisioning + keys only. Index _settings_ (searchable attributes, facets, ranking) land in 3.2; sync in 3.5/3.6; the `/search` UI in 3.9.

---

## 8. Quality gates

Every PR must pass these gates before merge:

- ✓ Lint and type check
- ✓ Unit tests pass
- ✓ Build succeeds
- ✓ Bundle size under budget
- ✓ E2E tests pass against the local `dev:bound` server (no preview deploy since AECI-1268)
- ✓ No new accessibility violations (axe-core) — blocks the **staging deploy**, but is not a required merge check (see the branch-protection table below) and is skipped on docs-only PRs
- ✓ Lighthouse scores meet budget (Performance / Accessibility / Best-Practices / SEO ≥ 90 mobile) — **partially enforced** (AECI-188): Accessibility / Best-Practices / SEO / TBT / the `/search` TTFB are error-level on the nightly run and the promote-to-demo gate (§11c); Performance / LCP / CLS / the JS budgets remain advisory pending the perf follow-up (see the note below)
- ✓ At least one human reviewer approval

**No AI attribution** (2026-12-03). `AGENTS.md` "Git workflow" bans AI attribution lines, and a squash merge copies the PR body into the commit on `main`. `scripts/check-ai-attribution.mjs` fails on the Claude Code tool footer ("Generated with" followed by the tool name) in any case, across line breaks, and in the Markdown link form. It runs in three places:

| Where | Scans | Blocks |
|---|---|---|
| Root `pnpm lint`, both lanes of `Lint & typecheck` | every tracked text file | the merge (required check) |
| [`ai-attribution-check.yml`](../.github/workflows/ai-attribution-check.yml), on PR open, edit and push | the PR title and body | nothing until `PR text has no AI attribution` is made a required check |
| `Lint & typecheck` on push to `main` | every commit message since the last successful push run of `deploy.yml` | `deploy-staging` |

The push scan does not stop at the pushed commits. A bad commit whose run failed stays in the range of every later push, so a clean follow-up push cannot carry it to staging. With no earlier successful run, or a base off `main`'s line, the scan reads all of `main`'s history. That history was clean on 2026-12-03.

`main`'s history cannot be rewritten, so a bad commit there blocks every deploy. To accept it, set the repo variable `AI_ATTRIBUTION_SCAN_FROM` to its SHA. The scan then starts after that commit.

[`legal-impact-check.yml`](../.github/workflows/legal-impact-check.yml) (2026-10-29) runs on every PR open, edit and push and reads the description for the `**Legal impact:**` line that `.github/pull_request_template.md` supplies. It goes red when the line is missing, still holds the template placeholder, names a verdict other than `none` / `text` / `decision` (trailing punctuation such as `none.` is tolerated), or gives no reason. It judges only the line's shape; whether the verdict is right is the reviewer's job (`docs/CODE_REVIEW_CHECKLIST.md` "Legal documents", `docs/LEGAL_IMPACT_REVIEW.md`). **Not a required check**: a red run is the signal and does not block the merge. The PR body reaches the script only through `env:`.

[`help-impact-check.yml`](../.github/workflows/help-impact-check.yml) (AECI-2441) is the same check for the `**Help impact:**` line. The verdict is `none` or `text`; there is no `decision`. It goes red on a missing line, the placeholder, another word, or no reason. Whether the verdict is right is the reviewer's job (`docs/HELP_IMPACT_REVIEW.md`). **Not a required check.** The PR body reaches the script only through `env:`.

[`classification-doc-check.yml`](../.github/workflows/classification-doc-check.yml) (AECI-1577) runs on every PR open, edit and push. It goes red when the PR changes a file in `WATCHED_FILES` (`scripts/ci/check-classification-doc.mjs`) and leaves `docs/BOT_TRAFFIC_CLASSIFICATION.md` alone, unless the description has the line `**Classification doc:** no rule impact — <reason>`. It runs apart from `deploy.yml` so that adding the line re-runs it. It has no path filter, so it always reports. **Not a required check**, for the same reason as the legal check. The PR body reaches the script only through `env:`.

**A gate script must not skip itself (AECI-2274).** A Node script that a test also imports runs its `main()` only when Node started it. Every such script checks that with `isEntryPoint(import.meta.url)` from `scripts/lib/is-entry-point.mjs`, which compares the real paths of both sides. The old check compared `import.meta.url` with `process.argv[1]` directly. Node resolves symlinks in the first and not the second. Through a symlinked folder the script did nothing and exited 0, so a lint gate reported a false pass. `scripts/is-entry-point.test.mjs` runs the conflict-marker gate through a symlink and fails on any tracked file that brings the direct comparison back. Vendored skill code under `.agents/` is exempt.

Two checks run **advisory / non-blocking** rather than as merge gates: coverage is generated and reported but never fails a build (target: 70% line coverage — see §3.1 and `TESTING_STRATEGY.md` §3.3; **push-only since AECI-917**, so it is not part of the PR lane at all), and the `integration-db-tests` lane reports red/green without gating the staging deploy until it's promoted to a required check (`TESTING_STRATEGY.md` §6.5).

**axe + Lighthouse wiring (AECI-65 / Phase 2.19).** Both harnesses (scaffolded in AECI-33) run against **every Phase 2 page type** on a local `dev:bound` server, using committed seed fixtures (`apps/api/seed/phase2-fixtures.sql`, seeded into the local Postgres database by `dev:bound`'s `db:setup:local` → `db:seed:fixtures:local`):

- **axe** runs in the `e2e-shard` jobs of `deploy.yml`, behind the `e2e-and-integration` gate (AECI-2026) (`apps/web/e2e/phase2-a11y.spec.ts`) across all **14 page types** — the 13 originals plus the product-PAIR page added by AECI-303 — plus the open taxonomy-flyout state, for **15 axe assertions**. One pass per URL in the **sole light theme**: AECI-226 removed the dark theme, so there is no second pass and no `emulateMedia` (`AGENTS.md` §"Light only (Stage 1)"). **Zero AA violations**, with **no carve-outs** — header and footer are both fully in scope, the footer's former `.exclude('aec-site-footer')` went away with the dark theme it existed for, and AECI-166 removed the contrast-debt foreground allowlist by fixing the tokens. On **gating**: a red run fails the job and `deploy-staging` needs it, so it **blocks the staging deploy** — but it is **not a required merge check** (see the branch-protection table below, which lists only `Lint & typecheck` / `Unit tests` / `Build SSR Worker`), and the job is **skipped on docs-only PRs** by the `changes` paths filter. So "runs on every code PR", not every PR. The accessibility statement (`/accessibility`, AECI-1673, hidden until AECI-1687) says "we test each release with automated accessibility checks (axe)" on the strength of this job and its staging block. Removing or weakening either is a legal-impact change (`docs/LEGAL_IMPACT_REVIEW.md` §3). Every run attempt that starts the shards, on a PR or after merge, also gets one durable line on the `axe-records` branch with every URL scanned and every violation axe returned (AECI-1682, §11a-quater), so the per-run record outlives the 7-day artifacts.
- **Lighthouse** (mobile, simulated throttle, median of 3 runs) runs in its own [`lighthouse.yml`](../.github/workflows/lighthouse.yml) workflow. It runs nightly at 09:00 UTC and as the promote-to-demo gate. It never runs on PRs or merges. §11c has the triggers, the `lighthouse` commit status, and the alert. Budgets (§12 of `STAGE_1_PHASE_2_SPEC.md`: scores ≥ 90, LCP ≤ 2.5s, CLS ≤ 0.1, detail-page JS ≤ 200 KB) are **partially enforced**. Accessibility, Best-Practices, SEO and the `/search` TTFB assert at `'error'`. Performance, LCP, CLS, TBT and the JS budgets stay `'warn'` (`.lighthouserc.cjs`). Budgets must not be lowered to pass, per the AECI-65 note. A red nightly means `main` regressed. Fix forward or revert.

**Search wiring (AECI-145 / Phase 3.12).** The same jobs extend to the search/listing surfaces without any workflow change (both already run every `e2e/*.spec.ts` and `lhci autorun`): `/search` is in the Lighthouse collection as a `noindex`, SEO-exempt page (AECI-146), and AECI-145 adds its **MISS-only TTFB budget** (`server-response-time`, since it's `private, no-store`, now error-level); the AECI-143 facet sidebar gets interaction E2E (`apps/web/e2e/facets.spec.ts`) plus a cache-key unit test (originally `cacheKeyUrl()`, removed in WC-3 / AECI-317 with the manual `caches.default` pipeline; **restored in WC-4 / AECI-318 as `cacheKeyFor()` in `cache-key-url.spec.ts`**, now behind the gateway entrypoint) that proves distinct facets → distinct cache entries. The **Lighthouse run measures `/search` with the real InstantSearch SDK** — `lighthouse.yml` provisions the shared `ALGOLIA_SEARCH_KEY` into `apps/web/.dev.vars` (AECI-188; the key must cover the `staging_*` indexes, which local runs read since AECI-1268) so the `/search` JS-transfer budget and a11y numbers reflect the production page, not the degraded shell. The Playwright live-results flow still self-skips in `deploy.yml` (no Algolia there); see `TESTING_STRATEGY.md` §7.2/§8/§10.5.

The "human reviewer" line is **not enforced**. Branch protection on `main` sets no
`required_pull_request_reviews` (see the table below).

> **Branch protection on `main` today (verified 2026-10-07 with
> `gh api repos/the-wbs-project/aec-integrations/branches/main/protection`).**
>
> | Setting | Value |
> |---|---|
> | Required contexts | `Lint & typecheck`, `Unit tests`, `Build SSR Worker` |
> | `strict` (PR must be up to date with `main`) | **`false`** |
> | `required_linear_history` | `true` |
> | `required_conversation_resolution` | `true` |
> | `required_pull_request_reviews` | not set |
> | `enforce_admins` | `false` |
> | Force-push / deletion | blocked |
> | Merge queue, auto-merge | neither is on |
> | Repo `delete_branch_on_merge` | `true` |
>
> `main` is the only protected branch. `batch/**` branches (§10a) are unprotected on purpose. The
> lite lane runs on PRs into them, but nothing blocks a merge there.
>
> **`strict` is `false`, not `true`.** Earlier versions of this section and §10 said `strict: true`.
> That was wrong by 2026-10. A PR can merge while behind `main`. The post-merge `push` run (§3.2) is
> what catches a semantic conflict between two PRs that each passed on their own.
>
> **What an orchestrator merges on.** An orchestrating agent merges a PR into `main` when the three
> required checks are green. It does not wait for E2E. `e2e-and-integration`, axe and Lighthouse
> are not merge gates. E2E still blocks the staging deploy after merge, so a red E2E on `main` is
> fixed forward or reverted. For many sub-agent PRs at once, use a batch branch (§10a) instead of
> rebasing each PR onto `main` in turn.

> **Branch protection, per branch (verified 2026-08-14). Historical.**
>
> | Branch | Protected | Required contexts |
> |---|---|---|
> | `main` | Yes | `Lint & typecheck`, `Unit tests`, `Build SSR Worker` |
> | `stage-2` | **Yes — added 2026-08-14**, an exact mirror of `main` | same three |
> | `admin-panel` | **No** (404 "Branch not protected") | — |
>
> Both protected branches were recorded as setting `strict: true` (corrected above: `main` is
> `strict: false` as of 2026-10-07), `required_linear_history`, `required_conversation_resolution`, and no
> force-push/deletion. Neither sets `required_pull_request_reviews`, so the "human reviewer"
> line above is aspirational, not enforced. Both leave **`enforce_admins: false`** — an admin can
> still merge past red or missing checks.
>
> Re-verified **2026-09-01** while porting the fix below to `main` (AECI-728): `main` and
> `stage-2` still require the same three contexts, `main` was recorded as `strict: true` (wrong by
> 2026-10-07, see above), and
> `admin-panel` has since been **retired** — the branch is deleted, so its row is historical.
>
> **Resolved — the required checks now always report, even on docs-only PRs.** Previously a
> docs-only PR skipped `deploy.yml` entirely via the workflow-level `pull_request` `paths-ignore`,
> so the three required contexts (`Lint & typecheck` / `Unit tests` / `Build SSR Worker`) never
> arrived and GitHub blocked the merge pending checks that would never run — a skipped *workflow*
> reports nothing, and "nothing" is not "green." It bit both `main` (PR #518, docs-only,
> 2026-08-13, merged only on the `enforce_admins: false` admin bypass) and `stage-2` (PR #586).
> The fix removed the `paths-ignore` from the `pull_request` trigger so the three required jobs
> **always run and report**, and moved the docs-skip onto the individual expensive, **non-required**
> job (`e2e-and-integration`), gated by a new `changes` job (`dorny/paths-filter`) that flags any
> non-markdown/non-`docs/` change. (It never actually skipped anything until AECI-748: under the
> action's default `some` quantifier `'**'` matched every file. §3.1 has the fix.) Required
> checks are isolated from `changes` (they do not `needs:` it), so even a failure of that job
> cannot re-block a merge. The `push` docs-only filter is
> retained — post-merge runs are not merge-gating. (Since AECI-1270 it is an ordered `paths` list that
> re-includes `apps/web/src/content/**`; see §3.1.) (The base-branch-agnostic note under §3.1 and the
> §"cost control" caveat below are updated to match.)
>
> **Follow-up — that `changes` job broke the whole `push` lane for a day (2026-08-31).** It was
> added with no `actions/checkout`, which is fine on `pull_request` (paths-filter uses the GitHub
> API) and fatal on `push` (it shells out to git): `fatal: not a git repository` → exit 128. Every
> post-merge run failed, and because `e2e-and-integration` gated on `needs.changes.outputs.code ==
> 'true'`, a *failed* filter skipped E2E — and `deploy-staging` `needs:` E2E, so **the staging
> deploy would have been skipped on every push to `main`** once the branch merged up. Two fixes:
> the job now checks out (and pins `base` to the pushed branch, see §3.1), and the downstream guard
> fails **open**. The general lesson is in §10: an advisory job must never be able to *withhold* a
> deploy by erroring.

---

## 9. Monitoring deployments

### 9.1 Deployment markers

**Two vendors post markers today** (ADR 0024 dual-run). PostHog is where this is going;
Datadog is what production dashboards still carry. The Datadog half is deleted by
**AECI-651**, not before.

#### PostHog markers (AECI-640) — all three deploy paths

`scripts/ci/posthog-deploy-marker.sh` runs on **staging, demo and production**,
plus the production rollback path. It posts **two legs**, because they answer different
questions and neither substitutes for the other:

| Leg | What it is | Needs | State today |
|---|---|---|---|
| Project **annotation** | the vertical line PostHog draws across every insight and dashboard | personal `phx_` key (`POSTHOG_CLI_API_KEY`) + numeric project id | live — the key was provisioned 2026-09-04; it warn-skipped before that |
| `deployment` **event** | the queryable record a HogQL query joins against — "which deploy introduced this error", "how many deploys this week" | only the publishable `phc_` project token, which is a committed var | **works today**, including on forks |

Properties on the event: `env`, `service` (`aeci-web` / `aeci-api` / `both`), `version`
(the commit SHA), `deploy_kind` (`deploy` / `promote` / `auto_rollback`; `preview` was the retired PR-preview kind, AECI-1268),
`app`, `workflow`, `run_url`. It is not a user event — `$process_person_profile: false`,
`distinct_id: aeci-ci`.

**Both legs are best-effort and the script always exits 0**, with `continue-on-error: true`
as a second layer: a PostHog outage, a rotated key or a missing repo variable must never
block a deploy. Every skip prints a GitHub `::warning::` rather than passing silently —
that is the AECI-326 failure mode in reverse, where a silent skip hid a real gap for weeks.

Host split to keep straight: annotations go to the **management** host
`https://us.posthog.com`; the event goes to the **ingest** host `https://us.i.posthog.com`.
Swapping them yields a confusing 404, which is why the script carries two host variables.

#### Datadog markers (AECI-78) — promote paths only, until AECI-651

Markers appear on Datadog dashboards as vertical lines, making it easy to correlate any new errors or performance regressions with a specific deploy.

> **Only the promote workflows post one.** Verified 2026-08-14: `promote-to-prod.yml` and
> `promote-to-demo.yml` each have a `Datadog deployment marker` step; **`deploy.yml`'s
> `deploy-staging` does not** — it pushes `DATADOG_API_KEY` to the Worker but never posts an
> event. So staging deploys are unmarked *on the Datadog side*. This asymmetry is no longer
> worth closing: the PostHog marker above already covers staging, and this step is scheduled
> for deletion at AECI-651.

```yaml
- name: Mark deployment in Datadog
  run: |
    curl -X POST "https://api.datadoghq.com/api/v1/events" \
      -H "DD-API-KEY: ${{ secrets.DATADOG_API_KEY }}" \
      -H "Content-Type: application/json" \
      -d '{
        "title": "Production deployment",
        "text": "Deployed commit ${{ github.sha }}",
        "tags": ["env:production", "service:aeci-ssr", "commit:${{ github.sha }}"]
      }'
```

### 9.1a Source-map upload (AECI-646)

`scripts/ci/posthog-sourcemaps.sh` runs on all three deploy paths — staging (`deploy.yml`), demo (`promote-to-demo.yml`) and production
(`promote-to-prod.yml`) — **after the build and before the deploy**.

> **The production step was missing until 2026-09-04.** `promote-to-prod.yml` builds
> `apps/web` inline and deploys `dist/browser` verbatim as Worker assets, so with no step
> in that lane the hidden `.map` files were neither uploaded *nor deleted* — production was
> the one tier that could serve the whole app source at a guessable URL, and its stack
> traces stayed minified. The step now sits immediately before `Deploy SSR (production)`
> and uploads to the **prod** project `354071` (every other tier uses `525793`). Angular's `production` configuration emits **hidden** source maps
(`{ scripts: true, styles: false, hidden: true, vendor: false }`): the `.map` files exist
but no `//# sourceMappingURL=` comment is written into the served JS, so a devtools session
cannot pull our source while PostHog can still symbolicate a minified frame.

Three things about this script are load-bearing:

1. **Order.** `posthog-cli sourcemap inject` rewrites the built JS to add the `//# chunkId=…`
   comment PostHog matches on. Deploying the pre-inject bundle would upload maps that can
   never be matched to anything.
2. **Every exit path deletes the maps** — the warn-skip when `POSTHOG_CLI_API_KEY` is absent,
   an inject failure, an upload failure, and the success path (belt and braces over
   `--delete-after`). `dist/browser` is uploaded verbatim as Worker assets, so a `.map`
   surviving to a deploy would publish the whole app source at a guessable URL.
   On the **production** lane only, a following `Assert no source maps ship to production`
   step re-checks `dist/browser` and **fails the promote** if any `.map` survives. The
   sourcemap step itself is `continue-on-error: true` everywhere (it must never block a
   deploy), which means a runner-level failure of that step would otherwise deploy the maps;
   shipping the app's source is worse than a delayed production promote, so prod asserts.
3. **`--release-name` is passed explicitly.** Left to itself the CLI tries to derive one
   from git and warns "Could not create release", producing uploads not tied to a release —
   which is exactly what makes "which deploy introduced this error" unanswerable.

`POSTHOG_CLI_API_KEY` is a **personal** key (`error tracking write` + `organization read`)
and is **CI-only — it must never become a Worker secret**. Absent, every step warn-skips
and the deploy proceeds.

> There is **no `staging` build configuration.** This repo promotes ONE build by SHA across
> staging → demo → prod (`docs/environments.md`), so `production` *is* the configuration every
> deployed tier is built with. One consequence, deliberate and bounded: the `web-dist` CI
> artifact now carries `.map` files, because `deploy-staging` builds in a separate job and
> downloads that artifact — the artifact is repo-private with 7-day retention, unlike Worker
> assets.

### 9.1b Liveness sweep — **arriving in AECI-647**

PostHog has **no `notify_no_data` equivalent at any tier**, so the eight Datadog no-data
monitors (Algolia sync / home stats / data quality / reconcile sweep / WAF poll / retention
prune not running, plus the liveness halves of the index-drift and moderation-backlog
monitors) do not port as alerts. They are replaced by **one external scheduled GitHub
Actions workflow** that queries the prod PostHog project for per-cron heartbeats and fails
red + emails on a missing series.

Two properties, both worth stating:

- Running **outside the Worker** is precisely what let Datadog's `notify_no_data` detect a
  dead Worker, and the sweep keeps that property — a self-reporting health check cannot
  report that it never started.
- It **depends on GitHub Actions availability**, which `notify_no_data` did not. That is a
  new single point of failure and an accepted one; it is called out in ADR 0024's
  re-open triggers.

AECI-647 has landed, and AECI-651 removed the eight Datadog no-data monitors it replaced.
The sweep is now the only absence detection.

### 9.2 Smoke tests

After every staging and production deploy, the workflow polls the deployed site until **both** Workers report the SHA being shipped, via `scripts/verify-version.sh`:

- `GET /api/version` — proxied raw to the API Worker; reports the **API** Worker's `COMMIT_SHA`.
- `GET /_version` — served by the SSR Worker itself; reports the **SSR** Worker's `COMMIT_SHA`.

Checking both (AECI-92) proves the whole site — not just the API behind the proxy — is at the deployed commit. The workflow owns the timing budget: it retries up to 10 times at 6s intervals (~60s) and marks the deploy failed if either Worker has not reported the expected SHA by then.

If the smoke check fails, the deployment is marked failed and:

- **Staging:** the red CI run is the signal. No Slack notification and no auto-rollback — a developer investigates and re-runs.
- **Production:** the `deploy-prod-workers` job auto-rolls-back **both** Workers to the previous deployment (`wrangler rollback --env production` for `apps/web` then `apps/api`, the reverse of deploy order, so API stays ahead of SSR on the way down), emits an alert-grade **Datadog event** (`alert_type: error`, `event:auto_rollback`) **and a PostHog marker with `deploy_kind: auto_rollback`** (AECI-640, so a HogQL query can separate releases from rollbacks), and writes an operator runbook to the run summary. The runbook carries the manual `wrangler rollback` commands, the migration step's outcome, the time just before it, and the PlanetScale point-in-time restore and Hyperdrive repoint steps from `docs/runbooks/postgres-restore-repoint.md` (AECI-2633). The restore window is about 2 days, not D1's 30. The **database is not auto-restored** — migrations are forward-only (§6.2), so restoring is an operator decision made with the surfaced commands in hand. (Auth lives in the single shared Supabase project, ADR 0017, and is not touched by the promote.)

**The crawler check (AECI-840).** Both promote workflows then run `scripts/check-ssr-listings.sh` against the host just deployed. It asks the AECI-746 question: do five listing pages ship product links in the raw HTML a crawler reads? Local `wrangler dev` cannot reproduce that bug, so this is the only automated check that can. The edge cache key includes the Worker version, so the check reads freshly rendered HTML.

- **Blocking.** Exit 1 is a finding and fails the promote at once. Exit 2 means a page never answered, so the step retries 3 times, 10 s apart, before it fails. There is no `continue-on-error`.
- **Not a rollback trigger.** The rollback step keys on the smoke step, so a red crawler check leaves the new Workers live. The likeliest red is a Cloudflare zone setting that 403s the runner (`waf-rate-limits.md` §3b), and a Worker rollback cannot fix that. The failure runbook in the run summary says which message means what.
- **The probe comes from the workflow's revision, not the promoted SHA.** A sparse checkout loads `scripts/check-ssr-listings.sh` from the dispatched ref (`main`), the same way `resolve-promote-sha.sh` is loaded. A release cut before AECI-840 carries the old probe, which sends no Access token and would fail every demo page.
- **Demo needs the Access service token.** Without it the pages redirect to the Access login host, and the script reports `redirected off-host`.
- **Trial 2026-11-18:** 45 of 45 pages answered 200 from a GitHub runner on staging, demo and production.

> Slack alerting was intentionally dropped from Phase 1; **Datadog events are the prod alert channel today**, and remain so for the whole ADR 0024 dual-run — PostHog alerts (hourly cadence) take over at AECI-647, and the Datadog side is deleted at AECI-651. A Playwright smoke suite (home / product / vendor / search / auth-login page renders) is **deferred to a later phase** — until then the dual-Worker version verification above is the smoke gate.

### Operating notes (moved from CLAUDE.md, 2026-09-23)

Version reporting (AECI-74):

- `apps/api` exposes `GET /api/version`, returning `{ sha, deployedAt, environment }`.
- The SSR Worker proxies that path over the existing `/api/*` service binding. So `GET /api/version` on `apps/web` reports the API Worker's values.
- The SSR Worker also serves its own `GET /_version` from `apps/web/src/server/routes/version.ts` (AECI-92). It has the same response shape but is not proxied, so it reports the SSR Worker's `COMMIT_SHA`.
- Both endpoints exist because `/api/version` alone cannot catch a stale SSR deploy. The SSR Worker forwards `/api/*` untouched to the API Worker.
- `/_version` has a browser reader as well (AECI-1493). Each SSR page carries its build as `<meta name="aeci-build">`, and `AppUpdateService` compares the two to notice a tab left open across a deploy. It checks when the tab becomes visible (at most once a minute), every 15 minutes while visible, and after a chunk-load failure. Keep `/_version` `private, no-store` and out of every rate limit.
- The deploy gates that assert both endpoints equal the target commit via `scripts/verify-version.sh` are `deploy.yml`, `promote-to-prod.yml` and `refresh-staging.yml`. The weekly `launch-checks.yml` (§11a-quinquies) reuses it on production to assert that the two endpoints agree with each other.
- `COMMIT_SHA` and `DEPLOYED_AT` are injected with `wrangler --var`. They override the `"unknown"` and epoch placeholders declared in each Worker's `wrangler.jsonc`: `apps/api/wrangler.jsonc`, and per env in `apps/web/wrangler.jsonc`.
- Both Workers' `dev` and `dev:preview` scripts derive the two values from `git rev-parse HEAD` and `date -u +%Y-%m-%dT%H:%M:%S.000Z`.
- Any new `wrangler dev` or `wrangler deploy` invocation that targets either Worker must pass both flags. Otherwise that Worker's version endpoint reports `sha: "unknown"`.
- CI wiring, which resolves `$GITHUB_SHA` and the workflow timestamp, landed in AECI-71. The dual SSR plus API SHA gate landed in AECI-92.

```bash
wrangler deploy --env staging \
  --var COMMIT_SHA:"$GITHUB_SHA" \
  --var DEPLOYED_AT:"$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
```

---

## 10. Branch strategy

> **Post-launch model (2026-07-05, ADR 0019).** Production is **live**, and Stage 2 must be
> built without blocking prod hotfixes. `main` is now the **production/stable line**; Stage 2
> development happens on a **long-lived `stage-2` integration branch**. This is a deliberate,
> time-boxed exception to the original single-trunk rule below — see ADR 0019 for the full
> rationale (the short version: the promote chain is a single linear trunk gated by SHA, and
> `promote-to-prod` applied **forward-only** D1 migrations, so any Stage 2 commit or migration
> on `main` would ship to prod on the next promote — feature flags hide UI, not migrations).

- **`main` = the line.** Since `stage-2` merged and was retired (2026-09-03) every feature branch
  branches off `main` and squash-merges back. `main` HEAD must stay **always-promotable** —
  staging auto-tracks `main` (§2.2 / `deploy.yml`), so `main` HEAD is always a valid prod
  candidate. That constraint is *stricter* now, not looser: work that used to be parked on
  `stage-2` now lands on the promotable line, so anything not prod-safe ships dark (behind a lock
  or an entitlement), the way the Stage 2 vendor surface does.
- **`stage-2` = RETIRED (2026-09-03).** It merged into `main` as a **true merge commit** — which
  required temporarily clearing `required_linear_history` on `main`, restored immediately after —
  so `main` contains its full history and the two branches finally share an ancestor. The merge
  carried stage-2's tree byte-for-byte (constructed as `git merge --no-commit --no-ff` →
  `git read-tree -u --reset stage-2` → commit, because the 2026-07-12 merge base made git replay
  147 phantom conflicts). **Do not recreate the branch.** Kept here because merged PRs from
  2026-07-05 to 2026-09-03 have a non-`main` base and that will otherwise look wrong.
- **`admin-panel` = RETIRED (merged 2026-08-14).** It was a second, narrower epic integration
  branch (2026-08-12, AECI-572 / `ADMIN_PANEL_SPEC.md` §13 D1) for the Phase 8.3 admin panel,
  whose sub-issues carried schema migrations. It reached `main` as **one squash merge** on
  2026-08-14 (PR #523) and was then deleted from origin. Staging and demo took its migrations that
  day and production on 2026-08-18 (`ADMIN_PANEL_SPEC.md` §12a has the close-out). **`main` is the
  only line.** Kept here because merged PRs #501–#520 have an `admin-panel` base.
- **Hotfix flow (unchanged)** — this *is* the "apply a fix to live prod" path:
  branch from `main` → PR to `main` → squash-merge → staging auto-deploys → `promote-to-demo`
  → `promote-to-prod` (`commit_sha` blank ships the tier above). The buttons also take an **arbitrary** `commit_sha`
  (gated only on the SHA being live one tier up), so no workflow change is needed.
- **The reconcile must be a MERGE, never a squash — the one rule that has actually bitten.**
  AECI-619 reconciled `main` into `stage-2` and landed via squash (PR #552). The content arrived;
  the **ancestry** did not. `git merge-base` stayed at `dadc6c45`, so the next reconcile (AECI-750)
  measured against a base six weeks stale and reported **417 both-sides files / 51 commits /
  187 conflicts** where the truth was **100 / 24 / 62**. Sizing a two-day job off that number is how
  it gets planned as a two-week one.
  - *Symptom:* conflicts dominated by `add/add` on files both branches "added", or hunks where the
    two sides say the same thing.
  - *Diagnosis:* find the `main` SHA the last reconcile actually absorbed, then re-measure with
    `git merge-tree --write-tree --merge-base <sha> origin/stage-2 origin/main`. **Never size a
    reconcile off `git rev-list --count`.**
  - *Repair:* `git merge -s ours <sha>` records the ancestry the squash discarded and changes no
    file; then merge normally.
- **⚠️ After a `main → stage-2` reconcile, `main` is an ANCESTOR of `stage-2`.** A PR from the
  reconcile branch into `main` therefore **fast-forwards production to the whole of Stage 2**, and
  GitHub offers `main` as the default base. AECI-750 opened exactly that PR (#608, 56 commits) and
  closed it unmerged. Always `gh pr create --base stage-2`, and check the base on the PR page
  before merging anything whose head is a reconcile branch.
- **Verify by tree diff, never by "it merged cleanly."** Thirteen defects across the two reconciles
  produced no conflict marker. The gate is `git diff origin/main HEAD` reviewed by path class:
  every line `main` has that the result lacks must be a *named* re-expression. Follow it with a
  whole-tree marker sweep — `git grep -nE '^(<{7}|={7}|>{7})'` — because shell, JSON and Markdown
  are read by neither ESLint nor Prettier, and AECI-750 found a live conflict marker in
  `scripts/require-secrets.sh`, which every deploy sources.
- **Migration-journal reconciliation.** Stage 2 migrations accumulate on `stage-2` while hotfix
  migrations may land on `main`. The rule is **`main` keeps its numbers, the integration branch
  renumbers** — `main`'s are already applied in production, and a production ledger cannot be
  rewritten. **Do not "re-run `db:generate` and let it reconcile":** drizzle-kit answered a CHECK
  change on SQLite (the D1 era) with a full table recreate whose `DROP` fires `ON DELETE CASCADE` (measured:
  1,697 claims + 1,697 attestations). Snapshots are **recomposed, keeping every hand-authored SQL
  body byte-identical** — `docs/migrations.md` §0 has the procedure and AECI-750's worked example at
  seven migrations. Two checks close it: `db:generate` must report *"No schema changes"* with a
  clean `git status --porcelain`, and the two migration sets' object sets must be **disjoint** (if
  they are, the interleaved apply order on already-migrated tiers is inert).
- **CI on the integration branches.** Every PR gets the full gate no matter which branch it
  targets — `deploy.yml`, `integration-db-tests.yml`, and `drift-check.yml` are
  all base-branch-agnostic (§3.1). The one exception is a PR into `batch/**`, which takes the lite
  lane and skips the preview and integration-DB workflows (§10a). `main` additionally gets a
  post-merge `push` run (§3.2) and is the only branch that deploys. `main` is branch-protected on
  three required contexts and required linear history, with `strict: false` (§8). So merge commits
  are rejected there and PRs land by squash, but a PR need not be up to date with `main`. (`deploy.yml`'s `push.branches` is `[main]`. AECI-1073 dropped the retired `stage-2` and
  `admin-panel` entries.) **Opening a new long-lived
  integration branch is a two-line change:** add it to `deploy.yml`'s `push.branches`, and remove
  it when the branch merges up. Nothing needs touching for a short-lived feature or epic branch.
  *(Historical note: until 2026-08-14 `deploy.yml` and `integration-db-tests.yml` pinned
  `pull_request: branches: [main]`. Because that filter matches the **base** branch, it exempted
  every PR into `stage-2` / `admin-panel` / an epic branch from lint, typecheck, unit tests,
  build and E2E — the gap that let PR #521, the ~13k-line AECI-513 epic, merge into `stage-2` on
  preview-deploy signal alone. That workflow is gone now, AECI-1268.)*
- **A workflow fix only helps the branches that actually contain it.** For `pull_request` events
  GitHub evaluates the workflow from the PR's **merge ref** (head merged into base), but
  `push`-triggered runs use the *pushed branch's own* copy. That is why the 2026-08-14 trigger fix
  protected `stage-2` as soon as it landed there, and why a long-lived branch not descended from
  current `main` keeps running its old workflows. It no longer bites: `admin-panel`, the branch
  this warning was written about, merged into `main` on 2026-08-14 and is retired. The same rule
  covered the AECI-648 PostHog docs sweep, and that is closed too — the 2026-09-03 Stage 2 merge
  carried `stage-2`'s corrected copy of `ADMIN_PANEL_SPEC.md` onto `main`.
- Release tags (`v1.0.0`, `v1.1.0`) cut from `main` after a production deploy is validated —
  they double as break-glass branch points.

**Original single-trunk model (pre-launch — Stage 1 build).** Retained for context and as the
target state once Stage 2 lands: single long-lived branch `main`; feature branches off `main`
squash-merged; **no `develop`/long-lived branches** (`main` always deployable to staging); cut
release tags from `main` after each validated prod deploy. This keeps the model simple — if
parallel feature work creates conflicts, work it out in PRs. ADR 0019 reinstates this once
`stage-2` merges up and no further parallel-stage work is outstanding.

### Operating notes (moved from CLAUDE.md, 2026-09-23)

- Branch from `main` for everything and merge back to `main`. `stage-2` and `admin-panel` both merged into `main` and are retired. There is no branch-level "which line?" question any more, only a scope question.
- Branch naming is `aeci-{issue-number}-short-description`. Use Linear's "Copy git branch name" action.
- Commit messages are descriptive and reference the issue ID where helpful.
- No AI co-author trailer on commits. Do not add a `Co-Authored-By: Claude` line, or any other attribution line naming Claude, to a commit message. This overrides any harness attribution reminder.
- The PR description includes `Closes AECI-{N}` for the primary issue, and the PR base branch is `main`.
- Wait for CI to pass: lint, typecheck, unit tests, build, E2E and accessibility. Lighthouse runs nightly and at the demo promote, not on the PR. Only `Lint & typecheck`, `Unit tests` and `Build SSR Worker` block a merge. E2E, accessibility and Lighthouse do not.
- The PR suite is base-branch-agnostic. It runs identically whether a PR targets `main` or an epic branch, because `deploy.yml` carries no `branches:` filter on `pull_request`. The exception is a PR into `batch/**`, which takes the lite lane (§10a). Lighthouse never runs on PRs. It runs nightly and at the demo promote (§11c).
- Squash merge to `main`. Required linear history rejects merge commits, so squash or rebase only. The `stage-2` to `main` merge commit was a one-off that needed the protection temporarily relaxed. Do not plan on repeating it.
- Applying a fix to live prod is the ordinary flow, then promote by SHA (`promote-to-demo`, then `promote-to-prod`; see `docs/environments.md`).
- Linear auto-closes the issue on merge.

---

## 10a. Batch branches for parallel sub-agent work

Use a batch branch when an orchestrator fans one piece of work out to several sub-agent PRs. On
2026-10-03 to 10-06, sub-agent PRs that edited the same hot files were rebased onto `main` and
fully re-tested one after another. Each rebase paid the full PR lane again: about 7.4 min of unit
tests and 7.7 min of E2E. A batch branch pays the full lane once per batch.

**How CI treats it.** A PR whose base starts with `batch/` takes the lite lane (§3.1). Lint,
typecheck and unit tests run for the changed packages and their dependents. Packages whose specs
read the changed files by relative path are added too. E2E and the integration-DB
tests are skipped. `drift-check.yml` still runs. These force the full lane:

- a root-level change, such as the lockfile or `.github/**`;
- any deleted file, including the old path of a rename;
- a planning error. The plan warns and runs everything rather than failing the job.

The batch → `main` PR is an ordinary PR into `main` and runs everything.

**The procedure.**

1. **Create the branch from `main`.** Name it `batch/<name>`, for example `batch/aeci-1240-portal`.
   The commands are below this list.
2. **Point every sub-agent at it.** Each sub-agent branches from `batch/<name>` and opens its PR
   with `--base batch/<name>`. Its PR description says `Part of AECI-N`, not `Closes AECI-N`. A PR
   into a batch branch puts nothing on `main`, so it must not close anything.
3. **Merge each sub-PR when its lite lane is green.** Squash merge, as on `main`. Each sub-change
   becomes one commit on the batch branch, which keeps a later revert clean.
4. **Resolve hot-file conflicts once, in the batch branch.** When a sub-PR conflicts with the
   batch tip, merge the batch tip into the sub-PR branch and resolve there. Do not rebase. The
   usual hot files and their rules:
   - **Migrations.** The first one merged keeps its number. Later ones renumber, and their
     snapshots are regenerated, never just renamed. Follow `docs/migrations.md` §0 "Renumbering a
     migration". `pnpm --filter @aeci/api db:generate` must then report "No schema changes" with a
     clean `git status`. `drift-check.yml` runs on the sub-PR and checks it too.
   - **`docs/API_CONTRACTS.md` and `apps/api/src/index.ts`.** Keep both sides. These conflicts are
     almost always two additions in the same place.
   - **The notifications registry.** Keep both entries in
     `apps/api/src/lib/notifications/registry.ts`. Then regenerate `docs/NOTIFICATIONS.md` with
     `pnpm docs:notifications`. Never hand-merge the generated file. `pnpm lint` fails if it drifts.
5. **Self-review your own conflict fixes.** The orchestrator runs the `self-review` skill on every
   conflict-resolution commit it writes. A sub-agent's review does not cover the orchestrator's
   resolution.
6. **Open the batch → `main` PR.** Its description carries one `Closes AECI-N` line for **every**
   sub-issue in the batch (`docs/linear-issue-conventions.md` §6). Linear never saw a `Closes` on
   the sub-PRs, so this is the only place the issues close from. Add the epic's `Closes` line only
   if every child is now closed.
7. **Merge on the three required checks.** Squash merge, as with any PR into `main` (§8). GitHub
   deletes the branch on merge, because `delete_branch_on_merge` is on. Merge or close every open
   sub-PR first. GitHub retargets any still-open PR into the batch branch onto `main`.
8. **On a red full lane, fix forward or revert one sub-change.** Before the batch merges, do it in
   the batch branch: push a fix, or `git revert` the single squash commit of the offending
   sub-change and reopen that sub-issue. After the batch merges, a revert on `main` reverts the
   whole batch. So prefer fixing forward on `main` with an ordinary PR.

Creating the branch, for step 1:

```bash
git fetch origin main
git switch -c batch/aeci-1240-portal origin/main
git push -u origin batch/aeci-1240-portal
```

**Keeping the batch current.** `main` is `strict: false`, so the batch need not be up to date to
merge. Merge `main` into the batch only when the batch → `main` PR shows a conflict. A merge commit
is fine on a batch branch. The final squash flattens it. If `main` gained a migration meanwhile,
`main` keeps its numbers and the batch renumbers (`docs/migrations.md` §0).

**After any merge of `main` into a long-lived branch** (a batch, or a hold branch such as
`redesign/on-hold-2026-11-16`), run `pnpm lint` before pushing. `scripts/check-conflict-markers.mjs`
fails on a conflict left in any tracked file, archives and Markdown included (AECI-1720). Then check
`git diff origin/main HEAD -- apps/web/src/content/legal/` is empty unless the branch changes legal
text on purpose.

**What we have not verified.** Linear's GitHub integration also links a PR to an issue by branch
name, such as `aeci-1234-...`. It may move a sub-issue to Done when its sub-PR merges into the batch
branch, even without a `Closes` line. If it does, move the issue back to In Review. The fix is a
Linear branch rule that ignores merges into `batch/*`.

**When a child issue goes Done. Open: Chris to rule (AECI-2638).** The steps above and the team's
working rule disagree. The steps close every child from the batch → `main` PR. The working rule
moves a child to Done when its PR merges into the batch or epic branch, and keeps the parent open.
This applies to batch branches and to long-lived epic branches such as the Postgres flip branch.
Pick one. Until Chris rules, neither is the rule.

| Option | When the child goes Done | Consequence |
|---|---|---|
| **A** | When its PR merges into the batch or epic branch. The parent stays open until the branch merges to `main`. | The board shows real progress inside a long epic. Linear auto-closes only on a merge to `main` with a `Closes` line, so the operator moves each child by hand or lets Linear's branch-name link do it. A child is Done while none of its code is on `main`. |
| **B** | It stays In Review until the batch or epic branch merges to `main`, then goes Done. | Done always means "on `main`", and the batch → `main` PR's `Closes` lines close every child at once (step 6). A long epic shows a column of In Review children for weeks. A branch-name auto-move to Done must be undone by hand, as the paragraph above says. |

If Chris picks A, step 2's `Part of AECI-N` stays, step 6 lists only the children still open, and
`docs/linear-issue-conventions.md` §6 gains the same rule. If he picks B, the procedure stands as
written.

---

## 11. Build performance

### 11.1 Caching

Aggressive caching to minimize CI time:
- `pnpm` lockfile cache (per `pnpm-lock.yaml` hash)
- Angular build cache (per source hash)
- Playwright browsers: none to cache. Every browser job runs in the Playwright image, which ships them (AECI-2372, §3.1)
- Vitest cache where Vitest supports it

### 11.2 Parallel jobs

Independent jobs run in parallel. The real `deploy.yml` dependency graph is:

```
lint-and-types ──→ build-web ──┐
                               ├─→ e2e-shard (1/4 … 4/4) ─┬─→ e2e-and-integration ─┐
changes  ──────────────────────┘                          │   (gate)               │
 (advisory)                                               └─→ e2e-report (HTML)    │
unit-api (1/2, 2/2) ─┬─→ unit-api-coverage ─┐                                      ├─→ deploy-staging
                     └──────────────────────┼─→ unit-tests ────────────────────────┤   (push + refs/heads/main
unit-web ───────────────────────────────────┘   (gate, if: always())               │    + STAGING_ENABLED)
lint-and-types ────────────────────────────────────────────────────────────────────┘
```

The report job runs independently; `deploy-staging` does not wait for it.

> **2026-10:** the single `unit-tests` job became `unit-api` + `unit-web` behind a `unit-tests`
> gate that keeps the required `Unit tests` name (§3.1). We have not measured the split yet. The
> estimate is a PR-lane unit wall time of about 6 min, down from 7.4 min median, because apps/api's
> suite no longer shares cores with `ng test`. The push lane also drops its second coverage pass,
> about 5 min.

> **AECI-917 (2026-09-14):** `build-web` no longer `needs:` `unit-tests`. The build reads no test
> output, so waiting on a 6-minute test job idled it for ~5 minutes on every PR. `deploy-staging`
> now lists `lint-and-types` and `unit-tests` explicitly, because it used to inherit both through
> `build-web`. The advisory coverage step in `unit-tests` became push-only in the same change.
> Both runs below are `pull_request` runs from 2026-09-14:
>
> | | Required checks green | Full run |
> |---|---|---|
> | Before (run 34801858617) | 7:14 | 14:00 |
> | Projected | ~4:08 | ~8:58 |
> | Measured (run 34808877716, PR #705) | 4:03 | 9:41 |
>
> The saving is ~5 min rather than ~6 because `build-web` still waits on `lint-and-types`
> (1:02). Accepted trade-off: `e2e-and-integration` now runs on PRs whose unit tests are red,
> costing ~7 min of runner time per red PR. Branch protection still requires `Unit tests`, so a
> red suite still blocks the merge. The first PR run confirmed it: required checks went green at
> 4:03 with `unit-tests` (4:00) as the gate, `build-web` started 3 seconds after `lint-and-types`
> finished, and the coverage step was skipped as intended. The full run's 9:41 sits above the ~8:58
> projection on runner variance rather than structure, with lint at 1:14 against 1:02, build at 1:22
> against 1:05, and E2E at 6:55 against 6:43.

`changes` has no `needs:` and nothing gates on it except `e2e-shard` and its `e2e-and-integration` gate, which read it
**fail-open** (§3.1 / §11.3). The three **required** contexts are `lint-and-types` / `unit-tests` /
`build-web` — none of them `needs:` `changes`, so the filter can never block a merge. `unit-tests`
does `needs:` the two unit jobs, which is why it runs under `if: always()` and checks each result.

Lighthouse runs nightly and at the demo promote in `lighthouse.yml` (§11c). It is not a job in this graph. There is no preview deploy workflow since AECI-1268.

### 11.3 Selective testing

For very small PRs (e.g. doc-only changes), skip only the **non-required** downstream jobs — never
gate a required check behind a workflow-level `paths-ignore`.

PRs into `batch/**` get package-scoped selective testing: the lite lane in §3.1 and §10a. The
required jobs still run and report there. They skip steps, never the job.

> **Do NOT skip required checks via a `pull_request` `paths-ignore`.** A workflow skipped by
> `paths-ignore` reports *nothing*, and GitHub treats a missing required context as pending, not
> passing — so a docs-only PR blocks on checks that will never run and needs the
> `enforce_admins: false` bypass to merge (this was the §8 quirk; see its resolution note). The
> implemented pattern: the three required jobs run on every PR (no `pull_request` `paths-ignore`),
> and the docs-skip lives on the expensive non-required jobs (`e2e-shard` and its `e2e-and-integration` gate), gated by the
> `changes` job's `code` output. The `push` docs-only filter stays (an ordered `paths` list since
> AECI-1270) — post-merge runs are not merge-gating.

> **A path filter must fail OPEN when a deploy hangs off it.** `e2e-and-integration` sits between a
> push to `main` and `deploy-staging`, so its guard reads
> `needs.changes.outputs.code != 'false'` — only an explicit docs-only verdict skips the lane. The
> original `== 'true'` form conflated "docs-only" with "the filter did not answer", so a broken
> `changes` job silently withheld the staging deploy instead of failing loudly (see the §8
> follow-up). Same rule for any future advisory gate: skip on a *positive* skip verdict, never on
> the absence of a verdict.

---

## 11a. Scheduled data-integrity guards

Two workflows run on a cron rather than on a PR, because the drift they catch is
created by **operator actions against live data**, not by merging code. Both are
strictly read-only against production and never repair anything — repair is a
deliberate, reviewed human action.

The accessibility nightly is a scheduled test lane, not a data guard. It has its own section,
§11a-quater.

| Workflow | Cron (UTC) | What it checks | On red |
|---|---|---|---|
| [`reconcile-counts.yml`](../.github/workflows/reconcile-counts.yml) | `0 8 * * *` | Denormalized product aggregates (`integration_count`, `review_count`, `rating_*_avg`) against their source rows, on staging + production | A write path mutated rows without `recomputeProductCounts()` landing. Repair with `db:reconcile-counts -- --fix`. |
| [`promote-strand-audit.yml`](../.github/workflows/promote-strand-audit.yml) | `0 9 * * *` | The production database (read as the `readonly` role, `AECI_PG_URL_PRODUCTION_READONLY`) against the **review app's curation catalog**, read over the `aeci-review` MCP — every public row no upstream record claims, across seven stock buckets (`productRejectedUpstream`, `productDeletedUpstream`, `vendorNoLiveProducts`, `vendorSourceGone`, `integrationSourceGone`, `evidencedPairSourceGone`, `integrationEndpointStranded`) plus `pendingRetractions`. Runs `scripts/ops/2026-09-stranded-row-audit/audit.mjs`. Production only: one curation catalog serves all tiers and holds production uuids. | Usually a curator deleted or edited a record whose D1 row is still live; promote cannot retract, so that strands the row forever. **`evidencedPairSourceGone` is new in AECI-897** — the sweep previously counted `connector_evidenced_pairs` without classifying it and so read green on 2026-09-10 and 2026-09-11 with 215 retracted pairs live and public. That bucket has **no repair tool**; see `docs/runbooks/alerts.md`. **Exit 1 and exit 2 are different problems** — 1 is a real finding, 2 means the audit could not run (missing credential, incomplete sweep, crash) and the catalog is unverified rather than clean. Recipes in `docs/runbooks/catalog.md` §"Promote strand audit is red". **Rewritten 2026-09-08 (AECI-796):** it previously read Airtable and skipped green without `AIRTABLE_TOKEN`, so 25 consecutive runs reported success having audited nothing. There is no skip branch now. |

---

## 11a-bis. The daily IndexNow send (AECI-1476)

| Workflow | Trigger | What it does | On red |
|---|---|---|---|
| [`indexnow-send.yml`](../.github/workflows/indexnow-send.yml) | `20 0 * * *` + `workflow_dispatch` | Runs `ops:indexnow-runner` (`apps/api/scripts/indexnow-runner.ts`) against `https://www.aecintegrations.com` with `INDEXNOW_RUNNER_TOKEN_PRODUCTION`. It calls `POST /api/internal/indexnow/batch`, sends the returned URLs to IndexNow in **one** request from the runner's IP, and posts the status to `…/batch/:batchId/result`. The Worker decides what to send and writes every ledger row. Concurrency group `indexnow-send`, no cancel-in-progress, `contents: read` | Our API failed (401 = the token is missing or differs between the GH secret and the Worker), or IndexNow was unreachable or answered 5xx. A refusal (4xx) is green with a warning: the 72 h ratio alert judges those. Runbook: `docs/runbooks/alerts.md` "The runner is red, or its heartbeat is missing" |

**Why a runner.** IndexNow refused the API Worker's daily request with a 429 on most days. The
one-shot probe that preceded this workflow (`indexnow-probe.yml`, run 40286642092, now deleted)
got a 200 from a GitHub-hosted runner the same UTC day, so the limit was on the shared Cloudflare
Worker egress IPs. ADR 0025's 2026-10-27 amendment is the record.

**Liveness.** The batch route emits `aeci.indexnow.batch` on every authenticated call, and the
CI liveness sweep watches it as `indexnow-send` (`scheduler: github-actions`, 28 h allowance,
because GitHub delays scheduled runs). A run the schedule never started is caught there.

---

## 11a-bis-2. The daily outbound click export (AECI-940)

| Workflow | Trigger | What it does | On red |
|---|---|---|---|
| [`outbound-clicks-export.yml`](../.github/workflows/outbound-clicks-export.yml) | `20 2 * * *` + `workflow_dispatch` (`from`, `to`) | Runs `ops:outbound-clicks-export` (`apps/api/scripts/outbound-clicks-export.ts`) against `https://www.aecintegrations.com` with `POSTHOG_OUTBOUND_CLICKS_API_KEY` and `OUTBOUND_CLICKS_INGEST_TOKEN_PRODUCTION`. It asks PostHog for daily `external_link_clicked` totals, grouped inside PostHog, and posts each of the last 7 complete UTC days to `POST /api/internal/outbound-clicks/day`. The Worker replaces the day and writes its ledger row last. A dispatch with `from` and `to` re-runs days or backfills history from 2026-10-10. Concurrency group `outbound-clicks-export`, no cancel-in-progress, `contents: read` | PostHog refused the key (401 or 403), our API refused the token (401) or a day, a day failed after three tries, or the guard found PostHog holding clicks that the filters dropped entirely. Runbook: `docs/runbooks/alerts.md` "Outbound click export failed or stale" |

**Bounds and races (2026-12-16).** The PostHog project key is public, so the event can be forged. The runner caps
each day at 5,000 rows, folds the rest into `unattributed` and posts it `truncated`, with a `::warning::` in the log
and a green run. The concurrency group is also what keeps two posts of one day from interleaving. A manual `curl` to
the route must not run while the job runs (`API_CONTRACTS.md` §6.12b).

**Why a runner.** Outbound clicks exist only as a PostHog event, and ADR 0024 keeps every PostHog key out
of the Workers. The key lives here as a GitHub secret and only totals reach the app database
(`VENDOR_PERFORMANCE_SPEC.md` §3.8). Production only: staging and demo hold no token.

**Liveness.** The route emits `aeci.outbound_clicks.ingest` for every stored day, and the CI liveness
sweep watches it as `outbound-clicks-export` (`scheduler: github-actions`, 28 h allowance). Two `error`
data-quality checks, `outbound_clicks_stale` and `outbound_clicks_gaps`, watch the stored days. First-time
setup is `docs/runbooks/alerts.md` "Outbound click export: first-time setup".

---

## 11a-ter. Legal version PDFs (AECI-1688)

| Workflow | Trigger | What it does | On red |
|---|---|---|---|
| [`legal-pdf.yml`](../.github/workflows/legal-pdf.yml) | `workflow_dispatch` only, from `main` only (any other ref fails the first step, as in `promote-to-prod.yml`). Inputs `slug` (`vendor-terms` or `managed-plan-agreement`), `version`, `env` (staging, demo, production) | Checks each input's format and writes the commit, slug, version and env to the step summary; inputs reach a shell only through `env:`. Runs `apps/web/scripts/legal-pdf.mjs` to print one legal version to a Letter PDF with Playwright Chromium, page JavaScript off, inside the Playwright container image (AECI-2372): title, "Version X, effective <date>", absolute links, and a footer with the version's URL and page numbers. Checks it starts with `%PDF-` and is at most 5 MB, keeps it as a run artifact and writes its sha256 to the step summary. Then refuses if `aeci-uploads-<env>/legal/<slug>/v<version>.pdf` already exists, and otherwise uploads it with `wrangler r2 object put --remote`. The job runs in the `<env>` GitHub environment, so a production run waits for its required reviewer. Concurrency group per env, no cancel-in-progress, `contents: read` | The script exits non-zero on an unknown slug, a version with no file, or a blank `effective_date`. "already exists" means the object is there: a published version's PDF is never replaced. "could not tell whether … exists" is usually the token: an R2 `Authentication error [code: 10000]` (§7.1). |

**Run it once per tier, before the publish.** The publish on `/admin/legal` reads the object and
records its sha256 and size. The operator steps, in run order, are in
`apps/web/src/content/legal/README.md` "Publishing an upcoming agreement version".

---

## 11a-quater. The accessibility nightly (AECI-1875)

| Workflow | Trigger | What it does | Skips when | On red |
|---|---|---|---|---|
| [`a11y-nightly.yml`](../.github/workflows/a11y-nightly.yml) | `40 5 * * *` (05:40 UTC) + `workflow_dispatch` | Runs in the Playwright container image, as the E2E shards do (AECI-2372). Builds the SSR Worker, boots `dev:bound` and runs `pnpm test:a11y:nightly`: the Playwright suite in `apps/web/e2e-a11y/`, over every surface in `apps/web/e2e-a11y/surfaces.ts`. Uploads `a11y-nightly-summary.json` and the HTML report for 30 days. Posts commit status `a11y-nightly` on the SHA, `pending` then `success`, `failure` or `error`, with `(nightly)` or `(manual)` at the end of the description. Concurrency group per SHA, no cancel-in-progress. `axe-record.yml` records each attempt on the `axe-records` branch (below) | A scheduled run skips when `main` HEAD already has a bot-posted `success`, or a `failure` whose description ends `(nightly)`. A nightly failure is first posted as `(nightly, alert pending)`. The `confirm-alert` job rewrites it to `(nightly)` only after the Linear alert succeeds, so a failed alert is retried the next night. The status lookup fails open. A dispatch never skips and runs the dispatched ref | A scheduled red files or comments on a Linear issue labelled `a11y-nightly-regression` (`scripts/a11y-nightly-alert.mjs`, `LINEAR_API_KEY`, §7.1). A green night comments "Recovered" on an open issue. No email. `docs/OBSERVABILITY.md` describes the alert |

**Separate from the PR suite.** The lane has its own config, `apps/web/playwright.a11y-nightly.config.ts`.
The PR e2e job in `deploy.yml` runs the default config, whose `testDir` is `./e2e`, so it never sees
`e2e-a11y/`. What the suite holds and how to add a check is `docs/TESTING_STRATEGY.md` §8.4.

**Token scope.** As in §11c: the `suite` job's checkout sets `persist-credentials: false`, and only the
two status steps receive the `statuses: write` token, as `GH_TOKEN`. The image has no `gh`, so
those steps post the status with `curl` to the REST API. Every action in the `alert` job is
pinned to a full commit SHA, the same ones `lighthouse.yml` uses.

**The dated record (AECI-1682).** Counsel (Q40) asked for dated records of every axe run, and the
artifacts above expire. [`axe-record.yml`](../.github/workflows/axe-record.yml) runs on `workflow_run`
completion of `deploy` and `a11y-nightly`. For every attempt that started axe, PR or post-merge, fork or
not, it appends one JSON line to `axe-run-records.jsonl` on the `axe-records` branch.

- **Not `main`.** `main` requires three status checks, so a `GITHUB_TOKEN` push is rejected. A record
  commit on `main` would also move the commit the nightly measures and defeat its skip rule.
  `axe-records` is unprotected and holds only the record. If a ruleset ever covers every branch,
  exempt it.
- **Not a concurrency group.** GitHub keeps one pending job per group and cancels the older one, which
  would drop a record. Parallel recorders retry the push instead. Each try refetches the branch and
  re-appends, and the script skips an attempt already recorded.
- **Fork PRs.** `workflow_run` runs the file from `main` with a write token. Artifacts from the
  measured run are parsed as data only, and event values reach the shell only through `env:`.
- **Reruns.** The line's identity is run id plus attempt, so a red attempt stays on record after a
  green rerun. Summary artifacts carry the attempt in their name. Each shard's summary comes from the
  attempt its job ran in, so a re-run shard that never uploaded is reported missing, not stale.
- **Pull requests record the tested commit.** A PR run checks out GitHub's merge commit. Each shard
  writes `GITHUB_SHA` into its summary, and the line's `commitSha` is that commit. `headSha` is the PR
  head.
- **Download errors fail the job.** The recorder writes nothing until every matching artifact is
  downloaded, so a re-run of the recorder can still record the attempt in full.

The line schema is `docs/TESTING_STRATEGY.md` §8.5. The legal reader is `docs/runbooks/legal.md`
"Accessibility demand letter" step 4.

---

## 11a-quinquies. The weekly launch checks (AECI-2366)

| Workflow | Trigger | What it checks | On red |
|---|---|---|---|
| [`launch-checks.yml`](../.github/workflows/launch-checks.yml) | `0 7 * * 1` (Mondays 07:00 UTC) + `workflow_dispatch` | Against `https://www.aecintegrations.com`, one step per check: `/api/version` and `/_version` report the same build (`scripts/verify-version.sh`, with the API Worker's SHA as `EXPECTED_SHA`), `/api/health` answers `db:ok` (`scripts/verify-health.sh`), the apex 301s to `www.`, the home page is indexable with a `www.` canonical, `robots.txt` does not block every crawler and names the sitemap, and every sitemap `<loc>` is on `www.`. Each step retries 3 times, 20 s apart. `contents: read`, no secrets | Each failed step prints its own `::error::`, and every step runs even after an earlier one failed. Runbook: `docs/POST_LAUNCH_MONITORING.md` §2 item 1. No `continue-on-error`: a check that cannot fail is decoration |

**Why it needs no secrets.** Production is public. The two verify scripts send the Access service
token only when its env vars are set, and this job sets none. No step reads `/products` or `/vendors`,
the only paths the zone's scraper rule challenges `curl` on (`docs/waf-rate-limits.md` §2).

---

## 11b. Post-merge doc mirror

| Workflow | Trigger | What it does | On red |
|---|---|---|---|
| [`mirror-docs-to-linear.yml`](../.github/workflows/mirror-docs-to-linear.yml) | Push to `main` that changes any `.md` file or `docs/linear-docs.json`, and `workflow_dispatch` | Overwrites the Linear Document of every mapped doc, through `scripts/mirror-docs-to-linear.mjs sync` (AECI-1549). Every run mirrors every doc. It never picks docs by the push's diff, because GitHub cancels a superseded pending run and a diff-based run after it would skip that push's doc. Each mirrored copy carries a header naming the commit and saying Linear edits are overwritten. One concurrency group, no cancel-in-progress, so two merges do not race and the newest commit wins. | One or more Linear copies are stale. Exit 2 means `LINEAR_DOCS_MIRROR_API_KEY` is unset or the mapping is invalid (§7.1). Exit 1 means Linear refused at least one update: the log names each doc with its HTTP status or GraphQL error. The other docs were still mirrored. Re-run with `workflow_dispatch` once fixed. The next push also repairs it. |

The mirror is **not a required check and cannot block a merge**: it runs only on push, after the merge. A red run is the alert. The docs it mirrors and their Linear Documents are listed in `docs/linear-docs.json`, and §7.1 says how to add one. The script is unit-tested by `scripts/mirror-docs-to-linear.test.mjs`, which also validates the committed mapping, and the workflow by `scripts/mirror-docs-workflow.test.mjs`. Root `pnpm test:unit` runs both through `pnpm test:scripts`.

---

## 11c. Lighthouse: nightly, and the demo promote gate

Lighthouse does not run on PRs or on merges to `main`. It measures a commit in three ways, all through [`lighthouse.yml`](../.github/workflows/lighthouse.yml).

| Trigger | What it measures | Skips when | Alerts |
|---|---|---|---|
| `schedule`, `0 9 * * *` (09:00 UTC daily) | `main` HEAD | HEAD already has `lighthouse: success`, or a `failure` posted by an earlier nightly run. A failure posted by the promote gate or a manual run never alerted, so the nightly measures again. | Yes. See below. |
| `workflow_call` from `promote-to-demo.yml` | the promote's chosen SHA | Never. The promote only calls it when it needs a fresh result. | No. The promote gate is the signal. |
| `workflow_dispatch` | The dispatched ref | Never | No |

**The result lives on the commit.** Each measurement posts a GitHub commit status with context `lighthouse` on the measured SHA. It posts `pending` first, then `success` or `failure`. A cancelled run posts `error`. The description ends with the trigger: `(nightly)`, `(promote gate)` or `(manual)`. The status links to the run that measured it. A measurement made through `workflow_call` appears as a `promote-to-demo` run, so callers look up the status, not the workflow's run list. Only statuses posted by `github-actions[bot]` count.

**The demo promote gate.** `promote-to-demo.yml` reads the `lighthouse` status on the SHA before it deploys.

- `success`, verified: the gate passes and the job summary links the earlier run. Verified means three things. `github-actions[bot]` posted it. Its link names a run in this repo. The runs API says that run's workflow is `lighthouse.yml` or `promote-to-demo.yml`, and its branch is `main`. The bot check alone is not enough, because any workflow job with `statuses: write` posts as the bot.
- `success` that cannot be verified: the promote measures the SHA now. This covers a missing or foreign link, a run from another workflow or branch, and a runs API error. It never passes on doubt.
- `failure`, `pending`, `error` or no status: the promote measures the SHA now. Only that fresh result decides. A stale failure may have been a flake, so it never blocks by itself.
- Override: set `override_lighthouse` and give an `override_reason`. The measurement is skipped. The reason goes to the job summary and the run log. An empty reason fails the promote.

`promote-to-prod.yml` has no Lighthouse step. It requires demo to be at the SHA, so the demo gate covers production.

**Both promote workflows must be dispatched from `main`.** GitHub runs the copy of the workflow file at the dispatched ref. A run from another branch could carry an old or edited gate. The first step of `pre-promotion-checks` fails unless `github.ref` is `refs/heads/main`. `commit_sha` (or the upstream tier, when blank) still chooses the commit. This catches a wrong-branch dispatch. It cannot stop a branch that deletes the check. The `demo` and `production` environments carry a deployment-branch rule that allows `main` only, set 2026-10-07. That rule does stop it: the deploy job cannot start from any other ref. Check it with `gh api repos/the-wbs-project/aec-integrations/environments/demo/deployment-branch-policies`.

**Shards (AECI-2030).** The 15 URLs in `.lighthouserc.cjs` run as three parallel `lighthouse-shard` jobs, five URLs each. Each shard builds the SSR Worker, boots its own `dev:bound`, and runs `lhci autorun` with `AECI_LHCI_SHARD=N/3`. That variable keeps every third URL starting at the N-th. Unset, it keeps all 15, so a local `pnpm lighthouse` is unchanged. Every assertion is per URL, so the split changes no result. One runner took about 12.5 minutes, 10 of them collecting. Three shards take about 6.

The workflow checks out the measured SHA, including its Lighthouse config. A promote can measure a commit from before AECI-2030, whose config ignores `AECI_LHCI_SHARD`. Each shard first asks the config whether a shard spec shrinks the URL list. If it does not, shard 1 measures all 15 URLs unsharded and shards 2 and 3 stand down. That run takes about 12.5 minutes, so the shard timeout is 20 minutes.

| Job | Does |
|---|---|
| `resolve` | Picks the SHA, applies the nightly skip, posts `pending` |
| `lighthouse-shard` (×3) | Measures and asserts its five URLs. Uploads `lighthouse-assertions-shard-N` |
| `lighthouse` | Waits for every shard. Posts the one `lighthouse` status. Merges the shard files into the `lighthouse-assertions` artifact. Fails unless every shard passed |
| `alert` | Nightly only. Reads the `lighthouse` job's `outcome` and `posted` outputs and the merged artifact. A red result alerts even if its status post failed. A green one comments "recovered" only when `posted` is `success` |

The status is `success` only when all three shards pass. If the status post fails, the job fails and the earlier `pending` status remains when it was posted successfully. Downloading, merging, and uploading assertion files are best-effort and do not change the measurement outcome. A failed shard makes the status `failure`. A cancelled or skipped shard makes it `error`, and the alert does not fire. The promote gate reads the reusable workflow's result, which fails when the `lighthouse` job fails. The matrix and `LHCI_SHARD_TOTAL` in `lighthouse.yml` must agree.

`scripts/lighthouse-shard.test.mjs` (`pnpm test:scripts`) guards the split. It checks that the shards cover every URL exactly once, that the matrix matches `LHCI_SHARD_TOTAL`, and that the workflow's fallback step runs only shard 1 against an unsharded config.

**Token scope.** Only `resolve` and `lighthouse` hold a `statuses: write` token. Neither checks out code or runs `pnpm install`, so no package script can read it. The shards hold a read-only token, and their checkout sets `persist-credentials: false`.

**The nightly alert.** On a red scheduled run, `scripts/lighthouse-alert.mjs` files or updates a Linear issue and may email support@. `docs/OBSERVABILITY.md` describes the alert. It reads `LINEAR_API_KEY` and `RESEND_API_KEY` (§7.1). The script's tests are `scripts/lighthouse-alert.test.mjs`, run by `pnpm test:scripts`.

---

## 12. Observability for CI itself

- GitHub Actions usage tracked monthly to stay under free-tier minutes
- ~~Failed builds notify Slack~~ — **no Slack in this project** (§3.3). A failed build's signal is the red run + GitHub's own email/UI notification; there is no chat integration
- Long-running jobs (>15 min) flagged for investigation
- Edge cache HIT-rate observed via `Cf-Cache-Status` on the Cloudflare Workers observability dashboard — the Datadog `cache hit rate < 70%` monitor was retired in WC-8 (a HIT skips the SSR render in `Renderer`, so it's unmeasurable from render metrics). See `docs/CACHE_STRATEGY.md` §9.

---

## 13. Future considerations

### 13.1 When team grows

- Add CODEOWNERS file to require specific reviewers for specific paths
- Add merge queue to serialize merges and re-run CI against the rebased state
- Add manual QA approval gate before production for risky changes

### 13.2 When traffic scales

- Add canary deployment pattern: deploy to 5% of traffic first, monitor, promote if healthy
- Add blue/green pattern with Cloudflare load balancers
- Add automated performance regression detection (an alert on the render-latency / web-vitals insight — build it on PostHog, not Datadog, since the Datadog plane is scheduled for deletion at AECI-651)

### 13.3 Stage 4 paid tier work

- Stripe integration adds new secrets and a payment webhook endpoint
- Test mode vs live mode pricing requires environment-specific Stripe keys
- Payment failure handling adds new alert categories

Not pursued in Stage 1.

### 13.4 Cloudflare CI on Workflows — watch item (AECI-555)

A standing **watch item**, not planned work. §1 carries the rejection rationale; this section carries
the evidence, the restart-from-step analysis that closed the actionable half of the question, and the
dated re-check log. **Revisit trigger: Artifacts is GA _and_ monorepo support has shipped.**

#### Status of the revisit gates

| Gate | State (2026-08-14) | Source |
|---|---|---|
| Artifacts GA | **Closed beta** — "Artifacts is currently in closed beta. To request access, fill out this form." | `developers.cloudflare.com/artifacts/` |
| Monorepo support | **Not shipped** — "What's coming next" item #3 | `blog.cloudflare.com/ci-workflows/` |
| Non-Artifacts (GitHub) triggers | **Not shipped** — "What's coming next" item #4 | same |
| Pricing | **Unannounced** | — |
| `@cloudflare/ci` maturity | Early-stage repo, no GA label. Importing Worker must enable `nodejs_compat`; runner commands must be **idempotent** because Workflow steps are retryable | `github.com/cloudflare/ci` |

#### Restart-from-step: what GitHub Actions can and can't do

GitHub Actions has **no step-level resume**. Re-runs are job-scoped — `Re-run failed jobs` (the
failed job plus its dependents) or `Re-run specific job` — they preserve the original
`workflow_dispatch` inputs, and they are available for 30 days after the initial run. Mapping that
onto the workflow the issue named, `promote-to-prod.yml`:

| Failure point | Mutated before it fails? | Recovery today | Would restart-from-step help? |
|---|---|---|---|
| `pre-promotion-checks` — `require-secrets.sh`, the demo SHA gate | **Nothing** | `Re-run failed jobs` re-runs only this ~2-min job; `deploy-prod-workers` then re-enters the `production` approval gate | **No — already job-scoped.** This *is* the "version gate" the issue complained about |
| Provision queues → `pg-migrate.ts` → purge taxonomy tags | Queues + database | Full job re-run; all three are idempotent (`scripts/pg-migrate.ts` retries transient connection errors and applies only what is pending, AECI-2633) | Marginal |
| `Deploy API` → the Worker secret pushes → `Deploy SSR` → `verify-worker-secrets.sh` | Workers live | Full job re-run; `wrangler deploy` and `wrangler secret put` are idempotent | Marginal |
| **Smoke gate** (`verify-version.sh` + `verify-health.sh`) | Workers went live, then were **auto-rolled-back** (AECI-91) | Full job re-run | **No — resuming would be wrong.** The rollback reverted the deploy, so a fresh deploy is the only correct recovery |
| **`Update Algolia production index settings`** — runs *after* the smoke gate, deliberately outside the rollback guard (`steps.smoke.outcome == 'failure'`) | Workers live **and healthy** at the new SHA | Full job re-run — queues, migrations, both deploys and every secret push, to retry one `setSettings` — **or** `pnpm algolia:apply-settings --env production` by hand | **Yes — the only genuine case in the file** |

`promote-to-demo.yml` has the same smoke → Algolia-settings → auto-rollback tail and the same
profile.

**Verdict.** Two properties make job-scoped re-runs sufficient here: the safety-critical gate is
*already* its own job, and every mutating step is idempotent by design. Cloudflare's
restart-from-step is nicer, but it does not justify migrating a live production promote chain onto a
closed beta. **The actionable half of AECI-555 is answered; the issue stays open only as the GA
watch.**

**Deliberately not done:** splitting the post-smoke Algolia step into its own `needs:`-chained job
would close the one residual gap and make it independently re-runnable. Declined under AECI-555 —
re-applying by hand costs seconds, and the promote workflows are the wrong place to take structural
risk for a marginal convenience. Recorded so it isn't re-proposed without new information. Also
declined: a `resume_from` workflow_dispatch input gating each step — it would let an operator skip
migrations on the single most safety-critical workflow.

#### Re-check log

Append a row on each re-check rather than re-researching from scratch.

| Date | Artifacts | Monorepos | Non-Artifacts triggers | Pricing | Verdict |
|---|---|---|---|---|---|
| 2026-08-14 (AECI-555) | Closed beta | Roadmap #3 | Roadmap #4 | Unannounced | No migration; keep watching. GH Actions approximation judged sufficient |

---

## 14. Setup checklist

Before the first deploy:

- [ ] GitHub repo created with branch protection on `main`
- [ ] GitHub Environments created: `staging`, `production` (full list in `docs/environments.md` "GitHub Environments"; the `preview` environment is retired, AECI-1268)
- [x] Production environment requires manual approval from Chris (AECI-1239, 2026-10-14)
- [ ] All secrets configured per Section 7.1
- [ ] Cloudflare account has Workers, Pages (for static assets), and zone access
- [ ] Supabase projects created for dev/staging/production
- [ ] Algolia app created; per-env indexes + scoped keys provisioned via `scripts/algolia/provision.mjs` (`staging_*` / `demo_*` / `production_*`, per §7.5)
- [ ] Datadog account configured with appropriate API keys *(dual-run — Datadog stays until AECI-651)*
- [ ] PostHog: both projects exist (`aec-integrations` 354071 = production only; `aec-integrations-dev` 525793 = every other tier) ✅, error tracking enabled on both ✅ (2026-08-26), `POSTHOG_CLI_API_KEY` set ✅ (2026-09-04), **internal-user exclusion configured** ⬜ — the one item still open, and the reason production product analytics carry operator traffic while `page_views` excludes it. The two `POSTHOG_PROJECT_ID_*` repo **variables** are optional: the workflows fall back to the literals `354071` / `525793`, so they are a repoint convenience, not a prerequisite (note the prod var is read as `POSTHOG_PROJECT_ID_PROD`, not `_PRODUCTION` — the identically-prefixed `_PRODUCTION` *secret* was a different, Worker-bound value, retired at AECI-1466). **No PostHog Worker secret to provision** — the publishable token is a committed wrangler var
- [ ] Resend account configured: verified sending domain (SPF/DKIM/DMARC), `EMAIL_FROM` sender, and the single shared `RESEND_API_KEY` GH secret; Supabase Auth SMTP pointed at Resend for magic links (see `docs/email.md`)
- [ ] Linear workspace configured per `STAGE_1_SPEC.md` §24
- [ ] DNS configured for `demo.aecintegrations.com` (web prod), `staging.aecintegrations.com`, and the landing apex + `www.aecintegrations.com`
- [ ] `.dev.vars.example` committed showing all required local secrets
- [ ] First end-to-end deploy validated against a test PR

## Logo storage deployment (AECI-955)

The API Worker declares `UPLOADS` in root plus staging, demo and production. Root is the local-dev block and uses `aeci-uploads-preview` as a local-only name (AECI-1268); the deployed tiers use `aeci-uploads-staging`, `aeci-uploads-demo`, and `aeci-uploads-production`. Provision the three deployed private R2 buckets before deploying this change. No public R2 domain, bucket CORS or client storage credential is required: all writes and reads pass through the API Worker. Local Wrangler emulates R2. The remote `aeci-uploads-preview` bucket is deleted in the operator checklist (`docs/environments.md`).

**The deploy token needs a new permission, and this is the first thing that breaks.** `wrangler deploy` resolves every `r2_buckets` entry against the Cloudflare API *before* it uploads, so a token without R2 access fails the deploy outright rather than degrading — the symptom is `A request to the Cloudflare API (/accounts/…/r2/buckets/aeci-uploads-preview) failed` with `Authentication error [code: 10000]`. Read that code carefully: **10000 is the token, not the bucket.** A bucket that genuinely does not exist reports a not-found error naming the bucket, so a 10000 means the token cannot see R2 at all and creating the bucket will not fix it. Add **`Workers R2 Storage: Edit`** to the `CLOUDFLARE_API_TOKEN` repo secret (account-scoped, alongside the existing Workers Scripts and D1 grants). Both steps are required and the order does not matter, but until the token is widened every tier's deploy — including `Deploy PR preview` on an ordinary PR — fails at this call.

```bash
wrangler r2 bucket create aeci-uploads-staging
wrangler r2 bucket create aeci-uploads-demo
wrangler r2 bucket create aeci-uploads-production
```

Apply additive migration `0037_ambiguous_frightful_four.sql` before the Worker update. Rollback can leave the two nullable columns and bucket intact. The old Worker lacks the ownership fence, so pause promote while rolling back. Do not configure age-only lifecycle deletion: live logos may reference old objects. Uploads abandoned before saving remain unreferenced objects until a reference-aware cleanup is designed. Verify authenticated upload, public image headers and a save/repromote cycle in preview before promoting tiers.
