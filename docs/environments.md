# Environments

> **Operator runbook.** Topology, promotion model, both manual buttons (`refresh-staging`, `promote-to-prod`), PR-time drift gate, local seeding, secrets, and the one-time manual bootstrap checklist. If you only need to push a code change to staging or prod, the **Promote runbook** and **Refresh runbook** sections below are sufficient — everything above them is reference; everything below is reference + setup.
>
> Cross-references at the bottom point at companion docs that own narrower contracts (CI/CD plan, migrations, Cloudflare Access).

> **Draft for the Postgres flip (AECI-2594), pending the go ruling AECI-2600. Production runs on D1 until the cutover (`docs/runbooks/postgres-cutover.md`).** This page describes the flip branch. The app database is Postgres on PlanetScale, reached through a Hyperdrive binding (ADR 0065). Every Hyperdrive id in the wrangler files is a fake placeholder until Chris creates the configs (AECI-2642, AECI-2646).

## Topology

> **Cloudflare account (effective at the 2026-10-04 cutover, AECI-1161).** Every Cloudflare resource lives in **The WBS Project** account (`004dc1af737b22a8aa83b3550fa9b9d3`, workers.dev subdomain `thewbsproject.workers.dev`, Zero Trust org `the-wbs-project.cloudflareaccess.com`) on the Enterprise plan. Before that it lived in the **AEC Integrations** account (`e62ec9d8012c3e0c225f8e4dbab76b79`, subdomain `aec-integrations.workers.dev`, Pro plan). Workers, D1, KV, R2, Queues and Workflows were redeployed fresh and the data copied; nothing moved in place. The new D1 and KV ids are in the wrangler files and in `scripts/ops/2026-09-wbs-account-move/ids.json`. Rationale and what was lost: [ADR 0036](./adr/0036-move-to-the-wbs-project-cloudflare-account.md). Step-by-step: `scripts/ops/2026-09-wbs-account-move/README.md`. Other WBS apps share the `thewbsproject.workers.dev` subdomain, so a `*.thewbsproject.workers.dev` pattern is wider than AECi. Match `aeci-*.` instead.

AECi runs three deployed tiers plus local. The per-PR preview tier was retired on 2026-10-10 (AECI-1268); staging is the review surface. Worker and Supabase project naming is rigid — workflows, smoke tests, and docs assume these exact names.

| Tier | Cloudflare Workers | Supabase Auth | Public URL | Access control |
| --- | --- | --- | --- | --- |
| **Local** | `wrangler dev` / `pnpm dev:bound` | Shared auth project (or local `supabase start`) | `http://localhost:8788` | None (loopback) |
| **Staging** | `aeci-{api,web}-staging` | Shared auth project | `https://staging.aecintegrations.com` | Cloudflare Access — service token for CI, OTP-to-email for humans |
| **Demo** | `aeci-{api,web}-demo` | Shared auth project | `https://demo.aecintegrations.com` | Cloudflare Access since 2026-10-29 (AECI-1530, verified 2026-12-03), same app and allowlist as staging. `/api/webhooks/*` is bypassed by a separate app so the Stripe and Resend webhooks still arrive (`access.md`) |
| **Production** | `aeci-{api,web}-production` | Shared auth project | `https://www.aecintegrations.com` (+ the apex, which 301s to it) | Public |

> **There is no `stage2` tier.** A temporary fifth (`stage2.aecintegrations.com`, AECI-637) existed 2026-08-20 → 2026-09 because staging auto-tracks `main` (ADR 0019), so the completed Stage 2 build on the `stage-2` branch had no deployed surface. That reason expired on 2026-09-03 when `stage-2` merged into `main` and was retired, and the tier was torn down under **AECI-808**: both Workers, its D1 (`aeci-app-stage2`), both KV namespaces, the Access destination and the Supabase redirect entry are gone, along with the `env.stage2` config blocks and every `stage2` member of the `ENV` / `PosthogEnv` / `AlgoliaEnv` unions. Old commits, PRs and issues that reference it are reading a tier that no longer exists. The bootstrap procedure it used is still worth having if a future throwaway tier is ever wanted — see **§10**.

