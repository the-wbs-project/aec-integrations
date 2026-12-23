import type { CachePurgeMessage, OwnershipSyncMessage } from '@aeci/shared';
import type { Pipeline } from 'cloudflare:pipelines';

import type { LegalNoticeQueueMessage } from './lib/legal-notice';
import type { PromoteWorkflowParams } from './lib/promote-jobs';
import type { UrlStatusRunState } from './lib/search-console-urls';

/**
 * Which scheduled job a queue message asks the consumer to run. Each job's cron
 * string and slot reasoning live in `lib/cron-schedules.ts`. Whether a job is
 * queue-backed or runs inline (queue-less), and why, is on its `queueForJob` case
 * in `src/scheduled.ts`. Some queue-less jobs must stay that way because a retry
 * would do harm: `retention` and `request_confirmation_expiry` delete rows,
 * `entitlement_expiry` ends licenses and sends mail, and `indexnow_drain` must not
 * retry inside the IndexNow rate-limit window.
 */
export type ScheduledJob =
  | 'sync'
  | 'drift'
  | 'stats'
  | 'moderation'
  | 'reconcile'
  | 'data_quality'
  | 'waf'
  | 'attestation_notify'
  | 'analytics'
  | 'snapshot'
  | 'retention'
  | 'entitlement_expiry'
  | 'asn_registry'
  | 'indexnow_drain'
  | 'claim_stale_check'
  | 'protest_reply_reminder'
  | 'legal_first_effective_notice'
  | 'vendor_snapshot'
  | 'gsc_inspect'
  | 'claim_owner_fallback'
  | 'request_confirmation_expiry'
  | 'traffic_classify'
  | 'stripe_reconcile'
  | 'sitemap_rebuild'
  | 'vendor_claim_nudge'
  | 'brand_asset_removal'
  | 'acceptance_evidence_removal'
  | 'plan_snapshot'
  | 'acceptance_chain'
  | 'legal_retention'
  | 'search_ingest'
  | 'search_console_pages'
  | 'search_console_urls'
  | 'd1_insights'
  | 'link_check';

/**
 * Body of a message on a scheduled-job queue. The producer is the cron
 * `scheduled()` handler and the consumer is the `queue()` handler, both in
 * `src/scheduled.ts`. See `docs/adr/0013-algolia-jobs-via-queue.md`.
 */
export type ScheduledJobMessage = {
  job: ScheduledJob;
  /** What caused the enqueue: `cron` = the daily scheduled trigger; `manual` =
   *  an operator force-run (e.g. a Cloudflare Queues REST push — the consumer
   *  implies this when a message arrives without a `trigger`; see
   *  `ScheduledJobMessageInput`); `promote` = a promote's debounced home-stats
   *  request (AECI-1509, `stats` only, sent with a delay by
   *  `lib/home-stats-refresh.ts`). The consumer routes a `promote` message around
   *  the `job_runs` bookkeeping, which belongs to the cron. */
  trigger: 'cron' | 'manual' | 'promote';
  /** ISO 8601 enqueue timestamp, for staleness / observability. */
  enqueuedAt: string;
  /** Present only on a CHAINED `gsc_inspect` message (AECI-1236): the run spans
   *  several consumer invocations, and each one passes on the budget left. The
   *  cron's first message has none, which starts a fresh run. */
  gscInspect?: {
    runId: string;
    remaining: number;
    /** Rows whose inspection failed earlier in this run. Later chunks skip them,
     *  so a set of failing URLs cannot fill every chunk. Absent = none. */
    skipIds?: number[];
    /** Rows Google answered for earlier in this run. A quota stop with none is an alert. */
    answered?: number;
  };
  /** Present only on a `traffic_classify` BACKFILL message (AECI-1444,
   *  `DATABASE_SCHEMA.md` §9.7). The consumer classifies `day` instead of the day
   *  before `enqueuedAt`, then sends the next day with the same `through` until
   *  `day == through`. One day per invocation. The operator's first message comes
   *  from `ops:backfill-traffic-classifications`. The cron's message has none. */
  trafficClassify?: {
    /** `YYYY-MM-DD`, the UTC day this invocation classifies. */
    day: string;
    /** `YYYY-MM-DD`, the last day of the range, inclusive. */
    through: string;
  };
  /** Present only on a CHAINED `search_console_pages` backfill message (AECI-936).
   *  The cron's weekly message has none. Each backfill message pulls one chunk and
   *  re-sends the next with this cursor. The cursor only skips days and windows
   *  this run already tried: the `search_console_pulls` and
   *  `search_console_window_pulls` ledgers decide what is missing, so a message
   *  with no cursor starts at the oldest missing day. */
  searchConsolePages?: {
    runId: string;
    /** Chained messages so far in this run, 1 for the first backfill message. */
    chunk: number;
    daysAfter: string | null;
    windowsAfter: string | null;
    /** Present only on an operator re-pull (`ops:search-console-repull`): the
     *  ranges to pull again, ledgered or not. Every chained message carries it.
     *  A null bound is the floor, or the newest weekly day. */
    repull?: {
      days: { from: string | null; through: string | null } | null;
      windows: { from: string | null; through: string | null } | null;
    };
  };
  /** Present on a CHAINED `search_console_urls` message (AECI-937), which carries the
   *  URLs its run still has to ask about, and on an operator's first one
   *  (`ops:search-console-reinspect`, `chunk: 0`). The cron's first message has none.
   *  At most 300 URLs, well under the 128 KB message limit. */
  searchConsoleUrls?: UrlStatusRunState;
};

/**
 * What can actually *arrive* on a job queue. The cron producer (`enqueueOrRun`)
 * always sends a full {@link ScheduledJobMessage}, but a message may also be
 * pushed out-of-band — e.g. an operator force-run via the Cloudflare Queues REST
 * API sending just `{ "job": "stats" }`. In that case `trigger` and `enqueuedAt`
 * are absent on the wire, and the consumer implies them after the fact
 * (`normalizeJobMessage` in `src/scheduled.ts`): `trigger` → `'manual'`,
 * `enqueuedAt` → the queue's receive time. Only `job` is required — it selects
 * the handler. See `docs/adr/0013-algolia-jobs-via-queue.md`.
 */
export type ScheduledJobMessageInput = { job: ScheduledJob } & Partial<
  Omit<ScheduledJobMessage, 'job'>
>;