> **Supabase is auth-only** (app data is on PlanetScale Postgres, ADR 0065). Per **[ADR 0017](./adr/0017-single-supabase-auth-project-across-environments.md)** a single shared auth project (`ktuhnlypztujpsseujzx`) backs **every** tier; per-environment isolation is provided by Cloudflare Access, not project separation. (The retained legacy Supabase-Postgres `public`-schema gate still lives on the old `dmbygwupskttzsvfzluq` / `jgxebjufabtwkcgxjqvk` projects until AECI-256/257 retire it — that's what the `SUPABASE_*_PROJECT_REF` repo variables below point at, unrelated to auth.)

> The **production** tier serves the apex `aecintegrations.com` + `www.aecintegrations.com` (the public home, `ALLOW_INDEXING="true"`, indexable) **and nothing else** — it also served an internal `prod.aecintegrations.com` until **AECI-807** retired that hostname (ADR 0017 had assumed it was Access-gated; it was verified public on 2026-08-14, which made it an indexable, self-canonicalising duplicate of `www.`, and it was also the host the promote smoke gate polled — that gate now polls `www.`). The **demo** tier serves `demo.aecintegrations.com` (the public showcase, still **no-index** `ALLOW_INDEXING="false"`). The **apex cutover** (AECI-247/277) binds `aecintegrations.com` + `www.` to `aeci-web-production` in the web wrangler config and folds the bare apex→`www.` with a 301 in the SSR Worker (`www.` is the canonical served host — ADR 0011 amendment 2026-07-05, reversing the original www→apex direction); the retired `apps/landing` Worker no longer serves them. The DNS reassignment (off the old landing Worker onto the app) executes on the next `promote-to-prod` deploy after the cutover PR merges — see `docs/runbooks/launch-cutover.md`.
>
> **All tiers share one Supabase auth project** (ADR 0017; auth-only, the app DB is PlanetScale Postgres per ADR 0065), so one admin login works everywhere. Demo and Production still have **independent** databases, KV, Cloudflare Queues, and Algolia index sets: production keeps its own database / `aeci-*-production` / `production_*`; demo has its own database / `aeci-*-demo` / `demo_*`. **One exception: the docs search index (AECI-1270).** Demo reads `production_docs` and never writes it. There is no `demo_docs` (`CICD_PLAN.md` §7.5). The `ENV` var (and therefore Algolia prefix + the PostHog `env` dimension) is `production` vs `demo`; the two are the audience-facing tiers recognised by `isPublicSite()` (`@aeci/shared/deploy-env`) — both block `/preview/*`, strip per-request response validation, and bound per-render log volume.

> **Where each tier's database lives (ADR 0065 §2.1).** PlanetScale Postgres in AWS `us-east-1`, bought through the Cloudflare dashboard.
>
> - **Production** has its own single-node cluster. Its size (PS-5 or PS-10) is recorded at the go ruling. HA waits for the first paid invoice.
> - **Staging and demo** share one single-node cluster, one database each. This is a proposal for Chris to rule on (ADR 0065 §2.1 item 3).
> - **Each Worker reaches its tier's database only through its `HYPERDRIVE` binding**, with query caching off. Deploy CI and ops scripts connect directly, never through Hyperdrive, with a per-tier, per-role connection string `AECI_PG_URL_<TIER>_<ROLE>`. The roles are `app`, `migrator` and `readonly` (AECI-2642). See "Postgres connection strings" in §6.
> - **The production API Worker runs under targeted placement to `aws:us-east-1`** (AECI-839, kept by ruling on 2026-11-02), so the database leg stays in-region. The SSR Worker stays at the edge. Staging and demo have no placement.
> - **The database locale is open.** It is either libc `C` or the built-in `C.UTF-8`, pending PlanetScale's answer on AECI-2596. The one setting is `AECI_PG_LOCALE` (`apps/api/src/db/pg-locale.ts`).
>
> History: on D1, production moved from APAC to ENAM on 2026-10-05 (AECI-839). Runbook: `scripts/ops/2026-10-prod-d1-us-move/README.md`.

Worker `name` (deployed) values in `apps/{web,api}/wrangler.jsonc`:

| Worker | Staging env | Demo env | Production env |
| --- | --- | --- | --- |
| `apps/api` | `aeci-api-staging` | `aeci-api-demo` | `aeci-api-production` |
| `apps/web` | `aeci-web-staging` | `aeci-web-demo` | `aeci-web-production` |
| `apps/agent` (spike) | — (default block `aeci-agent`, see note) | — | `aeci-agent-production` (`workers_dev: true`) |

The SSR Worker (`apps/web`) is the only public ingress. The API Worker (`apps/api`) is reachable only via the SSR Worker's `services.API` binding. This is enforced per environment by matching `services.binding.service` to the API Worker's deployed `name` in the same tier.

> **`apps/agent` is a spike and has only two tiers**, the default wrangler block (`aeci-agent`, still bound to the retired `aeci-api-preview` service until Chris decides its non-prod tier; operator step 1 below) and `env.production`, no staging and no demo. It is **hand-deployed, not deployed by CI** (the PR suite still lints, typechecks and unit-tests it), and it is **not an ingress**: it reads Postgres through its own `HYPERDRIVE` binding, whose config connects as the tier's `readonly` role (AECI-2637), calls the API Worker over the same `services.API` binding pattern, and writes only its own R2 corpus bucket. It has no custom domain; both tiers run on `workers_dev`, so they answer on `aeci-agent.thewbsproject.workers.dev` and `aeci-agent-production.thewbsproject.workers.dev` and are covered by the existing `AECi Non-Prod` Access app's `aeci-*.thewbsproject.workers.dev` destination (`docs/access.md` §1). Its build is Vite, so the deploy reads the **emitted** `dist/aeci_agent/wrangler.json` with `-c` and the tier is chosen by `CLOUDFLARE_ENV` at build time, **not** by `--env`. See `apps/agent/README.md` and ADR 0034.

### Email per tier (AECI-1198)

Every tier shares one Supabase auth project, so every tier can resolve a real user's
address. The API Worker therefore gates outbound email by tier. The rule and its
details live in `docs/email.md` §Tier delivery policy. Staging redirects every app email to
the support inbox (2026-10-09, for the AECI-1103 dress rehearsal), and the subject names
who it was for. Supabase sign-in mail is outside the gate on every tier.

| Tier | `ENV` | Outside recipients | Internal recipients | Subject | Stuck-request email without `LINEAR_API_KEY` |
| --- | --- | --- | --- | --- | --- |
| **Local** | `development` (the top-level `wrangler.jsonc` var) | Suppressed | Sent, if `.dev.vars` holds a Resend key | `[development]` | Skipped |
| **Staging** | `staging` | Sent to `support@aecintegrations.com` instead | Sent to `support@aecintegrations.com` instead | `[staging → {intended recipient}]` | Skipped |
| **Demo** | `demo` | Suppressed | Sent | `[demo]` | Skipped |
| **Production** | `production` | Sent | Sent | Unchanged | Sent |

Internal means an address at `thewbsproject.com` or `aecintegrations.com`, exactly. A
missing or unknown `ENV` counts as non-production. Supabase sign-in mail is outside this
gate, because Supabase sends it itself.

Operator email vars, one value per tier (AECI-1220):

| Var | Staging | Demo | Production |
| --- | --- | --- | --- |
| `SUPPORT_EMAIL` | `support@aecintegrations.com` | `support@aecintegrations.com` | `support@aecintegrations.com` |
| `EMAIL_BCC` | Unset | Unset | Unset |

`SUPPORT_EMAIL` is the one recipient of every operator email. It replaced
`ADMIN_ALERT_EMAIL`, `CLAIM_ALERT_EMAIL`, `FOUNDER_ALERT_EMAIL`, `DATA_QUALITY_EMAIL_TO` and
`ANALYTICS_DIGEST_EMAIL_TO`. `EMAIL_BCC` is off everywhere because the send ledger records
each send and the copies kept personal data after an account deletion. Re-adding it is one
var line per tier in `apps/api/wrangler.jsonc` (`docs/email.md` §Secrets & vars).

The daily analytics digest and the stale-claim alert are `production-only`: staging and demo
suppress them, whatever the recipient. The daily data-quality digest is `production-and-demo`:
production and demo send it, and staging suppresses it. Production sends only on an `error` or
`warn` finding or a check that failed to run. Demo sends only on an `error` finding or a check that failed
(`docs/email.md` §Cron digests).

### Resend delivery webhook per tier (AECI-1222)

`POST /api/webhooks/resend` records what happened to a send after Resend took it
(`docs/email.md` §Delivery webhooks). One Resend team serves every tier, so each tier
records only events tagged with its own tier. The endpoint is registered **by hand in the
Resend dashboard of the Worker team** (the team owning domain `a5c5c0cd…`; `email.md` "Two
Resend teams exist"), once per tier, and each registration has its own signing secret.

| Tier | Endpoint to register | GH secret (pushed as `RESEND_WEBHOOK_SECRET`) | Records | Before registering |
| --- | --- | --- | --- | --- |
| **Local** | none | none, never pushed | nothing: every request 401s | — |
| **Staging** | `https://staging.aecintegrations.com/api/webhooks/resend` | `RESEND_WEBHOOK_SECRET_STAGING` (`deploy.yml`) | `tier:staging` events | Cloudflare Access gates staging. Resend cannot pass it. `access.md` §Resend delivery webhook |
| **Demo** | `https://demo.aecintegrations.com/api/webhooks/resend` | `RESEND_WEBHOOK_SECRET_DEMO` (`promote-to-demo.yml`) | `tier:demo` events | Demo is gated by Access from 2026-10-29 (AECI-1530). The `AECi Demo webhooks (bypass)` app on `/api/webhooks/*` lets Resend through. Check it exists before registering. `access.md` §Resend delivery webhook |
| **Production** | `https://www.aecintegrations.com/api/webhooks/resend` | `RESEND_WEBHOOK_SECRET_PRODUCTION` (`promote-to-prod.yml`), **required** since AECI-1438 | `tier:production` events and the untagged sign-in stream as `auth`, while Supabase SMTP uses a Worker-team key | Set the GH secret first: a promote without it fails |

Operator steps, per tier: register the endpoint with the five delivery events only (no
opens, no clicks), copy its signing secret into the GH secret, then run the next deploy or
promote. On staging and demo the push is warn-and-skip. On production it is required
(AECI-1438). Until it lands, the endpoint answers 401 to everything, which Resend shows as
failed deliveries.

### Stripe secrets per tier (AECI-1499, epic AECI-1339)

Each tier talks to its own Stripe account, so both Stripe secrets are suffixed per tier.
The API Worker reads them as `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`. Both are
**recommended, warn-and-skip, on every tier, production included**, by the 2026-10-28
ruling. A tier is gated by the committed var `STRIPE_CHECKOUT_ENABLED` instead. Production
turned it on December 17, 2026, after the Managed Plan Agreement took effect. `apps/api/src/stripe-secrets-ci.spec.ts` keeps the
three workflows and the four wrangler var blocks in step.

| Tier | Stripe account | GH secrets | `STRIPE_CHECKOUT_ENABLED` |
| --- | --- | --- | --- |
| **Local** | aeci-staging sandbox | none: `.dev.vars`, webhook secret from `stripe listen` (`local-dev.md` §8) | `"true"` |
| **Staging** | aeci-staging sandbox | `STRIPE_SECRET_KEY_STAGING`, `STRIPE_WEBHOOK_SECRET_STAGING` (`deploy.yml`) | `"true"` |
| **Demo** | aeci-demo sandbox | `STRIPE_SECRET_KEY_DEMO`, `STRIPE_WEBHOOK_SECRET_DEMO` (`promote-to-demo.yml`) | `"true"` for sandbox checkout |
| **Production** | live account | `STRIPE_SECRET_KEY_PRODUCTION`, `STRIPE_WEBHOOK_SECRET_PRODUCTION` (`promote-to-prod.yml`) | `"false"` |

**The Dashboard account id (AECI-1951).** `STRIPE_DASHBOARD_ACCOUNT_ID` is a plain wrangler var,
not a secret, declared in all four API var blocks. It holds the tier's sandbox account id
(`acct_…`) so the admin billing tab links a customer at
`https://dashboard.stripe.com/{acct}/test/customers/{id}` (`apps/api/src/lib/stripe-dashboard.ts`).
Production ignores it and links the live account, so its block stays empty. The base and `staging`
blocks hold the aeci-staging sandbox id `acct_1USTpuQn1Dn3MGrP`. The `demo` block holds the aeci-demo
sandbox id `acct_1USTqWH3zp7gNZbr`. Both ids were read from the Stripe Dashboard on 2026-12-04. If a
block is ever empty, that tier links `/test/customers/{id}`, which opens the right customer only when
the operator is signed in to that tier's sandbox. `stripe-secrets-ci.spec.ts` checks
each block declares it, empty or an `acct_` id.

**The key is a restricted key (AECI-1985, 2026-11-20).** Each tier's `STRIPE_SECRET_KEY` is
the account's restricted key (`rk_test_…` or `rk_live_…`), named `aeci-api-staging`,
`aeci-api-demo` and `aeci-api-production` in the Dashboard. It is never the account's full
`sk_` key. A permission the code needs but the key lacks answers `403
more_permissions_required`. Each key carries these 13 permissions:

| Permission | Level | Used by |
| --- | --- | --- |
| Charges and Refunds | Write | Terminate's refund lookup and refund (`GET` and `POST /v1/refunds`) |
| Checkout Sessions | Write | Checkout, and the ban's expire of open sessions |
| Customer Portal | Write | Manage billing in Stripe |
| Customers | Write | Checkout's customer create |
| Subscriptions | Write | The sync's reads, and the ban's cancel at once |
| Payment Intents | Read | Terminate's refund preview (`GET /v1/payment_intents/:id`) |
| Invoices | Read | Terminate's refund preview, and the reconcile |
| Coupons, Events, Prices, Products, Promotion Codes, Webhook Endpoints | Read | Checkout and the reconcile |

Until 2026-11-20 the keys lacked Charges and Refunds and Payment Intents, so every
termination refund failed with `refund lookup http_error 403`. A new Stripe call needs its
permission added on all three keys before it ships.

The Customer Portal configuration ids are committed vars (`STRIPE_PORTAL_CONFIG_ANNUAL`,
`STRIPE_PORTAL_CONFIG_MONTHLY`), one pair per Stripe account. Both configurations must
keep quantity update and plan switching off, and both cancel at period end only, with no
proration (annual since AECI-1516). Staging webhooks cannot arrive: Cloudflare
Access gates staging and Stripe cannot pass it, which is ruled acceptable (`access.md`,
ruled 2026-10-27).

**Operator step (open):** the two staging values are stored in GitHub today under the
unsuffixed names `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`. No workflow reads those
names. Re-set them as `STRIPE_SECRET_KEY_STAGING` and `STRIPE_WEBHOOK_SECRET_STAGING`, then
delete the unsuffixed pair. Until then every staging deploy warns and skips both pushes. It is
step 1 of `docs/runbooks/subscriptions.md` "Turning on Stripe in production".

### Private row threads per tier (AECI-1553)

The committed API var `THREADS_ENABLED` is the release switch for the private row threads
(`STAGE_2_ATTESTATIONS_SPEC.md` §15.16). Only `"true"` turns them on. Absent or any other
value is off: every vendor thread route answers `404 NOT_FOUND`, and `GET /api/vendor/me`
reports `threads_enabled: false`, so the portal shows no thread surface. It is a plain var,
so no secret, no preflight and no web var. `apps/api/src/threads-enabled-vars.spec.ts` pins
the four blocks.

| Tier | `THREADS_ENABLED` |
| --- | --- |
| **Local** | `"true"` |
| **Staging** | `"false"` |
| **Demo** | `"true"` since 2026-12-16 (AECI-2464) |
| **Production** | `"false"` |

Threads are off on every deployed tier for now (Chris, 2026-10-31). Local dev keeps them on so the
feature can be developed and tested.

**Switch-on gates (AECI-1616, counsel Q9 and Q10).** Before any deployed tier turns the switch on,
check all of these. The first three are built:

1. Every thread render shows the warning under its heading (`STAGE_2_ATTESTATIONS_SPEC.md` §15.17).
2. The composer stays disabled behind the first-use acknowledgment, and a first post without one
   answers `409 THREAD_ACK_REQUIRED`.
3. The `/account` deletion section and dialog say that sent messages stay for 2 years with the name
   removed.
4. Production only: the three legal drafts (§15.15) are in force.

Turning it on for a tier is a one-line change to that block's `vars` in `apps/api/wrangler.jsonc`,
then a normal deploy.

### My stack per tier (AECI-2216)

The committed var `MY_STACK_ENABLED` is the release switch for My stack, the reader's private
software list (`docs/MY_STACK_SPEC.md` §1, §12). Both Workers carry it. Only `"true"` turns it
on. Absent or any other value is off:

- **API Worker** (`apps/api/wrangler.jsonc`): every `/api/account/stack` route answers
  `404 NOT_FOUND`, before the session guard (AECI-2474).
- **SSR Worker** (`apps/web/wrangler.jsonc`, AECI-2474): `/account/stack` renders the not-found
  page with a 404, no page renders an `aec-stack-*` element, and the page carries no
  `window.__AECI_MY_STACK__`, so the browser never asks for the list.

It is a plain var, so no secret and no preflight. `apps/api/src/lib/my-stack.spec.ts` pins the
API's four blocks. `apps/web/src/my-stack-enabled.spec.ts` fails when any web block differs from
the same API block.

| Tier | `MY_STACK_ENABLED` (both Workers) |
| --- | --- |
| **Local** | `"true"` |
| **Staging** | `"true"` |
| **Demo** | `"true"` since 2026-12-16 (AECI-2464) |
| **Production** | `"false"` |

**Switch-on gate.** Demo went on 2026-12-16 by Chris's ruling, the day its step A text took effect. Production stays off until the step A legal text (AECI-2215, the
Privacy Policy and Terms sentences in `MY_STACK_SPEC.md` §12) is live on that tier. Turning it on
is one PR that changes the tier's block in both `wrangler.jsonc` files and the API spec's
assertion, then a normal deploy of both Workers.

**Flipping it and the edge cache.** The switch shapes cached HTML: with it on, `/products` and
the taxonomy pages carry the empty `aec-stack-browse-filter` host and the
`window.__AECI_MY_STACK__` script, and with it off they carry neither. That is tier state, not
visitor state, so it is allowed in cached HTML (`CACHE_STRATEGY.md` §6.1). A flip needs no
manual purge as things stand. Changing a var is a new Worker version, and each version is its own
cache namespace (`CACHE_STRATEGY.md` "Deploy behavior"), so the web deploy starts an empty cache.
One case needs a purge: if `cross_version_cache` has been turned on for the SSR Worker, cached
pages outlive the deploy and keep the old state. Then purge the tier's whole SSR cache after both
deploys, with `POST /admin/purge` and the body `{ "purgeEverything": true }`
(`CACHE_STRATEGY.md` §5).

While the two Workers' deploys are apart, the browser falls back to the API's answer, and a
`404` hides everything. Turning it on with the web Worker deployed first can show the
`/account/stack` heading until the API's `404` arrives. Deploy the API Worker first to avoid that.

### Legal publish per tier (AECI-1688)

The committed API var `LEGAL_PUBLISH_ENABLED` is the switch for `POST /api/admin/legal-versions`,
the publish on `/admin/legal` (`ADMIN_PANEL_SPEC.md` §5.22), and for its notice re-send
`POST /api/admin/legal-versions/:id/notice` (AECI-1620). Only `"true"` turns it on. Absent or
any other value answers `409 LEGAL_PUBLISH_DISABLED`, and `GET /api/admin/legal-versions` reports
`publish_enabled: false`, so the page keeps Publish off and says why. It is a plain var: no secret,
no preflight, no web var. `apps/api/src/wrangler-legal-publish.spec.ts` pins the four blocks.

| Tier | `LEGAL_PUBLISH_ENABLED` |
| --- | --- |
| **Local** | `"true"` |
| **Staging** | `"true"` |
| **Demo** | `"true"` |
| **Production** | `"true"` |

Demo and production were `"false"` until the release that sets the first effective date
(AECI-2479), which turned both on after the AECI-2480 staging rehearsal. The reason is the
acceptance screen (AECI-1677): once a published version's effective moment passes, every claimed
vendor's writes are blocked until an owner seat accepts. The change-notice email (AECI-1620) has
shipped, so a publish now tells vendors before that moment. Production mirrors demo, so both flip
together, and `apps/api/src/wrangler-legal-publish.spec.ts` is edited in the same change.

**The PDF workflow.** `.github/workflows/legal-pdf.yml` (dispatch only, from `main` only, `CICD_PLAN.md` §11a-ter)
prints one version and uploads it to `aeci-uploads-<env>` at `legal/<slug>/v<version>.pdf`. It
runs in the `<env>` GitHub environment, so a production run waits for the `production` reviewer.
It needs `CLOUDFLARE_API_TOKEN` with `Workers R2 Storage: Edit` and `CLOUDFLARE_ACCOUNT_ID`, the
pair `deploy.yml` uses. It refuses to overwrite an object that exists.

### Browser report check per tier (AECI-1715)

The committed API var `BROWSER_EVIDENCE_ENABLED` is the server's half of the browser report
switch. It does two things. It turns on both API writers: the `ran` on a `browser-spa` insert
and the `POST /api/page-views/browser-evidence` UPDATE (AECI-1713). With it off, the endpoint
still answers 204 and writes nothing. It also tells the `browser_evidence_coverage` data-quality
check that this tier captures the report (`docs/runbooks/alerts.md` "Browser evidence
coverage"). The browser's half is the SSR Worker's var of the same name (AECI-1714). The API
cannot read the web var, so it carries its own copy. Only `"true"` counts. Absent or any other
value writes nothing and reports the check *Skipped*. It is a plain var: no secret, no preflight.

| Tier | API `BROWSER_EVIDENCE_ENABLED` |
| --- | --- |
| **Local** | `"true"` |
| **Staging** | `"true"` |
| **Demo** | `"true"` |
| **Production** | `"true"` |

Production was `"false"` until Privacy Policy 1.2 was in force. AECI-1715 turned it on after 1.2
took effect on 2026-12-16, deployed at `fcaab679` on 2026-12-17, 05:56 UTC. Change it only in the
same change as the web var. `apps/api/src/wrangler-browser-evidence.spec.ts` pins the four API blocks, and fails
any block where the web Worker declares the var with a different value.

### Ownership receiver per tier (AECI-1418, AECI-1427)

The API Worker sends each vendor's ownership record to the review app
(`REVIEW_APP_PROMOTE_API.md` §4d) through the `aeci-ownership-sync-{env}` queue, which the
same Worker produces and consumes. Each tier needs the queue and two Worker secrets. The
queue is created by the idempotent `create_queue` step in each deploy workflow. The secrets
are pushed from per-tier GH secrets.

**Production requires both secrets (AECI-1427, ruling D4 of 2026-10-20).** A production
promote fails in its preflight when either GH secret is empty. It fails again after deploy
if the live Worker lacks either name. Staging and demo stay warn-and-skip.

| Tier | Queue | GH secrets (pushed as `REVIEW_APP_OWNERSHIP_URL` / `_TOKEN`) | Receiver |
| --- | --- | --- | --- |
| **Local** | `aeci-ownership-sync-local` (Miniflare, inside `wrangler dev`) | none. Set both in `apps/api/.dev.vars` only to point at a local mock | none by default: every delivery is `unconfigured` |
| **Staging** | `aeci-ownership-sync-staging` (`deploy.yml`) | `REVIEW_APP_OWNERSHIP_URL_STAGING`, `REVIEW_APP_OWNERSHIP_TOKEN_STAGING`: **leave unset** | none. The review app has only a production receiver. Staging stays `unconfigured`, warn-and-skip |
| **Demo** | `aeci-ownership-sync-demo` (`promote-to-demo.yml`) | `REVIEW_APP_OWNERSHIP_URL_DEMO`, `REVIEW_APP_OWNERSHIP_TOKEN_DEMO`: **leave unset** | none, by ruling D5 (2026-10-20). Demo stays `unconfigured`, warn-and-skip. The push step stays so a later ruling needs no workflow change |
| **Production** | `aeci-ownership-sync-production` (`promote-to-prod.yml`) | `REVIEW_APP_OWNERSHIP_URL_PRODUCTION`, `REVIEW_APP_OWNERSHIP_TOKEN_PRODUCTION`: **required** | the review app's production receiver (AECI-1412), base URL `https://review.aecintegrations.com/api/ownership` |

The production base URL is the review app's custom domain. Never use its workers.dev host.
Cloudflare Access fronts that host, so every `PUT` would be refused before the receiver
sees it. The consumer appends `/vendors/{vendorId}` to the base.

Without both secrets a tier acks every message as `unconfigured`, writes its
`ownership_sync_deliveries` row and logs a warning. Nothing retries. That is expected on
staging and demo. The token is a random value that the review app also stores. It is not
`REVIEW_APP_TOKEN`.

**Record schema per tier (AECI-1413).** The consumer reads the plain wrangler var
`REVIEW_APP_MIRROR_SCHEMA` to pick the record it sends: `"2"` sends the v2 content mirror,
anything else sends v1. It is `"2"` in the `production` block of `apps/api/wrangler.jsonc`
since AECI-1455 (2026-10-27), when the review receiver v2 went live there. It stays `"1"` in
the local, staging and demo blocks. A receiver answers 400 to a shape it does not know, and
the consumer treats a 400 as permanent, so an early `"2"` would drop every message. The same
flag gates the content-edit hook (`dispatchMirrorSync`): on `"1"` a vendor or admin edit
enqueues nothing, because the
`vendor_edit` and `admin_edit` reasons are not in the v1 receiver's vocabulary either.
`wrangler-ownership-sync.spec.ts` pins the value in every block. Flipping production is a
reviewed change to that file.

**Operator checklist: rotating the production pair.** Production was provisioned and
backfilled on 2026-10-22 (4 of 4 delivered, HTTP 200). Use this to rotate the token or to
recover a deleted secret. The CI deploy token already carries Queues edit, so the queue
needs no manual step. Generate the token and give the same value to the review app's
production receiver. Then set both GH secrets. `gh secret set` prompts for each value:

```bash
openssl rand -hex 32
gh secret set REVIEW_APP_OWNERSHIP_URL_PRODUCTION
gh secret set REVIEW_APP_OWNERSHIP_TOKEN_PRODUCTION
```

The next production promote pushes them. Then confirm the Worker holds both names from
`apps/api`:

```bash
pnpm exec wrangler secret list --env production
```

To re-send vendors after a rotation, use the production form in `docs/runbooks/catalog.md`
"Ownership records not reaching the review app". It needs Chris's go-ahead on the day.

### Bing Webmaster Tools ingest per tier (AECI-821)

The weekly `search-ingest` job has a Bing lane. It reads Bing Webmaster Tools (BWT) with an
API key and writes the `search.bing.www.*` keys to `metrics_daily` (`ADMIN_PANEL_SPEC.md`
§5.24.10). It needs two things. On 2026-12-10 Chris confirmed the `BWT_API_KEY` secret is on
`aeci-api-production`. On 2026-12-16 he read the registered site from BWT as
`https://www.aecintegrations.com/`, with the trailing slash. AECI-936 set `BWT_SITE_URL` to that
value in the production block, so the lane runs on production from the next promote. Staging and
demo hold neither, so the lane skips there.

| Name | Kind | Staging | Demo | Production |
|---|---|---|---|---|
| `BWT_API_KEY` | Worker secret, from GH secret `BWT_API_KEY_PRODUCTION` | Not pushed | Not pushed | Pushed by `promote-to-prod.yml`, warn-and-skip when empty |
| `BWT_SITE_URL` | Plain var in `apps/api/wrangler.jsonc` | Unset | Unset | `https://www.aecintegrations.com/` (AECI-936) |

Unset, either one skips the lane. The heartbeat still fires as
`aeci.search_ingest.run{engine:bing,outcome:skipped}`, and `job_runs.detail.bing.reason` says
which: `no_creds`, `no_site_url`, or `site_url_not_www`. The last means the var names a host
other than `www.aecintegrations.com`. The lane refuses it because every key names the `www.`
host.

**The key is user-wide and read-write.** Bing issues one key per Microsoft account. It works for
every site that account can see, and it can call BWT's write methods. A dedicated Microsoft
account, added as a user on the site, limits the damage of a leak. The code never logs it.

**Operator steps, in run order.**

1. Decide which Microsoft account holds the key. A dedicated account added to the BWT site is
   the safer choice.
2. Sign in to Bing Webmaster Tools as that account. Open the site picker and copy the site URL
   exactly as BWT shows it.
3. Generate the key: Settings, then API Access, accept the terms, then Generate API Key. Copy it
   once.
4. Store the key as the GitHub secret `BWT_API_KEY_PRODUCTION`. `gh secret set` prompts for the
   value.
5. **The trace gate is cleared (AECI-2075, 2026-11-26).** The key travels in the request URL
   as `?apikey=`. A staging span read showed that Cloudflare's stored traces drop an outbound
   call's query string, because every observability block sets `redact_query_string: true`.
   Do not remove that setting from `apps/api/wrangler.jsonc`. `bwt-secrets-ci.spec.ts` fails
   if any block drops it. Nothing else to do in this step.
6. Set `BWT_SITE_URL` to the URL from step 2 in the production `vars` block of
   `apps/api/wrangler.jsonc`, and merge it. Done in AECI-936. `bwt-secrets-ci.spec.ts` pins
   the value and keeps it off the other tiers.
7. Run `promote-to-prod`. It pushes the key and deploys the var.
8. After the next Sunday 22:00 UTC run, open `/admin/system`. The `search-ingest` row's
   `detail.bing` should read `outcome: ok`, with each call `ok`.

```bash
gh secret set BWT_API_KEY_PRODUCTION
```

To rotate the key, delete it in BWT, generate a new one, and repeat steps 4 and 7. The old key
stops working at once, so the next run reads `failed` until the new key is pushed.

## Promotion model

```
local → staging (auto on merge to main) → demo (manual) → production (manual)
```

- **No per-PR deploy.** The preview tier (AECI-79) was retired on 2026-10-10 (AECI-1268). Every PR runs lint, typecheck, unit tests, a local E2E and axe pass against a `dev:bound` server. Human review happens on staging after merge.
- **Staging**: the review surface and the tier that runs the `staging_*` Algolia indexes (local dev and the Lighthouse run read them too). Deployed by `.github/workflows/deploy.yml` `deploy-staging` job on every push to `main`, gated by `vars.STAGING_ENABLED`.
- **Staging refresh**: `.github/workflows/refresh-staging.yml` (AECI-77), `workflow_dispatch` only. It migrates and redeploys. It copies no data. Copying a tier's data onto staging or demo is the separate `tier-copy` workflow (AECI-2637).
- **Demo**: deployed by `.github/workflows/promote-to-demo.yml`, `workflow_dispatch` with an optional `commit_sha` input. Left blank, it promotes whatever staging is running (AECI-879 removed the typed `confirm=PROMOTE` box; the dispatch is the confirmation). Verifies **staging** is at the SHA, passes the Lighthouse gate (below), then deploys the demo tier (GH Environment `demo`; no required reviewer unless you add one). The light sibling of promote-to-prod — it touches no Supabase (demo shares the prod Supabase project, which production owns), only the demo database, queues, Workers and Algolia.
- **Production**: deployed by `.github/workflows/promote-to-prod.yml` (AECI-78), `workflow_dispatch` with an optional `commit_sha` input. Left blank, it promotes whatever demo is running. The human step is the approval: the `production` GH Environment lists Chris as its required reviewer (AECI-1239), so the deploy job waits for that approval. There is no typed confirm input. Verifies **demo** (the immediate upstream tier) is at the SHA before promoting.

There is intentionally **no auto-deploy to demo or production** — both are deliberate `workflow_dispatch` buttons.

> **Branch model (ADR 0019; updated 2026-09-03).** Production is live and `main` is the **only** line — the long-lived `stage-2` integration branch merged into `main` at the Stage 2 dark launch and was retired (`docs/CICD_PLAN.md` §10). Staging auto-tracks `main`, which means **staging is always a prod candidate**. Applying a fix to live prod is the ordinary flow: branch from `main` → PR → squash-merge → staging auto-deploys → `promote-to-demo` → `promote-to-prod`, each with `commit_sha` blank to ship what the tier above runs. Because the promote buttons also take an **arbitrary** `commit_sha` (gated only on the SHA being live one tier up), no workflow change was needed.
>
> **What changed at the merge, and it mattered for D1 (history, 2026-09-03).** Keeping Stage 2 off `main` used to be what kept prod's D1 from receiving a Stage 2 migration. That shield is gone: migrations `0021`–`0028` are on `main`, so **staging took them at the merge and prod takes them at the next `promote-to-prod`** (forward-only). Preview used to take them at the merge too (AECI-828); that tier is retired. `0027_powerful_killraven` recreates the `integrations` table and carries `claims` + `attestations` through `__carry_*` tables — take a row census of all three before and after on every tier. `main`'s `0000`–`0020` were byte-identical on both branches, so nothing already applied was rewritten.
>
> **A second destructive recreate lands the same way (2026-09-13, AECI-891).** Migration `0033` recreates **`claims`** to add the third anchor column, and `attestations` cascades from it — roughly 1,872 rows of each in production. Same drill as `0027`: census `claims` and `attestations` before and after on every tier, and do not promote past a tier whose counts moved. `docs/migrations.md` §3.3a.

## PR previews (retired 2026-10-10, AECI-1268)

The per-PR preview tier is gone. Chris ruled on 2026-10-10 to review on staging instead, for humans and for Algolia. `pr-preview.yml` is deleted, and `deploy.yml` lost `migrate-preview` and the two parked preview-URL jobs (`e2e-tests-preview`, `integration-runner-preview`). Required checks are unchanged. E2E and axe still run on every PR against a local `dev:bound` server.

What the tier was: per-PR Workers `aeci-web-pr-<N>` and `aeci-api-pr-<N>`, the shared API Worker `aeci-api-preview`, the D1 database `aeci-app-preview`, the R2 bucket `aeci-uploads-preview`, two KV namespaces, the Workflow `aeci-promote-preview` and the `preview_*` Algolia indexes. The remote resources still exist until Chris deletes them, one at a time, from **Operator steps after merge (AECI-1268)** below. There is no orphan-detection audit any more. The per-PR Worker leftovers are step 3 of that checklist.

What replaced it:

- **Local dev** runs the top-level block of each `wrangler.jsonc` with no `--env`. Its `ENV` is `development`. It carries the PostHog vars, so local still reports to `aec-integrations-dev` (525793), now with `env=development`.
- **The top-level API block keeps the old names** `aeci-uploads-preview`, both KV ids and `aeci-promote-preview`. They are local-only names, kept so existing `.wrangler/state` carries over. A `--remote` call against the top-level block fails once the remote resources are gone. That is intended. Its `HYPERDRIVE` id is all zeros: `wrangler dev` connects the binding to the workspace's local Postgres database through `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`, which `pnpm dev:agent` sets (`docs/local-dev.md` §1a).
- **Local SSR is uncached.** The top-level web block has no `exports` cache block. Native Workers Cache runs on staging, demo and production (AECI-1443).
- **Search** reads `staging_*` from local and from the Lighthouse run. The docs search box reads `staging_docs` locally when `apps/web/.dev.vars` holds a search key. Nothing local ever writes it: `push-docs.mjs` accepts only `staging|production`, and only CI runs it without `--dry-run`. `AlgoliaEnv` has no `preview`, and `indexPrefixForEnv` folds `development`, and any label that is not staging, demo or production, onto `staging`. See `docs/SEARCH_RANKING.md` and the Algolia write guard in `docs/CICD_PLAN.md` §7.5.
- **Review on staging.** Staging tracks `main`, so a change is reviewed after it merges. Migrations that have not landed on `main` cannot be exercised on any deployed tier. The PR-level schema drift check (`drift-check.yml`) still covers migration safety.

## Refresh-staging runbook

The [`refresh-staging.yml`](../.github/workflows/refresh-staging.yml) workflow (AECI-77) **applies pending staging Postgres migrations, redeploys the staging Workers and smoke-tests them**. It must be dispatched from `main`; any other ref fails the first step, because the migrate step would land a branch's unmerged migrations on the shared staging database (AECI-2069). It was **gutted with the Supabase-Postgres app DB decommission (AECI-278)**: it no longer does any `pg_dump` / `pg_restore` / `supabase db push` / GRANT-RLS re-assert. It copies no data. Per [ADR 0017](./adr/0017-single-supabase-auth-project-across-environments.md) it **never touches the auth schema** either — auth is one shared project across all environments, and the test accounts are seeded into the shared auth project out of band (see "Test accounts" / `scripts/seed-staging-users.sql`).

**Copying app data onto staging or demo is a separate operation, the [`tier-copy`](../.github/workflows/tier-copy.yml) workflow (AECI-2637).** It replaced the retired `apps/datatool` Worker. It is dispatch-only, from `main` only, and a dry run unless `apply` is ticked. It runs three steps:

1. `ops:tier-copy`: a data-only `pg_dump` of the source tier, replayed onto the destination in one transaction. The source connects as its `readonly` role and the destination as its `migrator` role. Production is never a destination: the input has no production option, the script refuses it, and the `tier-copy` GitHub environment holds no production write secret. The saved software list tables (`stack_*`) are never copied (`MY_STACK_SPEC.md` §4 rules 2 and 9). Log tables arrive empty.
2. `ops:algolia-full-reindex` on the destination, with `apply` and `refresh` ticked.
3. A purge-everything of the destination's edge cache, with `apply` and `refresh` ticked.

The destination must carry the same migrations as the source, or the copy's preflight refuses. Run the destination's migrate first. The secrets are listed in the workflow's header.

Trigger the redeploy from the GitHub Actions UI:

1. Repo → Actions → **refresh-staging** → **Run workflow** → branch `main` → **Run workflow**.
2. No inputs, no approval gate. The `staging-refresh` GH Environment is configured with no reviewers because the workflow is idempotent.
3. Concurrency group `refresh-staging` queues overlapping clicks rather than cancelling — a second press while the first is still running just waits, it does not stomp.

What happens, in order:

1. Fail unless dispatched from `main`. Checkout `main`; install pnpm + Node.
2. Apply pending Postgres migrations and upsert the three reference seeds on the staging database via `apps/api/scripts/pg-migrate.ts --env staging --apply`, as the `migrator` role (`AECI_PG_URL_STAGING_MIGRATOR`, which must be set in the `staging-refresh` environment too). Usually a no-op, because `deploy.yml` already migrated on the push. It matters when that push's migrate step failed.
3. Deploy `aeci-api-staging` then `aeci-web-staging` via `wrangler-action`, passing `--var COMMIT_SHA:${{ github.sha }} --var DEPLOYED_AT:<shared timestamp>` per the AGENTS.md non-negotiable.
4. Smoke test `https://staging.aecintegrations.com/api/health` with Cloudflare Access headers; then via `scripts/verify-version.sh` poll until **both** `/api/version` (API Worker) and `/_version` (SSR Worker, AECI-92) report the workflow's commit SHA (60-second budget). `/api/version` is proxied raw to the API Worker, so on its own it can't catch a stale SSR deploy.

**When to press it:**
- You want staging running the latest `main` SHA.

**Common failure modes:**

| Failure | Where | What it means / what to do |
| --- | --- | --- |
| `must be dispatched from main` | First step | The run was started on another branch. Re-run it with the branch set to `main`. |
| `Still failing after 5 attempts` | Apply Postgres migrations | The database refused connections five times. Nothing deployed. Read the error above the retry lines. A SQL error in a migration fails at once, without retries. |
| Smoke test times out at 60s | Smoke step | Worker deploy completed but propagation lagging, or the Cloudflare Access service token (CF_ACCESS_CLIENT_ID/SECRET) rotated. Check `docs/access.md` §2. |
| Staging data looks stale / empty | (not this workflow) | App data is not copied here. Run the `tier-copy` workflow with source `production` and destination `staging`. |

## Drift check (PR-time)

The [`drift-check.yml`](../.github/workflows/drift-check.yml) workflow (AECI-264) is the PR-time **schema-vs-migrations** gate for the **Postgres app database** (ADR 0065, AECI-2619). It runs on every PR that touches `apps/api/src/db/schema.ts`, `apps/api/drizzle.config.ts`, `apps/api/migrations-pg/**`, or itself. The archived SQLite migrations in `apps/api/migrations-sqlite-archive/` are not checked. Most PRs skip it entirely thanks to the `paths:` filter — you'll only see it on schema-changing work.

**What it does:**

1. `pnpm install --frozen-lockfile`, then `pnpm --filter @aeci/api db:generate` (drizzle-kit generate). drizzle-kit reads the TS schema (`apps/api/src/db/schema.ts`) and writes Postgres SQL into `apps/api/migrations-pg/`. It needs no database.
2. Fails if `git status --porcelain -- apps/api/migrations-pg` is non-empty afterwards, that is, `schema.ts` produced a migration that isn't committed. New untracked files are caught (porcelain, not `git diff`).
3. Applies every migration to an empty throwaway embedded Postgres (`scripts/pg-baseline-check.ts`) and fails on any statement error.

**When it fails — how to fix:**

Drift means you edited `apps/api/src/db/schema.ts` but didn't generate + commit the migration. Fix locally:

```bash
git checkout <your-branch>
pnpm --filter @aeci/api db:generate    # drizzle-kit writes the new migration SQL + snapshot
git add apps/api/migrations-pg         # includes meta/_journal.json + the snapshot
git commit -m "chore: generate migration for schema.ts change"
git push
```

The drift-check job will re-run on the new commit and pass.

**Drift, recap.** `drift-check.yml` (this PR-time workflow) is the **only** schema-drift gate now. It guards the **Postgres app schema** (`schema.ts` ↔ `apps/api/migrations-pg/`). The former Supabase Postgres `schema.prisma` drift gate (`scripts/prisma-drift-check.sh`, run by `refresh-staging.yml`) and the post-promote Postgres drift check were **deleted with the Postgres-app-DB decommission (AECI-278)**; there is no Postgres schema/RLS drift gate anymore.

**Re-running manually.** To reproduce the PR-time check on your laptop:

```bash
pnpm --filter @aeci/api db:generate
git status --porcelain -- apps/api/migrations-pg   # empty output = no drift
```

That's the literal check CI runs.

## Promote-to-demo runbook

The [`promote-to-demo.yml`](../.github/workflows/promote-to-demo.yml) workflow promotes a staging-verified SHA to the **demo** tier (`demo.aecintegrations.com`), gated by Cloudflare Access from 2026-10-29 (AECI-1530). Its smoke steps already send the `aeci-gh-actions` service-token headers. It is the light sibling of promote-to-prod: demo shares the prod Supabase project (which production owns), so this workflow touches **no Supabase**: no `supabase db push`, no RLS gate. It only provisions the demo queues, applies the **demo database's** Postgres migrations, deploys the `aeci-{web,api}-demo` Workers, pushes the demo Worker secrets, smoke-tests `demo.aecintegrations.com`, and runs the blocking crawler check against it (AECI-840).

1. Repo → Actions → **promote-to-demo** → **Run workflow**. Leave "Use workflow from" on `main`. A run from any other branch fails in its first step.
2. `commit_sha`: leave it blank to promote whatever staging is running now. `scripts/resolve-promote-sha.sh` reads it from staging's `/api/version` and `/_version` and refuses if the two disagree, for example mid-deploy. To pin a commit instead, paste its full 40-char SHA. There is no confirmation word to type. The run title shows the pasted SHA or `(what staging runs)`, and the job summary names the commit chosen.
3. Leave `override_lighthouse` off. See "The Lighthouse gate" below for when to use it.
4. Click **Run workflow**.

What happens, in order: refuse a run not dispatched from `main` → pick the commit (blank `commit_sha` = staging's SHA, else a pasted SHA must be 40 lowercase hex chars), and check that an override has a reason → preflight required secrets → assert **staging** is at the SHA (both Workers, with Access headers) → the Lighthouse gate → (GH Environment `demo`) provision `aeci-*-demo` queues → apply the demo database's Postgres migrations and the three reference seeds (`apps/api/scripts/pg-migrate.ts --env demo --apply` as the `migrator` role, `AECI_PG_URL_DEMO_MIGRATOR`; it retries transient connection errors only) → deploy API then SSR (`--env demo`) → push demo Worker secrets (warn-and-skip for the non-critical ones) → smoke-test `demo.aecintegrations.com` (both Workers at SHA + `/api/health` db:ok) → apply demo Algolia index settings → the blocking crawler check (`scripts/check-ssr-listings.sh` with the Access service token, AECI-840) → auto-rollback both demo Workers on a smoke failure (the crawler check does not trigger it). The `demo` GH Environment has no required reviewer by default (add one to gate it). It allows deployments from `main` only, so a run dispatched from another branch cannot reach the deploy job. Demo is a showcase, so Algolia/email/analytics secrets are warn-and-skip. The `/api/health` gate (a `SELECT 1` through the `HYPERDRIVE` binding must answer `db:ok`) and the crawler check are both fail-closed.

### The Lighthouse gate

Lighthouse no longer runs on every merge to `main`. It runs nightly at 09:00 UTC and here. The result is a commit status named `lighthouse` on the SHA. `docs/CICD_PLAN.md` §11c has the full design.

| What the SHA carries | What the promote does |
| --- | --- |
| `lighthouse: success`, verified | Passes at once. The `Lighthouse gate (look up)` job summary links the run that measured it. Verified means the status links to a `lighthouse.yml` or `promote-to-demo.yml` run on `main`, checked through the runs API. |
| `lighthouse: success`, not verifiable | Measures the SHA now, as below. A missing link, a run from another workflow or branch, or an API error never passes the gate. |
| No status, `pending`, or `error` | Measures the SHA now. This adds about 6 minutes, or about 12.5 minutes for a commit whose Lighthouse config predates sharding. The measurement appears as `Lighthouse gate (measure)` jobs inside the promote run: three shard jobs, then the job that posts the status (AECI-2030). |
| `lighthouse: failure` | Measures again. An old failure may have been a flake. Only the fresh result decides. |
| `override_lighthouse` set | Skips the measurement. The reason goes to the job summary and the log. |

If the fresh measurement fails, the promote stops before the `demo` environment. Nothing is deployed. Read the failing assertions in the measure job log. Fix forward, merge, and promote the new SHA.

Use the override only when you have decided to ship past a known Lighthouse miss. Examples: an infra outage blocks the measurement, or the miss is already tracked and accepted. `override_reason` must say why. An empty reason fails the promote in `pre-promotion-checks`. Production needs no second gate: `promote-to-prod` requires demo to be at the SHA.

## Promote runbook

The [`promote-to-prod.yml`](../.github/workflows/promote-to-prod.yml) workflow (AECI-78) is the only way prod gets new code. **It promotes from the demo tier** (chain: staging → demo → production), so promote a SHA to **demo** first via [`promote-to-demo.yml`](#promote-to-demo-runbook). Trigger it from the GitHub Actions UI:

1. Repo → Actions → **promote-to-prod** → **Run workflow**. Leave "Use workflow from" on `main`. A run from any other branch fails in its first step.
2. `commit_sha`: leave it blank to promote whatever demo is running now. `scripts/resolve-promote-sha.sh` reads it from demo's `/api/version` and `/_version` and refuses if the two disagree. To pin a commit instead, paste its full 40-char SHA.
3. Click **Run workflow**.
4. When `pre-promotion-checks` goes green, open the run. Its summary shows the SHA production runs now, the SHA this promote ships, and a compare link. Read it, then click **Review deployments** → **Approve and deploy** on `deploy-prod-workers`. This approval is the one human step (AECI-1239).

What happens, in order:

- **Pre-promotion checks (unattended, ~2 min)** — `pre-promotion-checks` job. First it refuses a run not dispatched from `main`. GitHub runs the workflow file at the dispatched ref, so another branch could carry an old gate. Then it picks the commit: a blank `commit_sha` resolves to the SHA both demo Workers report, and a pasted one must be a full 40-char lowercase hex SHA (a short SHA, a branch name, or an uppercased SHA is rejected here rather than failing further down). Later steps and the deploy job read the chosen SHA from the job's `sha` output. It then runs `scripts/require-secrets.sh` (refuses to promote — **before** the approval gate — if a required prod secret is missing), then via `scripts/verify-version.sh` asserts the **demo** SHA matches the chosen SHA on **both** `demo.aecintegrations.com/api/version` (API Worker) and `/_version` (SSR Worker, AECI-92) — demo is behind Cloudflare Access since 2026-10-29 (AECI-1530), so the service-token headers are required — refusing to continue unless both match. `/api/version` is proxied raw to the API Worker, so on its own it can't catch a stale SSR deploy. Last, it writes the approver's summary: production's current SHA (best-effort, `unknown` if unreadable), the chosen SHA, and a compare link.
- **Approval pause** — the `deploy-prod-workers` job enters the `production` GH Environment, whose required reviewer is Chris (AECI-1239). It blocks **before any mutation** (queue, database, deploy) and the UI shows "Waiting for review" until Chris approves. Rejecting it, or letting it time out, ships nothing.
- **After approval (~5 min)**: provisions the prod scheduled-job queues, records the time just before the migration, then applies the **app DB's pending Postgres migrations** and upserts the three reference seeds (`apps/api/scripts/pg-migrate.ts --env production --apply --allow-production`). It connects directly as the `migrator` role (`AECI_PG_URL_PRODUCTION_MIGRATOR`, a `production` environment secret), not through Hyperdrive. This step is the one place CI passes `--allow-production`. The taxonomy cache tags are purged later, after the SSR deploy. This is the **only** data migration: auth is the single shared Supabase project (ADR 0017), maintained out of band, so the promote touches **no** Supabase. There is no `supabase db push` and no RLS gate.
- **Worker deploys** — API first (`aeci-api-production`), SSR second (`aeci-web-production`). Each `wrangler deploy` line passes `--var COMMIT_SHA:${{ needs.pre-promotion-checks.outputs.sha }} --var DEPLOYED_AT:<shared timestamp>` per the AGENTS.md non-negotiable, then pushes the Worker runtime secrets.
- **Deploy marker + smoke** — the PostHog marker (`scripts/ci/posthog-deploy-marker.sh`, AECI-640), best-effort — a project annotation plus a queryable `deployment` event carrying `env`/`service`/`version`/`deploy_kind`. The prod rollback path emits a PostHog marker too, with `deploy_kind: auto_rollback`. Then via `scripts/verify-version.sh` + `scripts/verify-health.sh` polls until **both** `https://www.aecintegrations.com/api/version` (API Worker) and `/_version` (SSR Worker, AECI-92) report `sha: "<input>"` **and** `/api/health` is `db:ok`. (It polled the internal `prod.aecintegrations.com` until AECI-807 retired that hostname; the smoke step still passes the Access service-token headers, which are inert on a public host and mean re-gating production behind Access would need no workflow change.) Fails after a 60-second budget; a smoke failure auto-rolls-back both Workers.
- **Crawler check** (AECI-840) — after the Algolia steps, `scripts/check-ssr-listings.sh https://www.aecintegrations.com` asks whether five listing pages ship product links in the raw HTML. Exit 1 fails the promote at once. Exit 2 (a page never answered) is retried 3 times first. It does **not** trigger the auto-rollback. `CICD_PLAN.md` §9.2.

**After the promote: steps the release itself may need (AECI-1650).** The workflow runs no data step besides migrations and the taxonomy seed. Check the promoted range for these before you close the release:

| The promoted range… | Run, before the next 04:00 UTC data-quality run, to avoid one page |
| --- | --- |
| changes what `buildOwnershipRecordV2` puts in the ownership record, or how its `recordHash` is computed (`REVIEW_APP_PROMOTE_API.md` §4d) | The full ownership re-send, dry run then `--apply`: `docs/runbooks/catalog.md` "Turning on the v2 ownership mirror". Then check the newest `ownership_sync_deliveries` rows are `delivered` / `200`. |

Skipping the re-send costs one page, not days. The first 04:00 UTC run after the deploy counts every owned vendor in `review_mirror_drift`, which is `error` severity and pages. Since AECI-1651 that same run re-sends every vendor whose review copy is stale, as `backfill`, so the next day's run reads 0 with no operator step. Before AECI-1651 nothing re-sent on its own: AECI-1633 shipped on 2026-11-06 without the re-send, and the check read 4 for two days until AECI-1650 ran it on 2026-11-09.

**Recovering from a bad promote.** Worker code rolls back automatically on a smoke failure, or by hand: `wrangler rollback --env production` against `apps/api` and `apps/web` (docs/CICD_PLAN.md §6.1). The app DB is **not** auto-restored. It is PlanetScale Postgres, and its point-in-time restore reaches back about **2 days**, not D1's 30 (ADR 0065 §4.2). Decide promptly. A restore creates a **new** database, so Hyperdrive must be repointed at it before the Workers see the restored data. The failure summary in the run names the migration step's outcome and the time just before the migration. Follow `docs/runbooks/postgres-restore-repoint.md` in order. Every write after the restore point is lost.

**Before you restore, list the deletions to replay.** A restore brings back rows deleted after the restore point, including saved software lists that their owners or an employer deleted. Follow the re-run of recorded deletions after a restore in `docs/runbooks/legal.md` (AECI-2220, `MY_STACK_SPEC.md` §11.2). Its first step reads the audit log, so it must run before the restore.

Auth lives in the single shared Supabase project (ADR 0017) and is **not** touched by the promote — recover it via a Supabase point-in-time restore only if ever needed.

**Common failure modes.** Re-runs are **job-scoped**: `Re-run failed jobs` re-runs only the failed job and its dependents, preserving the original inputs and the `pre-promotion-checks` job's chosen SHA, and a re-run of `deploy-prod-workers` re-enters the `production` approval gate. So a `pre-promotion-checks` failure costs one ~2-min job, not a full promote. There is no step-level resume — see `CICD_PLAN.md` §13.4 for why that is sufficient here.

| Failure | Where | What it means / what to do |
| --- | --- | --- |
| `[production] REFUSING to deploy — required secret(s) missing: …` | `pre-promotion-checks` | A required prod GH Actions secret is unset/empty; `scripts/require-secrets.sh` lists every missing one at once. Set them (Settings → Secrets and variables → Actions) and re-run — nothing was deployed and no DB was touched. |
| `demo is not at <sha> on both Workers (API + SSR), refusing to promote` | `pre-promotion-checks` | Demo's `/api/version` (API Worker) and/or `/_version` (SSR Worker) don't match the chosen SHA; `scripts/verify-version.sh` logs the actual per-Worker SHAs. Promote the SHA to demo first (`promote-to-demo`), or change the input. |
| `Apply Postgres migrations (production)` fails | `deploy-prod-workers` | The migration runner failed. A missing `AECI_PG_URL_PRODUCTION_MIGRATOR`, a refused connection after 5 attempts, or a SQL error. Runs after approval but **before** the Worker deploys, so no Worker shipped. A failed migration rolls back with every other pending one. A seed that fails after the migrations leaves the new schema live. Read the failure summary, fix, and re-run. |
| Deployed but `/api/version` or `/_version` doesn't return the new SHA within 60s | `deploy-prod-workers` | Wrangler deploy completed but propagation hasn't caught up, or the SSR deploy failed half-way (a stale `/_version` with a current `/api/version` is exactly the AECI-92 case the dual check catches). The smoke failure auto-rolls-back both Workers; inspect the deploy step logs. |
| `pnpm algolia:apply-settings` exits non-zero | `deploy-prod-workers`, **after** the smoke gate | **The release is live and healthy** — this step runs after smoke and sits outside the auto-rollback guard (which fires only on `steps.smoke.outcome == 'failure'`), so nothing was reverted. Do **not** re-run the whole promote to retry one `setSettings`. Re-apply directly: `pnpm algolia:apply-settings --env production` (needs `ALGOLIA_APP_ID` + `ALGOLIA_ADMIN_KEY`). |
| `Listing pages on <host> are a dead end for crawlers` | `deploy-prod-workers` / `deploy-demo-workers`, the crawler check | **The release is live and was not rolled back.** Read the script's table in the step log. `FAIL (HTTP 403 …)` is usually Cloudflare, not the app: find the layer with `waf-rate-limits.md` §6.4 and §3b. `renders the error message` or `no product links` is the AECI-746 regression: roll back by hand (`CICD_PLAN.md` §6.1). `redirected off-host` means the Access service token is missing or wrong. |
| `Listing pages on <host> never answered after 3 attempts` | same | Nothing was checked. Re-run the script by hand against the host. |

### Request indexing by hand (Google) — work the `/admin/reindex` worklist

**Google discovery is a manual step, and since AECI-946 it is a manual step off a list rather
than out of memory.** Open `/admin/reindex`, work down it until Google's quota stops you, and
click Done on each row as you go. The nav badge on **Operations** carries the depth, so an
unworked backlog is visible from any admin screen.

This section used to say "after a promote that adds or materially changes public pages,
remember which URLs those were". That was undelegated, unmonitored **and invisible**. The
invisible part is fixed; the other two are not, and are not going to be.

**Why it is manual.** The two search engines are fed by different channels, deliberately:

| Engine | Channel | Automated? |
|---|---|---|
| Bing / Yandex | IndexNow, buffered into `indexnow_queue` and sent once a day, highest tier first (AECI-236, rebuilt in AECI-826, second writer added in AECI-944 and plan-gated in AECI-1186, daily since AECI-1136; `*/20` before; every URL it sends is logged in `recrawl_submissions` since AECI-1183). Since AECI-1476 the request leaves from a GitHub Actions runner at 00:20 UTC (`indexnow-send.yml`), because IndexNow refused the shared Worker egress IPs; the 00:05 cron only expires and counts | **Yes, once a day.** Every submission the old per-promote design made across 2026-09-07..09 returned HTTP 429 — 23 of 23. On the 20-minute drain, prod for 2026-09-22..28 showed `aeci.indexnow.submit{outcome:ok}` only on the first tick after 00:00 UTC, which is why the drain is now daily. From 2026-10-13 Bing refused even the daily request, reading the list as spam, so since AECI-1130 a hub or facet page goes out only when its list of entries changes and a URL accepted in the last 7 days is deferred. A probe from a GitHub runner was then accepted the same day the Worker was refused, which moved the send off the Worker (AECI-1476, ADR 0025) |
| Google | Queued into `gsc_recrawl_queue`, inspected daily by the `gsc-inspect` cron (AECI-1236), then Search Console → **URL Inspection → Request Indexing** | **Half.** The machine knows what needs doing and closes rows Google has already re-crawled. A person requests the rest |

Google's Indexing API is documented for `JobPosting` and `BroadcastEvent` only, so the AECI-263
ping submitted URLs that were discarded on arrival; **AECI-747 deleted it** (`STAGE_1_SPEC.md`
§20.2). Nothing replaced it, because nothing can. ADR 0031 records why the answer was a ranked
worklist rather than a second automated push or a drain cron. The sitemap plus the crawlable hub
pages (AECI-746) are the passive discovery path; Request Indexing is the only way to make Google
look *now*.

**The procedure.** Since AECI-1236 the daily `gsc-inspect` cron (`0 13 * * *`, after Google's
Pacific-midnight quota reset) does the first pass for you. It asks the read-only URL Inspection
API about each row and deletes the ones Google re-crawled after the page last changed. It tags the
rest, and the screen shows what Google said in the **Google says** column. Every cleared row is
listed in one `reindex.auto_cleared` audit row per batch. It needs `GSC_SA_KEY_JSON` on the
production API Worker. Without the key it skips and the list is as long as before.
[`docs/runbooks/gsc-reindex.md`](./runbooks/gsc-reindex.md) is the operational runbook. Its step 0
runs `scripts/gsc-reindex-triage.mjs`, a manual fallback that does the same check on demand, or
when the cron has not run. It clears through the same audited Done call as the screen. The steps
below are what is left.

1. Open **`/admin/reindex`**. Rows arrive most important first. Ordering is not client-selectable,
   because a worklist whose order you can change is a worklist whose top row is no longer the
   right next action.
2. Open Search Console and select the **`aecintegrations.com` Domain property**.
3. Copy the top row's URL and paste it into the **URL inspection** bar. The stored value is
   already absolute, because a Domain property spans several hosts and will not guess one.
4. If it reports "URL is not on Google", click **Request Indexing**. If it reports the URL is
   already indexed, request it anyway. The row is still here because the daily inspection could not
   show that Google saw the latest change. The **Google says** column gives the reason.
5. Click **Done** on that row. A dialog asks what happened. Choose "Requested indexing in Search
   Console" if you clicked Request Indexing, or "Cleared without a request" if the quota ran out
   or the page is gone (AECI-1185). Either answer **deletes** the row rather than flagging
   it, so an empty screen means genuinely nothing is pending rather than nothing you have not
   already dismissed. Nothing is lost: a later edit to the same page queues a fresh row.
6. Stop when Google stops accepting requests. What is left below the cut is, by construction, the
   lowest-value work on the list.

**Which URLs are worth a request? The list already decided.** Rows carry a tier, assigned from
the event that queued them by an exhaustive map (`apps/api/src/lib/gsc-recrawl-priority.ts`). The
ranking is a diagonal over what kind of page it is and how much it changed.

| Tier | What it is |
|---|---|
| 1 | A new product page |
| 2 | A new vendor page, or a material change to a product page |
| 3 | A new pair page, a newly published trade page, or a material change to a vendor page |
| 4 | A change to an existing pair page, or any minor edit |

**Nothing is filtered out, and tier 4 may never be reached.** That is the design rather than a
shortfall. A filter would be silently lossy, because you would never see what a rule decided to
discard, so a wrong rule would be undetectable. Ranking keeps everything and spends the quota
top-down. Two things follow. Hub pages like `/products` are **never** queued for Google, because
Google re-crawls them constantly anyway and a slot spent there is a slot not spent on a page
Google has never seen. And nothing ages a row out, unlike the IndexNow buffer's seven-day sweep,
because a row dropped from this list is work no human ever saw.

**The quota is real and Google does not publish the number.** There is a per-property daily
ceiling on Request Indexing. Observed behaviour here: a light week uses a handful of requests, and
a heavy session — working through a conference's worth of vendors — can hit the cap outright. When
it is hit the console says so; stop and continue the next day. Do not treat the ceiling as a
number to plan against, because Google changes it without notice. **This ceiling is the reason the
ordering exists.** Ranking a list only matters when you cannot finish it.

**The failure mode this step carries.** It is undelegated and unmonitored. Nothing but a person
does the Search Console half, and nothing goes red if they stop. What has changed is that the
omission is now *visible*: the Re-index badge in the Operations panel climbs, and `/admin/reindex` shows how old the
oldest row is. There is deliberately no alert on queue depth, and `docs/runbooks/alerts.md` records why
that was declined rather than forgotten. The slow, indirect signal is still the Googlebot
sitemap-coverage figure in
[`POST_LAUNCH_MONITORING.md`](./POST_LAUNCH_MONITORING.md) §3a-bis, which the weekly read (§2a of
the same doc) names.

## Local dev: running the API Worker (Postgres)

> DRAFT for the Postgres move (AECI-2594, AECI-2631), pending the go ruling AECI-2600.

The API Worker reaches the application database through its **`HYPERDRIVE` binding** via Drizzle over `pg`. In local `wrangler dev` / `pnpm dev:bound`, wrangler connects that binding straight to this workspace's database on the one shared local Postgres server, from `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`. No remote database is involved. `docs/local-dev.md` §1a is the operator guide.

### The local database is auto-created, migrated and seeded

You don't point a connection string at anything. `pnpm dev:agent` and `pnpm dev:conductor` start the shared server if it is down, create this workspace's database if it is missing, and export the connection env. The API's `dev:preview` then runs `db:setup:local`, which applies `apps/api/migrations-pg/` and the seeds (taxonomy reference data and a sample catalog). To do it by hand:

```bash
pnpm --filter @aeci/api db:setup:local
```

Each workspace has its **own** database (`aeci_<folder>_<hash>`), so local writes never touch staging, another workspace, or prod.

### What this means day to day

Running the app locally renders real seeded data and you can freely exercise write paths (`POST /api/promote`, review/moderation flows, page-view inserts) against your isolated local database. Read it with `pnpm --filter @aeci/api db:psql:local` or `db:local-pg query`. Supabase is only involved for **Auth** (set `SUPABASE_URL` + the anon key in `.dev.vars`; see "Local dev: Supabase auth" below). The `supabase start` stack is not in the app database path.

### Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `/api/health` returns 500 `{ ok:false, db:"error" }` | The local database wasn't migrated/seeded, the shared server is down, or `wrangler dev` started without the Hyperdrive variable | Run `pnpm --filter @aeci/api db:setup:local`, then restart `pnpm dev:agent`. `pnpm --filter @aeci/api db:local-pg status` shows the server. |
| **Every page** returns "Page Not Found" — including `/` — even though both Workers booted and print no error | The SSR → API **service binding is unresolved**: `env.API (aeci-api) … [not connected]`. Every SSR route that resolves data over the binding fails, so the whole site 404s. Both Workers can be listening and the binding still be down — the dev **registry** is what's missing an entry, not the process | See "The service binding is `[not connected]`" below |

### The service binding is `[not connected]`

This is the highest-cost local failure to misread, because the browser symptom
(site-wide "Page Not Found") looks like a routing or build bug, while the only
real signal is one line in the Worker log. It also silently breaks **first-ever
sign-in**: `/auth/callback` cannot reach `POST /api/auth/profile/ensure`, so after
three attempts it signs you out and lands you on
`/auth/login?error=profile_unavailable` (AECI-770). Before AECI-770 the ensure was
non-fatal and left you signed in with no `profiles` row (AECI-765).

**Diagnose** — one of:

```bash
grep "env.API" <your dev log>
curl -s http://localhost:8790/api/health
```

A healthy binding logs `env.API (aeci-api) … local [connected]` and the
curl returns `{"ok":true,"db":"ok",…}`. A broken one returns the raw string
`Worker "aeci-api" not found. Make sure it is running locally.` — note
that is **not** JSON, which is itself the tell.

If the string names `"dev-registry-proxy"` instead of `"aeci-api"`, the registry is fine. That
one followed a `workerd` crash restart on wrangler older than 4.156. A restart clears it, but
the registry was not the cause. See [`local-dev.md`](./local-dev.md) §3.2a (AECI-2066).

**Fix.** Kill the pair, clear this workspace's registry, and restart:

```bash
pkill -9 -f "$PWD"
rm -rf .wrangler/registry
pnpm dev:agent
```

Then **wait** before concluding it failed again: the entry can take ~20 s to
appear after `Ready on http://localhost:<api port>`, and the SSR Worker logs
`[not connected]` first and `[connected]` second. Re-run the `curl` rather than
trusting the first log line.

Why it happens: the registry is keyed by **worker name**, and `dev:bound` gives
each workspace its own via `WRANGLER_REGISTRY_PATH=$PWD/.wrangler/registry`. A
crashed or SIGTERM'd API Worker can leave the directory holding only the
`aeci-web` entry, and nothing re-registers it until a restart. Orphaned `workerd`
processes from a previous session are the usual trigger — check with
`lsof -nP -iTCP -sTCP:LISTEN | grep workerd`.

## Local dev: Supabase auth (Phase 5)

AECI-193 wired Supabase Auth into both Workers. To exercise it locally against
the **single shared auth project** (`ktuhnlypztujpsseujzx`, ADR 0017):

> **AECI-765 (2026-09-02).** Sign-in had never worked locally in any workspace:
> `apps/web/.dev.vars` carried no Supabase config at all, and `apps/api/.dev.vars`
> pointed `SUPABASE_URL` at `dmbygwupskttzsvfzluq` — a **deleted** project (DNS
> NXDOMAIN) — while the keys beside it belonged to the live one. Both are fixed,
> and the fix propagates: Conductor copies `**/.dev.vars*` from
> `~/Documents/dev/apps/aec-integrations` into every new workspace, so that
> checkout is the one to keep correct.

1. **`.dev.vars` setup.**
   - `apps/web/.dev.vars`: set `SUPABASE_ANON_KEY`. This is the only value that is
     genuinely required — `SUPABASE_URL` is a committed wrangler `var` in every
     env block of `apps/web/wrangler.jsonc` and `dev:preview` runs the top-level block (no `--env`),
     so it binds without you; set it anyway to keep the file self-describing.
     `SUPABASE_ANON_KEY` is a **secret with no `vars` fallback**, so locally it can
     only come from this file, and without it the SSR Worker injects no
     `window.__AECI_SUPABASE__` and `/auth/login` renders "Sign-in is temporarily
     unavailable" with both buttons disabled.

     **Where to get the key:** copy the `SUPABASE_ANON_KEY` already sitting in
     `apps/api/.dev.vars`. It is the legacy `eyJ…` JWT form, and its decoded claims
     are `{"ref":"ktuhnlypztujpsseujzx","role":"anon"}` — the live shared project,
     valid to 2036. **Nothing in the repo inspects key format**
     (`supabase-bootstrap-inject.ts` passes it opaquely to `@supabase/ssr`), so the
     newer `sb_publishable_…` form works equally well; fetching one needs an
     interactive `supabase login` first, then
     `supabase projects api-keys --project-ref ktuhnlypztujpsseujzx`. Either way the
     key **must belong to `ktuhnlypztujpsseujzx`** — the static CSP `connect-src`
     (`apps/web/src/server/seo-headers.ts`) is pinned to that exact host.

     Leave `SUPABASE_TEST_USER_*` / `SUPABASE_VENDOR_TEST_USER_*` **empty** here. In a
     Conductor workspace the keychain sets them in the environment, which beats
     `.dev.vars` (AECI-2064, `local-dev.md` §9). They are **never** Worker bindings.
   - `apps/api/.dev.vars`: set the same `SUPABASE_URL` (the API Worker reads it
     for JWKS + issuer). It needs **no** anon key to verify tokens. Leave
     `SUPABASE_SERVICE_ROLE_KEY` **empty** — see the warning at the end of this
     section; that URL now names the project backing production.

2. **Sign in as yourself in a browser, and reach `/admin/*` (AECI-765).** This is
   the path for eyeballing a gated surface locally; steps 3–5 below are the
   headless/`curl` path and the e2e personas.

   **a. Boot on an allow-listed port.** Magic-link and OAuth redirects are built by
   Supabase and honoured **only** if they match the project's Redirect-URL
   allow-list; otherwise Supabase silently falls back to the project's Site URL
   (`https://demo.aecintegrations.com`) and your local link takes you to the wrong
   host. Only `http://localhost:8788/**` and `http://localhost:8790/**` are
   allow-listed (see "Deployed Supabase Auth: redirect-URL configuration" below).
   `dev:agent` scans upward from 8790 in twos, so a **second** agent workspace lands
   on 8792 and silently loses the redirect. Run `pnpm dev:agent` and check the port
   it prints; if it isn't 8790, free 8790 (`lsof -nP -iTCP -sTCP:LISTEN | grep
   workerd`) or add `http://localhost:*/**` to the allow-list in the dashboard.

   **b. Confirm the config actually reached the browser** before sending any email:

   ```bash
   curl -s http://localhost:8790/auth/login | grep -o '__AECI_SUPABASE__'
   ```

   A hit means the bootstrap script is injected and the sign-in buttons are live. No
   hit means `SUPABASE_ANON_KEY` is still missing from `apps/web/.dev.vars` — go back
   to step 1 rather than debugging Supabase.

   **c. Sign in** at `/auth/login` with a magic link. The `/auth/callback` handler
   exchanges the code and calls `POST /api/auth/profile/ensure`, which
   creates your `profiles` row as `role='reviewer'`. If that call fails the
   callback signs you out with `?error=profile_unavailable`. At this point `/account`
   works and `/admin` still 404s — correct, and the next step is what fixes it.

   **d. Find your Supabase user id** (the JWT `sub`, which is also the `profiles` PK):

   ```bash
   pnpm --filter @aeci/api db:local-pg query "SELECT id, display_name, role FROM profiles"
   ```

   Yours is the row that is not one of the two seeded `E2E Test …` fixtures.

   **e. Make it stick.** Put that id in `LOCAL_ADMIN_USER_ID` in
   `apps/api/.dev.vars` — **and in the same file in
   `~/Documents/dev/apps/aec-integrations`**, which is what Conductor copies into
   every future workspace. Then:

   ```bash
   pnpm --filter @aeci/api db:grant-admin:local
   ```

   `scripts/grant-local-admin.ts` upserts a `role='admin'` row for that id and is
   the **last step of `db:seed:local`**, so from now on every `pnpm dev:agent` in
   every workspace re-grants it automatically. It **always exits 0** — unset,
   malformed, or a database failure each print a line and move on, because a
   non-zero exit there would take the dev server down over a local-convenience
   grant. Reload `/admin` and it renders.

   Why this dance rather than editing `seed/auth-fixtures.sql`: those two ids are
   the shared e2e personas (`test@` / `vendor@`), they are load-bearing in CI, and
   they are committed. Your own id is per-human and belongs in the gitignored file.

   `/vendor/*` will still 404 for you — a `vendor_admin` role and a non-null
   `vendor_id` are a separate, single-valued grant (§8.3(3): one role per account),
   and `requireVendor()` rejects site admins.

   **f. A vendor seat for a second account.** Sign in locally with a different
   account, read its id with the query in step d, and put it in
   `LOCAL_VENDOR_USER_ID` in `apps/api/.dev.vars` (and in the Conductor copy root).
   `LOCAL_VENDOR_SLUG` picks the vendor and defaults to `autodesk`. Then:

   ```bash
   pnpm --filter @aeci/api db:grant-vendor:local
   ```

   `scripts/grant-local-vendor.ts` upserts `role='vendor_admin'`, that vendor's id
   and `seat_owner = true`. It runs right after the admin grant at the end of
   `db:seed:local`, always exits 0, and refuses an id equal to
   `LOCAL_ADMIN_USER_ID`, which it would otherwise demote. Sign in as that account
   and `/vendor` opens the vendor's portal. The unauthenticated alternative is still
   `/preview/vendor-dashboard`.

3. **Mint a session.** From `apps/web`:
   ```bash
   node --env-file=.dev.vars scripts/mint-dev-session.mjs
   ```
   It signs in the test user and prints the JWT header (confirm `alg: ES256`),
   the raw access token, and a ready-to-paste `Cookie:` header. The session
   lasts 1h — re-mint when it lapses.

   This is also the **no-email fallback for step 2**: the printed cookies are
   byte-identical to browser ones (the `@supabase/ssr` storage adapter does the
   encoding and chunking), so pasting them into DevTools → Application → Cookies
   for `http://localhost:8790` gives you a signed-in browser without a magic link
   and without depending on the redirect allow-list. The `sub` it prints is that
   account's user id — use the admin fixture's session, or your own credentials if
   you have a password on the account.

4. **curl smoke** (boot the stack with `pnpm dev:agent`; note the printed web
   port, e.g. `8790`):
   ```bash
   # 401 without a session, non-cacheable:
   curl -is http://localhost:8790/auth/whoami
   # 200 { ssr, api } with the minted cookie (proves the full chain):
   curl -s  http://localhost:8790/auth/whoami -H "Cookie: <minted cookie>"
   # Direct API: 401 without / 200 with the bearer token:
   curl -s  http://localhost:8790/api/auth/whoami -H "Authorization: Bearer <token>"
   ```
   An unprovisioned Worker (no `SUPABASE_ANON_KEY`) returns `503
   auth_not_configured` instead of 401 — distinct on purpose.

5. **Authed console-health e2e (AECI-235).** `apps/web/e2e/authed-console.spec.ts`
   reuses the same mint recipe to visit the four auth-gated Phase 5 pages
   (`/account`, `/admin`, `/admin/reviews`, `/products/:slug/review`) with a real
   admin session and assert zero console errors. To run it locally, the **test user
   must be the admin** `test@thewbsproject.com`. The credentials come from the
   Conductor keychain (AECI-2064, `local-dev.md` §9); `playwright.config.ts` falls back
   to `apps/web/.dev.vars` only for a key the environment lacks. The admin role is
   re-read from the **`profiles`** table on every API request, so the admin's
   `role='admin'` profile (`apps/api/seed/auth-fixtures.sql`, keyed to that account's
   Supabase user id `519f1e77-6e60-440e-81a9-3354d06be0b6`) must be seeded — `dev:bound`
   → `db:seed:local` does this automatically. If the account is ever recreated, re-mint
   it and update the id in `auth-fixtures.sql` to match the new `sub`. The spec **skips**
   (never fails) when the
   creds/anon key are absent or sign-in fails. In CI it stays skipped until the
   `SUPABASE_TEST_USER_EMAIL` / `SUPABASE_TEST_USER_PASSWORD` GH secrets are set (see
   "Secrets"); the `deploy.yml` Playwright step already passes them through.

   **Vendor persona (AECI-522).** `apps/web/e2e/vendor-dashboard.spec.ts` drives the
   Stage 2 `/vendor` portal with a **second** minted persona — the `auth-session.ts`
   mint is parameterized (`mintSessionCookies(baseURL, 'vendor')`). It needs a real
   `vendor_admin` account (`SUPABASE_VENDOR_TEST_USER_EMAIL` /
   `SUPABASE_VENDOR_TEST_USER_PASSWORD`) with a `role='vendor_admin'` **and a non-null
   `vendor_id`** profile row — seeded in `apps/api/seed/auth-fixtures.sql`, anchored to the
   `...061` fixture vendor (`fixture-procore-technologies`, which carries a
   `product_vendors` link so the dashboard has an owned product). The profile `id` in that
   file **is** the vendor account's real Supabase `sub` (`e1a8f812-…`); if the account is
   recreated, re-mint and update it. Same skip-when-unconfigured posture; local dev gets
   the pair from the Conductor keychain (`local-dev.md` §9). **Remaining manual step** (one-time): set the two
   `SUPABASE_VENDOR_TEST_USER_*` GH secrets to activate the gate in CI (the `deploy.yml`
   Playwright step already passes them through, warn-and-skip when absent).

6. **`SUPABASE_URL` override for local-stack RLS specs.** The API Worker runtime
   `SUPABASE_URL` points at the shared auth project, but the PostgREST/RLS
   integration suites can run against a **local** `supabase start` stack by
   overriding per-invocation — a shell-set var beats `dotenv -e .dev.vars`:
   ```bash
   SUPABASE_URL=http://127.0.0.1:54321 \
   SUPABASE_ANON_KEY=<local anon> SUPABASE_SERVICE_ROLE_KEY=<local secret> \
   pnpm --filter @aeci/api test:integration
   ```

> ⚠️ **Never run service-role admin-API specs against the shared dev project.**
> Any integration spec (or the CI lane's mint step) that creates/deletes real
> `auth.users` via the admin API must run only against a throwaway local
> `supabase start` stack. Keep `SUPABASE_SERVICE_ROLE_KEY` empty in
> `apps/api/.dev.vars` (specs that need it self-skip) and supply it **only** in a
> local-stack override like the one above.

## Deployed Supabase Auth: redirect-URL configuration (dashboard)

Magic-link and Google-OAuth links are built by Supabase, not by us. Our browser
client passes `emailRedirectTo = <origin>/auth/callback?...` (`auth.service.ts`),
but **Supabase only honours that value if the URL matches the project's
"Redirect URLs" allow-list**; otherwise it silently falls back to the project's
**Site URL**. So a project left at the Supabase defaults
(`site_url = http://localhost:3000`, no real redirect URLs) makes every deployed
magic link **point at localhost** — even though the request came from staging.

> `supabase/config.toml` `[auth].site_url` / `additional_redirect_urls` configure
> only the **local `supabase start` stack**. They do **not** reach the deployed
> project — the dashboard (Authentication → URL Configuration) is the source of
> truth. Per **[ADR 0017](./adr/0017-single-supabase-auth-project-across-environments.md)**
> there is now **one** shared auth project, so it must allow-list **every** origin
> across all environments (there is no per-env split inside one project).

**Shared auth project `ktuhnlypztujpsseujzx`** (serves local dev + staging + demo + production):
- **Redirect URLs** (wildcards allowed; `/**` covers `/auth/callback?…`):
  - `https://demo.aecintegrations.com/**` — production
  - `https://staging.aecintegrations.com/**` — staging
  - `https://*.thewbsproject.workers.dev/**` — Workers.dev SSR origins, now only `aeci-agent`, plus the retired `aeci-datatool` until it is deleted (kept since the 2026-10-04 account move; the per-PR preview origins that needed it were retired 2026-10-10, AECI-1268, and step 10 of the operator checklist removes the preview entries; see [ADR 0036](./adr/0036-move-to-the-wbs-project-cloudflare-account.md). The old `https://*.aec-integrations.workers.dev/**` entry can go once the old account is deleted)
  - `http://localhost:8788/**` and `http://localhost:8790/**` — local dev (primary + agent workspaces; `globalThis.location.origin` is the SSR port)
  - `https://aecintegrations.com/**` — the public launch domain, when it lands
- **Site URL**: `https://demo.aecintegrations.com` — the deployed fallback (only used when a request omits/​mismatches `emailRedirectTo`).

After editing the allow-list, re-request the magic link — the email's `redirect_to`
should now carry the staging callback, not localhost. No deploy is needed (it's
project config, not a Worker secret).

## Deployed Supabase Auth: email templates (dashboard)

Like the redirect allow-list above, the auth email bodies are **dashboard state**.
`supabase/config.toml`'s `[auth.email.template.*]` blocks configure only the local
`supabase start` stack; Authentication → Emails is the source of truth for the deployed
project, and nothing in CI can see it.

There are **two** slots to fill, not one, and they must hold identical content:

| Slot | Fires when | Holds |
|---|---|---|
| Authentication → Emails → **Magic Link** | the address already exists in `auth.users` | `docs/email-templates/magic-link.html` |
| Authentication → Emails → **Confirm signup** | the address has never been seen | the same file, verbatim |

Subject on **both**: `Sign in to AEC Integrations`.

`/auth/login` offers one button for both cases (`signInWithOtp` with
`shouldCreateUser: true`), so a divergence here means first-time and returning users get
materially different email from the same click. That was live until **AECI-984**; see
`docs/email.md` §"Two templates, one file" for the full reasoning, including why turning
Confirm email off is the wrong fix.

Also confirm **Email OTP Expiration** is `3600`. The template states "60 minutes" in
prose and that number is not derived from anything — if the dashboard value changes, the
email starts lying.

Verify the setting that selects the slot (read-only, anon key, no deploy needed):

```bash
curl -s "https://ktuhnlypztujpsseujzx.supabase.co/auth/v1/settings" -H "apikey: $SUPABASE_ANON_KEY"
```

`mailer_autoconfirm: false` means Confirm email is on and **both** slots are live.

One shared project serves every tier (ADR 0017), so editing either template edits
**production** immediately. There is no staging copy to rehearse on.

## Deployed Supabase Auth: Google OAuth provider (dashboard)

> **DONE — verified 2026-09-10 (AECI-850).** The Google provider **is enabled** on
> the shared project, and Google sign-in works on staging, demo and production.
> It also works **locally on ports 8788 and 8790**: `GET /auth/v1/authorize?provider=google`
> returns `302 → accounts.google.com` carrying a real `client_id`, which it cannot
> do while the provider is off. The "Unsupported provider" 400 below is history,
> kept as the diagnosis recipe. **The one local trap that remains is the port** —
> see the allow-list above, and the warning `scripts/dev-launch.sh` now prints when
> `dev:agent` lands anywhere other than 8788/8790.

The redirect-URL allow-list above governs where Supabase is *allowed to send the
user back*; it is **independent** of which OAuth providers are *enabled*. Magic
link can work perfectly while Google is off. If the Google provider is not enabled
on the shared project, `auth.service.ts`'s `signInWithOAuth({ provider: 'google' })`
fails immediately — before any redirect — with:

```
{"code":400,"error_code":"validation_failed","msg":"Unsupported provider: provider is not enabled"}
```

Because there is **one** shared auth project (ADR 0017), enabling Google there
turns it on for every environment at once (and leaving it off breaks Google in
every environment at once). Provider config, like redirect URLs, does **not** live
in `supabase/config.toml` for the deployed project — the dashboard is the source of
truth. Two dashboards, done once:

1. **Google Cloud Console** (create the OAuth client):
   - APIs & Services → OAuth consent screen → configure (External; add the app name,
     support email, and the `aecintegrations.com` authorized domain).
   - APIs & Services → Credentials → **Create Credentials → OAuth client ID** →
     **Web application**.
   - **Authorized redirect URI** — add **exactly one**, the shared project's Supabase
     callback (Google only ever redirects back to Supabase; the app origins live in
     the "Redirect URLs" allow-list above, **not** here):
     `https://ktuhnlypztujpsseujzx.supabase.co/auth/v1/callback`
   - Copy the generated **Client ID** and **Client Secret**.
2. **Supabase Dashboard** (`ktuhnlypztujpsseujzx`) → **Authentication → Providers →
   Google**:
   - Toggle **Enable Sign in with Google** on.
   - Paste the **Client ID** and **Client Secret** from step 1. **Save**.

**Verifying without a browser.** The provider's enabled/disabled state is
answerable with one request, no session and no Google account needed. A disabled
provider returns a 400 body; an enabled one returns a 302 whose `Location` carries
the Google `client_id`:

```bash
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' \
  "https://ktuhnlypztujpsseujzx.supabase.co/auth/v1/authorize?provider=google&redirect_to=http%3A%2F%2Flocalhost%3A8790%2Fauth%2Fcallback&apikey=$(grep '^SUPABASE_ANON_KEY=' apps/web/.dev.vars | cut -d= -f2-)"
```

Note this checks the **provider**, not the redirect allow-list: `/authorize`
echoes back whatever `redirect_to` you hand it and only validates the value later,
at the provider callback. So a 302 here does not prove your port is allow-listed.

No Worker deploy is needed — it's project config, not a Worker secret. Verify from
`/auth/login` on any origin already in the redirect allow-list (e.g. `localhost:8788`
or staging): "Sign in with Google" should now reach the Google consent screen and
land back on `/auth/callback` with a session (watch `aeci.auth.signin{method:google}`
in PostHog, per `docs/OBSERVABILITY.md`). If it still 400s with "provider is not
enabled", the toggle didn't save or `SUPABASE_URL` is pointed at a different project
than the one you edited.

## Deployed Supabase Auth: Microsoft and LinkedIn providers (dashboard)

> **Status, 2026-12-03 (AECI-2251, AECI-2252).** Both providers are **on** in the shared
> project. `provider=linkedin_oidc` and `provider=azure` both returned 302 on 2026-12-03.
> Azure redirects to `login.microsoftonline.com/common`. Microsoft publisher verification
> is **not yet done**: Entra answered "temporary problem with the service" on 2026-12-03,
> so the consent screen still shows the app as unverified until it is retried.

The login page offers Microsoft, LinkedIn and Google (`docs/AUTH_AND_RLS.md` §3.1c).
Like Google, both new providers live in the Supabase dashboard of the one shared
project (ADR 0017), not in `supabase/config.toml`. The `[auth.external.azure]` and
`[auth.external.linkedin_oidc]` blocks in `config.toml` are disabled and exist only for
the local stack. Turning a provider on in the dashboard turns it on for every
environment at once. A button whose provider is off fails before any redirect with the
same 400 as the Google section above.

### Microsoft Entra app registration

Register one app in the Microsoft Entra admin center (App registrations → New
registration), owned by The WBS Project tenant.

1. **Supported account types:** "Accounts in any organizational directory and personal
   Microsoft accounts". Work accounts and personal accounts both need to sign in.
2. **Redirect URI:** platform **Web**, exactly
   `https://ktuhnlypztujpsseujzx.supabase.co/auth/v1/callback`. For a local Supabase
   stack also add `http://127.0.0.1:54321/auth/v1/callback`.
3. **Token configuration → optional claims.** Add `email` and `xms_edov` on the **ID
   token**, and `xms_edov` on the **access token**. `xms_edov` says whether Microsoft
   has verified the email. Without it Supabase treats any email Microsoft returns as
   verified. Microsoft lets a tenant admin set an email that was never verified, so
   this is the nOAuth account-takeover path: a stranger's unverified address is linked
   onto an existing account that uses the same address. Do not skip this step.
   Confirmed 2026-12-07 by Chris, read-only: `email` on the ID token, and `xms_edov` on
   the ID and access tokens, for Entra ID users only. The seat-grant check (AECI-2405,
   `docs/AUTH_AND_RLS.md` §3.2) refuses a work or school login whose `xms_edov` is not true.
4. **API permissions:** Microsoft Graph delegated `openid`, `profile` and `email`. The
   default `User.Read` can be removed, because the sign-in requests only the three scopes
   above and we read no Graph data. If the first real Microsoft sign-in fails after its
   removal, add it back and record why here.
5. **Publisher verification.** Enroll in the Microsoft AI Cloud Partner Program, verify
   `aecintegrations.com` in the tenant, set it as the app's publisher domain, then mark
   the publisher verified with the Partner Global Account (PGA) ID. Without it the
   consent screen says "Unverified", and tenants that allow only verified publishers
   block the sign-in outright.
6. **Client secret.** Create one with a 12-month lifetime and copy the **Value** at once
   (it is shown once). Rotate with two slots: create the new secret while the old one
   is still valid, paste the new Value into Supabase, verify a Microsoft sign-in, then
   delete the old secret. Put a reminder in the calendar one month before expiry.

| Secret | Expires | Rotation owner | Last rotated |
|---|---|---|---|
| Microsoft client secret | 2027-12-03 (created 2026-12-03, 12 months). Renewal: AECI-2357, due 2027-11-13 | Chris | 2026-12-03 (first secret) |

An expired secret turns Microsoft sign-in off with no deploy and no alert on the
secret itself. It shows as a spike of `aeci.auth.signin{method:microsoft,reason:provider_failed}`
(`docs/runbooks/alerts.md`, "Auth sign-in error-rate spike").

### LinkedIn app

1. Create the app at the LinkedIn developer portal on **The WBS Project company page**.
   A page admin must verify the link between the app and the page.
2. Products tab: add **Sign In with LinkedIn using OpenID Connect**.
3. Auth tab: Authorized redirect URL
   `https://ktuhnlypztujpsseujzx.supabase.co/auth/v1/callback`. Privacy policy URL
   `https://www.aecintegrations.com/legal/privacy`.
4. Scopes: `openid profile email` only. Ask for nothing else.
5. A member can revoke access at Settings › Data privacy › Other applications ›
   Permitted services. Their next sign-in asks for consent again.

### Supabase dashboard

`ktuhnlypztujpsseujzx` → **Authentication → Providers**:

- **Azure:** enable, paste the Entra **Application (client) ID** and the secret
  **Value**. Leave **Azure Tenant URL blank**, which means the `common` endpoint
  (work and personal accounts). A tenant-specific URL would lock out everyone else.
- **LinkedIn (OIDC):** enable, paste the LinkedIn **Client ID** and **Client Secret**.
- Leave "Allow users without an email" **off** on both. A sign-in that shares no email
  must fail with `provider_failed`, because the account is keyed on the email.

**Verifying without a browser.** Same request as the Google section, with the provider
changed. A 302 means the provider is on. A 400 "provider is not enabled" means it is off.

```bash
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' \
  "https://ktuhnlypztujpsseujzx.supabase.co/auth/v1/authorize?provider=azure&redirect_to=http%3A%2F%2Flocalhost%3A8790%2Fauth%2Fcallback&apikey=$(grep '^SUPABASE_ANON_KEY=' apps/web/.dev.vars | cut -d= -f2-)"
```

For LinkedIn use `provider=linkedin_oidc` in the same URL. Then try the button on
`/auth/login`: "Sign in with Microsoft" or "Sign in with LinkedIn" should reach the
provider's consent screen and land back on `/auth/callback` with a session. Watch
`aeci.auth.signin{method:microsoft}` or `{method:linkedin}` in PostHog.

| Provider | Result | Date |
|---|---|---|
| `linkedin_oidc` | 302, on | 2026-12-03 |
| `azure` | 302, on | 2026-12-03 |

## Secrets

Secrets are stored in three places:
- **GitHub Actions secrets** (repo-level, used by `.github/workflows/*.yml`).
- **Cloudflare Worker secrets** (per Worker `name`, set via `wrangler secret put <KEY> --env <env>`; not visible in source).
- **Local `.dev.vars`** (per app, gitignored; mirrors a subset of Worker secrets for local dev).

| Secret | Staging Worker | Prod Worker | GH Actions | Notes |
| --- | --- | --- | --- | --- |
| `DATABASE_URL` — **RETIRED** | ❌ | ❌ | ❌ — the `DATABASE_URL_{STAGING,PRODUCTION}` GH secrets have been removed | The Prisma Accelerate runtime path is retired (AECI-253), so CI pushes no `DATABASE_URL` to any Worker. A Worker reaches the app DB through its `HYPERDRIVE` binding and holds **no DB connection secret**. The Hyperdrive config holds the `app` role's credentials (AECI-2642). |
| `AECI_PG_URL_<TIER>_<ROLE>` (draft, AECI-2633 and AECI-2636) | ❌ never on a Worker | ❌ never on a Worker | ✅ per GitHub environment | Direct Postgres connection strings for CI and ops scripts, never for a Worker. Tiers `STAGING`, `DEMO`, `PRODUCTION` (and `LOCAL`). Roles `APP`, `MIGRATOR`, `READONLY`. The migrator string is an environment secret in `staging`, `staging-refresh`, `demo` and `production`, read by `pg-migrate.ts`. The readonly strings feed the drift step in `deploy.yml`, `reconcile-counts.yml` (repository secrets), `promote-strand-audit.yml` and `tier-copy.yml`. The `tier-copy` environment holds no production write string. Lint confines these names to `scripts/`. Not set on any tier until the roles exist (AECI-2642). |
| `DIRECT_URL_STAGING` / `DIRECT_URL_PRODUCTION` (Supabase pooler `postgresql://…`) — **orphaned** | ❌ | ❌ | ⚠️ orphaned | Formerly used by `deploy.yml`'s `db-migrate-dev` and `refresh-staging.yml` for `supabase db push` / `pg_dump`. The Postgres-app-DB machinery was decommissioned (AECI-278) — `db-migrate-dev` was removed, `refresh-staging.yml` gutted to a redeploy, and the local `seed-from-staging.sh` helper deleted — so **nothing reads these any more**. Safe to delete from GH secrets. Workers never see them. |
| `SUPABASE_ACCESS_TOKEN` — **orphaned** | ❌ | ❌ | ⚠️ orphaned | Was for the `supabase` CLI in CI (`deploy.yml` db-migrate-dev + `refresh-staging.yml`). Those Postgres steps were removed (AECI-278); the only CLI use left is the manual auth-baseline `supabase migration repair` decommission step. |
| `SUPABASE_MANAGEMENT_API_TOKEN` | ❌ | ❌ | ✅ | Was for the PR-preview branch lifecycle (AECI-79). No workflow reads it since `pr-preview.yml` was deleted (AECI-1268). Safe to remove. |
| `CLOUDFLARE_API_TOKEN` | ❌ | ❌ | ✅ | Scoped narrowly per CICD_PLAN §7.1. |
| `CLOUDFLARE_ACCOUNT_ID` | ❌ | ❌ | ✅ | `004dc1af737b22a8aa83b3550fa9b9d3` |
| `CF_ACCESS_CLIENT_ID` + `CF_ACCESS_CLIENT_SECRET` | ❌ | ❌ | ✅ | Service token for non-prod smoke tests (`docs/access.md` §1). |
| `R2_ACCESS_KEY_ID` + `R2_SECRET_ACCESS_KEY` + `R2_ENDPOINT` | ❌ | ❌ | ⚠️ orphaned | Formerly the prod pre-promote `pg_dump` → R2 snapshot (AECI-78; bucket `aeci-prod-snapshots`, object key `prod-pre-<short-sha>.dump`). **Retired with the Postgres steps (AECI-256)**. No workflow writes the bucket now. Rollback of the app DB is a PlanetScale point-in-time restore (`docs/runbooks/postgres-restore-repoint.md`). Safe to delete the GH secrets once the bucket's retained dumps age out. |
| ~~`DATADOG_API_KEY`~~ | ❌ | ❌ | ❌ | **Retired at AECI-651.** No workflow reads it. Delete it from the GH secret store by hand (the WC-10 / `CF_PURGE_API_TOKEN` precedent — removing the reference does not remove the secret). |
| `RESEND_API_KEY` | ✅ on staging API Worker | ✅ on prod API Worker | — | Transactional email (AECI-240). **Single shared (un-suffixed) key** — one Resend account/key spans every env (like `SUPABASE_ANON_KEY`); `deploy.yml` (staging), `promote-to-demo.yml`, and `promote-to-prod.yml` all push this same secret to the Worker as `RESEND_API_KEY`. Graceful warn-and-skip; absent → sends `'skipped'`. See `docs/email.md`. |
| ~~Datadog `DD_*`~~ | — | — | — | **Retired at AECI-651.** `DD_API_KEY`, `DD_APPLICATION_ID`, `DD_CLIENT_TOKEN` and the `DD_SITE` vars are gone from both `wrangler.jsonc` files, both `.dev.vars.example` files and every workflow. The **Worker secrets themselves still exist on the deployed Workers** and must be deleted by hand: `wrangler secret delete DD_API_KEY --env <env>` per env, per Worker. |
| `ADMIN_PURGE_TOKEN` | ✅ on **web Worker** (CI-pushed) | ✅ on **web Worker** (CI-pushed) | ✅ un-suffixed `ADMIN_PURGE_TOKEN` (one shared value, every env) | Gates `POST /admin/purge` — native `ctx.cache.purge()` in-process since WC-6 (AECI-56 / AECI-320). Bearer the **caller** presents (CI's taxonomy purge + manual incident purges). **CI-pushed since 2026-08-12** by `deploy.yml` (staging), `promote-to-demo.yml`, `promote-to-prod.yml` — the same GH secret CI presents is the one placed on the Worker, so the two can't drift. Optional + fail-open (warn-and-skip): absent → the endpoint 401s and cache invalidation degrades to TTL self-heal. **Never on the API Worker.** It is a random shared bearer, **not** a Cloudflare API token. It lives in GitHub secrets, and every deploy and promote pushes it to the Worker. Rotated 2026-10-22: set the new GH secret, and the next deploy or promote of each tier places it. |
| `CF_ZONE_ID` | ✅ on **API Worker** (CI-pushed) | ✅ on **API Worker** (CI-pushed) | ✅ un-suffixed (single zone) | Zone id for the AECI-262 WAF firewall-event poll (paired with `CF_ANALYTICS_API_TOKEN`). **CI-pushed since 2026-08-12** by the same three workflows. It was also the old cache-purge zone; that use is gone — `CF_PURGE_API_TOKEN` was retired in WC-10 (AECI-324) and the web Worker no longer needs a zone id at all. Optional + fail-open: absent → the WAF poll reports `skipped_no_creds`. |
| `ALGOLIA_APP_ID` | ✅ per env (both Workers) | ✅ per env (both Workers) | ✅ (shared, one value) | Algolia app id (AECI-134). Single value, all envs. |
| `ALGOLIA_SEARCH_KEY` (query-only) | ✅ on web Worker (CI-pushed) | ✅ on web Worker (CI-pushed) | ✅ **single shared** un-suffixed `ALGOLIA_SEARCH_KEY` (one value for every env — staging/production/demo, and the `lighthouse.yml` `/search` measurement, which reads `staging_*`, AECI-188). The former `_STAGING`/`_PRODUCTION`/`_PREVIEW`/`_DEMO` secrets are retired (historical suffixes). | Search-only key, client-exposed. **Must be scoped to cover every env's indexes it serves** (`staging_*`/`production_*`/`demo_*`, plus `staging_docs`/`production_docs`) — it's now one shared value, so a key scoped to a single env breaks the others. Since AECI-1270 it is the `aeci:search:shared` key from `provision.mjs --shared` (§6b). It carries a 500-per-IP-per-hour cap (2026-10-26, `SEARCH_KEY_MAX_QUERIES_PER_IP_PER_HOUR`), because the key ships in every page and the Grow plan bills searches past the free allowance. Re-running `provision.mjs --shared` re-syncs the key's index list and cap without changing its value; do that before a deploy that adds a sort replica (`scripts/algolia/README.md`). The older per-env `aeci:search:staging` / `aeci:search:production` keys predate the shared key; demo never had one. CI-pushed to the web Worker alongside `ALGOLIA_APP_ID` by `deploy.yml` (staging — recommended/warn-and-skip), `promote-to-prod.yml` (production — required/fail-closed), `promote-to-demo.yml` (demo). **Never on the API Worker.** |
| `ALGOLIA_ADMIN_KEY` (management) | ✅ on API Worker | ✅ on API Worker | ✅ **single shared** un-suffixed `ALGOLIA_ADMIN_KEY` (one value, all envs). The former `_STAGING`/`_PRODUCTION` secrets are retired. | Management key (search + index-mutation) — sync from 3.5, and the docs search push (`push-docs.mjs`, AECI-1270). Since AECI-1270 it is the `aeci:management:shared` key from `provision.mjs --shared` (§6b), scoped by name to every tier's indexes and both docs indexes. One Algolia app spans all envs and the admin key reaches every index (`--env` is only an index-name prefix). **Never on the web Worker / never client-exposed.** |
| `SUPABASE_URL` (shared auth project URL) | ✅ all envs (both Workers, as a wrangler `var`) | ✅ all envs (both Workers, as a wrangler `var`) | — (it's a public `var` in `wrangler.jsonc`, not a GH secret) | AECI-193 / Phase 5 / ADR 0017. Public base URL — the **single shared auth project** (`ktuhnlypztujpsseujzx`) across every environment. Web Worker → cookie-session factory; API Worker → JWKS user-JWT verify (no DB round-trip). |
| `SUPABASE_ANON_KEY` (publishable/anon) | ✅ on **web Worker only** (CI-pushed) | ✅ on **web Worker only** (CI-pushed) | ✅ as the un-suffixed `SUPABASE_ANON_KEY` — a **single shared key**, one value for every env (ADR 0017); demo pushes the same secret | AECI-193 / Phase 5 / ADR 0017. Publishable key for the **single shared auth project** (`ktuhnlypztujpsseujzx`); stored as a secret only to keep it out of git (like `ALGOLIA_SEARCH_KEY`). Pushed by `deploy.yml` (staging), `promote-to-prod.yml` (production), `promote-to-demo.yml` (demo). **It must match `SUPABASE_URL`'s project** — a stale per-project key against the shared URL is what produces the browser `Invalid API key` sign-in error. **Never on the API Worker** (it verifies with public JWKS material). **Recommended, not required, during Phase 5 — warn-and-skip; flips to REQUIRED in 5.5.** Absent → SSR auth surfaces return `503 auth_not_configured`. |
| `SUPABASE_TEST_USER_EMAIL` + `SUPABASE_TEST_USER_PASSWORD` | ❌ never on a Worker | ❌ never on a Worker | ✅ (CI test only) | AECI-235. Credentials for the **admin** test user (`test@thewbsproject.com`, an admin account in the shared Supabase project; its `role='admin'` profile row is keyed to Supabase user id `519f1e77-…` in `apps/api/seed/auth-fixtures.sql`) that `apps/web/e2e/authed-console.spec.ts` signs in to console-check the auth-gated Phase 5 pages. Consumed only by the `deploy.yml` Playwright step `env:` (never a Worker binding, never client-exposed). **Optional — warn-and-skip:** absent → the spec skips its 4 cases. Local dev gets the same pair from the Conductor keychain, not `.dev.vars` (AECI-2064, `local-dev.md` §9). **Remaining manual step** to activate the gate in CI. |
| `SUPABASE_VENDOR_TEST_USER_EMAIL` + `SUPABASE_VENDOR_TEST_USER_PASSWORD` | ❌ never on a Worker | ❌ never on a Worker | ✅ (CI test only) | AECI-522. Credentials for the **vendor** test user (a `role='vendor_admin'` account with a non-null `vendor_id`; its profile row is seeded in `apps/api/seed/auth-fixtures.sql`, id `e1a8f812-…` = the account's real Supabase `sub`, anchored to the `...061` fixture vendor) that `apps/web/e2e/vendor-dashboard.spec.ts` signs in to drive the Stage 2 `/vendor` portal. Same warn-and-skip posture as the admin pair; `deploy.yml` Playwright step already passes them through. **Remaining manual step:** set the two GH secrets to activate the gate in CI. |
| `ANTHROPIC_API_KEY` (review toxicity scoring) | ✅ on **API Worker only** (CI-pushed) | ✅ on **API Worker only** (CI-pushed) | ✅ as `ANTHROPIC_API_KEY_STAGING` / `_PRODUCTION`  | AECI-258. Anthropic key for Claude-Haiku toxicity scoring on `POST /api/reviews`. CI-pushed to the API Worker by `deploy.yml` (staging) and `promote-to-prod.yml` (production). **Optional + fail-open on every env (prod included) — warn-and-skip:** a missing key stores `toxicity_score=null` ("Not scored") and the review still enters the moderation queue, so it is **never** in `REQUIRED_WORKER_SECRETS`. **Never on the web Worker.** Supersedes the sunsetting Perspective API. **GDPR prerequisite:** the Messages API has no per-request no-store control (Perspective's `doNotStore` had no equivalent), so the Anthropic org behind the key **must** have zero data retention (ZDR) enabled before a real key is provisioned — confirm as a launch gate, otherwise scored review bodies are retained ~30 days outside the §8 erasure boundary. |
| `POSTHOG_PROJECT_KEY` (publishable `phc_` project token) — **not a secret** | ✅ per env, **committed `var`** (both Workers) | ✅ per env, **committed `var`** (both Workers) | ❌ — **no GH secret exists** | AECI-239 → **AECI-640**. Was the CI-pushed Worker secret `POSTHOG_KEY`; it is now a plain per-env `vars.POSTHOG_PROJECT_KEY` entry in **both** `apps/web/wrangler.jsonc` and `apps/api/wrangler.jsonc`, checked into git. The `phc_` token is publishable — the SSR Worker renders it into the served HTML on every page (`window.__AECI_POSTHOG__`) — so treating it as a secret bought nothing and cost the weeks-dark prod analytics of AECI-326 (the push step ran, the secret was absent, and the warn-and-skip said so only in a log nobody read). **A committed var has no provisioning step to forget, and PR previews get analytics for free.** The four CI push steps are deleted; the `POSTHOG_KEY_STAGING` / `POSTHOG_KEY_PRODUCTION` GH secrets are unreferenced and are an operator delete. Per-tier value follows the §3.6/D4 topology: preview/staging/demo → `aec-integrations-dev` (**525793**), **production only** → `aec-integrations` (**354071**). |
| PostHog Worker secrets — **emit path** | ❌ **none** | ❌ **none** | — | **Deliberate: nothing the Workers EMIT needs a credential.** All three PostHog intakes — OTLP logs (`/i/v1/logs`), OTLP metrics (`/i/v1/metrics`) and event capture (`/capture/`) — authenticate with the publishable `phc_` project token above. This is the "Worker telemetry secrets 4 → 0" line in ADR 0024, and it is the reason the row above exists as a var rather than a secret. The READ path held one, `POSTHOG_QUERY_API_KEY` below, until AECI-1466 retired it. No Worker holds a PostHog secret now. |
| `POSTHOG_CLI_API_KEY` (personal `phx_` key) | ❌ **never on a Worker** | ❌ **never on a Worker** | ✅ (CI-only) | AECI-640 / AECI-646. Personal (not project) key used by two CI steps: `scripts/ci/posthog-sourcemaps.sh` (inject + upload hidden source maps before every deploy) and `scripts/ci/posthog-deploy-marker.sh`'s **annotation** leg. Needs the union of `error tracking write` + `organization read` (source-map upload) **and** insight/dashboard/alert write + project read (the AECI-647 `observability/posthog/apply.sh`). **Optional + fail-open everywhere — warn-and-skip:** absent, source maps are still deleted before deploy (the safety property) and the marker's queryable `deployment` event still ships on the publishable token. **It must never become a Worker secret** — a personal key reaches the whole org. The operator also keeps a keychain copy for `apply.sh`, which cannot read the GH secret. |
| `POSTHOG_HOST` (**ingest** host) | ✅ per env (both Workers, wrangler `var`) | ✅ per env (both Workers, wrangler `var`) | — (public `var` in `wrangler.jsonc`, not a GH secret) | AECI-239. `https://us.i.posthog.com` (US Cloud). **Host split gotcha:** `us.i.posthog.com` is ingest; `us.posthog.com` (no `.i`) is the **management** API used for annotations and `apply.sh` — swapping them yields a confusing 404, which is why the marker script carries two separate host variables. The static CSP `connect-src` is pinned to the US ingest + assets hosts (`us-assets.i.posthog.com`), so a non-US host needs a matching CSP change. Defaulted in code when unset. |
| `SUPABASE_SERVICE_ROLE_KEY` (GoTrue Admin API) | ✅ on **API Worker only** (CI-pushed) | ✅ on **API Worker only** (CI-pushed) | ✅ as the un-suffixed `SUPABASE_SERVICE_ROLE_KEY` — a **single shared key**, one value for every env (ADR 0017); demo pushes the same secret | AECI-530 / ADR 0016 §6. Runtime key for the **split-identity seams** — the register is `AUTH_AND_RLS.md` §3.1: `auth.users` email reads (#2), GDPR erasure of the `auth.users` row (#3), and vendor-claimant lookup + provisioning (#4a/#4b). Read in exactly **one** module, `apps/api/src/lib/supabase-admin.ts` (the single-module invariant). CI-pushed to the API Worker by `deploy.yml` (staging), `promote-to-demo.yml` (demo), `promote-to-prod.yml` (production). **Optional + fail-open on every env (prod included) — warn-and-skip,** so it is **never** in `REQUIRED_WORKER_SECRETS`; absent → reviewer emails read `null`, the erasure `auth.users` delete is silently **skipped** (GDPR — the app-database erasure still commits, the auth row survives), and vendor-claim resolution reports `unavailable` (claim approval 503s). **Never on the web Worker** (it verifies user JWTs with public JWKS material — `apps/web/src/supabase-bootstrap-inject.spec.ts` is the standing regression guard), and **deliberately never on local dev**. **Not involved in sign-in** — auth uses `SUPABASE_URL` + the anon key (rows above). ⚠️ **Accepted risk:** this is the *project-wide* auth key and under ADR 0017 one project backs every env including production, so holding it allows enumerating every user, minting a session for any address (including `admin`), and deleting identities. GoTrue offers **no scoped admin credential**, so narrowing is unavailable; the levers are the ones above plus rotation (`CICD_PLAN.md` §7.4). One consequence to know: a `DELETE /api/account` on **staging or demo** now really deletes the shared `auth.users` row that also backs production. The `integration-db-tests` job is unrelated — it mints its own key from a local `supabase start` stack (`supabase status -o env`), never this secret. |
| ~~`POSTHOG_QUERY_API_KEY` + `POSTHOG_PROJECT_ID`~~ | — | — | — | **Retired at AECI-1466.** A PostHog **personal** `phx_` key (scope `query:read`) and its project id, held by the API Worker for the digest's PostHog lower bound (AECI-660). AECI-1460 deleted the only readers on 2026-10-23. AECI-1466 removed the field from `apps/api/src/env.ts` and the push from every workflow. **The Worker secrets on staging, demo and production and the GH secrets `POSTHOG_QUERY_API_KEY_{NONPROD,PRODUCTION}` / `POSTHOG_PROJECT_ID_{NONPROD,PRODUCTION}` are deleted by hand:** `wrangler secret delete POSTHOG_QUERY_API_KEY --env <env>` and the same for `POSTHOG_PROJECT_ID`, per env, on the API Worker. Revoke the key in PostHog only after checking it is not the same key as `POSTHOG_CLI_API_KEY`, which the liveness sweep and deploy markers still use. |
| `PEERINGDB_API_KEY` (asn_registry refresh) | ✅ on **API Worker only** (CI-pushed) | ✅ on **API Worker only** (CI-pushed) | ✅ un-suffixed (the upstream is env-independent) | AECI-661. Free PeeringDB account key, sent as `Authorization: Api-Key …` by the weekly `asn_registry` refresh. **Optional + fail-open:** absent → the fetch stays anonymous exactly as before. Worth setting: anonymous whole-list reads are throttled hard, production's only run of that job (2026-08-23) returned `429`, and `asn_registry` has held 0 rows since — so every read-time ASN annotation silently resolves to nothing. **Never on the web Worker.** Same late-wiring caveat as the row above: described as CI-pushed from day one, actually wired in the AECI-661 follow-up. Note the 429 was **transient, not a standing block** — an anonymous whole-list read verified clean on 2026-08-26 (HTTP 200, 2.5 MB, 3.7s). The durable fix is the query shape, not the key: the job pulls ~35,000 networks to annotate the ~1,027 ASNs `page_views` has actually seen, and PeeringDB's `?asn__in=` filter serves the same answer anonymously in a few hundred bytes per batch. |
| `LINEAR_API_KEY` (form→Linear pipeline) | ❌ **deliberately not pushed** | ✅ on **API Worker only** (CI-pushed) | ✅ un-suffixed `LINEAR_API_KEY` | AECI-211 / Phase 6.4 → **AECI-851**. Linear personal API key; a submitted claim/correction becomes an issue in the shared "Vendor Requests" project. **REQUIRED on production** — the only fail-open-at-runtime key that is fail-closed at deploy time. `promote-to-prod.yml` preflights it in `REQUIRED_SECRETS` (before any deploy or migration), pushes it to the prod API Worker, then re-asserts it on the live Worker via `REQUIRED_WORKER_SECRETS`. Required rather than warn-and-skip because the absent-key path is **silent**: `createLinearIssueForRequest()` returns early with no metric and no log, so a vendor claim reaches nobody and the only signal is the 60-minute reconciliation-sweep email. **PRODUCTION ONLY.** The board constants in `apps/api/src/lib/linear.ts` are hardcoded to the one live project, so a staging/demo/PR-preview key files fixture claims as real issues — `AECI-638` ("Claim: Fixture Procore") and `AECI-662` are exactly that, from the AECI-637 window. Do not add a push to `deploy.yml` / `promote-to-demo.yml` / `pr-preview.yml` until non-prod has its own Linear project and those constants become env-configurable. **Never on the web Worker.** ⚠️ **This row did not exist until AECI-851, and neither did any CI step.** Production ran from the 2026-07 apex cutover to 2026-09-10 with no key at all; the first real vendor claim (Procore, request `943e4502-…`) submitted, returned its 201, and routed to nobody. |
| `LINEAR_WEBHOOK_SIGNING_SECRET` (inbound Linear webhook) | ❌ **deliberately not pushed** | ✅ on **API Worker only** (CI-pushed) | ✅ un-suffixed `LINEAR_WEBHOOK_SIGNING_SECRET` | AECI-212 / Phase 6.5 → **AECI-851**. HMAC-SHA256 signing secret for `POST /api/webhooks/linear` (the Linear→site status sync). Copy it from Linear → Settings → API → Webhooks. **Recommended, not required** — the opposite call from `LINEAR_API_KEY` above, because this one **fails closed** (every delivery rejected 401 before any write) and emits `aeci.webhooks.linear.hmac_failure`, which has its own alert. Its absence is loud, not silent, and a prod webhook may not be registered in Linear at all, in which case the secret is moot and must not block a promote. Warn-and-skip in `promote-to-prod.yml`, production only, same reasoning as the row above. **Never on the web Worker.** |
| `RESEND_WEBHOOK_SECRET` (inbound Resend delivery webhook) | ✅ on **API Worker only** (CI-pushed) | ✅ on **API Worker only** (CI-pushed) | ✅ **suffixed per tier**: `RESEND_WEBHOOK_SECRET_STAGING` / `_DEMO` / `_PRODUCTION` | AECI-1222. Svix signing secret (`whsec_…`) for `POST /api/webhooks/resend`. **Per tier, unlike `RESEND_API_KEY`:** each tier registers its own endpoint in the Resend dashboard and each endpoint has its own secret. Pushed by `deploy.yml` (staging), `promote-to-demo.yml` (demo) and `promote-to-prod.yml` (production). **Required on production since AECI-1438** (preflight `REQUIRED_SECRETS` and the post-deploy `REQUIRED_WORKER_SECRETS` check). AECI-1222 shipped it recommended and warn-and-skip, and the GH secret was then never created: every prod promote warned, and production recorded no delivery event for three weeks. **Staging and demo stay recommended, warn-and-skip**: their endpoints are not registered, and an unregistered tier must not block a deploy. Not pushed to PR previews. **Never on the web Worker.** Provision it after registering the endpoint (§Resend delivery webhook per tier). |
| `STRIPE_SECRET_KEY` (Stripe API) | ✅ on **API Worker only** (CI-pushed) | ✅ on **API Worker only** (CI-pushed) | ✅ **suffixed per tier**: `STRIPE_SECRET_KEY_STAGING` / `_DEMO` / `_PRODUCTION` | AECI-1499 (epic AECI-1339). Restricted key of the tier's Stripe account (`rk_test_…` from the staging and demo sandboxes, `rk_live_…` on production; its permission list is in §Stripe secrets per tier, AECI-1985), read by `apps/api/src/lib/stripe.ts`. **Recommended + warn-and-skip on every tier, production included**, and never in `REQUIRED_WORKER_SECRETS`. Absent → `stripeCheckoutAvailable` is false and the buy, add and portal routes answer 503. Production is held off by `STRIPE_CHECKOUT_ENABLED="false"`, not by the secret. **Never on the web Worker.** ⚠️ **Operator step:** the staging value sits under the unsuffixed name today. Re-set it as `STRIPE_SECRET_KEY_STAGING` (§Stripe secrets per tier). |
| `STRIPE_WEBHOOK_SECRET` (inbound Stripe webhook) | ✅ on **API Worker only** (CI-pushed) | ✅ on **API Worker only** (CI-pushed) | ✅ **suffixed per tier**: `STRIPE_WEBHOOK_SECRET_STAGING` / `_DEMO` / `_PRODUCTION` | AECI-1499. Signing secret (`whsec_…`) of the tier's Stripe webhook endpoint, for `POST /api/webhooks/stripe`. **Fails closed:** absent → every delivery 401s. Recommended + warn-and-skip on every tier, never in `REQUIRED_WORKER_SECRETS`. Locally it is the secret `stripe listen` prints, not a dashboard endpoint's (`local-dev.md` §8). **Never on the web Worker.** ⚠️ **Operator step:** same unsuffixed staging value; re-set it as `STRIPE_WEBHOOK_SECRET_STAGING`. |
| `REVIEW_APP_OWNERSHIP_URL` + `REVIEW_APP_OWNERSHIP_TOKEN` (ownership receiver) | ❌ **leave unset**: no staging receiver exists (warn-and-skip) | ✅ on **API Worker only** (CI-pushed), **required** | ✅ suffixed per tier: `REVIEW_APP_OWNERSHIP_{URL,TOKEN}_{STAGING,DEMO,PRODUCTION}` | AECI-1418 → **AECI-1427**. Base URL and bearer for the review app's `PUT /vendors/{vendorId}` receiver (`REVIEW_APP_PROMOTE_API.md` §4d). Production base is `https://review.aecintegrations.com/api/ownership`. Required on production in preflight and postflight (ruling D4). Demo stays unset by ruling D5. See "Ownership receiver per tier". |
| `GSC_SA_KEY_JSON` (Google URL Inspection, search ingest) | ❌ **deliberately not pushed** | ✅ on **API Worker only** (CI-pushed by `promote-to-prod.yml`) | ✅ `GSC_SA_KEY_JSON_PRODUCTION` (suffixed, production only) | AECI-1236. The whole service-account key-file JSON, read-only scope `webmasters.readonly`, for property `sc-domain:aecintegrations.com`. **Recommended, not required**: without it the daily `gsc-inspect` run emits `aeci.gsc_inspect.run{outcome:skipped}` and leaves every row for the manual pass. Since AECI-820 the weekly `search-ingest` run reads Search Analytics and Sitemaps with the same key and scope. Without the key it emits `aeci.search_ingest.run{outcome:skipped}` and writes nothing. Since AECI-936 the `search-console-pages` job, enqueued by the same Sunday tick, reads per-page Search Analytics with the same key. Without it, it emits `aeci.search_console_pages.run{outcome:skipped}`. All three are gated with `INDEXNOW_KEY` and `PUBLIC_SITE_URL`. A CI spec (`apps/api/src/gsc-secrets-ci.spec.ts`) keeps the push step and the recommended list in step. Runbooks: `docs/runbooks/alerts.md` "gsc-inspect halted on quota or failed", "Search ingest partial or failed" and "Search console pages partial or failed" |
| `BWT_API_KEY` (Bing Webmaster Tools, search ingest) | ❌ **deliberately not pushed** | ✅ on **API Worker only** (CI-pushed by `promote-to-prod.yml`) | ✅ `BWT_API_KEY_PRODUCTION` (suffixed, production only) | AECI-821. The Bing Webmaster Tools API key, sent as `?apikey=` by the Bing lane of the weekly `search-ingest` run. **Recommended, not required**: without it the lane emits `aeci.search_ingest.run{engine:bing,outcome:skipped}` and writes nothing. The lane also needs the plain var `BWT_SITE_URL`, set on production only. The key is user-wide and can call BWT write methods, so it is never logged. A CI spec (`apps/api/src/bwt-secrets-ci.spec.ts`) keeps the push step and the recommended list in step. Setup and rotation: "Bing Webmaster Tools ingest per tier" above. Runbook: `docs/runbooks/alerts.md` "Search ingest partial or failed" |
| `INDEXNOW_RUNNER_TOKEN` (IndexNow runner routes) | ❌ **deliberately not pushed** | ✅ on **API Worker only** (CI-pushed by `promote-to-prod.yml`) | ✅ `INDEXNOW_RUNNER_TOKEN_PRODUCTION` (suffixed, production only), also read by `.github/workflows/indexnow-send.yml` | AECI-1476. Bearer token for `POST /api/internal/indexnow/batch` and `…/batch/:batchId/result`, which the GitHub Actions runner calls to send the daily IndexNow request from a non-Cloudflare IP. **Recommended, not required**: without it both routes answer 401 (fail-closed), the `indexnow-send` run goes red and the `aeci.indexnow.batch` heartbeat stops, so the liveness sweep reports it. The same GH secret feeds both the Worker push and the runner, so they cannot drift. A CI spec (`apps/api/src/indexnow-runner-secrets-ci.spec.ts`) keeps the push step, the recommended list and the workflow in step. Generate with `openssl rand -hex 32`. Runbook: `docs/runbooks/alerts.md` "The runner is red, or its heartbeat is missing" |
| `OUTBOUND_CLICKS_INGEST_TOKEN` (outbound click ingest route) | ❌ **deliberately not pushed** | ✅ on **API Worker only** (CI-pushed by `promote-to-prod.yml`) | ✅ `OUTBOUND_CLICKS_INGEST_TOKEN_PRODUCTION` (suffixed, production only), also read by `.github/workflows/outbound-clicks-export.yml` | AECI-940. Bearer token for `POST /api/internal/outbound-clicks/day`, which the GitHub Actions export calls to store daily outbound click totals. **Recommended, not required**: without it the route answers 401 (fail-closed), the export run goes red, the `aeci.outbound_clicks.ingest` heartbeat stops and `outbound_clicks_stale` is raised. The same GH secret feeds both the Worker push and the runner, so they cannot drift. Staging and demo hold none: the export is production only. Generate with `openssl rand -hex 32`. Runbook: `docs/runbooks/alerts.md` "Outbound click export: first-time setup" and "Outbound click export failed or stale" |
| `POSTHOG_OUTBOUND_CLICKS_API_KEY` (personal `phx_` key, scope "query read") | ❌ **never on a Worker** | ❌ **never on a Worker** | ✅ (CI-only, production project only) | AECI-940. Read by `.github/workflows/outbound-clicks-export.yml` only, to run HogQL queries against the production PostHog project (354071, `POSTHOG_PROJECT_ID_PROD`). **Scope "query read" and nothing else, limited to the production project.** ADR 0024 keeps every PostHog key out of the Workers, which is why a runner asks PostHog and the Worker only receives totals. Not in `RECOMMENDED_SECRETS`: no deploy reads it, and the export names it in its own error when it is empty. Distinct from `POSTHOG_CLI_API_KEY`, which can write. Rotate in PostHog, then replace the GH secret. No Worker push |
| `TURNSTILE_SECRET_KEY` (Turnstile siteverify) | ✅ on **API Worker only** (CI-pushed), **required** | ✅ on **API Worker only** (CI-pushed), **required** | ✅ **suffixed per tier**: `TURNSTILE_SECRET_KEY_STAGING` / `_DEMO` / `_PRODUCTION` | AECI-1457 / ADR 0049, **ruling 2026-10-29**. The secret of that tier's Invisible Turnstile widget, read by `lib/turnstile.ts` to verify the browser's token. **Required on every tier**: `deploy.yml`, `promote-to-demo.yml` and `promote-to-prod.yml` list it in `REQUIRED_SECRETS`, so a missing GH secret fails the deploy before anything ships. Each pushes it to the API Worker as `TURNSTILE_SECRET_KEY` and fails the step if it is empty. Staging and production re-assert it on the live Worker through `REQUIRED_WORKER_SECRETS`; demo has no postflight check. The pins are `apps/api/src/turnstile-secrets-ci.spec.ts`. **The on/off switch is the web Worker's public `TURNSTILE_SITE_KEY`**, a committed var required on staging, demo and production (`apps/web/src/turnstile-site-key.spec.ts`). EU, EEA, UK and Swiss visitors skip the check until the AECI-1458 ruling (AECI-1581). A secret with no site key stays dark but counts every in-app view as `verdict:absent`. Never set it by hand on a deployed Worker: the next deploy overwrites it. **Never on the web Worker.** Runbook: "Turnstile per tier" below. A wrong secret reads as about 100% `unknown` and fires `pageviews-turnstile-unknown` |
| `TOOL_TOKEN` (agent Worker) | ❌ no staging tier | ✅ on **agent Worker only**, set BY HAND | ❌ — no GH secret, nothing in CI pushes it | AECI-1030 / ADR 0034. Shared-secret bearer fallback for `apps/agent`'s in-Worker gate (`src/access.ts`, once a byte-for-byte copy of the retired `apps/datatool`'s). The gate **fails closed**: with neither this token nor a verifiable Cloudflare Access assertion, every route 403s, the agent mounts and the test chat page included. Set per tier with `wrangler secret put TOOL_TOKEN -c dist/aeci_agent/wrangler.json` after the matching build — the emitted config is what names the Worker, so build `production` first to target `aeci-agent-production`. A browser on the Access allowlist needs no token; a `curl` needs **both** this token and the `aeci-gh-actions` service-token headers, because Access gates the edge and this gates the Worker. |
| `TYPESAFE_API_KEY` (agent Worker) — **optional and UNSET** | ❌ | ❌ **deliberately unset** | ❌ | AECI-1030 / ADR 0034. TypeSafe AI key for the optional Jev relevance filter (`apps/agent/src/lib/jev.ts`). **Unset is the default and the supported state**, and it is unset on every tier today — no request has ever been sent to TypeSafe from this repo. It needs **two** switches, not one: this key AND a per-conversation `initialData.jevFilter` toggle recorded when the conversation is created. With either absent the filter returns its input unchanged and opens no connection. Setting it means passage text (public catalog data) and the user's question leave Cloudflare for `api.typesafe.ai`; no user identity, session id, conversation id, IP, database row or internal column goes with them. |
| Agent model-provider secret — **none by design** | ❌ | ❌ | ❌ | AECI-1030 / ADR 0034. `apps/agent` holds **no** model-provider credential. Both legs run over the one `AI` binding — Workers AI as `cloudflare/@cf/…` and Claude as `cloudflare/anthropic/…` — through the named AI Gateway `aeci-agent-test`, which AI Gateway authenticates against Cloudflare **Unified Billing** credits. **There is no Anthropic key on this Worker and no Anthropic account behind it.** The `ANTHROPIC_API_KEY` row above is the API Worker's review toxicity scoring and is unrelated. The cost that replaces the key is a **5% fee on every AI Gateway credit purchase**, paid in the dashboard. |

#### Declared-but-unset knobs (the "seam" vars)

Two API-Worker vars are **deliberately shipped unset on every tier**. They are not
secrets and not GH-managed; they exist so a policy can be turned on later without
a code change, and their absence *is* the current policy. Set either with a plain
`wrangler` `var` (or a `--var` on deploy) only when you actually want the
behaviour.

| Var | Tiers | Unset behaviour (today, everywhere) | Set behaviour |
| --- | --- | --- | --- |
| `PAGE_VIEWS_MIN_BOT_SCORE` | API Worker | Every page view is captured. Inert in practice anyway — CF **Pro** exposes no bot score, so `cf_bot_score` is null on every row. | Drops captured views below the integer floor (`STAGE_1_SPEC.md` §14.2 sampling policy, deferred until launch traffic is visible). |
| `ANALYTICS_INTERNAL_ASNS` | API Worker | The admin panel's internal-network (ASN) filter is **unavailable**: no figure excludes a company network, `excluding_internal` is null, and the UI hides the toggle. Scoped to this filter only — the overview headline is still net of the AECI-745 automation filter and the AECI-683 operator-leak match (AECI-752). | The panel additionally reports each traffic figure with those ASNs excluded — **alongside** the ASN-inclusive number, never instead of it. |

`ANALYTICS_INTERNAL_ASNS` (AECI-574 / `ADMIN_PANEL_SPEC.md` §13 **D10**) is a
comma/semicolon/whitespace-separated ASN list, `AS` prefix optional —
`ANALYTICS_INTERNAL_ASNS="AS23700, 4134"`. Its purpose is the operator's own ISP:
on 2026-08-10, 67 of the digest's 92 "human" page views came from AS23700
(Jakarta). Three constraints are binding and a review checks all three:

1. **Query-time only.** It is a `WHERE` clause at read time
   (`apps/api/src/lib/internal-asns.ts`). It never touches `is_bot`, never runs at
   ingest, and never enters `scripts/ops/backfill-page-view-bots.sql`. That is
   what distinguishes it from `DATACENTER_ASNS`, which writes a permanent
   classification and therefore carries a much stricter membership doctrine. Keep
   them separate; do not merge the lists.
2. **Show both numbers, never substitute.** On the aggregate endpoints that is
   `AdminCount.total` (always unfiltered) plus `excluding_internal`. On the §5.2
   Activity feed (AECI-577), which returns *rows*, the toggle filters the row list
   while `window_total` / `window_visitors` are computed **both ways regardless of
   the toggle** — otherwise switching it on would leave a smaller number with
   nothing to compare it against, which is the substitution this constraint
   forbids. `/admin/activity` therefore reads "1,204 views · 312 excluding
   internal traffic" whether the toggle is on or off.
3. **Ship it unset. Do not hardcode an ASN.** With the var absent the toggle is
   not rendered at all on `/admin/activity` — a permanently-disabled control is
   worse than no control. Prefer the precise instruments
   first — AECI-575 (exclude `/admin/*` from `PageViewTracker`) and AECI-585
   (`cf_as_organization` at ingest, so the filter can label itself). Both have
   shipped; the holder name is captured from AECI-585's production deploy forward
   and is null on every earlier row.

Because it is a plain `var`, `scripts/require-secrets.sh` and
`verify-worker-secrets.sh` do not check it, and its absence never fails a deploy.

All Worker secrets are pushed per environment: `wrangler secret put REVIEW_APP_TOKEN --env staging` (and the same for `--env production`).

> **`REVIEW_APP_TOKEN` is pushed automatically by CI.** `deploy.yml` (`deploy-staging`) re-pushes it to the staging API Worker from `REVIEW_APP_TOKEN`; `promote-to-prod.yml` (`deploy-prod-workers`) does the same to the prod API Worker. Idempotent, right after the API Worker deploys. The manual `wrangler secret put` is only needed to bootstrap a Worker *before* its first CI deploy (and as a fallback). The other Worker secrets in §6 are still pushed by hand. (`DATABASE_URL` is no longer pushed. The Workers reach the app DB through `HYPERDRIVE`, AECI-253.)

### The required-secrets rule (CI fails closed)

**A deploy/promote will not proceed to an environment that is missing a secret it needs.** Three gates enforce it; the required vs. recommended split must stay in sync with the runtime contracts in `apps/api/src/env.ts` and `apps/web/src/env.ts`:

1. **Preflight** — `scripts/require-secrets.sh` runs *before* any deploy (staging: first step of `deploy-staging`; prod: `pre-promotion-checks`, **before** the approval gate and any database migration or deploy). It fails the run, listing every missing **required** GH Actions secret at once, so nothing is deployed and no DB is touched. **Recommended-but-optional** secrets only emit a `::warning::`.
2. **Push** — the required Worker runtime secrets (`REVIEW_APP_TOKEN`, plus the Algolia keys on prod) are pushed to the API Worker from those GH secrets (idempotent), each fail-loud if its source is empty. (`DATABASE_URL` is no longer pushed. The Workers reach the app DB through `HYPERDRIVE`, AECI-253.)
3. **Postflight** — `scripts/verify-worker-secrets.sh` lists the live Worker's secrets (`wrangler secret list`) and asserts the required runtime names are actually present; `scripts/verify-health.sh` proves the DB is reachable. Both run after deploy and fail the release if the environment didn't end up with what it needs.

| Tier | Staging (`deploy.yml`) | Production (`promote-to-prod.yml`) | Effect if missing |
| --- | --- | --- | --- |
| **Required (fail)** | `REVIEW_APP_TOKEN`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | + `ALGOLIA_APP_ID`, `ALGOLIA_ADMIN_KEY`, `ALGOLIA_SEARCH_KEY`, `LINEAR_API_KEY` (AECI-851), `REVIEW_APP_OWNERSHIP_URL_PRODUCTION`, `REVIEW_APP_OWNERSHIP_TOKEN_PRODUCTION` (AECI-1427) (the prod promote no longer requires `DIRECT_URL_PRODUCTION` / `SUPABASE_ACCESS_TOKEN` / R2 keys, AECI-256. The preflight does not list `AECI_PG_URL_PRODUCTION_MIGRATOR`: the migrate step fails without it, after approval and before any Worker deploys) | Deploy/promote refused |
| **Recommended (warn)** | `ADMIN_PURGE_TOKEN`, `SUPABASE_SERVICE_ROLE_KEY` | `ADMIN_PURGE_TOKEN`, `CF_ZONE_ID`, `SUPABASE_SERVICE_ROLE_KEY` | Degraded only (observability / WAF poll / the `AUTH_AND_RLS.md` §3.1 split-identity seams); deploy proceeds |

To make a recommended secret blocking, move its name from `RECOMMENDED_SECRETS` to `REQUIRED_SECRETS` in the relevant workflow's preflight step (and, if it's a Worker runtime secret, add a push step + the postflight `REQUIRED_WORKER_SECRETS` list).

> **The PostHog names are deliberately absent from both lists.** `POSTHOG_PROJECT_KEY` is a committed wrangler `var`, so there is nothing for the preflight to check (AECI-640). `POSTHOG_CLI_API_KEY` is CI-only and optional — `posthog-sourcemaps.sh` and `posthog-deploy-marker.sh` each print their own `::warning::` and continue, which is the right gate for a step that must never block a deploy. The `DATADOG_API_KEY` / `DD_APPLICATION_ID` / `DD_CLIENT_TOKEN` entries were removed from `RECOMMENDED_SECRETS` by **AECI-651**.

> **Every name in `RECOMMENDED_SECRETS` / `REQUIRED_SECRETS` must ALSO be mapped in the preflight step's `env:` block.** `require-secrets.sh` checks the **value** of an environment variable, not the existence of a GitHub secret — a name that is listed but not mapped always reads empty and warns `not set` on every single run, even when the secret exists. `DD_APPLICATION_ID` / `DD_CLIENT_TOKEN` did exactly that from AECI-326 until 2026-08-12: they warned on every staging deploy and every demo/prod promote while being pushed to the web Workers successfully by the very same jobs. If you add a name to either list, add the `NAME: ${{ secrets.NAME }}` line with it.

## GitHub Environments

| Environment | Required reviewers | Used by | Purpose |
| --- | --- | --- | --- |
| `staging` | None | `deploy.yml` (`deploy-staging` job) | Display the staging URL in the run summary; no gate. |
| `staging-refresh` | None | `refresh-staging.yml` (AECI-77) | Idempotent button — Chris triggers, action runs. |
| `demo` | None, by decision (AECI-1239) | `promote-to-demo.yml` | Main-only branch rule. Demo is a showcase, so the dispatch is the confirmation (AECI-879). Add a reviewer here to gate it. |
| `production` | Chris (`chris-walton`) | `promote-to-prod.yml` (AECI-78) | The approval gate. Main-only branch rule. Self-review allowed, since Chris dispatches and approves the same run. Admin bypass stays on: it needs an explicit click, so it is still a deliberate act. Set by AECI-1239 on 2026-10-14. |

Check the live rules with `gh api repos/the-wbs-project/aec-integrations/environments/production --jq '.protection_rules'`. Before AECI-1239 the `production` environment carried only the branch rule, so promotes deployed with no pause.

## Repository variables (GitHub UI: Settings → Secrets and variables → Actions → Variables)

| Variable | Value | Purpose |
| --- | --- | --- |
| `STAGING_ENABLED` | `"true"` once Chris finishes the manual checklist below | Gates the `deploy-staging` job. Skipped (not failed) while empty/false, so merges to main stay green during bootstrap. |
| `SUPABASE_PROJECT_REF` — **orphaned** | Was the **legacy Postgres** project ref for the `public`-schema `supabase db push` gate (**not** the auth project — auth is the single shared `ktuhnlypztujpsseujzx`, ADR 0017). The Postgres-app-DB machinery was decommissioned (AECI-278): `deploy.yml`'s `db-migrate-dev` job was removed and `refresh-staging.yml` gutted, so nothing `supabase link --project-ref`s against it for the app DB anymore. | No live consumer for the app DB. |

## Manual prerequisites — Chris's checklist before `STAGING_ENABLED=true`

The following must be done by hand (Supabase and Cloudflare dashboards + `gh secret set` + `wrangler secret put`) before the `deploy-staging` job in `.github/workflows/deploy.yml` will succeed.

### 1. Supabase projects

> **Auth (ADR 0017).** Authentication for **every** environment runs on a single
> shared project, `ktuhnlypztujpsseujzx`. Provision it on a **paid tier** (Free
> pauses + caps MAU), configure its redirect-URL allow-list + Site URL (see
> "Deployed Supabase Auth: redirect-URL configuration" above), wire Resend custom
> SMTP (`docs/email.md`) and Google OAuth, paste
> `docs/email-templates/magic-link.html` into **both** the Magic Link and Confirm
> signup email slots (see "Deployed Supabase Auth: email templates" above —
> AECI-984), then point `SUPABASE_URL` (both
> `wrangler.jsonc`s, already flipped) at it and set the single un-suffixed
> `SUPABASE_ANON_KEY` GH secret (one value, every env — `deploy.yml` /
> `promote-to-prod.yml` / `promote-to-demo.yml` push it)
> + the un-suffixed `SUPABASE_SERVICE_ROLE_KEY` (also one value for every env — CI
> pushes it to the **API Worker** on staging/demo/production, never the web Worker
> and never local dev; AECI-530). Per-environment isolation is Cloudflare
> Access (`docs/access.md`), not project separation. The two projects below are
> the **legacy Supabase Postgres** gate (app data is on PlanetScale Postgres, ADR 0065), retained only until
> AECI-256/257 decommission it; they no longer serve auth.

The legacy Postgres production project existed before the AECI Stage 1 migration
system did — it holds the live landing-page `feedback` and `mailing_list` tables
written by `apps/landing/` via PostgREST (see `20260101000000_landing_baseline.sql`).
So the dual-environment Postgres split is built around keeping that DB *as
production* and provisioning a fresh empty project for development:

- [x] **Rename** the existing Supabase project to `aeci-production` (Supabase Dashboard → Project Settings → General → Project name). Project ref `jgxebjufabtwkcgxjqvk` stays the same. This is the prod URL the landing Worker already points at.
- [x] **Provision a new empty project** named `aeci-development` in the same Supabase org. Region: match the prod project (lowest latency to Workers).
- [ ] **Reconcile prod migration history.** Prod's `supabase_migrations.schema_migrations` table has one stray row (`20260525060654`) from a manual repair attempt and is missing every AECI baseline. Before pushing, clear the stray row and record the landing baseline as already-applied (the tables exist; the SQL must not re-run):
  ```bash
  supabase link --project-ref jgxebjufabtwkcgxjqvk        # aeci-production
  npx supabase migration repair --linked --status reverted 20260525060654
  npx supabase migration repair --linked --status applied  20260101000000
  npx supabase db push --linked   # applies the six AECI baselines on top of feedback/mailing_list
  ```
- [ ] **Bootstrap the dev project schema** (it's empty, so this is a clean push of all eight migrations — seven AECi baselines plus the landing baseline; AECI-67 `capture_rls_auto_enable` and AECI-69 `drop_profiles_auth_fk_add_delete_trigger` landed after this section was first written):
  ```bash
  supabase link --project-ref <dev-ref>
  npx supabase db push --linked
  ```
  Then `supabase link --project-ref <dev-ref>` is the day-to-day default (the CLI link should sit pointed at dev unless explicitly flipped for a prod operation).
- [ ] Verify both projects show all eight migrations in `pnpm db:list`. Dev should show all eight matched on both columns; prod should show the same once the steps above run successfully.

### 2. Cloudflare DNS

- [ ] Confirm `aecintegrations.com` is on Cloudflare in **The WBS Project** account on the Enterprise plan. _(Before the 2026-10-04 move this read "the AEC account and a Pro plan"; see [ADR 0036](./adr/0036-move-to-the-wbs-project-cloudflare-account.md).)_
- [ ] Add a custom hostname for `staging.aecintegrations.com` pointing at the Workers zone (Cloudflare Dashboard → Workers & Pages → `aeci-web-staging` → Settings → Triggers → Custom Domains → Add). Wrangler will reconcile the route on first deploy.
- [ ] `demo.aecintegrations.com`, the apex (`aecintegrations.com`) and `www` need **no manual zone edits** — `custom_domain: true` in each web env block makes wrangler provision the DNS record + cert on deploy. The apex + `www` are on `aeci-web-production` (AECI-247/277); their reassignment off the retired landing Worker was the apex-cutover DNS flip. **The reverse is not symmetric: removing a route from a Worker that still exists does NOT reap the Custom Domain** — that is a dashboard action (Worker → Settings → Domains & Routes), which is what AECI-807 hit retiring `prod.aecintegrations.com`.

### 2a. Cloudflare Queues — Algolia jobs (ADR 0013)

The two daily Algolia jobs run as cron → enqueue → consume (ADR 0013). The four queues are created by an **idempotent `wrangler queues create` step in `deploy.yml` / `promote-to-prod.yml`** (before each API deploy), so no manual creation is normally needed — but two account/token prerequisites must be satisfied first or both that step and the Worker deploy (its `queues.consumers` binding) fail:

- [ ] **Workers Paid plan** is active on the AEC Cloudflare account (Cloudflare Queues require it).
- [ ] The CI **`CLOUDFLARE_API_TOKEN`** carries the **Queues edit** permission (Account → *Queues* → Edit), in addition to the Workers Scripts edit it already uses for `wrangler deploy`. Without it, `wrangler queues create` returns a permission error.
- [ ] (Optional, to pre-create by hand before the first deploy) from `apps/api`:
  ```bash
  for q in aeci-algolia-sync-staging aeci-algolia-drift-staging \
           aeci-algolia-sync-production aeci-algolia-drift-production; do
    pnpm exec wrangler queues create "$q"   # "already exists" is fine
  done
  ```

**Google inspection queue (AECI-1236).** `aeci-gsc-inspect-{staging,demo,production}` (binding `GSC_INSPECT_QUEUE`) is created by the same idempotent `create_queue` step in `deploy.yml`, `promote-to-demo.yml` and `promote-to-prod.yml`. The `gsc-inspect` cron enqueues one chunk of 100 rows, and the consumer handles it and enqueues the next, because a run takes about an hour and one consumer invocation is capped at 15 minutes. It needs the same two prerequisites above. Without the binding (local, preview) the run loops inline.

**Cross-Worker cache-purge queue (WC-5 / AECI-319 / ADR 0020 §3).** `aeci-cache-purge-{staging,demo,production}` is provisioned by the **same** idempotent `create_queue` step (in `deploy.yml` / `promote-to-demo.yml` / `promote-to-prod.yml`, before the SSR deploy) and needs the same two prerequisites above. It differs from the ADR-0013 job queues in that its **producers** are the API Worker (`CACHE_PURGE_QUEUE`, enqueued on promote/moderation) (the retired `apps/datatool` Worker was a second producer from WC-7, AECI-321; the `tier-copy` workflow purges through `POST /admin/purge` instead, AECI-2637), while its **consumer** is the **SSR Worker** (`apps/web/wrangler.jsonc` `queues.consumers`, which issues `ctx.cache.purge()`) — so the queue must exist before the SSR deploy, not only the API deploy. No queue on preview/local (the producers no-op gracefully). Retire it, like the job queues, only after removing all bindings.

**Ownership-sync queue (AECI-1418).** `aeci-ownership-sync-{staging,demo,production}` (binding `OWNERSHIP_SYNC_QUEUE`) is created by the same idempotent `create_queue` step and needs the same two prerequisites. The API Worker is both producer and consumer. Unlike every other queue it is also declared in the local-dev block, as `aeci-ownership-sync-local`, which `wrangler dev` emulates. Its secrets and checklist: "Ownership receiver per tier" above.

**Link-check queue (AECI-1060).** `aeci-link-check-{staging,demo,production}` (binding `LINK_CHECK_QUEUE`) and its dead-letter queue `aeci-link-check-dlq-{env}` are created by the same idempotent `create_queue` step in `deploy.yml`, `promote-to-demo.yml` and `promote-to-prod.yml`. The API Worker is both producer (the Tuesday 02:45 UTC `link-check` cron, `45 2 * * 3`, sends chunks of 20 URLs) and consumer (`lib/outbound-links.ts`, routed by name in `queue()`). It is declared in the local-dev block too, as `aeci-link-check-local`. Every block: `max_batch_size` 1, `max_retries` 3, `max_concurrency` 2, pinned by `wrangler-link-check-queue.spec.ts`. The cron expression is in every environment's trigger list, but the check runs on **production only**: `LINK_CHECK_ENABLED` is `"true"` there and `"false"` on base, staging and demo, so the other tiers record a `skipped` `job_runs` row with reason `disabled`. To try it locally, set `LINK_CHECK_ENABLED=true` in `apps/api/.dev.vars`. It needs no secret of its own. Reads and results: `DATABASE_SCHEMA.md` §9.19.

**Legal-notice queue (AECI-1620).** `aeci-legal-notice-{staging,demo,production}` (binding `LEGAL_NOTICE_QUEUE`) is created by the same idempotent `create_queue` step in `deploy.yml`, `promote-to-demo.yml` and `promote-to-prod.yml`. The API Worker is both producer (a material publish and the re-send on `/admin/legal`) and consumer (`lib/legal-notice.ts`, routed by name in `queue()`). It is declared in the local-dev block too, as `aeci-legal-notice-local`, so a local publish sends locally. Every block: `max_batch_size` 1, `max_retries` 3, `max_concurrency` 1, no dead-letter queue, pinned by `wrangler-legal-notice.spec.ts`. It needs no secret of its own: it sends through Resend, reads seat emails with `SUPABASE_SERVICE_ROLE_KEY` and the PDF from `UPLOADS`. Without the service-role key (local dev) a company with seats cannot be sent: the message retries and is dropped, by design. The email is `production-external`, so staging delivers every notice to the support inbox and demo sends only to internal addresses. Publishing itself stays behind `LEGAL_PUBLISH_ENABLED` above.

**Traffic classification queue (AECI-1345).** `aeci-traffic-classify-{staging,demo,production}` (binding `TRAFFIC_CLASSIFY_QUEUE`) is created by the same idempotent `create_queue` step in `deploy.yml`, `promote-to-demo.yml` and `promote-to-prod.yml`, and needs the same two prerequisites. The `traffic-classify` cron enqueues one message at 00:45 UTC, and the consumer classifies the prior day (3 retries, batch size 1). Without the binding (local), the cron runs the job inline.

**Stripe reconcile queue (AECI-1503).** `aeci-stripe-reconcile-{staging,demo,production}` (binding `STRIPE_RECONCILE_QUEUE`) is created by the same idempotent `create_queue` step in `deploy.yml`, `promote-to-demo.yml` and `promote-to-prod.yml`. The `stripe-reconcile` cron enqueues one message at 01:15 UTC, and the consumer syncs every Stripe subscription onto its subscriptions (3 retries, batch size 1). The sync converges, so a retry is safe. A tier with no `STRIPE_SECRET_KEY` records a `skipped` run. Without the binding (local), the cron runs the job inline. `STAGE_2_PAID_TIERS_SPEC.md` §7.6 point 2.

**Brand asset removal queue (AECI-1618).** `aeci-brand-assets-{staging,demo,production}` (binding `BRAND_ASSETS_QUEUE`) is created by the same idempotent `create_queue` step in `deploy.yml`, `promote-to-demo.yml` and `promote-to-prod.yml`. The `brand-asset-removal` cron (`0 16 * * *`) enqueues one message a day, and the consumer removes the vendor-set logos of companies whose claim ended (3 retries, batch size 1). A retry is safe: the database half is guarded, and the stamp comes only after R2 succeeded. Without the binding (local), the cron runs the job inline. A new cron trigger takes about 15 minutes to propagate after a deploy. `STAGE_2_5_SPEC.md` §11.2, ADR 0051.

### 2b. Promote Workflow + `PROMOTE_KV` (AECI-563 / ADR 0021)

`POST /api/promote` returns `202 { jobId }` and commits inside a Cloudflare **Workflow**, one per environment (`aeci-promote-{staging,demo,production}`, plus the local-only `aeci-promote-preview` in the top-level block; binding `PROMOTE_WORKFLOW`, class `PromoteWorkflow`).

Since AECI-714 that binding carries **two job kinds**, not one: the product bundle, and a page of a connector catalogue (`POST /api/promote/connector-catalog`). One Workflow class, one KV namespace, one poll route — the params are a discriminated union whose `kind` is *absent* for the product arm, so instances created before AECI-714 keep replaying correctly. **No wrangler change was needed in any environment**, which is the point of doing it that way.

- [x] **`TOKEN_RATE_LIMIT` / `WRITE_RATE_LIMIT` — no provisioning at all** (AECI-773 / ADR 0026). Unlike every other binding on this list, Cloudflare's native `ratelimits` binding has **nothing to create**: `namespace_id` is an integer you choose and there is no `wrangler ratelimit create` subcommand. Do not go looking for a resource to provision. What it shares with `PROMOTE_KV` is the trap below it — the array is **not inherited** into a named environment (wrangler's own config schema says so verbatim), so each bucket is declared in the base block **and in each of the four env blocks**, each with its own `namespace_id`. Own id per (bucket, env) because counters are shared **account-wide** by namespace, across Workers — and the sibling `aec-integrations-review` app already ships this binding on the same account. `apps/api/src/wrangler-ratelimits.spec.ts` asserts all five blocks and the id distinctness; nothing else would catch a missing one, since the PR suite runs no `wrangler deploy --dry-run`.
- [ ] **No provisioning step needed for the Workflow itself** — unlike Queues, `wrangler deploy` creates/updates it from the `workflows` block in `apps/api/wrangler.jsonc`. It does require the **Workers Paid plan** (already satisfied for Queues) and the CI `CLOUDFLARE_API_TOKEN`'s existing **Workers Scripts: Edit** permission.
- [x] **`PROMOTE_KV` — all four namespaces provisioned 2026-08-12** and their ids are in `apps/api/wrangler.jsonc`, in the base block **and in each of the four env blocks**. The per-env entries are load-bearing: wrangler **replaces** (does not merge) the top-level `kv_namespaces` for an env, so an env block without its own `PROMOTE_KV` entry simply has no such binding. (A throwaway fifth tier would need its own pair too — §10.2.) Two key spaces (see `apps/api/src/lib/promote-jobs.ts`): `promote:payload:{jobId}` (24h) stages a bundle too large for the 1 MiB Workflow event-params cap, and `promote:result:{jobId}` (90d) mirrors the committed ID map so it outlives the 30-day instance retention.

  | Namespace | Id |
  |---|---|
  | `aeci-api-promote-preview` (local-only name since AECI-1268; the remote namespace is deleted in the operator checklist) | `48be5fd8a6284d6bb7b43b2f3aac323d` |
  | `aeci-api-promote-staging` | `0b8d4cba2df94a5eacb402693a8c76f4` |
  | `aeci-api-promote-demo` | `a43e06984ae0428a915bbeb3a78860b6` |
  | `aeci-api-promote-production` | `55f2cc73eaed406fa29726099280bb90` |

  To recreate from scratch (KV ids must be literal in the config at deploy time, so this can never be a CI step), from `apps/api`:
  ```bash
  for e in staging demo production; do
    pnpm exec wrangler kv namespace create "aeci-api-promote-$e"
  done
  # then paste each id into the base block AND that env's block:
  #   { "binding": "PROMOTE_KV", "id": "<id>" }
  ```
  **Verify with `wrangler deploy --env <env> --dry-run`** and confirm `env.PROMOTE_KV` appears in the binding table for the deployed envs — the binding name must be `PROMOTE_KV` (what the code reads), not the namespace title.
- [ ] **If the binding is ever absent it degrades gracefully** rather than failing closed: normal promotes (every real bundle) work unchanged; an oversize bundle is rejected `413 PAYLOAD_TOO_LARGE`; and the IDs are fetchable only for the instance retention window rather than the 90-day tail.
- [ ] **CLI gotcha:** because the top-level (local) entries carry both `id` and `preview_id` (mirroring `TAXONOMY_KV`), `wrangler kv key …` against them needs an explicit `--preview false` (or `--preview`) or it errors with "has both an `id` and a `preview_id` configured".
- [x] **Release ordering (cleared 2026-08-13):** the hard cutover meant a review app on the old synchronous `200` contract would break on every promote. Ordering was respected — the review app's AECI-567 (async kick-off/poll/collect) merged 2026-08-12, and prod was promoted to the async API afterwards. Keep the rule in mind for any future promote-contract change: **the review app ships first, then `promote-to-prod`.**

Operating a stuck or failed job: `docs/runbooks/catalog.md` → "Promote job errored or stuck".

### 3. Cloudflare Access

Already provisioned per `docs/access.md` §1. Re-verify after bootstrapping the staging hostname:

- [ ] `curl -I https://staging.aecintegrations.com` returns `HTTP/2 302` redirecting to Cloudflare Access (no service-token headers).
- [ ] `curl -I -H "CF-Access-Client-Id: …" -H "CF-Access-Client-Secret: …" https://staging.aecintegrations.com/api/version` returns `HTTP/2 200`.

### 4. GitHub Environments

- [ ] Create environment `staging` (no reviewers).
- [ ] Create environment `staging-refresh` (no reviewers) — used by AECI-77.
- [x] Create environment `production` with **Chris (`chris-walton`) as required reviewer** — used by AECI-78. The reviewer was only added by AECI-1239 (2026-10-14).

### 5. GitHub Actions secrets (`gh secret set <NAME>`)

From the Secrets table above, set at minimum:

- [ ] `CLOUDFLARE_API_TOKEN`
- [ ] `CLOUDFLARE_ACCOUNT_ID`
- [ ] `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` (already done per AECI-75)
- [ ] (No `DATABASE_URL_STAGING`. The Prisma Accelerate runtime path is retired, AECI-253.)
- [ ] `AECI_PG_URL_STAGING_MIGRATOR` in the `staging` and `staging-refresh` environments, and `AECI_PG_URL_STAGING_READONLY` in `staging` (draft, AECI-2642).
- [ ] (`DIRECT_URL_STAGING` / `SUPABASE_ACCESS_TOKEN` are **orphaned** — the Postgres `supabase db push` machinery was decommissioned in AECI-278 and nothing reads them any more; safe to delete from GH secrets.)
- [ ] `SUPABASE_ANON_KEY` — the **single shared** publishable/anon key for the auth project `ktuhnlypztujpsseujzx` (un-suffixed; the SAME value drives staging, demo and production, and local dev (the per-PR previews it once also served were retired 2026-10-10, AECI-1268) — ADR 0017). It must belong to the project named in `SUPABASE_URL`; a leftover per-project key (`…_STAGING` / `…_PRODUCTION` from before the consolidation) is what surfaces as `Invalid API key` at sign-in. Recommended (warn-and-skip) until 5.5.
- [x] `SUPABASE_SERVICE_ROLE_KEY` — the **single shared** GoTrue Admin API key for the auth project `ktuhnlypztujpsseujzx` (un-suffixed; the SAME value drives staging, demo and production — ADR 0017). *Optional* — recommended/warn-and-skip, never required for a deploy — but it **is** CI-consumed since AECI-530: `deploy.yml` / `promote-to-demo.yml` / `promote-to-prod.yml` push it to that tier's **API Worker**, where the `AUTH_AND_RLS.md` §3.1 split-identity seams read it. Not pushed to per-PR previews (deliberate) and never to a web Worker. Already set. See the service-role row in §Secrets for the accepted-risk note.

`DIRECT_URL_PRODUCTION` is now **orphaned** — `refresh-staging.yml` was gutted (no more `pg_dump`) and the prod promote touches no Supabase Postgres (AECI-278). The R2 snapshot keys are likewise orphaned. There is no `DATABASE_URL_PRODUCTION` (AECI-253). Production needs `AECI_PG_URL_PRODUCTION_MIGRATOR` in the `production` environment instead (draft, AECI-2642).

### 6. Cloudflare Worker secrets (`wrangler secret put <KEY> --env staging`)

Run from `apps/api` and `apps/web` respectively:

```bash
cd apps/api
# The Supabase service-role key goes to the API Worker ONLY — never the web Worker
# (AUTH_AND_RLS.md §3.1) and never local dev. CI pushes it from the shared
# un-suffixed GH secret on every staging deploy / demo + prod promote (AECI-530), so
# the line below is only a bootstrap/fallback for a Worker that has not had a CI
# deploy yet:
# wrangler secret put SUPABASE_SERVICE_ROLE_KEY --env staging
wrangler secret put DD_API_KEY --env staging
# CF_ZONE_ID is CI-pushed (see the note below) — this is a bootstrap fallback only.
# The API Worker does NOT take ADMIN_PURGE_TOKEN: that bearer gates the SSR Worker's
# own /admin/purge, which purges in-process (WC-6). There is no CF_PURGE_API_TOKEN
# anywhere — WC-10 retired it.
wrangler secret put CF_ZONE_ID --env staging              # WAF poll zone (AECI-262)
wrangler secret put CF_ANALYTICS_API_TOKEN --env staging  # WAF poll token (AECI-262)
# …plus any others the Worker reads at runtime
```

```bash
cd apps/web
wrangler secret put DD_API_KEY --env staging
# DD_APPLICATION_ID / DD_CLIENT_TOKEN / ADMIN_PURGE_TOKEN / CF_PURGE_API_TOKEN /
# CF_ZONE_ID are all CI-pushed (see the note below) — bootstrap fallbacks only.
wrangler secret put DD_APPLICATION_ID --env staging
wrangler secret put DD_CLIENT_TOKEN --env staging
wrangler secret put ADMIN_PURGE_TOKEN --env staging
wrangler secret put CF_PURGE_API_TOKEN --env staging
wrangler secret put CF_ZONE_ID --env staging
# …
```

> **Most of this list is now CI-pushed and only needs the GH secret.** Every deploy/promote
> (`deploy.yml`, `promote-to-demo.yml`, `promote-to-prod.yml`) idempotently pushes
> `REVIEW_APP_TOKEN`, the Algolia keys, `SUPABASE_ANON_KEY`, `ANTHROPIC_API_KEY`, `RESEND_API_KEY`,
> `DD_APPLICATION_ID`/`DD_CLIENT_TOKEN`, `CF_ANALYTICS_API_TOKEN`, and — since
> **2026-08-12** — the cache-purge trio (`ADMIN_PURGE_TOKEN` on web; `CF_PURGE_API_TOKEN` +
> `CF_ZONE_ID` on both Workers). Set the GH secret and the next deploy wires the Worker. The manual
> `wrangler secret put` matters only to bootstrap a Worker before its first CI deploy, or to
> unblock without waiting for one.

### 6b. Algolia indexes + keys (AECI-134)

One-time per env. Provisions the `staging_*` indexes and mints the scoped keys, then sets the secrets. The app-wide **root** admin key stays in your shell only — never `wrangler secret put` it. Full reference: `scripts/algolia/README.md` and CICD_PLAN §7.5.

```bash
# Run once for staging. Local dev and the Lighthouse run read the staging_* indexes too.
export ALGOLIA_APP_ID=…
export ALGOLIA_ADMIN_KEY=<root admin key>   # operator-held; NOT pushed to a Worker
node scripts/algolia/provision.mjs --env staging   # prints the keys + the commands below
```

- [ ] `gh secret set ALGOLIA_APP_ID` (shared — set once across all envs).
- [ ] `gh secret set ALGOLIA_SEARCH_KEY` and `ALGOLIA_ADMIN_KEY` (the printed search + management keys) — **single shared** secrets, one value for every env (no `_STAGING`/`_PRODUCTION`/`_DEMO` suffix). The shared search key must cover every env's indexes it serves.
- [ ] Web Worker `ALGOLIA_APP_ID` + `ALGOLIA_SEARCH_KEY`: **CI-pushed** by `deploy.yml` (staging) / `promote-to-prod.yml` (production) / `promote-to-demo.yml` (demo) from the shared `ALGOLIA_APP_ID` + `ALGOLIA_SEARCH_KEY` GH secrets above — set those and the next deploy/promote wires the web Worker (no manual `wrangler secret put` needed in steady state). To unblock _before_ the next deploy, push manually: `cd apps/web && wrangler secret put ALGOLIA_APP_ID --env staging` + `wrangler secret put ALGOLIA_SEARCH_KEY --env staging`. **Never the admin key on web.**
- [ ] API Worker: `cd apps/api && wrangler secret put ALGOLIA_APP_ID --env staging` + `wrangler secret put ALGOLIA_ADMIN_KEY --env staging`.
- [x] There is no preview Algolia set any more (AECI-1268). `provision.mjs` accepts only `staging|demo|production`.

**Shared keys and the docs indexes (AECI-1270).** The GitHub secrets `ALGOLIA_SEARCH_KEY` and `ALGOLIA_ADMIN_KEY` are one value for every tier, so they hold the **shared** keys. `--shared` creates `staging_docs` and `production_docs`, then mints or reuses `aeci:search:shared` and `aeci:management:shared`, each scoped by name to every tier's indexes and both docs indexes. It cannot be combined with `--env`. Run it before the first deploy that pushes the docs index. Until the secrets hold the shared management key, the push step 403s on `staging_docs`, and the box shows no results.

```bash
node scripts/algolia/provision.mjs --shared --rotate
```

- [ ] Count the indexes in the Algolia dashboard first. The two docs indexes take the app from 15 to 17 of 20 (§10.4).
- [ ] `gh secret set ALGOLIA_SEARCH_KEY` and `gh secret set ALGOLIA_ADMIN_KEY` with the printed shared values.
- [ ] Re-set both on every tier's Workers (the script prints the `wrangler secret put` lines for staging, demo and production), or let each tier's next deploy or promote push them.
- [ ] Then the first staging deploy with AECI-1270 pushes `staging_docs`, and the first production promote pushes `production_docs`. Demo reads `production_docs`, so its box has results only after that promote.
- [ ] Once every tier's Workers hold the shared pair, delete the old per-tier keys (`aeci:search:<tier>`, `aeci:management:<tier>`) in the Algolia dashboard. `--shared --rotate` deletes only earlier shared keys, so the per-tier ones stay valid until removed by hand.

#### 6c. PostHog (AECI-239 / Phase 7.4 → AECI-640 / ADR 0024)

**There is no PostHog secret to provision for a Worker.** Since AECI-640 the publishable
`phc_` project token is a committed per-env `vars.POSTHOG_PROJECT_KEY` in both
`apps/web/wrangler.jsonc` and `apps/api/wrangler.jsonc`, so a new tier gets analytics by
having a `vars` block, not by a `wrangler secret put`. `POSTHOG_HOST` is a public `var`
alongside it. What remains is org-side and CI-side:

- [ ] Point the tier at the right project (§3.6/D4): non-production tiers →
      `aec-integrations-dev` (**525793**); **production only** → `aec-integrations`
      (**354071**). Getting this wrong is the demo-pollutes-prod bug AECI-640 fixed.
- [ ] `gh secret set POSTHOG_CLI_API_KEY --body "<personal phx_ key>"` — **CI-only,
      never a Worker secret.** Scopes: `error tracking write` + `organization read`
      (source-map upload) plus insight/dashboard/alert write + project read (the
      AECI-647 `apply.sh`). Absent, source-map upload and the deploy-marker annotation
      leg warn-skip; the deploy still proceeds and the queryable `deployment` event
      still ships.
- [ ] Repo variables `POSTHOG_PROJECT_ID_PROD=354071` / `POSTHOG_PROJECT_ID_NONPROD=525793`
      (the workflows fall back to the literals, so they work without them).
- [ ] Operator, in the PostHog UI: enable **error tracking** on both projects (it is off
      today — an operator step, not a code gap) and configure the internal-user
      exclusion so the operator's own consented browser stops feeding production
      product analytics.
- [ ] Delete the now-unreferenced `POSTHOG_KEY_STAGING` / `POSTHOG_KEY_PRODUCTION` GH
      secrets. No workflow reads them.

> Datadog's `DD_*` provisioning was retired by AECI-651; the paragraphs below are kept
> only as the record of what has to be un-provisioned by hand. Both vendors ran in
> parallel until
> **AECI-651** (ADR 0024 dual-run).
- [ ] `gh secret set PEERINGDB_API_KEY` — un-suffixed, for the weekly `asn_registry` refresh
      (AECI-661). Optional + fail-open; absent → the fetch stays anonymous and is throttled.

### 7. Flip the gate

- [ ] `gh variable set SUPABASE_PROJECT_REF --body "<legacy-postgres-ref>"` (consumed by `deploy.yml` db-migrate-dev + `refresh-staging.yml` — AECI-77; the single legacy-Postgres gate ref shared with `promote-to-prod.yml`).
- [ ] `gh variable set STAGING_ENABLED --body "true"` (or set in the UI).

The next push to `main` will trigger `deploy-staging`. The smoke test (`scripts/verify-version.sh`) will assert that **both** `staging.aecintegrations.com/api/version` (API Worker) and `/_version` (SSR Worker, AECI-92) report `sha: <merge commit>`.

### 8. Production bootstrap — Chris's checklist for `promote-to-prod.yml` (AECI-78)

These steps must land before the first successful `promote-to-prod.yml` run. None of them are reversible from CI — they create infrastructure outside the repo.

- [ ] ~~**R2 snapshot bucket / lifecycle / access keys.**~~ **Retired (AECI-256).** The prod promote no longer `pg_dump`s prod to R2 — rollback of the app DB is a PlanetScale point-in-time restore. The `aeci-prod-snapshots` bucket and the `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `R2_ENDPOINT` GH secrets are no longer required by any workflow; delete them once any retained dumps age out.
- [ ] **`DIRECT_URL_PRODUCTION` — orphaned (AECI-278).** The prod promote touches no Supabase Postgres, and `refresh-staging.yml` was gutted (no more `pg_dump`), so no workflow consumes it. Skip it. (The service-role key is a separate concern — since AECI-530 CI pushes the shared un-suffixed `SUPABASE_SERVICE_ROLE_KEY` to the **API Worker** on staging/demo/production; see the service-role row in §Secrets.)
- [ ] **Production Worker secrets.** Run the same `wrangler secret put …` list from §6 against `--env production` from `apps/api/` and `apps/web/`. There is **no** `DATABASE_URL` / `DIRECT_URL` to push. The app DB is reached through the `HYPERDRIVE` binding (Prisma fully removed, AECI-278). `REVIEW_APP_TOKEN` is pushed automatically by `promote-to-prod.yml` on every promote (the manual put is a bootstrap fallback), as are `DD_APPLICATION_ID`/`DD_CLIENT_TOKEN` and — since 2026-08-12 — `ADMIN_PURGE_TOKEN` (web Worker) + `CF_ZONE_ID` (API Worker; `CF_PURGE_API_TOKEN` was retired in WC-10). Set the GH secret; the promote wires the Worker. (`RESEND_API_KEY` is **not** manual — `promote-to-prod.yml` pushes it from the shared, un-suffixed `RESEND_API_KEY` GH secret, graceful; AECI-240.) (The service-role key is **not** manual either — since AECI-530 `promote-to-prod.yml` pushes the shared un-suffixed `SUPABASE_SERVICE_ROLE_KEY` to the **API Worker** (never the web Worker); see the service-role row in §Secrets.)
- [ ] **Algolia production indexes + keys (AECI-134).** With the root creds exported (as in §6b), `node scripts/algolia/provision.mjs --env production`. Then:
  ```bash
  gh secret set ALGOLIA_SEARCH_KEY --body "<printed search key>"   # single shared key (covers production_* + the other envs' indexes)
  gh secret set ALGOLIA_ADMIN_KEY  --body "<printed management key>"  # single shared key, all envs
  # ALGOLIA_APP_ID is shared — already set in §6b.
  cd apps/web && wrangler secret put ALGOLIA_APP_ID --env production && wrangler secret put ALGOLIA_SEARCH_KEY --env production   # never the admin key on web
  cd ../api  && wrangler secret put ALGOLIA_APP_ID --env production && wrangler secret put ALGOLIA_ADMIN_KEY  --env production
  ```
- [ ] **PostHog production project (AECI-239 → AECI-640).** ~~`POSTHOG_KEY_PRODUCTION`~~ — **no secret to set.** The production `phc_` token for `aec-integrations` (**354071**) is a committed `vars.POSTHOG_PROJECT_KEY` in the `env.production` blocks of both `wrangler.jsonc` files; `POSTHOG_HOST` sits beside it. Production is the **only** tier on 354071. The one CI credential is `POSTHOG_CLI_API_KEY` (personal `phx_`, source maps + deploy-marker annotations) — see §6c.
- [ ] ~~**Project ref repo variable** (`SUPABASE_PROJECT_REF`).~~ **Orphaned (AECI-278).** The Postgres `supabase db push` gate was decommissioned — `deploy.yml`'s `db-migrate-dev` job was removed and `refresh-staging.yml` gutted — so no workflow links against this variable for the app DB. Nothing to set.
- [x] **Verify GH Environment.** The `production` GH Environment (created in §4) must list Chris (`chris-walton`) as a required reviewer. Without that, the workflow's `deploy-prod-workers` job will not pause for approval. It did not, until AECI-1239 added the reviewer on 2026-10-14.

Once all boxes are ticked, dry-run the workflow with a deliberately wrong `commit_sha` to verify the negative path: `pre-promotion-checks` must fail with `demo is not at <input> on both Workers (API + SSR), refusing to promote` and the run must stop before the `deploy-prod-workers` job.

### 9. Demo tier bootstrap — Chris's checklist for `promote-to-demo.yml`

The demo tier (`demo.aecintegrations.com`) is the showcase, inserted between staging and production. It was public until 2026-10-29, when it went behind Cloudflare Access (AECI-1530, `access.md`). It SHARES the prod Supabase project (so no new Supabase setup) but needs its own Cloudflare data-plane resources + a few GH secrets. Wrangler binds Hyperdrive and KV by id, so the new ids must be pasted into `apps/api/wrangler.jsonc`'s `env.demo` block. The demo Hyperdrive id ships as the fake placeholder `fake-hyperdrive-id-demo`.

- [ ] **Provision the demo database (draft, AECI-2642).** Create the demo database in the shared non-production PlanetScale cluster, with its `app`, `migrator` and `readonly` roles. Create a Hyperdrive config for it that connects as the `app` role, with query caching off (`--caching-disabled`). Paste its id over the placeholder. Set `AECI_PG_URL_DEMO_MIGRATOR` in the `demo` GitHub environment. The first `promote-to-demo` applies the baseline.
- [ ] **Provision demo Cloudflare resources** and paste the printed ids into `apps/api/wrangler.jsonc` (`env.demo`):
  ```bash
  cd apps/api
  pnpm exec wrangler kv namespace create aeci-api-taxonomy-demo  # → id
  for q in aeci-algolia-sync-demo aeci-algolia-drift-demo aeci-stats-demo \
           aeci-reconcile-demo aeci-data-quality-demo; do
    pnpm exec wrangler queues create "$q"                    # "already exists" is fine
  done
  ```
  (The queues are also created idempotently by `promote-to-demo.yml`; pre-creating is optional.)
- [ ] **Provision the demo Algolia index set + the one net-new key:**
  ```bash
  ALGOLIA_APP_ID=… ALGOLIA_ADMIN_KEY=<root admin key> \
    node scripts/algolia/provision.mjs --env demo           # creates demo_* indexes + prints a demo search key
  ```
  `ALGOLIA_APP_ID`, `ALGOLIA_ADMIN_KEY` **and `ALGOLIA_SEARCH_KEY` are all single shared** secrets now — one Algolia app spans all envs and the admin key reaches every index (`--env` is only an index-name prefix, NOT a per-env key scope). Demo therefore adds **no net-new Algolia GH secret**: it reads the same shared `ALGOLIA_SEARCH_KEY` as staging/production. ⚠️ Because the search key is shared, it must be scoped to cover `demo_*` (and every other env's indexes) — the old per-`demo_*` `ALGOLIA_SEARCH_KEY_DEMO` isolation no longer applies. Every other demo secret reuses the shared `*_PRODUCTION` values (demo shares the prod Supabase project + zone).
- [ ] **GitHub Environment.** Create a `demo` GH Environment (Settings → Environments) — already done. `promote-to-demo.yml`'s deploy job targets it; leave reviewers empty for an unattended promote, or add a required reviewer to gate it.
- [ ] **DNS — nothing to do.** `custom_domain: true` makes wrangler create `demo.aecintegrations.com` on the first demo deploy (reassigning the hostname off the old production Worker). No manual zone edits.
- [ ] **Cutover order (avoids any `demo.` downtime).** Run **promote-to-demo first** — `aeci-web-demo` claims `demo.aecintegrations.com` (reassigning it off the old production Worker) — then fill the demo database (the `tier-copy` workflow with destination `demo`, or re-promote the catalog + `db:seed-reviews`). **Then** run **promote-to-prod** — `aeci-web-production` keeps serving the existing production data on the apex + `www.`. (Historical: it also picked up an internal `prod.aecintegrations.com` here until AECI-807 retired that hostname.)

> **Apex cutover — wired in config (AECI-247/277); executes at launch.** The web/api wrangler configs now carry the cutover: `aecintegrations.com` + `www` are `custom_domain: true` on `aeci-web-production` (reassigned off the retired landing Worker on the next `promote-to-prod`), the production web Worker's `ALLOW_INDEXING="true"`, and the API Worker's `PUBLIC_SITE_URL` is the apex. The remaining launch-day steps are **ops, not code**: provision the launch-only SEO secret so the post-promote IndexNow ping fires — `gh secret set INDEXNOW_KEY_PRODUCTION` (AECI-236); `promote-to-prod.yml` pushes it to the prod API Worker (recommended/warn-and-skip — it stays a graceful no-op until set) — then run the ordered ceremony in `docs/runbooks/launch-cutover.md` (verify on the tier's existing served host — this was `prod.` at the time; that hostname is retired since AECI-807, so a re-run verifies on demo — promote, confirm the apex serves the app, send the Resend broadcast). *(The Google Indexing service-account secrets that used to sit here were removed in AECI-747 — that API accepts only `JobPosting`/`BroadcastEvent`, so the ping never did anything for our pages. Delete `GOOGLE_INDEXING_SA_EMAIL*` / `GOOGLE_INDEXING_SA_PRIVATE_KEY*` from GitHub Actions and from the production API Worker.)*

### 10. Throwaway tiers — the `stage2` pattern (AECI-637 / AECI-808)

**There is no `stage2` tier. It was torn down under AECI-808.** This section is kept as
the *pattern* for standing up a throwaway fifth tier, because the next one will want the
same trims and hit the same three traps. Everything below is written as procedure; none
of it describes something currently deployed.

<details>
<summary>Why the tier existed, and why it stopped existing</summary>

Staging auto-tracks `main` (ADR 0019), so the completed Stage 2 build on the long-lived
`stage-2` branch had no deployed surface. `stage2.aecintegrations.com` gave it one:
`aeci-{api,web}-stage2`, its own D1 database and KV, the single shared Supabase auth project
(ADR 0017), Cloudflare Access in front, hand-deployed from a `stage-2` SHA. Live
2026-08-20 → 2026-09; last deployed at `4c23496a`.

That reason expired on **2026-09-03**, when `stage-2` merged into `main` and was retired.
The tier then sat idle holding three secrets it should not have held — see the
"secrets" trap below — and was deleted under **AECI-808**.

</details>

#### 10.1 The shape: mirror `env.demo`, with three trims

Copy the `env.demo` blocks in both wrangler configs and change the names. Then remove:

- **`triggers.crons`** — a temp tier needs no scheduled jobs, and several of them
  (data-quality digest, attestation notify, entitlement expiry) send **real Resend
  email**. Every cron handler is env-gated by presence, so their absence is not a
  degradation, it is the point.
- **`queues`** — with no crons there is no producer for the five scheduled-job queues,
  and an uncached SSR Worker gives `CACHE_PURGE_QUEUE` nothing to invalidate. Both
  producer bindings are optional in `apps/api/src/env.ts` and no-op when unbound.
- **(web) the `exports` block** — no `exports` means uncached. On
  a test tier that is what you want: every request runs the render, so what you see is
  the deploy you just made, with no MISS→HIT wait and no purge story to operate.

**Keep `workflows`.** Workflows are created by `wrangler deploy` with no
`queues create`-style provisioning step, and `POST /api/promote` returns 503 without the
`PROMOTE_WORKFLOW` binding (`routes/promote-kickoff.ts`) — which would kill the
re-promote seeding path. One Workflow per env so instance ids never collide. AECI-637's
own checklist omitted this and was wrong.

Then add the tier to the `ENV` union in `apps/{api,web}/src/env.ts` **and** to the three
unions that must stay supersets of them or the build breaks: `PosthogEnv.ENV`
(`packages/shared/src/posthog.ts`) and `AlgoliaEnv` / `AlgoliaIndexPrefix`
(`packages/shared/src/algolia.ts`) — five memberships in all. The Algolia pair is a **compile** requirement, not a
claim that indexes exist: `algolia-drift-deps.ts` and `routes/promote.ts` assign the
Worker's `ENV` straight into an `AlgoliaEnv` position, so a tier in one union and not the
other is 2 × TS2322.

`isPublicSite()` should **not** include a throwaway tier: Access-gated means `/preview/*`
stays reachable and per-request response validation stays on, which is what you want.

#### 10.2 Provision

Prereqs: Workers **Paid** plan, `CLOUDFLARE_API_TOKEN` with Workers + Hyperdrive + KV edit.

The database comes first. Create one more database in the shared non-production PlanetScale cluster, with its three roles, and a Hyperdrive config for it that connects as the `app` role with caching off. Apply the baseline with `pg-migrate.ts` as its migrator role. Then the KV namespaces:

```bash
cd apps/api
pnpm exec wrangler kv namespace create aeci-api-taxonomy-<tier> # → id  (optional)
pnpm exec wrangler kv namespace create aeci-api-promote-<tier>  # → id  (optional)
```

`pg-script.ts` knows four tiers only: `local`, `staging`, `demo` and `production`. A fifth tier's `AECI_PG_URL_*` names need a code change there.

Paste the ids over the placeholders and commit. Both KV namespaces are genuinely
optional — `routes/taxonomy.ts` falls back to a direct database read, and `PROMOTE_KV` only
matters for an oversize promote bundle plus the 90-day result mirror — but each binding
must either carry a real id or be deleted; an all-zero id is not a valid namespace.

`TAXONOMY_KV` holds three key spaces. The first is the `GET /api/taxonomy` read-through cache. The second is the `sitemap:*` keys (AECI-1505): `sitemap:dirty`, `sitemap:built_at` and `sitemap:xml`, which carry no TTL. The third is the write-freeze switch, `ops:write-freeze` (AECI-2618). It is absent except during a maintenance window, and while it is set the tier refuses every database write (`docs/runbooks/write-freeze.md`). Without the binding the sitemap fragment is rebuilt from the database on every `GET /api/sitemap.xml` call and the rebuild cron skips with reason `no_kv_binding`, so give every tier that serves a public sitemap a real namespace. Do not flush the namespace as a cache reset. A flush during a freeze also deletes the switch and lifts the freeze. The next `/sitemap.xml` read would rebuild inline. `CACHE_STRATEGY.md` §5, "The sitemap rebuild".

DNS needs nothing: `custom_domain: true` provisions the hostname + cert on the first SSR
deploy. A **new** hostname reassigns nothing off another Worker (unlike the demo and apex
cutovers). Note the asymmetry at teardown — deleting the *Worker* drops the record, but
removing a route from the config does **not**; see §10.5.

Add the hostname as a destination on the existing **AECi Non-Prod** Access app
(`docs/access.md` §1) — not a second app; per "Locked decisions" there, splitting the app
per-surface has been observed to break Worker requests. Add
`https://<host>/**` to the shared Supabase project's redirect-URL allow-list, or
magic-link and OAuth callbacks silently fall back to the project Site URL.

#### 10.3 Trap 1 — the two secrets to leave OFF

This is the load-bearing part, and it is what made the idle tier a liability:

- **`SUPABASE_SERVICE_ROLE_KEY`.** Under ADR 0017 one auth project backs **every** tier
  including production, and this is the project-wide GoTrue Admin key: it can enumerate
  every real user, mint a session for any address, and delete identities.
  Before AECI-1468, `DELETE /api/account` on a throwaway tier deleted the **real production**
  `auth.users` row. Since then only a production erasure calls the delete. Without it the seams degrade as documented — reviewer emails read `null`, the
  admin claim queue's **Claimant account** signal reads "Account status unknown" for
  every row (`has_auth_account: null`, AECI-527 — the lookup is *skipped*, not a claim
  that no account exists), claim approval 503s, everything else works.
- **`RESEND_API_KEY`.** A single shared key that sends real mail to real addresses.
  Absent, every send is a fail-open `'skipped'`.

`LINEAR_API_KEY` is the third of the same shape — fail-open when absent, and it writes to
the shared team tracker. It is the worst of the three to leave on a throwaway tier, because
the board constants in `apps/api/src/lib/linear.ts` are hardcoded to the one live "Vendor
Requests" project: every fixture claim submitted on that tier files a **real** AECi issue.
`AECI-638` ("Claim: Fixture Procore (product)", 2026-08-24) and `AECI-662` (2026-08-26) are
the two that landed. Since AECI-851 the key is CI-pushed to **production only**, and the
absence of a staging/demo push is deliberate, not an oversight — see its row in §Secrets.

AECI-637 provisioned all three on 2026-08-24 for a specific test and recorded "remove them
the moment that test is finished". They were still there at teardown three weeks later. If
you provision one, put a date on it **and an owner**; "remove when done" is not a
mechanism.

#### 10.4 Trap 2 — Algolia is a quota decision, not a config line

The shared Algolia app is **over its index limit** (24 live against a 20 cap, verified
2026-08-20: `✗ Algolia setSettings failed: Too many indices (24>20)`). A full tier set is
7 more indexes (3 primaries + 4 sort replicas), so `provision.mjs` cannot create any.

*(AECI-636 PR-B, 2026-09-22.)* A full tier set is now 5 indexes: 3 primaries and 2 `name_asc`
replicas. PR-B retired the two "Most integrations" replicas in code only. Each environment's
settings apply **detaches** its pair, which leaves them as standalone indexes that still count
against the quota. The CI management key has no `deleteIndex` ACL, so an operator deletes them
by hand in the dashboard or with the root key. Do staging and demo after verification, and
production after a 7-day soak. The six names and the order are in `SEARCH_RANKING.md` §5a.
Preview's manual apply went **last**, because it created `preview_products_name_asc` and
`preview_vendors_name_asc`. The preview set is retired (AECI-1268).

| Step | Indexes |
|---|---|
| Recorded 2026-08-20 | 24 |
| After deleting the six detached replicas | 18 |
| After preview's apply (historical, 2026-09) | 20 of a 20 cap |

That was exactly at the cap. **State on 2026-10-10 (AECI-1268):** the app held 24 indexes against the cap of 20. They were 15 live, 3 `preview_*` and 6 detached replicas. Deleting the preview set and the six detached replicas, in the operator checklist below, leaves 15 of 20. **The docs search pair (AECI-1270)** adds `staging_docs` and `production_docs`: 17 of 20. A new tier set of 5 no longer fits. A throwaway tier would read `staging_docs` for docs search and needs no docs index of its own. Detail: `SEARCH_RANKING.md` §5a.
`stage2` shipped **without search** for exactly this reason and lost nothing that mattered
— the only Stage 2 feature reading Algolia is the AECI-529 account-status label on the search
surfaces, verifiable, at the time, on a PR preview against `preview_*` (that tier is retired, AECI-1268). No search card has rendered that label
since AECI-1131, and AECI-1264 removed the label on 2026-10-09. The vendor record still carries
`verified`, and nothing displays it.

Two things not to do if you hit this: do **not** point a temp tier at another tier's index
prefix (its promote→index hook would write into indexes that tier reads), and do **not**
overwrite the shared `ALGOLIA_SEARCH_KEY` GitHub secret with a per-env key — it is one
value that staging, demo and production all read. Raising the plan limit is the only
unblock that degrades nothing.

Without credentials `/search` renders the degraded shell (`algolia-bootstrap-inject.ts`
no-ops), which is a clean failure.

#### 10.5 Trap 3 — teardown is a first-class step

A half-torn-down temp env is worse than none, because the config blocks keep implying a
tier that no longer answers.

```bash
pnpm exec wrangler delete --name aeci-web-<tier> --force   # also drops the DNS record + cert
pnpm exec wrangler delete --name aeci-api-<tier> --force
pnpm exec wrangler kv namespace delete --namespace-id <taxonomy-id>
pnpm exec wrangler kv namespace delete --namespace-id <promote-id>
```

The Workflow needs no separate delete — it goes with the Worker. Then by hand: delete the tier's Hyperdrive config and its PlanetScale database, remove the
Access destination (**not** the app — staging and the workers.dev apps share it), remove the
Supabase redirect entry, and revert the repo side in one commit (both `env.<tier>` blocks,
the five union memberships from §10.1, the package scripts, the docs rows).

Deleting the **Worker** reaps its DNS record and cert. Removing a **route** from a Worker
that still exists does not — a Custom Domain is a separate Cloudflare resource and its
deletion is a dashboard action (Worker → Settings → Domains & Routes). That distinction is
what AECI-807 ran into retiring `prod.aecintegrations.com` from the live production
Worker; it does not apply when the whole Worker goes.

#### 10.6 Seeding, if you build one again

`pnpm db:seed:<tier>` chaining `catalog` → `phase2-fixtures` → `auth-fixtures` →
`version-diff-fixtures` → `connector-fixtures` → `sync-service-owner-fixtures` → `extension-fixtures` → `review-response-fixtures` → `long-list-fixtures` → `product-relations-fixtures` → `connector-lists-fixtures` is the pattern. `seed/catalog.sql` and
`seed/phase2-fixtures.sql` carry a "dev / CI only — never staging/production" warning;
applying them to a throwaway tier is a deliberate exception. Four things they give you
that a bare catalog does not:

| Fixture | What it unlocks |
| --- | --- |
| `phase2-fixtures.sql` verified vendor **+** its billing account and live subscription | The paid-tiers mirror is consistent. Seeding `verified = 1` **without** a live subscription is the classic mistake — nothing fails until something reads the mirror, then `license_mirror_drift` trips. Since AECI-1355 the vendor portal resolves the plan from the subscription. The fixture's `vendor_entitlements` row went with AECI-1358 PR 1, and migration 0082 dropped the table (2026-10-17). |
| `phase2-fixtures.sql` claim + `aeci` attestation | The pair page's "Layer B" and the vendor dashboard's Integrations tab have a real lane. |
| `auth-fixtures.sql` `vendor_admin` profile | `requireVendor()` authorizes the `/vendor` portal. Pair with `SUPABASE_VENDOR_TEST_USER_*`. |
| `version-diff-fixtures.sql` | Product versions + version-stamped attestations, so the version-diff selectors render. |
| `sync-service-owner-fixtures.sql` | `fx-evp-3` (Procore and Viewpoint Vista through Agave) claimed by Agave Inc. with three flows: one confirmed by the owner, one the owner removed, one the owner added (AECI-2039). So `/products/fx-procore/integrations/fx-viewpoint-vista` shows "Confirmed by Agave Inc. (fixture), which offers this integration", and the removed flow is absent. Its own file, because specs apply `connector-fixtures.sql` without the vocabulary. Idempotent. Ids `00000000-…-0000000008c*` to `8e*`. |
| `extension-fixtures.sql` | Two Revit extensions in `product_extensions` (AECI-710), so "Built within" and "Products built within Revit" render (`STAGE_1_5_SPEC.md` §13.3b). Idempotent (`INSERT OR IGNORE`). |
| `review-response-fixtures.sql` | Nine reviews on Dynamo for Revit (eight approved, one pending) and seven Autodesk replies: one per status, plus two pending for the admin queue e2e (AECI-1175, AECI-1177, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11c). Recomputes Dynamo's `review_count` and averages. The reviews have no reviewer and carry an `anonymized_at` stamp, the state an account deletion leaves, so `reviews_missing_anonymized_at` stays at zero (AECI-1920). Idempotent (`INSERT OR IGNORE`). Ids `d0000000-…-0000000011xx`, outside the review seeder's `aeceed00-` prefix. |
| `long-list-fixtures.sql` | `fixture-long-list` with 14 integrations, its 14 partners and three fixture-only categories (AECI-1868), so the grouped integration list renders. Idempotent. Ids `00000000-…-0000000018xx`. |
| `product-relations-fixtures.sql` | One platform family (AECI-2343, `STAGE_1_5_SPEC.md` §14): `fixture-keystone`, its two modules, their data lists, five partners and six integrations covering every lane outcome. Idempotent. Ids `00000000-…-0000000023xx`. |
| `connector-lists-fixtures.sql` | `fixture-hybrid-via` (a Via lane past 20 rows, and it powers 21 pairs) and `fixture-connector-hub` (powers 39 pairs), with two hubs and 25 partners (AECI-1788), so `products-connector-lists.spec.ts` runs every case. One unverified vendor, no category or review, so the data-quality run adds no finding (`src/test/seed-data-quality.spec.ts`). Idempotent. Ids `00000000-…-0000000019xx` to `21xx`. |

Four things they do **not** cover, all of which had to be applied by hand:

- **Reviews.** Only the fixtures on Dynamo for Revit are seeded, so most review sections and the moderation queue render empty.
  `db:seed-reviews -- --env <tier> --apply` writes a deterministic set (from
  `AECI_PG_URL_<TIER>_APP`, AECI-2636); every row
  carries the `aeceed00-…` id prefix so `--teardown --apply` removes exactly those. Its rows
  have `reviewer_id` NULL and an `anonymized_at` stamp at their moderation time, so the daily
  `reviews_missing_anonymized_at` check (error severity) stays at zero (AECI-1936). They keep
  their `reviewer_firm`, which a real account deletion would also clear. `src/test/seed-data-quality.spec.ts` applies the seeder's output
  over the seed chain and fails on any error-severity finding. Rows seeded before AECI-1936
  carry no stamp and are still reported until they are torn down or re-seeded.
- **An operator profile.** The fixture profiles are the two e2e personas; your own account
  has no row, so you sign in as a role-less user with no `/admin` and no `/vendor`.
  Authorization is per-tier database rows (`profiles`), so a profile there grants nothing elsewhere.
  `profiles.role` is **single-valued** and `admin` / `vendor_admin` are mutually exclusive
  by design (`lib/authz.ts`) — use a second account, don't re-role the one under test.
- **Home stats.** `GET /api/stats/home` **never live-aggregates** — `stats_cache` is its
  only source (`routes/stats.ts`), written by the 07:00 cron a temp tier does not run. Left
  alone the home page reports `0` over a full catalogue, which reads as broken. Insert the
  six scalar keys directly using `lib/home-stats.ts`'s own definitions (`total_reviews` and
  `total_contributing_firms` count **approved only**); leave the list and card keys absent
  so they fall back to `[]` / `null`.
- **`connector-fixtures.sql` is not idempotent** — plain `INSERT INTO`, so a second run
  fails on the PK. It is self-contained, so apply just it rather than re-running the whole
  chain, which would overwrite operator test state.

`ops:tier-copy` **cannot** copy into a fifth tier without code changes. Its destination is
`staging` or `demo` only, and the `tier-copy` workflow offers only those two. Production is never a
destination (AECI-2637). Re-promoting from the review app works if `REVIEW_APP_TOKEN` and the
`PROMOTE_WORKFLOW` binding are wired and the review app is pointed at the host.

#### 10.7 Verifying a hand-deployed tier

```bash
export HOST=https://<host>
export EXPECTED_SHA=$(git rev-parse HEAD)
export CF_ACCESS_CLIENT_ID=… CF_ACCESS_CLIENT_SECRET=…   # the aeci-gh-actions service token
bash scripts/verify-version.sh   # /api/version AND /_version both report the SHA
bash scripts/verify-health.sh    # /api/health → db:ok
```

Deploy **API first, SSR second** (the SSR `services.API` binding targets the API Worker),
and pass `--var COMMIT_SHA --var DEPLOYED_AT` on both or the version endpoints report
`unknown`.

Three diagnostic facts worth carrying forward:

- **`wrangler versions view <id>` needs no session at all** and is the reliable SHA check.
  Browser verification needs *two* independent sessions (Access + app sign-in), both of
  which expire within hours.
- **A lapsed Access session is misleading** — everything redirects to
  `the-wbs-project.cloudflareaccess.com` and page-text tools return "no text content" or
  hang. Useful trick: the `kid` query param on an Access redirect **is** the app's AUD tag,
  so one unauthenticated `curl -I` identifies which Access app guards a hostname, with no
  Access API permission needed.
- **A lapsed app sign-in bounces `/admin/*` and `/vendor/*` to `/auth/login?return=<url>`**
  since AECI-954 (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.6). Since 2026-09-22 the SSR gate
  refreshes an expired-but-refreshable session itself, so that bounce now means the
  refresh token is dead too, or GoTrue was unreachable. A working admin URL that starts
  redirecting to login is a lapsed session, not a broken deploy — probe `/api/vendor/me`.
  A **404** on those paths is the other answer and means something different: the session
  is live but the account is not an admin or not that vendor (`admin-shell.ts` renders
  `<aec-not-found/>` on a 403 from `GET /api/admin/summary`, ADMIN_PANEL_SPEC §7.1;
  `vendor-gate.ts` likewise).

Finally, no workflow targets a hand-built tier, so nothing emits a PostHog deploy marker
for you. `scripts/ci/posthog-deploy-marker.sh` accepts any tier value and always exits 0;
without it the tier's PostHog data has no deploy line and no queryable `deployment` row.


## Raw page-view store per tier (AECI-1384, ADR 0041)

Staging and production each have their own raw page-view store. Demo and local dev have none, so the
write is counted `skipped` there. Chris creates these resources before the PR merges, because the
deploy resolves the binding against the account.

| Resource | Staging | Production | Demo |
|---|---|---|---|
| R2 bucket | `aeci-page-views-raw-staging` | `aeci-page-views-raw-production` | none |
| Bucket lifecycle rule | delete after 400 days | delete after 400 days | none |
| Pipelines stream (schema-less, one required `value` column of type json) | `aeci_page_views_raw_staging` (`41fa49a18adb4b45badfbe0bf882b25c`) | `aeci_page_views_raw_production` (`636ba46aa57940f0870b0a7bbd1db2cd`) | none |
| Sink | `aeci_page_views_raw_staging_sink`: `r2`, Parquet, zstd, path `page_views`, partitioning `year=%Y/month=%m/day=%d`, roll 300 s | `aeci_page_views_raw_production_sink`, same settings | none |
| Pipeline | `aeci_page_views_raw_staging`: `INSERT INTO …_sink SELECT * FROM …` | `aeci_page_views_raw_production`, same | none |
| Worker secret `PAGE_VIEW_IP_HASH_SECRET` (API Worker) | set | set | not set |
| Binding in `apps/api/wrangler.jsonc` | `"pipelines": [{ "binding": "PAGE_VIEW_RAW", "stream": "41fa49a1…" }]` in `env.staging` | same shape with the production stream id in `env.production` | none |

- **Bindings are not inherited.** The base block and `env.demo` carry no `pipelines` entry on purpose.
- **Created 2026-10-16 on The WBS Project account**, with Chris's wrangler OAuth login. The Account API
  token in a local shell returned `Forbidden` on every Pipelines call even after Pipelines write was added
  to it, so run these commands as `env -u CLOUDFLARE_API_TOKEN pnpm wrangler …`.
- **Each record is `{ value: envelope }`.** The schema-less stream still requires the `value` field. A bare
  envelope fails validation and is dropped.
- **The deploy token needs Pipelines access**, as it needs R2 for `UPLOADS` (see "Logo storage
  deployment"). Pipelines needs a Workers Paid plan. Cost is under $1 a month, with 50 GB a month of
  sink included.
- **Secret.** `PAGE_VIEW_IP_HASH_SECRET` is a random string set by hand with `wrangler secret put`. It is
  not CI-pushed. Rotating it breaks IP-hash continuity inside a month and nothing else.
- **A missing production binding is alarmed.** The alert `pageviews-raw-unsent` fires on `outcome:skipped`.
  Runbook: `docs/runbooks/alerts.md` "Raw page-view store missed a capture".

## `page_views` archive per tier (AECI-1228, ADR 0050)

Staging and production each have a permanent `page_views` archive bucket. The 03:00 retention job
writes it, and the prune refuses a day it has not confirmed. Demo and local dev have none, so the
archive step reports `skipped` and the prune's archive gate is off there. Chris creates the buckets
before the PR merges, because a deploy fails when a bound bucket does not exist.

| Resource | Staging | Production | Demo |
|---|---|---|---|
| R2 bucket | `aeci-page-views-archive-staging` | `aeci-page-views-archive-production` | none |
| Bucket lifecycle rule | **none, ever** | **none, ever** | none |
| Binding in `apps/api/wrangler.jsonc` | `PAGE_VIEWS_ARCHIVE` in `env.staging.r2_buckets` | `PAGE_VIEWS_ARCHIVE` in `env.production.r2_buckets` | none |
| Var `PAGE_VIEWS_ARCHIVE_AGE_DAYS` | `"2"` | unset (371, the `@aeci/shared` default) | unset |

- **No lifecycle rule.** The archive is kept indefinitely (ADR 0050). A delete rule here would remove
  the only copy of rows the prune has already deleted from the database.
- **Bindings are not inherited.** The base block and `env.demo` carry no `PAGE_VIEWS_ARCHIVE` entry on
  purpose. `apps/api/src/wrangler-uploads.spec.ts` checks all four blocks.
- **Production fails closed.** With no binding in production the archive step reports
  `archive_unbound` and the prune refuses every `page_views` day it would delete. The alert
  `pageviews-archive-failed` fires. Runbook: `docs/runbooks/alerts.md` "page_views archive failed".
- **Staging archives at 2 days old.** So the path runs every night now, not first in June 2027. The
  first nights drain the staging backlog, 7 days a run.
- **Create the buckets** on The WBS Project account, with no lifecycle rule, before the deploy that
  binds them. The deploy token already has R2 access for `UPLOADS`.

## Turnstile per tier (AECI-1457, ADR 0049)

**Ruling 2026-10-29: Turnstile is part of the deployment process.** The API secret is required on
every tier and CI pushes it. A deploy fails when the tier's GH secret is missing. The web site key
is the on/off switch. It is required on staging, demo and production.

**Ruling 2026-11-02 (AECI-1581): production runs now, outside the EU, EEA, UK and Switzerland.** The
exclusion holds until the AECI-1458 counsel ruling, and AECI-1529 removes it. The published
`/legal/privacy` draft satisfies Cloudflare's invisible-mode condition for this trial, so a dated
version is not required first. The gateway stamps `Server-Timing: geo;desc="eu"` for an excluded
visitor, and the browser then loads no Turnstile. The stamp has no tier condition, so staging and demo
exclude the same visitors. The rules are in `CACHE_STRATEGY.md` §4a.1.

Staging and demo both carry committed site keys. Both tiers sit behind Cloudflare Access (demo from
2026-10-29, AECI-1530), so only allowlisted visitors and the CI service token load pages there. Their
verdicts come from us, not from the public, and are a functional test, not traffic evidence.
Production's verdicts come from the public.

| Tier | Widget hostnames | `TURNSTILE_SITE_KEY` (committed web var) | `TURNSTILE_SECRET_KEY` (API secret, CI-pushed) |
| --- | --- | --- | --- |
| **Local** | none: Cloudflare test keys | `.dev.vars` only, `1x00000000000000000000BB` (pass) or `2x00000000000000000000BB` (fail) | `.dev.vars` only, `1x0000000000000000000000000000000AA` (pass) or `2x0000000000000000000000000000000AA` (fail) |
| **Staging** | `staging.aecintegrations.com` | **required**, `env.staging.vars` | **required**, GH secret `TURNSTILE_SECRET_KEY_STAGING` |
| **Demo** | `demo.aecintegrations.com` | **required**, `env.demo.vars` | **required**, GH secret `TURNSTILE_SECRET_KEY_DEMO` |
| **Production** | `www.aecintegrations.com`, `aecintegrations.com` | **required**, `env.production.vars` | **required**, GH secret `TURNSTILE_SECRET_KEY_PRODUCTION` |

The local keys are Cloudflare's invisible-mode test keys. The `…AA` and `…AB` site keys are the
visible-widget variants and do not match an invisible render.

Two specs hold the rule. `apps/api/src/turnstile-secrets-ci.spec.ts` pins the three
`REQUIRED_SECRETS` entries and push steps. `apps/web/src/turnstile-site-key.spec.ts` fails unless
staging, demo and production each carry a `0x…` site key from a different widget.

**Set up a tier, in this order:**

1. Create the widget. In the Cloudflare dashboard on The WBS Project account, open Turnstile and
   add a widget. Set the mode to **Invisible**. Add only that tier's hostnames from the table
   above. Copy the site key and the secret key.
2. Add the GH secret. In the repository's Actions secrets, create `TURNSTILE_SECRET_KEY_STAGING`,
   `TURNSTILE_SECRET_KEY_DEMO` or `TURNSTILE_SECRET_KEY_PRODUCTION` with the widget's secret key.
3. Commit the site key. Add a `TURNSTILE_SITE_KEY` entry, with the site key as its value, to that
   tier's `vars` block in `apps/web/wrangler.jsonc`, through a PR. It is public, so it is a committed
   var, not a secret. Vars are not inherited between wrangler environments, so add it to that one
   block only.
4. Deploy. Staging deploys when the PR merges to `main`. Demo and production deploy through
   `promote-to-demo.yml` and `promote-to-prod.yml`. Each run pushes the secret to the API Worker.
5. Check it, from a location outside the exclusion. Open a detail page on the tier, then click to a second page. In the browser's network
   panel, `challenges.cloudflare.com` loads and the second page's `POST /api/page-views` body carries
   `turnstile_token`. `aeci.pageviews.turnstile` then shows `verdict:pass` in that tier's PostHog project.

**Turning a tier off** means removing its site key and deploying. The secret stays, because the deploy
requires it. A secret with no site key emits `verdict:absent` for every in-app view and stores null.

**Checking the exclusion.** Use a browser with DNT and GPC off, so that neither signal hides the result.
Open a detail page on `www.aecintegrations.com`, then click to a second page.

| VPN exit | Document `Server-Timing` | Network panel | Second page's `POST /api/page-views` |
| --- | --- | --- | --- |
| **An EU country** | includes `geo;desc="eu"` | no `challenges.cloudflare.com` request, no `POST /api/page-views/turnstile` | no `turnstile_token` |
| **The US** | no `geo` entry | `challenges.cloudflare.com` loads, `POST /api/page-views/turnstile` is sent | carries `turnstile_token` |

**Lifting the exclusion after AECI-1458 (AECI-1529).** Remove these together, in one PR:

- **Not the stamp.** Keep `isTurnstileExcludedRegion` and the `geo` append in `withGatewayServerTiming`
  (`apps/web/src/server-runtime.ts`) while ruling 21 stands. They are the browser report's hold too
  (`CACHE_STRATEGY.md` §4a.1): without the stamp the browser would post the report from a held region.
  The server would refuse the write, but the device access counsel called an Article 5(3) event would
  already have happened. Rename the function if its Turnstile name misleads, and keep its behaviour.
  The country list is `HELD_REGION_COUNTRIES` (alias `TURNSTILE_EXCLUDED_COUNTRIES`) with
  `isHeldRegionCountry`, in `packages/shared/src/api/held-region.ts`. **Do not delete the list.**
  `routes/page-views.ts` reads it directly. Lifting Turnstile's hold does not lift the report's.
- **The region check.** Remove the `regionAllowsCollection()` call from `turnstileSiteKey()` in
  `apps/web/src/app/core/turnstile-config.ts`. Keep the function itself: the browser report's gate
  (`browser-evidence-config.ts`, AECI-1714) still calls it.
- **The policy sentences.** The exclusion sentence in the bot-check bullet and in "Cookies and similar
  technologies" (`apps/web/src/content/legal/privacy-policy.md`). This text goes through the legal
  change workflow (`STAGE_1_SPEC.md` §27.2).
- **The legal note.** The AECI-1581 paragraph in `apps/web/src/content/legal/README.md`.

Then grep for `AECI-1581` and `geo;desc` and correct what is left, including the specs, EX-006 and
`CACHE_STRATEGY.md` §4a.1.

**The CSP is already open on every tier.** `script-src` and `frame-src` allow
`https://challenges.cloudflare.com` everywhere (`CACHE_STRATEGY.md` §7). Enabling a tier needs no
header change.

## Browser report per tier (AECI-1714, epic AECI-1711)

The page tracker's browser report (`ran` / `interacted`, `docs/ANALYTICS.md` §5) runs only where the
web Worker's committed var `BROWSER_EVIDENCE_ENABLED` is `"true"`. The SSR Worker then injects
`window.__AECI_BROWSER_EVIDENCE__ = { enabled: true }` into every page. Any other value, or none,
injects nothing, and the browser sends no report. It needs no secret. The endpoint is always
deployed, but the API stores a report only where its own `BROWSER_EVIDENCE_ENABLED` is `"true"`
too ("Browser report check per tier" above). Flip both in the same change.

| Tier | `BROWSER_EVIDENCE_ENABLED` (committed web var) |
| --- | --- |
| **Local** | `"true"`, the top-level `vars` block |
| **Staging** | `"true"`, `env.staging.vars` |
| **Demo** | `"true"`, `env.demo.vars` |
| **Production** | `"true"`, `env.production.vars` |

**Production turned on only after Privacy Policy 1.2 was in force.** The sentence that describes
the report (AECI-1712) is a promise only from its effective date, 2026-12-16. AECI-1715
flipped the var in the same PR that changed the pin, deployed at `fcaab679` on 2026-12-17, 05:56 UTC.
`apps/web/src/browser-evidence-enabled.spec.ts` pins all four values, so a flip without a matching
spec change fails CI.

The flag is per tier, not per visitor. A visitor with DNT or GPC, or one the gateway stamps with
`Server-Timing: geo;desc="eu"`, sends nothing on any tier. The script is stored with the cached page,
like the Turnstile config. That is safe because the value depends only on the tier, and a flip takes a
deploy, which starts a new cache namespace (`CACHE_STRATEGY.md` §4a). Staging and demo sit behind
Cloudflare Access, so their reports come from allowlisted visitors and are a functional test.

Local dev sends `ran` and `interacted` only when the request carries a `cf-ray` header, because
`wrangler dev` adds none and the gateway stamps no ray without one (`docs/local-dev.md` §4.4).

## Edge request log (AECI-1196, ADR 0045)

One store for the whole zone, not one per tier. Logpush jobs are zone-wide, so the log holds `www.`, the
apex, `demo.`, `staging.`, the review app on `review.` and the PostHog ingest proxy together. Nothing in the repo or on a Worker binds to it. AECI-1447 created
these resources on 2026-10-22 on The WBS Project account. Both jobs were created at about 07:22 UTC that day.

| Resource | Value |
|---|---|
| Account | The WBS Project (`004dc1af…`) |
| Zone | `aecintegrations.com` (`2246ff6d…`) |
| R2 bucket | `aeci-edge-log-prod-us`, location ENAM |
| Bucket lifecycle rule | `delete-after-400-days`, all prefixes, expire after 400 days |
| Prefix `graphql-backfill/` | The GraphQL pulls from before Logpush, 117 objects, copied 2026-10-24 by AECI-1448. CSV, not NDJSON. Under the same 400-day rule |
| Logpush job `http_requests` | id `1978506`, name `aeci-edge-log-http-requests`. Destination `http_requests/{DATE}/`, ndjson, gzip, RFC 3339 timestamps, sample rate 1. An explicit list of 107 fields: every field the zone offers except `ClientIP` |
| Logpush job `firewall_events` | id `1978507`, name `aeci-edge-log-firewall-events`. Destination `firewall_events/{DATE}/`, same format. An explicit list of 43 fields: every field the zone offers except `ClientIP` |
| Custom-fields ruleset | id `437f997da91246078372afa02ceccadb`, phase `http_log_custom_fields`, one rule (`19c08c0d…`), expression `true`, request headers `sec-gpc`, `dnt`, `sec-fetch-mode`, `sec-fetch-site`, `sec-fetch-dest`, `accept-language`, `sec-ch-ua`, `sec-ch-ua-mobile`, `sec-ch-ua-platform` |
| Notification | policy `684f0ef6a20a453e977b9d6cce072b02`, "AECi edge log: Logpush job disabled", alert type `failing_logpush_job_disabled_alert`, email to Chris |
| R2 writer token | `aeci-edge-log-logpush-writer`, Object Read & Write on `aeci-edge-log-prod-us` |

- **Wrangler cannot create Logpush jobs.** An agent creates them through the zone Logpush API with a
  one-off token Chris creates and revokes afterwards. It needs zone Logs Edit, which also covers the
  custom-fields ruleset, and account Notifications Edit for the notification. Create the bucket and
  lifecycle rule with wrangler from `/tmp`, OAuth login. Request bodies:
  `scripts/ops/2026-10-edge-log-logpush/README.md`.
- **The jobs write with a long-lived R2 token. Never revoke it.** The R2 writer token above supplies the
  S3 key pair in each job's `destination_conf`. Revoking it stops both jobs.
- **The field lists are explicit, not "all fields".** The zone offers no Bot Management fields
  (`BotScore`, `JA4` and the rest of ADR 0045 item 2) because Bot Management is not licensed. If it is
  bought, those fields appear in the zone's list but not in these jobs. A new field Cloudflare adds is
  not captured until someone edits the job.
- **A location hint only counts on a bucket name's first create.** The first `aeci-edge-log-production`
  was created without a hint and landed in APAC. Deleting it and recreating it with `--location enam`
  kept APAC, so the bucket was renamed. Pass `--location` the first time you create any bucket name.
- **Logpush never back-fills.** A job captures from the moment it starts. History before that is in the
  GraphQL pulls (`scripts/ops/2026-10-traffic-history/`), under `graphql-backfill/`. AECI-1448 copied them there on
  2026-10-24 with `scripts/ops/2026-10-graphql-backfill-copy/`. Its final pull overlaps the first job day by
  about 43 hours.
- **`ClientRequestHost` keeps a non-default port.** Rows such as `www.aecintegrations.com:2082` are separate
  values. Strip the port before grouping by host. Found in the day-two check of 2026-10-23, run 2026-10-24 (AECI-1447).
- **Read recipe:** `ANALYTICS.md` §11a. **Runbook:** `docs/runbooks/alerts.md` "Logpush job disabled".

## What lives where

| File | Purpose |
| --- | --- |
| `apps/web/wrangler.jsonc` | SSR Worker — has `[env.staging]`, `[env.demo]`, `[env.production]`; the top-level block is the local-dev config. |
| `apps/api/wrangler.jsonc` | API Worker — has `[env.staging]`, `[env.demo]`, `[env.production]`. `COMMIT_SHA` and `DEPLOYED_AT` declared with placeholder defaults per env; overridden at deploy via `--var`. |
| `apps/agent/wrangler.jsonc` | Catalog-agent spike Worker (ADR 0034) — default block (still bound to the retired preview API service; open decision, operator step 1; reads Postgres through its own read-only `HYPERDRIVE` binding) + `env.production` only. **Not what wrangler deploys**: it declares no `main`, because Flue's Vite plugin contributes that plus the per-agent Durable Object bindings into the emitted `dist/aeci_agent/wrangler.json`, which is the file `wrangler deploy -c` reads. Hand-deployed, not deployed by CI. |
| `.github/workflows/deploy.yml` | CI: lint, typecheck, unit, build, e2e local, integration local, then **`deploy-staging`** on push to `main` (gated by `vars.STAGING_ENABLED`). The independent `migrate-preview` job (AECI-828) and the parked preview-URL E2E and integration jobs were deleted on 2026-10-10 (AECI-1268). |
| `.github/workflows/refresh-staging.yml` | (AECI-77) one-button workflow that migrates the staging database and redeploys the staging Workers. It copies no data. |
| `.github/workflows/tier-copy.yml` | (AECI-2637, draft) dispatch-only copy of one tier's app data onto staging or demo, then an Algolia reindex and a cache purge. Replaced `apps/datatool`. |
| `.github/workflows/promote-to-demo.yml` | One-button workflow to promote a staging commit to the public demo tier (`--env demo`). Light sibling of promote-to-prod. No Supabase step (shared prod Supabase project). |
| `.github/workflows/promote-to-prod.yml` | (AECI-78) two-button workflow to promote a **demo** commit to production with manual approval. |
| `.github/workflows/drift-check.yml` | (AECI-264) PR-time schema-drift gate: `pnpm --filter @aeci/api db:generate` must leave `apps/api/migrations-pg/` clean (`apps/api/src/db/schema.ts` ↔ committed migrations), and every migration must apply to an empty Postgres. |
| `.github/actions/local-postgres` | (AECI-2632, draft) CI's local Postgres: starts the `postgres:18` image on 127.0.0.1, creates the app database under `AECI_PG_LOCALE`, and applies the baseline and reference seeds with `pg-migrate.ts`. Replaced `local-d1`. |
| `scripts/scrub-auth-credentials.sql` | (AECI-77) nulls credentials on `auth.users`, deletes `auth.sessions`/`auth.refresh_tokens`. |
| `scripts/seed-staging-users.sql` | (AECI-77) idempotent test-account seed for staging. |
| `scripts/smoke-test.sh` | (AECI-77) pluggable-HOST `/api/health` smoke test with Access headers. |

(The former `scripts/prisma-drift-check.sh` Postgres drift gate, `scripts/apply-authorization.sql` / `scripts/verify-rls.sql` GRANT/RLS scripts, `scripts/seed-reference-data.sh` taxonomy seed, and the `scripts/seed-from-staging.sh` local-Postgres helper were all deleted with the Postgres-app-DB decommission — AECI-278; schema drift is now the Drizzle `drift-check.yml`, and the taxonomy reference data is upserted into the app database from `apps/api/seed/taxonomy.sql` by `pg-migrate.ts`.)

Cross-references:
- [`docs/CICD_PLAN.md`](./CICD_PLAN.md) — the canonical CI/CD plan (this file is its operational companion).
- [`docs/access.md`](./access.md) — Cloudflare Access setup and service-token rotation.
- [`docs/migrations.md`](./migrations.md) — Postgres/Drizzle migration workflow (§0); the legacy Supabase-CLI body is auth-project-only history.
- [`AGENTS.md`](../AGENTS.md) — non-negotiable constraints (Drizzle over the Hyperdrive binding, `nodejs_compat` scope, `--var COMMIT_SHA` mandate, etc.).

## Logo storage deployment (AECI-955)

The API Worker declares `UPLOADS` in root plus staging, demo and production. Root is the local-dev block and uses `aeci-uploads-preview` as a local-only bucket name since AECI-1268; the deployed tiers use `aeci-uploads-staging`, `aeci-uploads-demo`, and `aeci-uploads-production`. Provision the three deployed private R2 buckets before deploying this change. No public R2 domain, bucket CORS or client storage credential is required: all writes and reads pass through the API Worker. Local Wrangler emulates R2. The remote `aeci-uploads-preview` bucket is deleted in the operator checklist.

**The deploy token needs `Workers R2 Storage: Edit`, and that is the first thing that breaks.** `wrangler deploy` resolves every `r2_buckets` entry against the Cloudflare API before it uploads, so a token without R2 access fails the deploy rather than degrading. The symptom is `A request to the Cloudflare API (/accounts/…/r2/buckets/aeci-uploads-preview) failed` with `Authentication error [code: 10000]` — and **10000 is the token, not the bucket**: a bucket that does not exist reports a not-found error naming it, so creating the bucket will not clear a 10000. Full provisioning steps and the `wrangler r2 bucket create` lines are in `CICD_PLAN.md` "Logo storage deployment".

**The `evidence/` prefix is locked for 4 years (AECI-1621, ADR 0056).** Since AECI-1621 the API Worker also writes the plan-change ranking snapshots into `UPLOADS`, under `evidence/plan-snapshots/` (`ANALYTICS.md` §11d). An R2 bucket lock on the `evidence/` prefix keeps them for 1461 days (4 years): R2 refuses any delete or overwrite of an object under it until then. The lock covers only that prefix. Logos and the legal PDFs under `legal/` stay deletable. One consequence: while any lock rule exists, the bucket cannot be emptied, so retiring a tier's bucket means removing the rule first, after its objects have aged out.

**Operator step after the AECI-1621 deploy: add the lock, once per tier.** Chris runs these by hand from the repo root, logged in to the WBS Project account. An agent never runs them. Each asks for confirmation. Staging first, after the deploy that carries migration `0123`:

```
pnpm --filter @aeci/api exec wrangler r2 bucket lock add aeci-uploads-staging --name evidence-4y --prefix evidence/ --retention-days 1461
```

Demo, after the promote to demo:

```
pnpm --filter @aeci/api exec wrangler r2 bucket lock add aeci-uploads-demo --name evidence-4y --prefix evidence/ --retention-days 1461
```

Production, after the promote to production:

```
pnpm --filter @aeci/api exec wrangler r2 bucket lock add aeci-uploads-production --name evidence-4y --prefix evidence/ --retention-days 1461
```

Check each with the next command. It should list one rule, `evidence-4y`, prefix `evidence/`, 1461 days.

```
pnpm --filter @aeci/api exec wrangler r2 bucket lock list aeci-uploads-production
```

The rule protects objects written before it too, so a snapshot written between the deploy and the lock is covered once the rule exists. Do not add a lifecycle rule on `evidence/`. A lock wins over a lifecycle rule anyway, and nothing should ever expire these objects.

### Acceptance chain lock (AECI-1680, ADR 0057)

Since AECI-1680 a nightly job (`acceptance-chain`, 18:00 UTC, on `RECONCILE_QUEUE`) writes the agreement acceptance chain into `UPLOADS` under `evidence/acceptance-chain/`: one hash-chained JSON file of row fingerprints a night, and DigiCert's RFC 3161 token beside it as `.tsr`. These files must never change. The 4-year `evidence/` rule above already covers them, but acceptance retention is the life of the account plus six years, which has no fixed end, so they get their own rule held indefinitely. When two rules cover a key, the longer one wins. The rule protects files written before it too. `ops:verify-acceptance-chain` reports `LOCK MISSING` as a failure when no rule covers the prefix, and `LOCK NOT INDEFINITE`, also a failure, when only the 4-year rule does (legal ruling 2026-11-17).

**Operator step right after the AECI-1680 deploy reaches each tier: add the lock, then run the verify.** Do it before that tier's first 18:00 UTC export if you can. Until the rule exists, a chain file can be overwritten. The DigiCert token stays the backstop, because an account admin can remove a lock rule. Chris runs these by hand from the repo root, logged in to the WBS Project account. An agent never runs them. Each asks for confirmation. An indefinite rule cannot lapse, and a bucket with it can never be emptied while it exists. Legal ruled for the indefinite rule on 2026-11-17, so do not swap in a fixed term. Staging first, after the deploy that carries migration `0125`:

```
pnpm --filter @aeci/api exec wrangler r2 bucket lock add aeci-uploads-staging --name acceptance-chain --prefix evidence/acceptance-chain/ --retention-indefinite
```

Demo, after the promote to demo:

```
pnpm --filter @aeci/api exec wrangler r2 bucket lock add aeci-uploads-demo --name acceptance-chain --prefix evidence/acceptance-chain/ --retention-indefinite
```

Production, after the promote to production:

```
pnpm --filter @aeci/api exec wrangler r2 bucket lock add aeci-uploads-production --name acceptance-chain --prefix evidence/acceptance-chain/ --retention-indefinite
```

Check each with the next command. It should list `evidence-4y` and `acceptance-chain`, the second with prefix `evidence/acceptance-chain/` and condition `indefinitely`.

```
pnpm --filter @aeci/api exec wrangler r2 bucket lock list aeci-uploads-production
```

Then run the verify on that tier. It must print `LOCK:  LOCKED`. `LOCK MISSING` and `LOCK NOT INDEFINITE` are both failures. It reads the database as the read-only role, so export `AECI_PG_URL_PRODUCTION_READONLY` first.

```
pnpm --filter @aeci/api ops:verify-acceptance-chain -- --env production --allow-production
```

Apply additive migration `0037_ambiguous_frightful_four.sql` before the Worker update. Rollback can leave the two nullable columns and bucket intact. The old Worker lacks the ownership fence, so pause promote while rolling back. Do not configure age-only lifecycle deletion: live logos may reference old objects. Uploads abandoned before saving remain unreferenced objects until a reference-aware cleanup is designed. Verify authenticated upload, public image headers and a save/repromote cycle in preview before promoting tiers.

## Operator steps after merge (AECI-1268)

The per-PR preview tier was retired on 2026-10-10. Its remote resources still exist until you delete them. Chris does these steps one at a time. An agent never runs them. Each one deletes something, so check the target name before you press enter.

Staging is now the review surface for humans and for Algolia. Staging's D1 was observed empty on 2026-10-09. Before you rely on staging for review, check that it has data. The `refresh-staging` workflow only migrates and redeploys. To fill the staging database and reindex, run the `tier-copy` workflow (see "Refresh-staging runbook" above). The `staging_*` search content follows staging's own sync, so it is only as fresh as staging's database.

0. **Precondition.** The AECI-1268 PR is merged and staging has deployed from it. Confirm with `/api/version` on staging.
1. **Decide `apps/agent`'s non-prod tier first.** Its default wrangler block binds the service `aeci-api-preview`. Deleting it breaks the agent. On the flip branch its database is a `HYPERDRIVE` binding with a local-only id. The options are to repoint the default block to staging (`aeci-api-staging` and a staging read-only Hyperdrive config) or to retire the default tier. This blocks steps 4 to 6.
2. **Delete the deployed `aeci-datatool` Worker.** The flip branch deletes `apps/datatool` from the repo (AECI-2637). `ops:tier-copy`, `ops:prune-integrations` and `ops:algolia-full-reindex` replace it. The deployed Worker still binds D1 until you delete it.
3. **Delete the leftover Workers.** Enumerate Workers through the Cloudflare Workers API and match `^aeci-(api|web)-pr-`. Delete each `aeci-web-pr-*` and `aeci-api-pr-*`. Then delete `aeci-api-preview`. Also look for a stray Worker named `aeci-web`, the old `env.preview` web name (`workers_dev: true`).
4. **Delete the Workflow `aeci-promote-preview`** if it survives the Worker deletion.
5. **Delete D1 `aeci-app-preview`** (`40b2021f-9023-4f4a-affb-9d2c657bb7e3`). Local dev is unaffected, because it runs on a local Postgres database.
6. **Delete the KV namespaces** `aeci-api-taxonomy-preview` (`9acd62934424496da76de31aa761255f`) and `aeci-api-promote-preview` (`48be5fd8a6284d6bb7b43b2f3aac323d`). Local KV is unaffected.
7. **Delete the R2 bucket `aeci-uploads-preview`.** Empty it first if needed.
8. **Algolia.** Delete the three `preview_*` indexes, and any `preview_*` replica that exists. Then delete the six detached `*_integration_count_desc` replicas left by AECI-636 (names and order: `docs/SEARCH_RANKING.md` §5a). The app goes from 24 indexes to 15 against the cap of 20. Delete the API keys `aeci:search:preview` and `aeci:management:preview` if they exist.
9. **Cloudflare Access.** Remove the preview destination or application. Take care with the "AECi Non-Prod" app. Its `aeci-*.thewbsproject.workers.dev` destination also covers `aeci-agent` and, until step 2, `aeci-datatool`. Narrow it to those hostnames. Do not delete it while either still runs on workers.dev.
10. **Supabase Auth redirect URLs.** Remove the `aeci-web-pr-*` and workers.dev preview entries. Keep `localhost` 8788 and 8790, staging, demo and `www`.
11. **GitHub.** Delete the `PREVIEW_URL` repository variable if it exists. Only the deleted parked jobs read it.
12. **Optional: re-scope the shared `ALGOLIA_SEARCH_KEY`** to `staging_*`, `demo_*` and `production_*` plus their replicas. Local dev and the Lighthouse run use it to read `staging_*`, so it must keep `staging_*`.
13. **Developers.** Delete any `ENV=preview` line from local `apps/web/.dev.vars`. Chris's own has one. It is harmless for search, because the label folds onto staging. It does make local report `env=preview` instead of `env=development`.