export type Env = {
  /**
   * Cloudflare D1 binding for the application database (ADR 0016).
   * Accessed via the Drizzle client factory `getDb(env)` (`src/db/client.ts`),
   * which asserts its presence. `wrangler dev` serves a local SQLite copy, and
   * each deployed tier binds its own database. Optional because some test/tooling contexts construct a partial Env without
   * a binding.
   */
  DB?: D1Database;
  /** AECI-955: private content-addressed logo storage. */
  UPLOADS?: R2Bucket;
  /**
   * AECI-1384 / ADR 0041: the raw page-view store. A Cloudflare Pipelines stream
   * (schema-less) with a Parquet sink into the per-env `aeci-page-views-raw-<env>`
   * bucket. Bound on staging and production only. Absent locally, on demo and in
   * tests, where `lib/page-view-raw.ts` counts the write as `skipped`. Miniflare's
   * local `send()` would discard the records anyway.
   */
  PAGE_VIEW_RAW?: Pipeline;
  /**
   * AECI-2260: the page-view ingest queue (`aeci-page-view-ingest-{env}`). The request path
   * puts one message here and the consumer (`lib/page-view-ingest.ts`) does the D1
   * work in batches, retrying instead of dropping. Absent → the same code runs inline
   * (unit tests). Declared in all four wrangler blocks.
   */
  PAGE_VIEW_QUEUE?: Queue<import('./lib/page-view-ingest').PageViewQueueMessage>;
  /**
   * AECI-1228 / ADR 0050: the permanent `page_views` archive. The 03:00 retention
   * job writes one gzip NDJSON object per day per table to the per-env
   * `aeci-page-views-archive-<env>` bucket, which has no lifecycle rule
   * (`lib/page-views-archive.ts`). Bound on staging and production only. Absent on
   * demo, locally and in tests, where the archive step reports `skipped` and the
   * prune's archive gate is off. Absent in production, the step reports
   * `archive_unbound` and the gate stays on, so the prune refuses `page_views` days.
   */
  PAGE_VIEWS_ARCHIVE?: R2Bucket;
  /**
   * AECI-1384: secret behind the raw store's monthly-keyed IP hash
   * (`monthlyIpHash` in `lib/hash.ts`). Wrangler secret on staging and production.
   * Absent → `ip_hash` is null and `aeci.pageviews.raw` tags `ip_hash:no_secret`.
   * Never falls back to an unkeyed hash.
   */
  PAGE_VIEW_IP_HASH_SECRET?: string;
  /**
   * AECI-1457: Cloudflare Turnstile secret for siteverify (`lib/turnstile.ts`). A
   * Wrangler secret, pushed by CI from `TURNSTILE_SECRET_KEY_{STAGING,DEMO,PRODUCTION}`
   * and deploy-REQUIRED on every tier (ruling 2026-10-29): the deploy fails without
   * it. Typed optional because local dev and tests run without it, and then
   * `verifyTurnstile` returns null with no fetch, every `turnstile_verdict` stays
   * null, and `aeci.pageviews.turnstile` emits nothing. Whether Turnstile runs on a
   * deployed tier is the web Worker's `TURNSTILE_SITE_KEY`, required on every tier.
   * EU, EEA, UK and Swiss visitors skip it until the counsel ruling in AECI-1458
   * (AECI-1581).
   */
  TURNSTILE_SECRET_KEY?: string;
  /**
   * Supabase service-role key (auth project only), used by every split-identity
   * seam via the Supabase Admin API — the register is `docs/AUTH_AND_RLS.md` §3.1
   * (ADR 0016 §3 / AECI-254): `auth.users` email reads (seam #2), GDPR erasure of
   * the `auth.users` row (seam #3), and vendor-claimant identity resolution —
   * email→user lookup (#4a) + account provisioning (#4b), AECI-527.
   *
   * Read in exactly ONE module, `lib/supabase-admin.ts` (the single-module
   * invariant, §3.1) — a project-wide auth key with no scoped alternative, so keep
   * it to one door.
   *
   * Provisioning (AECI-530, per ADR 0016 §6): a SINGLE shared, un-suffixed GH
   * secret — one Supabase auth project backs every env (ADR 0017) — that CI pushes
   * to THIS Worker on staging (`deploy.yml`), demo, and production
   * (`promote-to-{demo,prod}.yml`), each a graceful warn-and-skip step. Never on
   * the web Worker, and never on local dev, which runs keyless by design.
   *
   * Optional + fail-safe: absent → email reads degrade to `null`, claim resolution
   * reports `unavailable`, and the erasure `auth.users` delete is SKIPPED (the D1
   * erasure still commits, but the auth row survives). Since AECI-531 the skip
   * logs at error and counts `aeci.account.erasure.auth_delete`
   * `outcome:skipped_no_creds` (`AUTH_AND_RLS.md` §8 step 4).
   */
  SUPABASE_SERVICE_ROLE_KEY?: string;
  /**
   * Deployment environment label. Each wrangler env block sets this explicitly
   * (`staging`/`demo`/`production`); the top-level block that local dev runs
   * under sets `development`, and when unset (tests) both `/api/version` and the
   * telemetry tags report `development` — one
   * convention for the unset state (AECI-119). `demo` + `production` are the two
   * public, non-Access-gated tiers (see `@aeci/shared/deploy-env`).
   */
  ENV?: 'development' | 'staging' | 'demo' | 'production';
  /**
   * Commit SHA the Worker was deployed at (AECI-74). Injected via
   * `wrangler dev --var COMMIT_SHA:$(git rev-parse HEAD)` locally and
   * `wrangler deploy --var COMMIT_SHA:$GITHUB_SHA` in CI (AECI-71). Absent →
   * `/api/version` reports `sha: "unknown"`.
   */
  COMMIT_SHA?: string;
  /**
   * ISO 8601 datetime the Worker was deployed at (AECI-74). Injected via
   * `wrangler dev --var DEPLOYED_AT:$(date -u …)` locally. Absent →
   * `/api/version` reports the Unix epoch (a valid ISO datetime sentinel).
   */
  DEPLOYED_AT?: string;
  /**
   * PostHog transport config (AECI-642 / `docs/POSTHOG_MIGRATION_SPEC.md` §AW1).
   *
   * `POSTHOG_PROJECT_KEY` is the PUBLISHABLE `phc_` project token. It is not a
   * secret, so it is a committed per-env **var** in `wrangler.jsonc`: a CI-pushed
   * secret has a provisioning step that can be skipped silently (spec §3.2). It
   * authenticates all three pipes (OTLP logs, OTLP metrics, `posthog-node`
   * events). Absent → the whole transport is a no-op, so a keyless local Worker
   * boots cleanly.
   *
   * `POSTHOG_HOST` is the **ingest** origin (`https://us.i.posthog.com`), NOT
   * the management API (`us.posthog.com`); swapping them 404s. Defaults to the
   * US ingest host when unset.
   *
   * Topology (spec §3.6 / D4): local/staging/demo carry the
   * `aec-integrations-dev` (525793) token; ONLY production carries
   * `aec-integrations` (354071).
   */
  POSTHOG_PROJECT_KEY?: string;
  POSTHOG_HOST?: string;
  /**
   * Bearer token gating `POST /api/promote` (the review-app push endpoint).
   * Set as a Wrangler secret per environment; absent → every promote request is
   * rejected 401 (fail-closed). Compared constant-time in `lib/review-auth.ts`.
   */
  REVIEW_APP_TOKEN?: string;
  /**
   * Base URL of the review app's ownership receiver (AECI-1418,
   * `REVIEW_APP_PROMOTE_API.md` §4d). The consumer `PUT`s
   * `{REVIEW_APP_OWNERSHIP_URL}/vendors/{vendorId}`. A Wrangler secret per tier, pushed
   * by CI from `REVIEW_APP_OWNERSHIP_URL_{STAGING,DEMO,PRODUCTION}`. Required on
   * production (the promote-to-prod preflight fails without it, AECI-1427) and
   * recommended on staging and demo. Absent → every delivery is acked with an `unconfigured` ledger row, an
   * `aeci.ownership_sync.delivery{outcome:unconfigured}` count and a warn, so the gap
   * is visible (the AECI-851 lesson) and the queue does not churn retries.
   */
  REVIEW_APP_OWNERSHIP_URL?: string;
  /**
   * Bearer token the consumer presents to the review app's ownership receiver. The
   * reverse of `REVIEW_APP_TOKEN`: that one lets the review app call us, this one lets
   * us call the review app. A separate value so either can rotate alone. Same CI push
   * and absent behaviour as `REVIEW_APP_OWNERSHIP_URL`.
   */
  REVIEW_APP_OWNERSHIP_TOKEN?: string;
  /**
   * The ownership record schema the consumer sends (AECI-1413). A plain wrangler var,
   * `"2"` on production since AECI-1455 and `"1"` in the other blocks: a receiver that
   * does not parse v2 answers 400, and the consumer treats a 400 as permanent.
   * Read through `mirrorSchemaVersion` (`lib/ownership-sync.ts`), which maps anything
   * but `"2"` to 1.
   */
  REVIEW_APP_MIRROR_SCHEMA?: string;
  /**
   * HMAC signing secret for the inbound Linear webhook (`POST /api/webhooks/
   * linear`, AECI-212). Set as a Wrangler secret per environment; absent → every
   * webhook is rejected 401 (fail-closed). Verified constant-time in
   * `lib/linear-webhook-auth.ts` against the `Linear-Signature` header.
   */
  LINEAR_WEBHOOK_SIGNING_SECRET?: string;
  /**
   * Svix signing secret (`whsec_<base64>`) for the inbound Resend delivery webhook,
   * `POST /api/webhooks/resend` (AECI-1222), verified by `lib/resend-webhook-auth.ts`.
   * Each tier registers its own endpoint in the Resend dashboard, and each endpoint has its
   * own secret, so CI pushes a per-tier GH secret (`RESEND_WEBHOOK_SECRET_{STAGING,DEMO,
   * PRODUCTION}`) under this one name. **Fails closed:** unset → every delivery is a 401
   * and a warning. Never on the web Worker. `docs/email.md` §Delivery webhooks.
   */
  RESEND_WEBHOOK_SECRET?: string;
  /**
   * Stripe secret API key (`sk_test_…` on staging and demo, `sk_live_…` on production),
   * read by `lib/stripe.ts` (AECI-1499, epic AECI-1339). CI pushes a per-tier GH secret
   * (`STRIPE_SECRET_KEY_{STAGING,DEMO,PRODUCTION}`) under this one name, recommended and
   * warn-and-skip on every tier. Unset → `stripeCheckoutAvailable` is false and the
   * checkout, add and portal routes answer 503. API Worker only.
   */
  STRIPE_SECRET_KEY?: string;
  /**
   * Stripe webhook signing secret (`whsec_…`) for `POST /api/webhooks/stripe`. Each tier's
   * Stripe endpoint has its own, pushed from `STRIPE_WEBHOOK_SECRET_{STAGING,DEMO,
   * PRODUCTION}`, recommended and warn-and-skip. Locally it is the secret `stripe listen`
   * prints. **Fails closed:** unset → every delivery is a 401. API Worker only.
   */
  STRIPE_WEBHOOK_SECRET?: string;
  /**
   * Stripe Customer Portal configuration ids (`bpc_…`), one per interval. Plain wrangler
   * vars, one pair per Stripe account: the staging sandbox (local and staging), the demo
   * sandbox and the live account. Chosen by `stripePortalConfigFor` in `lib/stripe.ts`.
   */
  STRIPE_PORTAL_CONFIG_ANNUAL?: string;
  STRIPE_PORTAL_CONFIG_MONTHLY?: string;
  /**
   * The tier's Stripe sandbox account id (`acct_…`, AECI-1951), so the admin billing tab
   * links a customer in the right sandbox (`lib/stripe-dashboard.ts`). A plain var, not a
   * secret. Empty means unknown: the link falls back to `/test/customers/{id}`. Unused on
   * production, whose link is the live account's.
   */
  STRIPE_DASHBOARD_ACCOUNT_ID?: string;
  /**
   * `"true"` lets a vendor start a Stripe purchase on this tier (AECI-1339 ruling,
   * 2026-10-28). `"false"` on production until the switch-on. Read only through
   * `stripeCheckoutAvailable` (`lib/stripe.ts`), which also needs `STRIPE_SECRET_KEY`.
   * The webhook does not consult it.
   */
  STRIPE_CHECKOUT_ENABLED?: string;
  /**
   * `"true"` turns the private row threads on for vendors (AECI-1553,
   * `STAGE_2_ATTESTATIONS_SPEC.md` §15.16). Anything else, or absent, is off: every
   * vendor thread route answers `404 NOT_FOUND` and `GET /api/vendor/me` reports
   * `threads_enabled: false`. `"false"` on staging, demo and production for now
   * (ruled 2026-10-31). Read only through `threadsEnabled` (`lib/claim-threads.ts`).
   */
  THREADS_ENABLED?: string;
  /**
   * `"true"` turns My stack on (AECI-2216, `docs/MY_STACK_SPEC.md` §1, §12). Anything
   * else, or absent, is off: every `/api/account/stack` route answers `404 NOT_FOUND`
   * after the session guard. `"true"` on local and staging, `"false"` on demo and
   * production until the step A legal text is live. Read only through `myStackEnabled`
   * (`lib/my-stack.ts`).
   */
  MY_STACK_ENABLED?: string;
  /**
   * `"true"` lets an admin publish a legal version on this tier (AECI-1688,
   * `ADMIN_PANEL_SPEC.md` §5.22). Anything else, or absent, is off: every
   * `POST /api/admin/legal-versions` answers `409 LEGAL_PUBLISH_DISABLED` and the GET
   * reports `publish_enabled: false`. `"true"` on local and staging, `"false"` on demo
   * and production until every issue on the legal gate list has shipped. The release that
   * sets the first effective date turns them on: a passed effective moment blocks vendor
   * writes until an owner accepts (AECI-1677). Read only through `legalPublishEnabled`
   * (`routes/admin-legal-versions.ts`).
   */
  LEGAL_PUBLISH_ENABLED?: string;
  /**
   * `"true"` turns on the admin MCP server and its OAuth sign-in (AECI-2574,
   * `lib/admin-mcp/`). Anything else, or absent, is off: every MCP, OAuth and
   * `/.well-known/oauth-*` path answers `404 NOT_FOUND`. `"true"` on local and
   * production only (Chris, 2026-12-17). Read only through `adminMcpEnabled`.
   */
  ADMIN_MCP_ENABLED?: string;
  /**
   * `"true"` lets the daily vendor claim nudge send (AECI-1305, ruling 2026-10-31).
   * Anything else, or unset, makes the job return `skipped` (`disabled`) before it reads
   * anything. `"false"` on production until Chris turns it on. Every gate in
   * `docs/ACCOUNT_ONBOARDING_SPEC.md` §1.1 has landed (AECI-1595). Other tiers skip as
   * `not_production` first.
   */
  VENDOR_CLAIM_NUDGE_ENABLED?: string;
  /**
   * `"true"` says the browser report is captured on this tier (epic AECI-1711). The
   * server's half of the switch: it turns on both API writers of `browser_evidence`
   * (the `ran` on a `browser-spa` insert and the `POST /api/page-views/browser-evidence`
   * UPDATE, AECI-1713), and tells the `browser_evidence_coverage` data-quality check to
   * run (AECI-1715). The browser's half is the SSR Worker's var of the same name
   * (`apps/web/wrangler.jsonc`, AECI-1714), which the API cannot read. Anything else, or
   * unset, writes nothing and reports the check skipped. `"true"` on all four tiers.
   * Production turned on once Privacy Policy 1.2 was in force (AECI-1715). Change it
   * only in the same change as the web var. Read by `browserEvidenceEnabled` (`routes/page-views.ts`)
   * and `browserEvidenceCaptureEnabled` (`lib/data-quality.ts`).
   * `wrangler-browser-evidence.spec.ts` pins the four blocks.
   */
  BROWSER_EVIDENCE_ENABLED?: string;
  /**
   * `"true"` runs the weekly outbound dead-link check on this tier (AECI-1060, ruled
   * 2026-12-07: production only). Anything else, or unset, makes the `link-check` job
   * return `skipped` before it reads anything. Read only through `linkCheckEnabled`
   * (`lib/outbound-links.ts`).
   */
  LINK_CHECK_ENABLED?: string;
  /**
   * Cloudflare Workflow binding carrying the promote ingest (AECI-563 / ADR 0021).
   * `POST /api/promote` creates an instance whose **id is the caller-supplied job
   * id** — the kick-off idempotency key, since `create({ id })` throws on a
   * duplicate — and `GET /api/promote/jobs/:id` reads its status/output back.
   * One Workflow per environment (`aeci-promote-{staging,demo,production}`, and
   * local dev serves the base block's), so environments never share instances.
   *
   * Optional because some test/tooling contexts construct a partial Env without a
   * binding. Absent → promote rejects `503 DEPENDENCY_FAILURE` (a configuration
   * fault, not a caller error); the poll degrades to the KV result mirror.
   */
  PROMOTE_WORKFLOW?: Workflow<PromoteWorkflowParams>;
  /**
   * KV namespace backing the promote job protocol (AECI-563). Two key spaces, both
   * defined in `lib/promote-jobs.ts`:
   *   - `promote:payload:{jobId}` (24h) — a validated bundle too large to inline into
   *     the Workflow event params, which the platform caps at 1 MiB. Staged here by
   *     the kick-off and read back by the Workflow's first step.
   *   - `promote:result:{jobId}` (90d) — the committed ID map, mirrored so it stays
   *     fetchable after the Workflow instance ages out of its 30-day retention.
   *
   * Own namespace per environment. Optional + degrading: absent → an oversize bundle
   * is rejected `413 PAYLOAD_TOO_LARGE` (rather than silently over-filling the params)
   * and the IDs are only fetchable for the instance retention window.
   */
  PROMOTE_KV?: KVNamespace;
  /**
   * KV namespace for `GET /api/taxonomy` read-through caching (AECI-54).
   * Optional: the handler falls back to a direct D1 read when the binding is
   * absent. The 5-minute TTL is the only staleness bound: nothing invalidates
   * this key (`routes/taxonomy.ts`).
   */
  TAXONOMY_KV?: KVNamespace;
  /**
   * The admin MCP server's OAuth store (AECI-2574): registered clients, grants, tokens
   * and consent handles, all written by `@cloudflare/workers-oauth-provider`. Bound
   * only where `ADMIN_MCP_ENABLED` is `"true"`. With the flag on and this unbound,
   * every admin MCP path answers `503`.
   */
  OAUTH_KV?: KVNamespace;
  /**
   * Cloudflare native Workers Rate Limiting bindings (ADR 0026). The in-Worker
   * layer BENEATH the zone's two WAF rate-limit rules (`docs/waf-rate-limits.md`
   * §1/§6). Those rules count per client IP and cover only Rule A
   * (`POST /api/requests/*` plus the two lead-capture POSTs) and Rule B
   * (`POST /api/reviews`). Token-redemption and vendor-portal paths have no edge
   * rule, and §15.1's "per authenticated user" needs a non-IP key. These bindings
   * take an arbitrary string key and have no rule cap.
   *
   * `TOKEN_RATE_LIMIT` (10 / 10 s, keyed by IP) guards surfaces where the caller
   * PRESENTS a secret. `WRITE_RATE_LIMIT` (30 / 60 s, keyed by the authenticated
   * user — by vendor only on the vendor-SHARED seat mailer) guards authenticated
   * writes. Buckets, thresholds and the reasoning live in
   * `src/rate-limit-middleware.ts`.
   *
   * **`simple.period` is a strict enum of 10 or 60.** These are BURST caps and
   * they do NOT implement §15.1's hourly/daily intent — that stays D1-counted
   * over a table we already have (`INVITE_DAILY_LIMIT` in
   * `routes/vendor-seat-invites.ts`, the per-user review cap in `routes/reviews.ts`).
   *
   * **`ratelimits` is NOT inherited into a named environment**, so each binding is
   * declared four times in `wrangler.jsonc` (base, staging, demo, production),
   * each with its OWN `namespace_id`. Own namespace per environment for the same reason
   * every KV / D1 / Queue / Workflow here has one, plus a sharper one: rate-limit
   * counters are shared ACCOUNT-WIDE by `namespace_id`, across Workers — and the
   * sibling `aec-integrations-review` app already ships this binding on the same
   * account. A duplicated id silently merges two counters.
   *
   * Optional + fail-open: absent → `rateLimit()` calls `next()`, warns once per
   * isolate, and emits `aeci.api.ratelimit{outcome:unconfigured}` so a tier that
   * lost its binding is a non-zero series rather than silence. Fail-open because
   * fail-closed would 429 an entire non-prod tier, and because the binding is
   * legitimately absent in the plain-Node unit lane. The residual risk, a
   * deployed tier missing a block, is removed by the lockstep test
   * (`src/wrangler-ratelimits.spec.ts`), not by the runtime.
   */
  TOKEN_RATE_LIMIT?: RateLimit;
  WRITE_RATE_LIMIT?: RateLimit;
  /**
   * Cloudflare zone ID for `aecintegrations.com`. Public value, set per
   * environment as a Wrangler secret. Consumed (as the GraphQL `zoneTag`) by the
   * hourly AECI-262 WAF firewall-event poll (`scheduled.ts` `runWafMetricsJob`,
   * paired with `CF_ANALYTICS_API_TOKEN`). Optional: absent → the poll logs
   * `outcome:skipped_no_creds` and no-ops. Nothing else reads it.
   */
  CF_ZONE_ID?: string;
  /**
   * Cloudflare API token used by the hourly WAF firewall-event poll
   * (`scheduled.ts` `runWafMetricsJob`, AECI-262 / §15.1) to read the zone's
   * `firewallEventsAdaptiveGroups` over the GraphQL Analytics API and emit the
   * `aeci.waf.ratelimit.blocked` count. Scope: `Zone Analytics: Read` on
   * `aecintegrations.com`, a narrow read-only scope, so it is its own secret. Since
   * 2026-12-04 it also carries `Account Analytics: Read` for the weekly D1 query-cost
   * report (`runD1InsightsJob`, AECI-2264). One
   * un-suffixed GH secret covers the shared zone across all envs; CI pushes it per env (deploy.yml /
   * promote-to-demo.yml / promote-to-prod.yml — graceful warn-skip, no hard gate).
   * Optional + fail-safe: absent (with `CF_ZONE_ID`) → the poll logs
   * `outcome:skipped_no_creds` and no-ops (local/pre-provisioning). See
   * `docs/waf-rate-limits.md` §5.
   */
  CF_ANALYTICS_API_TOKEN?: string;
  /**
   * AECI-2264: the Cloudflare account and the D1 database the weekly query-cost report
   * (`lib/d1-insights.ts`) reads. Public values, set as vars in the staging, demo and
   * production blocks of `wrangler.jsonc`. The report authenticates with
   * `CF_ANALYTICS_API_TOKEN`, which also carries Account Analytics: Read since
   * 2026-12-04. Absent (local) → the report logs `outcome:skipped_no_creds`.
   */
  CF_ACCOUNT_ID?: string;
  D1_INSIGHTS_DATABASE_ID?: string;
  /**
   * PeeringDB API key for the weekly `asn_registry` refresh (AECI-661). Free
   * account, `Authorization: Api-Key <key>`.
   *
   * Optional + fail-open: absent → the fetch stays anonymous. Anonymous whole-list
   * reads are throttled hard, and a `429` leaves `asn_registry` empty, so every
   * read-time ASN annotation silently resolves to nothing (AECI-661).
   */
  PEERINGDB_API_KEY?: string;
  /**
   * IndexNow key for the daily URL submission (AECI-236, §20.2). Also the
   * contents of the `{key}.txt` verification file the SSR Worker serves at the
   * site root (`apps/web/src/server/routes/indexnow-key.ts`), so it is public by
   * design. Since AECI-1476 the batch route hands it to the GitHub Actions runner,
   * which sends the request. Set as a Wrangler secret. 8–128 chars of
   * `[A-Za-z0-9-]`. Optional + fail-open: absent (with or without
   * `PUBLIC_SITE_URL`) → nothing is buffered and the batch route answers
   * `{ skipped: 'no_creds' }` (local `dev:bound`, staging, demo).
   *
   * **Production only**: provision it only on the env whose web Worker has
   * `ALLOW_INDEXING="true"` (`apps/web/wrangler.jsonc`). Pinging IndexNow for a
   * `noindex` tier is a correctness bug, and the secret's absence is the
   * enforcement.
   */
  INDEXNOW_KEY?: string;
  /**
   * Bearer token gating the IndexNow runner's two internal routes (AECI-1476):
   * `POST /api/internal/indexnow/batch` and `…/batch/:batchId/result`. The GitHub
   * Actions runner (`.github/workflows/indexnow-send.yml`) presents it; the send
   * left the Worker because IndexNow refuses the shared Worker egress IPs.
   * Compared constant-time in `lib/review-auth.ts`. **Production only**, like
   * `INDEXNOW_KEY`. `promote-to-prod.yml` pushes it from the
   * `INDEXNOW_RUNNER_TOKEN_PRODUCTION` GitHub secret, recommended rather than
   * required. Absent → both routes answer 401 (fail-closed), the runner goes red,
   * and `aeci.indexnow.batch` stops, which the liveness sweep reports.
   */
  INDEXNOW_RUNNER_TOKEN?: string;
  /**
   * Bearer token gating `POST /api/internal/outbound-clicks/day` (AECI-940), the route
   * the daily outbound-click export posts PostHog's click totals to
   * (`.github/workflows/outbound-clicks-export.yml`). Compared constant-time in
   * `lib/review-auth.ts`. **Production only**: the export reads the production PostHog
   * project, and staging and demo sit behind Cloudflare Access. `promote-to-prod.yml`
   * pushes it from the `OUTBOUND_CLICKS_INGEST_TOKEN_PRODUCTION` GitHub secret,
   * recommended rather than required. Absent → the route answers 401 (fail-closed),
   * the export goes red, and the `outbound_clicks_stale` data-quality check fires.
   * Never a PostHog key: ADR 0024 keeps those out of every Worker.
   */
  OUTBOUND_CLICKS_INGEST_TOKEN?: string;
  /**
   * Canonical public site origin (no trailing slash, e.g. `https://www.aecintegrations.com`),
   * SHARED by two features: the absolute URLs submitted to IndexNow on promote
   * (AECI-236) AND the absolute links built in transactional emails (the product
   * page in the review-approved email, the guidelines in the rejected email —
   * AECI-240). Public value, set as a plain wrangler `var` per env (like
   * `SUPABASE_URL`). The API Worker is private: its own request URL
   * is NOT the public origin, so the canonical host must be configured here, not
   * derived from the request. Set it to the host the SSR Worker serves
   * (canonicals are self-referential to the serving origin, ADR 0011).
   * Absent → the IndexNow submission no-ops and email links are omitted (never a
   * dead host).
   */
  PUBLIC_SITE_URL?: string;
  /**
   * Algolia application id (AECI-134). One app shared across envs; only the
   * indexes and keys differ.
   */
  ALGOLIA_APP_ID?: string;
  /**
   * Algolia **management** key (AECI-134) — search + index-mutation ACLs, scoped
   * to this env's three indexes, rotated independently per env. NEVER
   * client-exposed: this is the API Worker only; the SSR Worker
   * (`apps/web/src/env.ts`) gets the query-only search key instead.
   */
  ALGOLIA_ADMIN_KEY?: string;
  /**
   * Local-only opt-in for Algolia WRITES (AECI-1268). A local run (`ENV` =
   * `development`, unset, or any label that is not a deployed tier) reads the
   * `staging_*` indexes and, by default, never mutates them: the sync cron, the
   * drift orphan sweep, the promote hook and the owner-write tail all no-op.
   * Exactly `"true"` (in `apps/api/.dev.vars`) lifts that. Ignored on
   * staging/demo/production, which always write their own set. Never set it on a
   * deployed Worker. See `lib/algolia-write-guard.ts`.
   */
  ALGOLIA_ALLOW_LOCAL_WRITES?: string;
  /**
   * Cloudflare Queue **producer** bindings for the daily scheduled jobs. The
   * cron `scheduled()` handler enqueues a `ScheduledJobMessage` here rather than
   * doing the work inline; the `queue()` consumer (`src/scheduled.ts`) runs it.
   * Bound on staging, demo and production (mirrors the cron triggers). Absent on
   * local `wrangler dev` → the scheduled handler falls back to running
   * the job inline (see `enqueueOrRun`), so a `--test-scheduled` tick is never
   * silently dropped. The Worker also *consumes* these queues (the consumer
   * bindings live in `wrangler.jsonc`, not the `Env` type). See
   * `docs/adr/0013-algolia-jobs-via-queue.md`.
   *
   * `ALGOLIA_SYNC_QUEUE` / `ALGOLIA_DRIFT_QUEUE` carry the Algolia sync (AECI-139)
   * and index-drift (AECI-140) jobs; `STATS_QUEUE` carries the home-stats compute
   * job (AECI-178); `RECONCILE_QUEUE` carries the request→Linear reconciliation
   * sweep (AECI-214) and the sitemap rebuild. Every queue carries the generic
   * `ScheduledJobMessage`; the consumer dispatches on `job`.
   */
  ALGOLIA_SYNC_QUEUE?: Queue<ScheduledJobMessage>;
  ALGOLIA_DRIFT_QUEUE?: Queue<ScheduledJobMessage>;
  STATS_QUEUE?: Queue<ScheduledJobMessage>;
  RECONCILE_QUEUE?: Queue<ScheduledJobMessage>;
  /**
   * Queue carrying the daily §23.1 data-quality job (AECI-241 / Phase 7.6).
   * Same producer/consumer split as the others; absent on local → the
   * cron runs the job inline (`enqueueOrRun`).
   */
  DATA_QUALITY_QUEUE?: Queue<ScheduledJobMessage>;
  /**
   * Queue carrying the daily §7 attestation detector sweep (AECI-302 /
   * `STAGE_2_ATTESTATIONS_SPEC.md` §7.4). Queue-backed rather than inline like the
   * read-only gauges because the job sends email and writes `audit_log`, so it
   * benefits from the consumer's native retries. It also carries the vendor claim
   * nudge (AECI-1305). Same producer/consumer split as the others; absent on local
   * → the cron runs the job inline (`enqueueOrRun`).
   */
  ATTESTATION_NOTIFY_QUEUE?: Queue<ScheduledJobMessage>;
  /**
   * Queue carrying the daily per-vendor snapshot (AECI-1210,
   * `DATABASE_SCHEMA.md` §9.12). Queue-backed so a transient D1 failure gets the
   * consumer's native retries: the write is an idempotent upsert on
   * `(day, vendor_id)`, so a retry cannot double-count. Absent on local →
   * the cron runs the job inline (`enqueueOrRun`).
   */
  VENDOR_SNAPSHOT_QUEUE?: Queue<ScheduledJobMessage>;
  /**
   * Queue carrying the daily traffic classification writer (AECI-1345,
   * `DATABASE_SCHEMA.md` §9.7). Queue-backed so a transient D1 failure gets the
   * consumer's native retries: the insert is `ON CONFLICT DO NOTHING` per
   * `(page_view_id, classifier_version)`, so a retry cannot duplicate a row. The
   * consumer classifies the day before the message's `enqueuedAt`, so a retry that
   * lands after the next midnight still writes the day the cron meant. A backfill
   * message (`ScheduledJobMessage.trafficClassify`, AECI-1444) names its day, and the
   * consumer re-sends the next day HERE. Absent on local → the cron runs the job
   * inline (`enqueueOrRun`), and a backfill has no chain to run on.
   */
  TRAFFIC_CLASSIFY_QUEUE?: Queue<ScheduledJobMessage>;
  /**
   * Queue carrying the daily Stripe reconcile (AECI-1503, `STAGE_2_PAID_TIERS_SPEC.md`
   * §7.6 point 2), the backstop for a Stripe webhook that never arrived. Queue-backed
   * so a transient Stripe or D1 failure gets the consumer's native retries. The sync
   * converges on the subscription as Stripe has it now, so a retry changes only what
   * still differs and cannot grant or end twice. Absent on local → the cron runs the
   * job inline (`enqueueOrRun`).
   */
  STRIPE_RECONCILE_QUEUE?: Queue<ScheduledJobMessage>;
  /**
   * Queue carrying the daily brand asset removal (AECI-1618, `STAGE_2_5_SPEC.md` §11).
   * Queue-backed so a failed R2 delete gets the consumer's retries. The stamp comes only
   * after R2 succeeded, so a retry finishes the work. Absent on local → the cron runs
   * the job inline (`enqueueOrRun`).
   */
  BRAND_ASSETS_QUEUE?: Queue<ScheduledJobMessage>;
  /**
   * Queue carrying the daily Google URL Inspection run (AECI-1236 / §20.2). A run
   * is about an hour of calls and a consumer invocation is capped at 15 minutes,
   * so the consumer handles one chunk and re-sends the next one HERE with the
   * budget left (`ScheduledJobMessage.gscInspect`). Absent on local → the
   * cron runs the chunks inline (`enqueueOrRun`).
   */
  GSC_INSPECT_QUEUE?: Queue<ScheduledJobMessage>;
  /**
   * Cloudflare Queue **producer** binding for cross-Worker cache-purge (WC-5 /
   * AECI-319 / ADR 0020 §3). The post-promote purge (`purgeAfterPromote`, the ordered
   * home-stats flow) and review moderation (`admin-reviews.ts`) enqueue a
   * {@link CachePurgeMessage} here; the **SSR Worker** consumes `aeci-cache-purge-{env}`
   * and issues `ctx.cache.purge()` from its own cache (the API Worker's zone-HTTP purge
   * is inert against native Workers Cache). Bound on staging + demo + production only
   * (the consumer binding lives in `apps/web/wrangler.jsonc`). Absent on local
   * `wrangler dev` → the producers no-op gracefully (no edge cache there).
   */
  CACHE_PURGE_QUEUE?: Queue<CachePurgeMessage>;
  /**
   * Producer binding for the ownership message to the review app (AECI-1418,
   * `REVIEW_APP_PROMOTE_API.md` §4d). The claim approval, the admin seat provision, a
   * proposal accept or decline and "Return records to AECi" each `send()` one
   * {@link OwnershipSyncMessage} here post-commit; the same Worker consumes
   * `aeci-ownership-sync-{env}` (`lib/ownership-sync.ts`). Declared in all four
   * `wrangler.jsonc` blocks, local dev included. Absent (unit tests) → the producer
   * emits `aeci.ownership_sync.enqueue{outcome:unbound}` and warns.
   */
  OWNERSHIP_SYNC_QUEUE?: Queue<OwnershipSyncMessage>;
  /**
   * Producer binding for the legal change notice (AECI-1620, `legal-terms-change`). A
   * material publish on `/admin/legal` and its re-send route each `sendBatch()` one
   * {@link LegalNoticeQueueMessage} per affected company (or, for a Terms or Privacy
   * version, per 25 accounts, AECI-1637) here; the same Worker consumes
   * `aeci-legal-notice-{env}` (`lib/legal-notice.ts`). Declared in all four
   * `wrangler.jsonc` blocks, local dev included. Absent (unit tests) → the fan-out
   * counts `aeci.legal_notice.enqueue{outcome:unbound}`, logs an error and leaves
   * `notice_enqueued_at` NULL.
   */
  LEGAL_NOTICE_QUEUE?: Queue<LegalNoticeQueueMessage>;
  /**
   * Producer binding for the weekly outbound dead-link check (AECI-1060). The Tuesday
   * cron `sendBatch()`es chunks of public URLs here; the same Worker consumes
   * `aeci-link-check-{env}` (`lib/outbound-links.ts`). Declared in all four
   * `wrangler.jsonc` blocks. Absent (unit tests) → the cron checks each chunk inline.
   */
  LINK_CHECK_QUEUE?: Queue<import('./lib/outbound-links').LinkCheckMessage>;
  /**
   * Supabase project base URL (AECI-193 / Phase 5.2), e.g.
   * `https://<ref>.supabase.co`. Public value, set as a plain wrangler var per
   * env. Used ONLY to derive the JWKS endpoint
   * (`${SUPABASE_URL}/auth/v1/.well-known/jwks.json`) and the expected `iss`
   * claim for user-JWT verification in `lib/user-auth.ts` — no DB round-trip,
   * no Supabase client on this Worker. Absent → `requireUserAuth()` rejects
   * every request 401 (fail-closed). The **anon key** is deliberately not bound
   * here: the API Worker verifies tokens with public JWKS material only
   * (AUTH_AND_RLS.md §4). The **service-role key** IS bound, separately, as
   * `SUPABASE_SERVICE_ROLE_KEY` — but only for the Admin-API split-identity seams
   * (AUTH_AND_RLS.md §3.1), never for token verification. This value is also the
   * Admin-API base URL those seams build on.
   */
  SUPABASE_URL?: string;
  /**
   * Bot-score sampling floor for `page_views` capture (AECI-177). When SET to an
   * integer N, captured page views whose `cf_bot_score < N` are dropped; UNSET
   * (the default on every tier) captures every view. Inert in practice: we do not
   * license Bot Management, so `cf_bot_score` is not a signal
   * (`docs/waf-rate-limits.md` §3b). Leave it unset. Parsed with `parseInt`; a
   * non-numeric value is treated as unset.
   */
  PAGE_VIEWS_MIN_BOT_SCORE?: string;
  /**
   * Retention-window overrides for the §7.4 pruning cron (AECI-584), in whole
   * days. UNSET on every tier — the reviewed defaults live in `@aeci/shared`
   * (`PAGE_VIEWS_RETENTION_DAYS` 400, `JOB_RUNS_RETENTION_DAYS` 90,
   * `NOTIFICATION_SENDS_RETENTION_DAYS` 400, `USER_ACTIVITY_RETENTION_DAYS` 400), and these
   * exist so §13 D5's figure can be **shortened** on one tier without a deploy.
   * Same declare-the-seam posture as `PAGE_VIEWS_MIN_BOT_SCORE` above.
   *
   * Parsed by `resolveRetentionDays` (`lib/retention-prune.ts`): must be a
   * finite integer `>= MIN_RETENTION_DAYS` (30 — D1 Time Travel's horizon).
   * Anything else is IGNORED and logged, not clamped: a typo'd `4` must fall
   * back to the reviewed default rather than quietly becoming the shortest legal
   * window, because the mistake it would cause is unrecoverable.
   *
   * Note these do NOT move `ADMIN_METRICS_MAX_DAYS` (a build-time constant), so
   * a shortened window leaves the admin API's query cap wider than what is
   * retained — which returns empty tails, not wrong numbers.
   */
  PAGE_VIEWS_RETENTION_DAYS?: string;
  JOB_RUNS_RETENTION_DAYS?: string;
  NOTIFICATION_SENDS_RETENTION_DAYS?: string;
  USER_ACTIVITY_RETENTION_DAYS?: string;
  /** Override for the `notification_delivery_events` window (AECI-1222). Same rules. */
  NOTIFICATION_DELIVERY_EVENTS_RETENTION_DAYS?: string;
  /** Override for the `ownership_sync_deliveries` window (AECI-1418). Same rules. */
  OWNERSHIP_SYNC_DELIVERIES_RETENTION_DAYS?: string;
  /**
   * Override for the age in days at which a `page_views` day is archived (AECI-1228).
   * The default is `PAGE_VIEWS_ARCHIVE_AGE_DAYS` (371) in `@aeci/shared`. Staging
   * sets `"2"` so the archive path runs every night. Parsed by
   * `resolveArchiveAgeDays` (`lib/page-views-archive.ts`): a whole number of at least
   * 1 and below the `page_views` window. Anything else is ignored and logged as
   * `aeci.pageviews.archive.invalid_age_override`.
   */
  PAGE_VIEWS_ARCHIVE_AGE_DAYS?: string;
  /**
   * Internal-traffic ASN list for the admin panel's read-time filter (AECI-574 /
   * `ADMIN_PANEL_SPEC.md` §13 **D10**): the coarse instrument for subtracting the
   * operator's own ISP from the traffic figures.
   *
   * **QUERY-TIME ONLY — three binding constraints (D10):**
   *   1. It is a `WHERE` clause evaluated at read time. It must NEVER touch
   *      `is_bot`, NEVER run at ingest, and NEVER enter
   *      `scripts/ops/backfill-page-view-bots.sql`. This is a different kind of
   *      object from `DATACENTER_ASNS` (`lib/bot-classification.ts`), whose
   *      membership doctrine is strict precisely because it writes a permanent,
   *      unreviewable classification. A read-time filter is toggleable and
   *      reversible, so that doctrine does not transfer — keep the two lists
   *      separate concepts and do not merge them.
   *   2. Show BOTH numbers, never substitute. Every count the panel returns
   *      carries the ASN-unfiltered figure as its primary value. That is a claim
   *      about THIS filter only: other exclusions (the operator retro-join,
   *      AECI-683; the class record, AECI-1460) apply on their own axes.
   *   3. Declare the seam, ship it UNSET. Do not hardcode an ASN.
   *
   * Format: comma / semicolon / whitespace-separated ASNs, with an optional `AS`
   * prefix — `"AS23700, 4134"` and `"23700 4134"` are equivalent. Parsed
   * leniently by `parseInternalAsns` (`lib/internal-asns.ts`), mirroring the
   * `parseRecipients` splitter (`lib/email.ts`) — junk entries are dropped, not
   * fatal. Absent (the default on every tier) → the filter is **unavailable**,
   * `excluding_internal` is null everywhere, and the UI hides the toggle. Same
   * declare-the-seam posture as `PAGE_VIEWS_MIN_BOT_SCORE` above.
   */
  ANALYTICS_INTERNAL_ASNS?: string;
  /**
   * Anthropic API key for review toxicity scoring (AECI-258). The Worker reads it at runtime to score review bodies via
   * Claude Haiku on `POST /api/reviews`. Set as a Wrangler secret per env.
   * Optional and **fail-open**: absent → `scoreToxicity()` is a silent no-op
   * that stores `null` (the expected state in local `dev:bound`),
   * and any outage also stores `null` (logged `warn`) — the score only ever
   * *flags* the moderation queue, it never blocks a submission. See
   * `lib/toxicity.ts` and `STAGE_1_PHASE_5_SPEC.md` §5.3.
   *
   * **GDPR prerequisite:** the Messages API has no per-request no-store control,
   * so the Anthropic org behind this key **must** have zero data retention (ZDR)
   * enabled before a real key is set — otherwise scored review bodies are retained
   * ~30 days outside the `AUTH_AND_RLS.md` §8 erasure boundary.
   */
  ANTHROPIC_API_KEY?: string;
  /**
   * Linear personal API key for the form→Linear pipeline (AECI-211 / Phase 6.4).
   * Set as a Wrangler secret per env. **Fail-open at RUNTIME** (mirrors
   * `ANTHROPIC_API_KEY`): absent → `createLinearIssueForRequest()` is a silent
   * no-op — no metric, no log — so the request still returns `201` and its row
   * simply sits `open` with `linear_issue_id=null` for the reconciliation sweep
   * (§6.7) to pick up. Since AECI-854 that path also **returns**
   * `{ status:'failed', reason:'no_api_key' }`, which is how the sweep names the
   * cause in its operator email; the metric stays silent on purpose.
   *
   * **Required at DEPLOY time on production, and production ONLY** (AECI-851):
   * `promote-to-prod.yml` pushes it from the un-suffixed `LINEAR_API_KEY` GH
   * secret, `require-secrets.sh` fails the promote when that secret is empty, and
   * `verify-worker-secrets.sh` re-asserts it on the live Worker afterwards.
   * Staging, demo and local dev deliberately get **no** push — the board
   * constants in `lib/linear.ts` are hardcoded to the one live "Vendor
   * Requests" project, so a non-prod tier would file fixture claims there as real
   * issues. Absent is therefore the expected state everywhere except production.
   *
   * Presented raw in the `Authorization` header (no `Bearer` prefix — Linear's
   * convention). See `lib/linear.ts`, `STAGE_1_PHASE_6_SPEC.md` §6.1/§6.2, and
   * `apps/api/src/linear-secrets-ci.spec.ts` (the CI gate).
   */
  LINEAR_API_KEY?: string;
  /**
   * Google service-account key, the whole key-file JSON (AECI-1236). Two readers
   * sign a `webmasters.readonly` token with it (`lib/google-service-account.ts`):
   * the daily URL Inspection run (`lib/gsc-inspect-job.ts`) and, since AECI-820,
   * the weekly search ingest (`lib/search-ingest.ts`), which reads Search
   * Analytics and Sitemaps. The account needs read access to the
   * `sc-domain:aecintegrations.com` Search Console property and nothing else.
   *
   * **Production only, and recommended rather than required.** The worklist only
   * fills where `INDEXNOW_KEY` is set, which is production. `promote-to-prod.yml`
   * pushes it from the `GSC_SA_KEY_JSON_PRODUCTION` GH secret; when it is absent
   * the run is `skipped` with `aeci.gsc_inspect.run{outcome:skipped}` emitted, so
   * a missing key is visible rather than silent (the AECI-851 lesson). The ingest
   * skips the same way, with `aeci.search_ingest.run{outcome:skipped}`.
   */
  GSC_SA_KEY_JSON?: string;
  /**
   * Bing Webmaster Tools API key (AECI-821). Read by the Bing lane of the weekly
   * search ingest (`lib/search-ingest-bing.ts`), which sends it as `?apikey=` on
   * three read calls. The key is the user's, not the site's, and Bing offers no
   * read-only scope, so it can also call BWT's write methods. It never appears in a
   * log line, a `job_runs` detail or a metric attribute (`lib/bing-webmaster-api.ts`).
   *
   * **Production only, and recommended rather than required.** `promote-to-prod.yml`
   * pushes it from the `BWT_API_KEY_PRODUCTION` GH secret, warn-and-skip when empty.
   * Absent, the Bing lane is `skipped` with `aeci.search_ingest.run{engine:bing,
   * outcome:skipped}` emitted, so a missing key is visible.
   */
  BWT_API_KEY?: string;
  /**
   * The site exactly as Bing Webmaster Tools registered it, e.g.
   * `https://www.aecintegrations.com/` (AECI-821). A plain per-env var, not a secret.
   * Set on production only (AECI-936, read from BWT by Chris on 2026-12-16), where the
   * `BWT_API_KEY` secret is. Staging, demo and local leave it unset. Unset, or naming any
   * host but `www.aecintegrations.com`, the Bing lane is `skipped` (`no_site_url`,
   * `site_url_not_www`), because every `search.bing.www.*` key names the `www.` host.
   * The key travels in the query string. AECI-2075 showed `redact_query_string` keeps
   * it out of stored traces, so setting it is safe (`docs/environments.md`).
   */
  BWT_SITE_URL?: string;
  /**
   * The support inbox: the one recipient for every operator email the API Worker
   * sends (AECI-1220). It reaches:
   *
   *   - the transactional operator alerts: moderation, lead capture, feedback, new
   *     claim, contest and protest, the §6.2 stuck-request digest, the term-expiry
   *     copy, the AECI-862 stale-claim digest and the attestation ops digest;
   *   - the two cron digests, data quality and analytics. Analytics and the stale-claim
   *     digest send from production only, data quality from production and demo
   *     (`envRule` in `lib/notifications/registry.ts`).
   *
   * Keep it to ONE address. The digests parse it as a list (`parseRecipients`), but
   * the transactional alerts pass it to Resend verbatim, and outside production the
   * tier policy refuses a value with a comma in it. Plain wrangler var,
   * `support@aecintegrations.com` on staging, demo and production. Absent → every
   * operator send is a `skipped` no-op and the triggering action still succeeds. The
   * metric and the log line each sender emits are the backstop (§6.2).
   */
  SUPPORT_EMAIL?: string;
  /**
   * Who gets the Monday weekly digest (AECI-2532): Chris and Bill. A comma-separated
   * list, read by `parseRecipients`. Production only, like the daily digest. Absent →
   * the weekly send is a `skipped` no-op, and the daily digest is unaffected.
   */
  WEEKLY_DIGEST_TO?: string;
  /**
   * Resend API key — the single transactional-email secret for the API Worker.
   * Powers BOTH the §11.1 transactional templates (AECI-240 / Phase 7.5 — review
   * submit/moderate, account delete, the reconcile-sweep admin alert) AND the daily
   * data-quality digest (AECI-241, `sendEmail`). A Wrangler **secret**: CI pushes
   * the one shared, un-suffixed `RESEND_API_KEY` GH secret to staging, demo and
   * production. Optional and **fail-open** (mirrors
   * `ANTHROPIC_API_KEY`): absent → every `lib/email.ts` send is a silent `'skipped'`
   * (the expected state in local `dev:bound`), so the triggering
   * action / cron still succeeds. See `docs/email.md`. Presented as a Bearer token to Resend.
   */
  RESEND_API_KEY?: string;
  /**
   * Sender for the §11.1 transactional emails — the Resend `from` (AECI-240).
   * Accepts a bare address or a `Name <addr>` form (e.g.
   * `AEC Integrations <notifications@aecintegrations.com>`). Must be a verified
   * Resend domain. Absent → sends `'skipped'` (alongside an absent `RESEND_API_KEY`).
   * Set as a plain wrangler var per env. See `docs/email.md`.
   */
  EMAIL_FROM?: string;
  /**
   * Operator blind copy on EVERY email the API Worker sends, both transports in
   * `lib/email.ts` (transactional templates and the cron digests). A send with a
   * `List-Unsubscribe` header gets a separate `COPY:` message instead of a bcc,
   * so the copy cannot opt the recipient out (`sendOperatorCopy`). Lets the
   * operator see exactly what users receive. Comma/whitespace-separated list,
   * parsed by `parseRecipients`; an address already in `to` is not repeated.
   * **Unset on every tier since AECI-1220.** The send ledger (`notification_sends`)
   * records each send, and the copies kept personal data in the support mailbox
   * after an account deletion. The code path stays, so turning it back on is one
   * plain wrangler var per tier. Absent → no `bcc` field. See `docs/email.md`.
   */
  EMAIL_BCC?: string;
  /**
   * Sender for the data-quality digest (AECI-241): a single verified Resend sender.
   * The recipient is `SUPPORT_EMAIL` (AECI-1220). Plain wrangler var per env. Absent →
   * the send is a `skipped` no-op. The analytics digest (AECI-526) uses the shared
   * `EMAIL_FROM`. Data quality sends from production and demo, analytics from
   * production only.
   */
  DATA_QUALITY_EMAIL_FROM?: string;
};
