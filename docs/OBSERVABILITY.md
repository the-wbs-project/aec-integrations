# Observability

How AECi is monitored: the pipe topology, the attribute vocabulary, the
custom-metric catalogue, the dashboards, and the alerts. This is the
**is-it-healthy** half of the telemetry story. The **are-people-getting-value**
half — the product event catalogue, the activation funnel, identity, groups and
feature flags — is [`ANALYTICS.md`](./ANALYTICS.md). Both land in PostHog; the
split is by question, not by vendor, and neither file repeats the other.

Governing specs: `docs/STAGE_1_PHASE_2_SPEC.md` §14 for the catalogue itself, and
[`POSTHOG_MIGRATION_SPEC.md`](./POSTHOG_MIGRATION_SPEC.md) + [ADR
0024](./adr/0024-observability-migrates-to-posthog.md) for the vendor migration.
Implemented in AECI-66 on top of the Datadog plumbing from AECI-31; re-pointed at
PostHog by the AECI-639 epic (AECI-640…650) and made single-vendor by **AECI-651**,
which deleted the Datadog leg.

## Read this first — PostHog is the only plane

**There is one observability vendor: PostHog.** The AECI-639 dual-run ran the
PostHog transport beside Datadog so the swap could be verified against live
traffic; AECI-651 then deleted the Datadog leg — the two per-Worker adapters, the
browser RUM SDK, the `observability/datadog/` monitor + dashboard JSON, every
`DD_*` variable, and the CSP grants to the two `browser-intake-*` hosts.

| Question | Where to look |
|---|---|
| "My phone buzzed — what fired?" | One of the 29 committed PostHog alerts, all live in production since the `apply.sh` run of 2026-12-06. Production project only, hourly unless the alert says daily. The daily **config check** (`.github/workflows/posthog-config-verify.yml`, AECI-1958) goes red while any committed alert is missing or differs |
| "Did the 08:00 cron actually run?" | The **CI liveness sweep** (`.github/workflows/posthog-liveness-sweep.yml`), every 3 h, all **thirty-three** cron jobs watched. A cron production has not run yet carries an `activeFrom` (today: `gsc-inspect`, AECI-1236, `claim-owner-fallback`, AECI-1368, `traffic-classify`, AECI-1345, `sitemap-rebuild`, AECI-1505, `vendor-claim-nudge`, AECI-1305, `brand-asset-removal`, AECI-1618, `acceptance-evidence-removal`, AECI-1636, `acceptance-chain`, AECI-1680, `legal-retention-prune`, AECI-1638, `link-check`, AECI-1060, and `search-ingest`, AECI-820) and prints `PENDING` until then (AECI-1221). It runs OUTSIDE the Worker, which is what lets it detect a dead Worker |
| "What does this metric mean?" | This document |
| "Show me the graph" | PostHog — 8 dashboards, 64 committed insights, applied from `observability/posthog/insights.json` |
| "Read the error log for this request" | The PostHog Logs explorer |
| "Which person hit this 500?" | PostHog — `posthogDistinctId` is a log attribute (AECI-644) |
| "Core Web Vitals in the field" | PostHog web vitals (`$web_vitals`), live on every tier since the project toggle was flipped 2026-08-26 |

### Two things the decommission changed that a reader will notice

1. **Alert cadence is hourly, not 5-minutely.** PostHog's alert engine checks
   hourly on our plan; the retired Datadog monitors checked every 5–15 minutes.
   This is the single biggest degradation in the swap and it was accepted
   knowingly (ADR 0024 decision 2). The per-monitor thresholds that were NOT
   ported one-to-one are preserved in the disposition table in
   [`observability/posthog/README.md`](../observability/posthog/README.md), the only surviving
   record of them now that `observability/datadog/` is deleted.
2. **Absence detection is not a vendor feature any more.** PostHog has no
   `notify_no_data` equivalent at any tier, so the eight monitors that did nothing
   but detect silence became one scheduled-CI sweep. See "Absence detection moved
   out of the vendor entirely".

### Operating notes (moved from CLAUDE.md, 2026-09-23)

- The AECI-651 deletion ran on the `stage-2` line. The 2026-09-03 `stage-2 → main` merge carried it onto `main`, so the Datadog leg is gone from the production line.
- It reaches live production only at the next `promote-to-demo` then `promote-to-prod`. A prod promote is what flips prod's observability plane, not the merge.

## Pipes

Three pipes, one vendor. Every one of them is fire-and-forget
(`ctx.waitUntil` on the server), never blocks the response, and **no-ops entirely
when its credential is absent** — keyless local dev is the design, not a degraded
mode.

> **They also spend a shared, bounded resource (AECI-666).** A Worker invocation may
> hold only ~6 connections waiting for response headers — `fetch`, KV, R2, Cache API,
> Queues `send()` and outbound WebSockets all draw on the same pool. Retiring the
> Datadog leg (AECI-651) **halved** the cost of every emission — one `logToPosthog`
> call is now one connection, not two — but the budget is still a budget. Two rules
> follow, and both are enforced in review: every transport **releases its response
> body** on every path (`discardResponseBody`), and a caller whose line count scales
> with its payload uses the **batched** sender (`logBatchToPosthog`, N entries → one
> request) rather than a loop. The §26.5 audit forward from a request handler goes
> through `forwardAuditBatch` (`apps/api/src/lib/moderation-forward.ts`): one request
> per write, however many audit rows and transitions it committed (AECI-1112). The
> same rule covers per-item operational logs and metrics: `reportMissingVendors` on
> the product read path, the Algolia-sync, home-stats, metrics-snapshot and
> data-quality crons (`batchedMetricSink` in `scheduled.ts`), and the promote
> stats refresh each send one logs request and one metrics request per phase. Metrics have the same sender since AECI-1092
> (`submitMetricsBatch`, N points in one OTLP envelope, one request); the request-path
> Algolia sync (`syncOwnerWriteSearch`) uses it for its per-entity counts and run
> duration. Where an upstream has no batch endpoint, bound the
> fan-out with `mapWithConcurrency(items, WORKER_CONNECTION_LIMIT, fn)`. Exceeding
> the budget is not merely slow — see the troubleshooting section below for why it
> is silent.

### PostHog — three pipes, two mechanisms (AECI-642 / §AW1)

The intake facts below were **probed live** against `aec-integrations-dev`
(525793) on 2026-08-24, not inferred from documentation (spec §8.1).

| Pipe | What rides it | Where | Intake | Auth |
|---|---|---|---|---|
| **Worker logs** | structured logs, incl. the §26.5 audit forwards | both Workers (`logToPosthog`) | `POST https://us.i.posthog.com/i/v1/logs` — hand-rolled OTLP/HTTP JSON | `Authorization: Bearer <phc_ project token>` |
| **Worker metrics** | the `aeci.*` catalogue below | both Workers (`submitCount` / `submitGauge` / `submitDistribution`) | `POST https://us.i.posthog.com/i/v1/metrics` — hand-rolled OTLP/HTTP JSON | `Authorization: Bearer <phc_ project token>` |
| **Events + exceptions** | `captureEvent` / `captureException` | both Workers, via `posthog-node/edge` | the SDK's own capture path | project token, in the body |
| *(browser)* **Tier 2 + Tier 3** | `$exception`, `$web_vitals`, `app_started`; then `$pageview` + the event catalogue on consent | `apps/web` client (`app/analytics/`) | `us.i.posthog.com` (+ `us-assets.i.posthog.com` for remote config) | publishable `phc_`, rendered into the HTML as `window.__AECI_POSTHOG__` |
| *(CI)* **Deploy markers** | a queryable `deployment` event + a project annotation | `scripts/ci/posthog-deploy-marker.sh` | `POST /capture/` (event) and `us.posthog.com` (annotation) | publishable `phc_` (event) / personal `phx_` (annotation) |

Three facts about those intakes that cost time to discover and are cheap to state:

- **The `Bearer` header is required on both OTLP intakes**, even though the token
  is the publishable one. The `?api_key=` query form returns
  `401 {"error":"No token provided"}` — the **opposite** of `/capture/`, which
  takes the key in the JSON body and no auth header. Do not generalize either
  convention to the other.
- **`/i/v1/e/` does not exist.** It 404s. The working single-event endpoints are
  `/capture/` and `/i/v0/e/`. A `/i/v1/e/` typo is a silent 404 that reads exactly
  like a config problem.
- **Number encoding differs by position.** OTLP metric *data points* use
  `asDouble`; *attribute values* use `doubleValue`. And OTLP's `Gauge` message has
  no `aggregationTemporality` field at all, so `submitGauge` omits it rather than
  sending DELTA — a strict parser could reject the extra field. (The DELTA rule
  still governs the sum and histogram pipes.)

The SDK's own metrics client is deliberately unused: it aggregates in memory over
a 10-second window, and a Worker isolate is gone long before that window closes.
Emit per call.

### How long PostHog keeps it (AECI-2384)

The Privacy Policy's Retention list names two of these periods, under "Analytics and monitoring
data". A change to either changes a sentence there (`docs/LEGAL_IMPACT_REVIEW.md` §3).

| Data | Period | Source, read 2026-12-06 |
|---|---|---|
| Logs, including the §26.5 audit forwards | 14 days | Our PostHog billing page: "Logs ingestion (14-day retention)". Custom retention is not bought. |
| Product analytics events | 2 years | PostHog's pricing page: 1 year on free plans, 2 years on pay-as-you-go. Our billing page says we are on the Pay-as-you-go plan. |
| Error tracking | Not checked | The policy covers it with its general clause, "in line with the relevant provider's settings". |

The 2-year period depends on the Pay-as-you-go plan. A move to the free plan makes it 1 year. The
policy says "up to 2 years", so a shorter period keeps it true. A plan change, or buying custom
retention, is still a trigger-map row: check the sentence before you do either.

## The attribute vocabulary

One vocabulary on all pipes, with **one deliberate, arithmetic-backed
exception**. These ride as OTLP **resource** attributes on the logs and metrics
pipes and as event properties on the `posthog-node` pipe — the call site never
writes them; the transport (`packages/shared/src/posthog.ts`) attaches them.

Verified live on both Workers, 2026-08-24 (§8.9 check 2 — the list below is what
actually arrived, not what was intended):

| Attribute | Value | On logs | On metrics | On events |
|---|---|---|---|---|
| `service.name` | `aeci-api` / `aeci-web` | ✅ | ✅ | — |
| `service` | same value, undotted | ✅ | ✅ | ✅ |
| `app` | always `aeci` | ✅ | ✅ | ✅ |
| `env` | `development` / `staging` / `demo` / `production` | ✅ | ✅ | ✅ |
| `worker` | `aeci-api` / `aeci-web` | ✅ | ✅ | ✅ |
| `source` | `worker` (API) / `worker-angular` (SSR) | ✅ | ✅ | ✅ |
| `version` | `COMMIT_SHA`, the real one (AECI-74) | ✅ | ✅ | ✅ |
| `locale` | `en-US` | ✅ | ✅ | ✅ |
| `host` | the request hostname | ✅ | ❌ **never** | ✅ |
| `posthogDistinctId` | the Supabase user id, **only** on genuinely-authed requests | ✅ | ❌ never | — (events use the service slug) |

**`service.name` is the one the Logs explorer filters on.** It is mandatory and
separate from `service`; the explorer's service filter reads only the dotted key.
Emitting `service` alone produces a project full of logs that the service filter
cannot see.

**`host` is on logs and events but not on metrics — and that is deliberate.**
Say it out loud, or the next reader will "restore consistency" and blow the
cardinality budget. Until 2026-10-10 (AECI-1268) the preview tier deployed
**one Worker per pull request** (`aeci-web-pr-123.<subdomain>.workers.dev`), so
`host` as a metric resource attribute was unbounded cardinality that grew with
every PR opened. That tier is retired, but the rule stays: the hostname set is
still not ours to bound, and no tag discipline elsewhere recovers it. Logs are
not a series model, so a hostname costs nothing there and genuinely answers
"which of the non-prod tiers sharing project 525793 served this". The rule
is **enforced structurally, not by comment**: `postMetric()` does not accept a
`Request`, so `host` cannot be re-added to a metric by accident. Full arithmetic
under "Cardinality budget" below.

**Point attributes carry only the caller's tags.** The shared vocabulary rides as
resource attributes precisely because series identity includes them — repeating
the set on every data point would multiply the series count for zero extra
information. `key:value` tag strings split on the **first** colon only, because
route patterns contain colons.

**`posthogDistinctId` is spelled exactly that way** — camelCase — because that is
the property PostHog joins logs to persons on. It is emitted **iff** the request
carries a JWKS-verified Supabase user id (AECI-644 / §AW3), which is true in
exactly two places: `createAuthzMiddleware` and `requireUserAuth`. Cron, queue
consumers, the promote Workflow, machine-to-machine callers and anonymous SSR
renders **omit the attribute** — they do not synthesize one. A made-up id mints a
bogus person and corrupts every person-linked view in the project, permanently,
in a way that looks like real data. Omission is structural: the field is typed
`?: never` so a call site cannot author it, and the transport strips a
spread-smuggled value at runtime. Note the deliberate asymmetry — server-side
*events* fall back to the service slug `aeci-api` as `distinct_id` (§3.10) while
logs omit. Different mechanism, different failure mode; do not unify them.

### Not a pipe: local dev tracing (AECI-548)

`wrangler dev` captures OpenTelemetry traces for every **local** Worker invocation and serves
them over a read-only SQL endpoint. **This is a separate thing from everything else in this
document — do not conflate the two.**

| | Local tracing | The pipes above |
|---|---|---|
| Where | Inside the `wrangler dev` process | Deployed tiers |
| Lifetime | Wiped when the dev server exits | 7–15 day retention |
| Transport | **None** — never leaves the machine | HTTP intake, `ctx.waitUntil` |
| Content | Every span of every local request | Curated `aeci.*` catalogue + gated logs |
| Configured by | Nothing — automatic | Wrangler vars + `POSTHOG_PROJECT_KEY` |

Consequences worth stating plainly: a local span **never** reaches PostHog, so it
can neither pollute a dashboard nor be used as evidence about deployed behaviour; and nothing
in the metric catalogue below has a local-dev equivalent. Full schema, guardrails, and the
debugging recipes live in **`docs/local-tracing.md`**.

The one place they touch: because the §26.5 forwards run through `ctx.waitUntil`, they appear
in local traces as outbound `fetch` spans to `us.i.posthog.com/i/v1/logs` and `/i/v1/metrics`.
That is a cheap way to confirm a forward actually fires without opening the console at all. (Two
host families used to appear here, one per vendor; the Datadog family went away with AECI-651.)

### Not a pipe: production traces and D1 query logs (2026-11-03)

Two more records exist on deployed tiers. Both live in Cloudflare Workers Observability, not PostHog,
and neither feeds a dashboard. PostHog stays the alerting and metrics plane (ADR 0024, amendment
2026-11-03). They exist because the 2026-11-03 stall left no record of which call hung.

| | Workers traces | D1 query logs |
|---|---|---|
| Source | `observability.traces` in each `wrangler.jsonc`, at `head_sampling_rate: 1` on every tier | `apps/api/src/db/d1-query-log.ts`, wrapped around each session by `getDb` |
| Holds | A span per D1, KV, fetch and RPC call. D1 spans carry SQL text, `sql_duration_ms`, `served_by_region`, `served_by_primary` and `total_attempts`. Root spans carry the URL without its query string, user agent, `Accept-Language`, approximate location and ASN | `Starting D1 Query - <time>` and `Finished D1 Query <time>` per statement, with `query_id`, `op`, the first 160 characters of the SQL, `duration_ms` and `outcome`. Never bound values |
| Retention | 7 days | 7 days (Workers Logs) |
| Read with | The dashboard, or `telemetry/query` with `view: "traces"` and `CF_READONLY_API_TOKEN` | The dashboard, or `telemetry/query`, filtered on `$workers.requestId` |

- **Sampling must stay at 100%.** Cloudflare samples at the head and cannot keep only slow requests, so a rare stall is missed at any lower rate.
- **A deploy applies the wrangler block.** Removing `traces` from a block turns tracing off on that tier at its next deploy.
- **Query strings are redacted.** Every `observability` block sets `redact_query_string: true`, so request URLs in traces and Workers Logs carry no query string (AECI-1594). It does not clean header values. **It also cleans outbound `fetch` spans (AECI-2075, read on staging 2026-11-26).** The daily logo probe in `data-quality.ts` sends a HEAD to each stored `logo_url`. Staging's Kahua row stores `https://cdn.brandfetch.io/kahua.com/fallback/lettermark/icon?c=…`. Its fetch span (trace `20e41bd19893c6742a6cf89946f12fe2`, 2026-11-22 04:00 UTC) stored `url.full` without the query string and `url.query` as an empty string. Every other fetch span on staging that week read the same way. Two things follow. First, the Bing key's `?apikey=` does not reach stored traces, so the Bing lane (AECI-821) is cleared to enable. Second, `redact_query_string` is now load-bearing for a credential: `bwt-secrets-ci.spec.ts` fails if any API observability block drops it. Even so, never put a credential or personal data in an outbound URL when the API offers a header. The setting is the only guard, and Workers Logs from our own code never pass through it.
- **Invocation logs are off on every tier (AECI-1594, 2026-11-09).** Every `observability.logs` block sets `invocation_logs: false`. The per-request invocation event stored every request header, and a read on 2026-11-09 found the raw visitor IP in clear text in `cf-connecting-ip`, `x-forwarded-for`, `x-real-ip` and our `x-aeci-client-ip`, with the full URL in `x-aeci-eyeball-url` and `referer`. Cloudflare stored `cookie` as `REDACTED` and masked `authorization`. Traces store no header values, so they stay on. Our own log lines are unaffected. For a request's status, colo or cache status, read the edge request log (`docs/ANALYTICS.md` §11a) and join on the Ray ID.
- **Debugging windows (AECI-1656, not built).** The Privacy Policy "Debugging record" allows invocation logs on for up to 72 hours at about 1 request in 10, with each on and off recorded. Until AECI-1656 ships, no window may be opened, from the dashboard or from config. Turning invocation logs on any other way, raising the cap or the rate, or logging an IP from our own code makes the policy false (`docs/LEGAL_IMPACT_REVIEW.md` §3).
- **Cost.** Traces are free today. From 2026-12-01 Cloudflare bills logs and traces together: 50 GB of ingestion and 10 GB-month of storage are included on Workers Paid, then $0.25 per GB and $0.10 per GB-month. Lower the query logs first if the bill moves.
- **Volume limit.** The query logs write two lines per statement, so a job running many statements can hit the per-invocation log limit. Workers Logs then truncates that invocation's lines. The job itself is unaffected.
- **Local dev.** `wrangler dev` has `withSession`, so the query logs appear locally too. The in-memory test harness has none and uses the unwrapped fallback.
- **Most reads carry no region.** Drizzle reads through `.raw()`, which returns no `meta`, so `sql_duration_ms` and `served_by_region` appear on the finish line for `run`, `all` and `batch` only. Traces carry them for every call.
- **Unknown.** We have not seen a stalled request in traces yet. We do not know whether a cancelled request keeps its spans or its console lines. Check this at the next stall.

### Not a pipe: on-demand profiling of a deployed Worker (2026-11-24)

Cloudflare can capture a CPU or heap profile of a deployed Worker on request. Use it when a
deployed Worker burns CPU or memory and traces show no slow I/O call. It is a debugging tool,
not a record: nothing is captured unless someone asks, and nothing reaches PostHog. Source:
[Profiling in production](https://developers.cloudflare.com/workers/observability/profiling-in-production/),
announced 2026-10-09.

| | |
|---|---|
| Captures | `cpu` (default): a V8 sample every 1 ms. `heap`: a stack trace per 512 kB allocated during the window. Allocations only, not retained memory, so it is not a heap snapshot |
| Window | `duration_ms` from 1000 to 50000 |
| Target | A live, already-loaded isolate of `latest-deployed` or a version UUID. It starts no isolate and sends no request, so the Worker needs real traffic during the capture |
| Output | gzip-compressed pprof. Open it with `go tool pprof -http=:0 file.pprof.gz`, or upload it to the dashboard flamegraph |
| Auth | An API token with **Workers Scripts Read**, or the **Content Read-Only** Workers role |
| Limits | Rate limited (HTTP 429, honour `Retry-After`). Local `wrangler dev` uses DevTools instead (press `D`, then the Profiler tab) |

Three ways to capture. The dashboard path is Workers & Pages → the Worker → Observability →
"Flamegraph" → Capture Profile. The `cf` CLI (not wrangler) runs
`cf workers versions profile latest-deployed --worker aeci-api --duration-ms 10000 --profile-type cpu > api-cpu.pprof`.
The API is a `POST` to
`/client/v4/accounts/{account_id}/workers/workers/{worker}/versions/latest-deployed/profile`
with a JSON body such as `{"duration_ms":10000,"profile_type":"cpu"}`.

- **Source maps: the API Worker has them, the SSR Worker likely does not.** Wrangler 4.150+ uploads maps by default, and we run 4.170. A dry run of `aeci-api` emits `index.js.map` (about 14 MB, under the 60 MiB limit), so its frames should read as source. The SSR Worker ships Angular's hidden maps, which carry no `sourceMappingURL` comment, and wrangler skips maps it cannot resolve. Expect minified `aeci-web` frames until that is checked on a real profile. Maps uploaded to Cloudflare are never served. The only public-leak path is a `.map` in `dist/browser`, which `scripts/ci/posthog-sourcemaps.sh` deletes before deploy.
- **Low-traffic tiers are hard to profile.** Staging and demo may have no loaded isolate. The API then answers "No recent executions were found". Send traffic during the capture.
- **We have not confirmed that `CF_READONLY_API_TOKEN` carries Workers Scripts Read.** It reads Workers Observability. Try it once before an incident needs it.
- **A profile holds code locations, not request data.** It carries no URLs, headers or IPs, so it does not touch the invocation-log rule above.
- **A capture is an operator action.** It is a billed account call. Run it only when someone asked for one.

## Custom metric catalogue (Phase 2 §14)

~50 `aeci.*` metrics. Every one is emitted to **both** vendors from the same call
site for the duration of the dual-run. Two rows changed shape in AECI-642 and are
flagged inline: the raw `status` / `status_code` tags are **gone** (cardinality —
see the budget below), and `aeci.search.query` is a **retiring** RUM action rather
than a Worker metric.

> **⚠️ Front-of-Worker cache (WC-3 AECI-317 · WC-8 AECI-322).** Native Cloudflare Workers Cache serves cacheable HITs **without running the SSR Worker** (staging, demo and production since AECI-1443). So the two SSR render metrics only ever record `cache_status:MISS`/`miss` (the Worker runs only on a native-cache miss) or `non_cacheable` — **there is no `cache_status:hit` series.** HIT-rate visibility lives on `Cf-Cache-Status` + the Cloudflare Workers observability dashboard (see "Front-of-Worker cache: HIT observability" below). **WC-8 (AECI-322) completed the rework:** the `cache hit rate < 70%` monitor + its dashboard widget were **retired** (their `cache_status:hit` numerator is now permanently ~0 — they would flatline / alert forever), and the crawler-`noindex` decision is now baked into the cached payload so a HIT can't leak an indexable non-prod page (`docs/CACHE_STRATEGY.md` §7.1).

| Metric | Type | Emitted from | Tags |
|---|---|---|---|
| `aeci.page.render.duration_ms` | distribution | `apps/web/src/server-runtime.ts` (`handleSsr`, cacheable render = native-cache MISS) | `route_class` (detail/index/browse), `cache_status` (`MISS` only — no `hit` series; WC-3/WC-8), `status_class` (2xx/4xx/5xx). **The raw `status_code` tag was dropped in AECI-642** — same cardinality defect as `aeci.api.query.duration_ms` below, on the web side. The exact code lives on the error log |
| `aeci.api_cache.request` / `aeci.api_cache.miss` | count | `apps/api/src/index.ts` (default entrypoint, every forwarded cached read) / `CachedReads` (runs only on a Workers Cache miss). AECI-2259, on staging, demo and production | `route` (`product` / `pair`). Hit rate = 1 − miss / request. 4 series |
| `aeci.ssr.render` | count | `apps/web/src/server-runtime.ts` (`handleSsr`, every branch the Worker runs) | `cache_status` (`miss`/`non_cacheable` only — no `hit` series; WC-3/WC-8), `status_class` (2xx/4xx/5xx) |
| `aeci.cache.tags.truncated` | count | `apps/web/src/server-runtime.ts` (`reportTruncatedTags`, from `handleSsr` on a cacheable 2xx render, so a native-cache MISS only) — **AECI-2025** | `route_class` (detail / index / browse), `reason` (`degraded_ttl`: cached on `TAG_OVERFLOW_TTL`, 60 s; `uncacheable_product_tags_dropped`: not stored, `private, no-store`). One count per render whose `Cache-Tag` list passed Cloudflare's 16 KB or 1,000-tag limit and was cut (`CACHE_STRATEGY.md` §3 "A page never fails on its tag list"). A warn log of the same name, source `ssr-cache-tags`, carries `path`, `tags_total`, `tags_kept`, `tags_bytes`, `tags_invalid` and `dropped_by_type`. The metric counts every render. A Tier B log line is sampled, once per path per isolate per 10 minutes, and carries `skipped_since_last_log`. **Alert:** `cache-tags-truncated`, any `uncacheable_product_tags_dropped` count in 24 h, daily. `degraded_ttl` is a watch column that never fires. Runbook: `docs/runbooks/alerts.md` "Cache tags cut to fit". Cardinality: 3 × 2 = 6 series |
| `aeci.api.query.duration_ms` | distribution | `apps/api/src/metrics-middleware.ts` (top-level Hono middleware) | `endpoint` (matched route pattern, e.g. `/api/products/:slug`), `status_class` — **the raw `status` tag was dropped in AECI-642**: `62 route patterns × ~15 distinct codes ≈ 930 series` from this metric alone, over the entire 1,000-series budget before any other metric existed. `status_class` costs 186. The exact code is not lost — it is on the error log, which is where you were going anyway once a rate moved. **Note (AECI-563):** on `endpoint:/api/promote` this now times only the fast kick-off, not the ingest; use `aeci.api.promote.job.duration_ms` for the commit |
| `aeci.api.request.slow` | count | `apps/api/src/metrics-middleware.ts` (the slow-request timer) | No tags, so 1 series per live version. One count per API request still open after 10 s (`SLOW_REQUEST_MS`). It fires while the request hangs, unlike `aeci.api.query.duration_ms`, which exists only once a request ends. The warn log `api.request.slow` carries `route` (the matched pattern, never the raw path, AECI-2416), `elapsed_ms`, `d1_in_flight`, `oldest_d1_op`, `oldest_d1_ms` and `oldest_d1_sql`. The D1 fields cover the whole isolate, not only this request. **Alert:** `api-requests-stalled`, fires on 5 or more in 1 h, hourly, production only. Runbook: `docs/runbooks/alerts.md` "API requests stalled" |
| `aeci.api.promote.kickoff` | count | `apps/api/src/routes/promote-kickoff.ts` (`POST /api/promote`, AECI-563) | `outcome` (`created` / `existing` — `existing` is a replayed kick-off attaching to its already-running job, the idempotency guard firing), `payload` (`inline` / `staged` — `staged` means the bundle exceeded the 1 MiB Workflow-params cap and went to `PROMOTE_KV`) |
| `aeci.api.promote.job` | count | `apps/api/src/workflows/promote-workflow.ts` (`runPromoteWorkflow`, AECI-563) | `outcome` (`complete` / `errored`), plus `code` (the `ApiErrorCode`) on `errored` — one heartbeat per finished job; the always-emitted `outcome:complete` series is the ingest-liveness signal |
| `aeci.api.promote.job.duration_ms` | distribution | `apps/api/src/workflows/promote-workflow.ts` (`runPromoteWorkflow`, AECI-563) | `outcome` (`complete` / `errored`) — wall-clock of the whole job (payload load + plan + atomic batch + count recompute). **This is the metric that replaces the old promote request duration**; a slow ingest is no longer visible as a slow request |
| `aeci.api.promote.skipped` | count | `apps/api/src/routes/promote.ts` (`logPromoteSkips`) | `source` (`promote`), `kind` (`integration` / `extension` / `usefulness` / `claim` / `trade` / `category` / `audience` / `phase` / `vendor` / `product` / `connector-catalog` / `connector-stub` / `connector-mapping` / `connector-pair` / `review-signal`) — **value = per-kind skip count, query with `sum:`**. **Since AECI-1048 `category` / `audience` / `phase` is the signal that the review app sent a term the seed does not hold**; it replaces `taxonomy_created` and re-sending does not clear it |
| `aeci.api.promote.stale_id` | count | `apps/api/src/routes/promote.ts` (`logPromoteStaleIds`, AECI-568) | `source` (`promote`), `kind` (`vendor` / `product` / `integration`) — **value = per-kind count, query with `sum:`**. The caller sent a `supabaseId` whose row no longer exists, so the ingest **created** a replacement instead of no-op-updating. Self-healing, but it means the review app was holding a dead pointer — a sustained non-zero series says the two sides are diverging. **The `integration` kind narrowed on 2026-09-14 (AECI-888):** an edge id is now looked up in **both** anchor tables, so an id that lives in `connector_evidenced_pairs` is a live pointer and is no longer counted here — it moves the row instead. A step down in this series at that date is the fix landing, not the review app repairing itself; a step down at any other time still means what it always did |
| `aeci.api.promote.unresolved_link` | count | `apps/api/src/routes/promote.ts` (`logPromoteUnresolvedLinks`, AECI-730) | `source` (`promote`), `field` (`powered_by` / `built_by`) — **value = per-field count, query with `sum:`**. An integration was written **without** its `poweredByProduct` / `builtByVendor` FK because that record isn't promoted. Distinct from `skipped` on purpose: the row DID land. **Expected to be permanently non-zero** — some connectors are never promoted (Make, n8n, Boomi), so every promote of an edge naming them fires this. Zapier and Workato were the largest source while AECI-700 parked them; AECI-1064 reversed that on 2026-09-23. **Do not alert on presence; alert (if ever) on a rise.** Paired log is `info`, not `warn`, for the same reason |
| `aeci.api.promote.taxonomy_created` | count | **Retired by AECI-1048 (2026-10-23).** The emitter `logPromoteTaxonomyCreates` is deleted. Promote no longer creates a category / audience / phase, so the series is structurally dead | Historical tags were `source`, `kind`, `slug`; production minted 11 terms before the retirement. The signal now is `aeci.api.promote.skipped` with `kind:category` / `audience` / `phase` (above). Do not alert on this name |
| `aeci.api.promote.replay` | count | `apps/api/src/routes/promote.ts` (`logPromoteReplay`, AECI-571) | `source` (`promote`), `via` (`pre-read` / `batch-conflict`). Non-zero means the Workflows **at-least-once window actually fired** and the `promote_jobs` primary key absorbed it — the commit stayed exactly-once and the original IDs were returned. Informational, not actionable: the promote is correct. Capture the `job_id` from the paired log; a duplicated product on a job that reported `complete` once is now a bug, not this window |
| `aeci.indexnow.submit` | count | `apps/api/src/lib/indexnow-drain.ts` (`recordIndexNowResult`, AECI-236 / AECI-826 / AECI-1476 / §20.2) — the runner's result route, `POST /api/internal/indexnow/batch/:batchId/result`, once per daily send, so a healthy day has at most one. **It moved twice**: until AECI-826 the promote's post-commit hook emitted it with `source:promote`; until AECI-1476 the 00:05 drain cron emitted it with `source:cron`. A GitHub Actions runner now makes the request and the result route records it | `source` (`runner`; `cron` and `promote` are history), `outcome` (`ok` / `failed`). One count per **run that attempted a submission**, not per HTTP request — a run that retried three times still counts 1, which is why this series can never be read as a request count (the distinction AECI-833 corrected everywhere else). A network or DNS error that never reached `api.indexnow.org` is `outcome:failed` at status `0`, not silence; `ok` covers both 200 (accepted) and 202 (received, validation pending). **429 is the case to know.** IndexNow rate-limits per host, the limit is undocumented, and a 429 means the batch reached the aggregator and was refused — it proves DNS, TLS and egress are fine and proves **nothing** about the key, because Bing throttles before it fetches `<key>.txt`. **Since AECI-833 a bare 429 is NOT retried** — only a 5xx, a transport error, or a 429 naming a `Retry-After` inside ten seconds is, twice with backoff (`isRetryableStatus`). Either way the failed rows stay buffered for tomorrow's run, so a `failed` count here is a submission that survived whatever retry it was entitled to. **A zero series is ambiguous and always has been**: nothing is emitted when the buffer is empty, when `INDEXNOW_KEY` / `PUBLIC_SITE_URL` are absent, or when the runner never calls. Read it beside `aeci.indexnow.batch` (emitted on every runner call, so absence there is real), `aeci.indexnow.drain` (the cron) and `aeci.indexnow.pending` (depth, so a stuck channel climbs). **Do not use this metric to answer "is the key set?"** — run `wrangler secret list --env production` against **both** Workers (`docs/runbooks/launch-cutover.md` §2). **History: 100% `outcome:failed` in production 2026-09-07..09** — 23 attempts, every one 429, zero successes, and nothing alerted because no alert existed (AECI-826). The alert now exists; see `docs/runbooks/alerts.md` → "IndexNow submissions refused". **2026-09-22..28**: about 60-70 refusals a day on the 20-minute cadence, and `outcome:ok` only on the first tick after 00:00 UTC, which is why AECI-1136 made the drain daily. **2026-10**: Bing refused most daily requests from the Worker while a GitHub runner probe was accepted the same day, which is why AECI-1476 moved the send off the Worker |
| `aeci.indexnow.submitted_urls` | count | `apps/api/src/lib/indexnow-drain.ts` (`recordIndexNowResult`, AECI-1136 / AECI-1476) | `source` (`runner`; `cron` before AECI-1476), `tier` (`1` … `4`). URLs IndexNow **accepted** in one run, one data point per tier present. Emitted only on a successful submission, so it counts URLs that reached the engines, not attempts. Four series at most. Read it to see whether tier 4 is being reached: a day with more than 10,000 buffered URLs leaves its lowest tiers for the next run |
| `aeci.indexnow.drain` | count | `apps/api/src/scheduled.ts` (`runIndexNowDrainJob`, AECI-826) | `trigger` (`cron`), `outcome` (`ok` / `failed` / `skipped`; `refused` until AECI-1476). **Always emitted, so this doubles as the cron-liveness heartbeat** — it fires on every run, which is exactly the property that makes its *absence* meaningful. **Since AECI-1476 the cron sends nothing**: it expires stale rows and reports the gauges, and a GitHub Actions runner makes the request, so `refused` no longer occurs here and a refusal is `aeci.indexnow.submit{source:runner,outcome:failed}`. The runner's own heartbeat is `aeci.indexnow.batch`. `aeci.indexnow.submit` could never serve this purpose: a day with nothing buffered legitimately produces no submission. `skipped` = no `INDEXNOW_KEY` / `PUBLIC_SITE_URL`, which is the correct pre-launch and local posture rather than a fault. `refused` (history) = a submission was attempted and IndexNow rejected it (a 429 included) or was unreachable. `failed` = a local fault, today only an unparseable `PUBLIC_SITE_URL`. The split exists because the `cron-job-failed-alert` email goes out on any `outcome:failed`, and a throttled run is routine (AECI-864). Refusals are judged by the ratio alert over `aeci.indexnow.submit`. A run that **throws** (a D1 error) emits nothing here, because the count runs after the drain returns; the liveness sweep catches it. `job_runs` keeps its closed `ok` / `failed` / `skipped` set, so a `refused` run is a `failed` row there |
| `aeci.indexnow.batch` | count | `apps/api/src/routes/internal-indexnow.ts` (`createIndexNowBatchHandler`, AECI-1476) — `POST /api/internal/indexnow/batch`, called once a day by the GitHub Actions runner | `trigger` (`runner`), `outcome` (`ok` / `empty` / `skipped`). **Always emitted on an authenticated call, so this is the runner's liveness heartbeat** in the CI sweep (`indexnow-send`). `ok` = a batch was handed out. `empty` = nothing sendable (retired rows, if any, were consumed). `skipped` = no `INDEXNOW_KEY` / `PUBLIC_SITE_URL`. A 401 emits nothing, so a missing or mismatched `INDEXNOW_RUNNER_TOKEN` reads as absence. An unparseable `PUBLIC_SITE_URL` is a 500 with no point here; the cron's `aeci.indexnow.drain{outcome:failed}` reports it. Sent with the route's other points in one `submitMetricsBatch` request |
| `aeci.indexnow.pending` | gauge | `apps/api/src/scheduled.ts` (`runIndexNowDrainJob`, AECI-826) and, since AECI-1476, `apps/api/src/lib/indexnow-drain.ts` (`recordIndexNowResult`) | `trigger` (`cron` at 00:05, after the expiry; `runner` after each recorded send). `indexnow_queue` depth **after** each run, counted rather than assumed. Read the `trigger:runner` point for the depth after the day's send. `0` on a clean drain; a small non-zero is normal (a promote buffered mid-run), and so is a remainder on a day that buffered more than 10,000 URLs. Since AECI-1130 it also includes rows the 7-day resend window holds back, so subtract `aeci.indexnow.deferred` before reading it as a backlog. **A number that climbs across days is the stuck-channel signal** — the one that was missing when every submission was failing and the only evidence was a warn log. **Per-URL outcomes are not a metric.** The drain logs every URL it sends in `recrawl_submissions` (AECI-1183, `DATABASE_SCHEMA.md` §9.6a), joined to a run by `batch_id`, which is also in that run's `job_runs.detail` (the `indexnow-drain` row before AECI-1476, the `indexnow-send` row since). `docs/runbooks/alerts.md` has the queries |
| `aeci.indexnow.deferred` | gauge | `apps/api/src/lib/indexnow-drain.ts` (`runIndexNowHousekeeping` and `recordIndexNowResult`, AECI-1130 / AECI-1476) | `trigger` (`cron` / `runner`). Queued URLs the resend window held back, counted **after** each cron run that got past the credentials check and after each recorded send. A URL IndexNow accepted within `INDEXNOW_RESEND_MIN_DAYS` (7) stays queued and is not sent until the window closes. These rows are part of `aeci.indexnow.pending`, so read the two together: a high `pending` that is mostly `deferred` is the window working, not a stuck channel. Also in `job_runs.detail.deferred`. A `max_deferred` column on the `indexnow-submissions` tile in `observability/posthog/insights.json`, live once that file is applied |
| `aeci.indexnow.queued` | count | `apps/api/src/routes/promote.ts` (`bufferIndexNowAfterPromote`, AECI-826) and `routes/vendor-shared.ts` (`bufferVendorRecrawl`, AECI-944) | `source` (`promote` \| `vendor`). URLs a promote appended to the buffer, **after dedupe** — the value is the number of rows actually inserted, so a re-promote of an already-queued product contributes 0. Not emitted when the promote touched no public URL or the creds are absent. **AECI-944 gave the buffer a second appender and the metric a second tag value.** A vendor-portal write emits the same count tagged `source:vendor` from `bufferVendorRecrawl` (`routes/vendor-shared.ts`), so split the series by `source` before reading it — the untagged total is two arms added together. **Since AECI-1186 the `source:vendor` arm counts Managed vendors only**: a vendor with no active entitlement buffers nothing, so a Free seat's write emits no count at all A rate that under-reports by an unknown factor would be worse than no rate at all, which is why the tag is not optional. Read `aeci.indexnow.pending` for the whole buffer's depth |
| `aeci.gsc_recrawl.queued` | count | `apps/api/src/routes/promote.ts` (`bufferIndexNowAfterPromote`, AECI-945) — the **same** post-commit hook as the IndexNow half, not a second one, because both queues are fed by one event and gated on one pair of vars. Also `routes/vendor-shared.ts` (`bufferVendorRecrawl`, AECI-944) | `source` (`promote` \| `vendor`). Rows a promote wrote to `gsc_recrawl_queue`, the Google re-crawl worklist (§20.2, `DATABASE_SCHEMA.md` §9.8). **This counts inserts AND priority-raising updates together, so it is not a dedupe-miss signal** the way `aeci.indexnow.queued` is. That is deliberate: this table's conflict path is `DO UPDATE` taking `min(priority)`, and a URL promoted from tier 4 to tier 2 is real work even though no row was added. The two halves carry independent try/catch blocks, so a Google-queue failure never suppresses a successful IndexNow buffer and vice versa. A failure logs `aeci.api.promote.gsc_recrawl_failed` and the promote still succeeds. Also emitted by the vendor arm tagged `source:vendor`, same as the sibling above, and plan-gated the same way since AECI-1186. **Absence is ambiguous and always will be**: a promote touching no public URL, absent creds, and a dead metric look identical here. The unambiguous read is the `pending_reindex` count on `GET /api/admin/summary`, which is a depth rather than a rate |
| `aeci.claim.owner_fallback.job` | count | `apps/api/src/scheduled.ts` (`runClaimOwnerFallbackJob`, AECI-1368) — the daily `0 14 * * *` cron | `trigger` (`cron`), `outcome` (`ok` / `failed`). **Always emitted, so this is the cron-liveness heartbeat** for `claim-owner-fallback`. `ok` means the reminder step and the fallback pass both completed, whether or not any claim moved. A failed digest send is still `ok`, with the outcome in `job_runs.detail.alert`. Since AECI-1513 a crash of the owner reminder step, which runs first, makes it `outcome:failed` (`reminder_error` in `job_runs.detail`) while the fallback still runs |
| `aeci.claim.owner_fallback.job.duration_ms` | distribution | `apps/api/src/scheduled.ts` (`runClaimOwnerFallbackJob`, AECI-1368) | `trigger` (`cron`) |
| `aeci.claim.owner_fallback.moved` | gauge | `apps/api/src/scheduled.ts` (`runClaimOwnerFallbackJob`, AECI-1368) | — (no tags). Routed claims the owners left undecided for 7 days, handed to AECi this run, emitted on every `ok` run **including zero**. Zero is the normal value. Each moved claim also has a `vendor_claim.owner_fallback` audit row and is named in one `claim-owner-fallback-alert` digest |
| `aeci.request_confirmation.expiry.job` | count | `apps/api/src/scheduled.ts` (`runRequestConfirmationExpiryJob`, AECI-1435), the daily `30 14 * * *` cron | `trigger` (`cron`), `outcome` (`ok` / `failed`). **Always emitted, so this is the cron-liveness heartbeat** for `request-confirmation-expiry`. `ok` means the pass completed, whether or not any row was deleted |
| `aeci.request_confirmation.expiry.job.duration_ms` | distribution | `apps/api/src/scheduled.ts` (`runRequestConfirmationExpiryJob`, AECI-1435) | `trigger` (`cron`) |
| `aeci.request_confirmation.expiry.deleted` | gauge | `apps/api/src/scheduled.ts` (`runRequestConfirmationExpiryJob`, AECI-1435) | None (no tags). Pending claim and listing confirmations past their 7-day link deleted this run, confirmed or not, emitted on every `ok` run **including zero**. The run's one `request_confirmation.expired` audit row carries the split (`unconfirmed`), and so does `job_runs.detail` |
| `aeci.gsc_inspect.run` | count | `apps/api/src/lib/gsc-inspect-job.ts` (AECI-1236) via `runGscInspectJob` in `apps/api/src/scheduled.ts` — the daily `0 13 * * *` cron, one data point **per chunk** of up to 100 rows | `trigger` (`cron` / `manual`; a force-run pushed onto the queue without a trigger reads `manual`), `outcome` (`ok` / `skipped` / `quota` / `failed`). **Always emitted, so this is the cron-liveness heartbeat** for `gsc-inspect`, on the paths that inspect nothing too. `ok` = a chunk ran. `skipped` = no `GSC_SA_KEY_JSON`, `INDEXNOW_KEY` or `PUBLIC_SITE_URL`, which is the correct posture outside production. `quota` = Google answered 429 and the run halted. **That is routine, not a failure**, and tomorrow's run continues. `failed` = Google refused the key or the property, or the next chunk could not be enqueued. Only `failed` sends the `cron-job-failed-alert` email. A run is about 15 chunks, so a healthy day is about 15 points, not one. `job_runs.detail` carries `{ job, runId, remaining, next, inspected, closed, tagged, errors, halted? }`. See `docs/runbooks/alerts.md` "gsc-inspect halted on quota or failed" |
| `aeci.gsc_inspect.rows` | count | `apps/api/src/lib/gsc-inspect-job.ts` (AECI-1236) | `result` (`closed` / `tagged` / `error`). Rows one chunk handled. `closed` = Google reported `PASS` with a crawl after `last_changed_at`, so the row was deleted and listed in the batch's `reindex.auto_cleared` audit row. `tagged` = the row stayed and got Google's answer (`inspect_reason`, `last_crawl_at`). `error` = the inspection call failed for that URL and nothing about the row changed. The run's later chunks skip that row (`skipIds` on the chained message), and the next day's run tries it again. A rising `error` share with `outcome:ok` points at one bad URL class. A page Google could not fetch is `tagged`, never `closed` (ADR 0030). Read `closed` against `tagged` to see how much of the worklist Google had already caught up on |
| `aeci.search_ingest.run` | count | `apps/api/src/lib/search-ingest.ts` (AECI-820) and `apps/api/src/lib/search-ingest-bing.ts` (AECI-821) via `runSearchIngestJob` in `apps/api/src/scheduled.ts`, the weekly `0 22 * * 1` cron (Sundays, Cloudflare day-of-week 1 = Sunday). One point per run per engine | `trigger` (`cron` / `manual`), `engine` (`google` / `bing`), `outcome` (`ok` / `partial` / `skipped` / `failed`, and for `bing` also `throttled`). **The Bing point:** `skipped` = no `BWT_API_KEY`, no `BWT_SITE_URL`, or a site URL that is not the `www.` site. `throttled` = every failed call was Bing's `ThrottleUser` or `ThrottleHost`, routine, with an `info` log `aeci.search_ingest.bing.throttled`. `partial` logs `warn` `aeci.search_ingest.bing.partial`. A key that failed under calls that all succeeded also reads `partial`, the Google rule. No Bing path does that today. `failed` = Bing refused the key on every call, logged `error` `aeci.search_ingest.bing.failed`. No attribute or log line holds the key. **Always emitted for both engines, so this is the cron-liveness heartbeat** for `search-ingest`. **The Google point:** `ok` = every call succeeded. `partial` = at least one call failed and wrote nothing, and the rest wrote, or the token exchange stayed transient after its retries and the run wrote nothing (`reason: token_transient`). It is also `partial` when a key failed under a call that succeeded. Today that is only the catalog pages key, when the catalog URL read fails. A `warn` log `aeci.search_ingest.partial` names the failed calls and the failed keys (`failed_keys=`), and `job_runs.detail.google.calls` has each call. The catalog read's error message is on `calls.www_pages_28d.catalogReadError`. Not a failure. `skipped` = no `GSC_SA_KEY_JSON`, `INDEXNOW_KEY` or `PUBLIC_SITE_URL`, the correct posture outside production. `failed` = Google refused the credential (a 4xx other than 429 from the token endpoint, a key that will not import, or 401 or 403 on every call), or a D1 write threw, which the queue retries (`aeci.search_ingest.crashed`). Only `failed` sends the `cron-job-failed-alert` email, and it is in the combined failure alert. See `docs/runbooks/alerts.md` "Search ingest partial or failed" |
| `aeci.link_check.run` | count | `apps/api/src/scheduled.ts` (`runLinkCheckJob`, the `link-check` job, the weekly `45 2 * * 3` cron, Tuesdays 02:45 UTC, Cloudflare day-of-week 3 = Tuesday; metric name `LINK_CHECK_RUN_METRIC`) — **AECI-1060** | `trigger` (`cron`), `outcome` (`ok` / `skipped` / `failed`) — **always emitted, so this doubles as the cron-liveness heartbeat.** It counts the enqueue only. `skipped` is every tier but production (`LINK_CHECK_ENABLED`, ruled 2026-12-07). `failed` means the URL read or the queue send threw. Companion logs, source `link-check-cron`: `aeci.link_check.enqueued` (info), `aeci.link_check.crashed` (error) |
| `aeci.link_check.result` | count | `apps/api/src/scheduled.ts` (`emitLinkCheckCounts`, the `aeci-link-check-{env}` consumer, or the cron itself when no queue is bound; metric name `LINK_CHECK_RESULT_METRIC`) — **AECI-1060** | `outcome` (`ok` / `dead` / `unverifiable`), `trigger` (`queue` / `inline`). One point per outcome that occurred in a chunk, valued at the URL count. Six series at most. A `dead` count is a first sighting, not a finding: the digest reports a link only after two weekly runs. Companion logs: `aeci.link_check.chunk_failed` (error, the message retries) and `aeci.link_check.bad_message` (warn, acked). Triage: `docs/runbooks/alerts.md` "Data quality job failed or not running" (the `outbound_links_dead` note) |
| `aeci.indexnow.expired` | count | `apps/api/src/lib/indexnow-drain.ts` (`runIndexNowHousekeeping`, AECI-826) | `trigger` (`cron`). URLs dropped unsent for exceeding `INDEXNOW_QUEUE_MAX_AGE_DAYS` (9, the 7-day resend hold plus 2, AECI-2437). **Non-zero is always a finding**: it means no send reached the URL for nine days, because the channel was refusing submissions or the daily send did not run. The sweep exists so a prolonged outage cannot grow the table without limit, not because stale URLs are harmful |
| `aeci.linear.claim_stale.job` | count | `apps/api/src/scheduled.ts` (`runClaimStaleCheckJob`, AECI-862) — the `25 */6` cron | `trigger` (`cron`), `outcome` (`ok` / `failed`). **`outcome` is the RUN, not the verdict.** A run that finds ten stale tickets is `ok`; only a crash is `failed`. Reading it the other way makes the founder escalation look like an infrastructure alarm, which is the exact conflation the separate recipient exists to avoid |
| `aeci.linear.claim_stale.checked` | gauge | `apps/api/src/lib/claim-stale-check.ts` (AECI-862) | The eligible population — `claim` rows past 24 h with a `linear_issue_id`. Emitted on **every** run including 0, so absence means the cron did not run. Must be read beside `…stale` below: "0 stale" out of 0 checked and "0 stale" out of 40 checked are different facts |
| `aeci.linear.claim_stale.stale` | gauge | `apps/api/src/lib/claim-stale-check.ts` (AECI-862) | Of the checked population, the ones Linear reports as still `triage` / `backlog` / `unstarted`. Non-zero is a **business-response** finding, not a system fault — the pipeline worked and nobody picked the ticket up. Forced to 0 when the Linear read failed, which is why `…read_failure` has to be checked before this number is believed |
| `aeci.linear.claim_stale.read_failure` | count | `apps/api/src/lib/claim-stale-check.ts` (AECI-862) | `reason` (`no_api_key` / `http_error` / `graphql_error` / `timeout` / `network` / `empty_response`). The job sent **no warning** this run. `reason:no_api_key` is the expected steady state on any non-production tier, since AECI-851 provisions `LINEAR_API_KEY` on production only — it logs at `info` there, not `warn` |
| `aeci.linear.claim_stale.webhook_drift` | count | `apps/api/src/lib/claim-stale-check.ts` (AECI-862) | Claims where Linear reports `started`/`completed`/`canceled` but `vendor_requests.status` is still `open`. **This is the only instrument that can see §6.3 inbound-webhook failure at all**, and it exists as a side effect of the staleness check holding both answers. Sustained non-zero means the Linear→site webhook is not delivering: check `LINEAR_WEBHOOK_SIGNING_SECRET` on the Worker and whether a webhook is registered in Linear (still the open operator action on AECI-851). The job reports it and never repairs it — see `docs/runbooks/alerts.md` |
| `aeci.linear.claim_stale.email` | count | `apps/api/src/lib/claim-stale-check.ts` (AECI-862) | `outcome` (`sent` / `failed` / `skipped` / `suppressed` / `duplicate`; `suppressed` since AECI-1198 on a non-production tier, which is every non-production tier since AECI-1220 made the alert production-only, `duplicate` since AECI-1203 keyed the alert per row and band). Band-throttled (24 h, then daily), so `stale > 0` with **no** email count is the normal steady state for a ticket already reported. `skipped` means `SUPPORT_EMAIL` or `RESEND_API_KEY` is unset |
| `aeci.contest.protest_reminder.job` | count | `apps/api/src/scheduled.ts` (`runProtestReplyReminderJob`, AECI-1205) — the daily `0 12` cron | `trigger` (`cron`), `outcome` (`ok` / `failed`). **Always emitted, so this doubles as the cron-liveness heartbeat.** `ok` means the sweep completed, whether or not any protest was due. A per-seat send failure is still `ok`, with the counts in `job_runs.detail.emails` |
| `aeci.contest.protest_reminder.job.duration_ms` | distribution | `apps/api/src/scheduled.ts` (`runProtestReplyReminderJob`, AECI-1205) | `trigger` (`cron`) |
| `aeci.legal_first_effective.run` | count | `apps/api/src/scheduled.ts` (`runLegalFirstEffectiveNoticeJob`, AECI-1870) — run by the daily `0 12` tick | `trigger` (`cron`), `outcome` (`ok` / `failed`). **Always emitted, so this doubles as the cron-liveness heartbeat.** `ok` with nothing to send is the normal value. `failed` means a moment's fan-out did not finish (its marker stays unset, so the next run retries) or the run crashed. The day-of sends count on `aeci.legal_notice.enqueue` and `aeci.legal_notice.delivery` with `audience:first-effective` |
| `aeci.contest.protest_reminder.due` | gauge | `apps/api/src/scheduled.ts` (`runProtestReplyReminderJob`, AECI-1205) | — (no tags). Open protests with no reply whose deadline falls in the next 3 days, emitted on every `ok` run **including zero**. Zero is the normal value. A protest stays in the window for up to three runs, so the same protest counts on each; the per-seat sends after the first are `duplicate` on `aeci.email.send{template:contest-protest-reply-reminder}` |
| `aeci.cache.purge` | count | `apps/web/src/server/cache-purge-queue.ts` (WC-5 queue consumer — `promote`/`moderation`); `apps/web/src/server/routes/admin-purge.ts` (native `ctx.cache.purge()` since WC-6 / AECI-320 — `manual`/`ci-taxonomy-seed`) | `source` (promote / moderation / **vendor** — a vendor-portal self-service edit, AECI-520, kept distinct from AECi-initiated `moderation` / datatool / manual / ci-taxonomy-seed / future webhook), `outcome` (consumer: `ok` / `purge_failed` / `no_cache` / `noop`; `/admin/purge`: `ok` / `failed` / `skipped`, where `skipped` = native cache disabled on the tier), `mode` (`tags` / `path_prefixes` / `combined` / `everything`; `/admin/purge` only) |
| `aeci.api.data_gap` | count | `apps/api/src/lib/handler-utils.ts` (`reportMissingVendors`, called by the product-list-producing handlers) | `gap_type` (currently `missing_vendor`) |
| `aeci.api.vendor.updates` | count | `apps/api/src/routes/vendor-updates.ts` (`GET /api/vendor/updates`, AECI-627) | `changed` (`none` / `some`). The endpoint is **stateless** — it does not know what the caller last saw — so `some` means "a cursor moved within one poll interval (`VENDOR_UPDATES_CHANGE_WINDOW_MS`, 60 s = the longest shipped cadence) of this response", not "changed since your last poll". Read the `some` ratio as an **upper bound**: a 20 s focused client can be tagged `some` on three consecutive polls for one write. This is the series ADR 0023's re-open trigger names — a high `none` ratio is the evidence for lengthening the poll interval; a sustained high `some` ratio, plus request volume exceeding the cost of a hibernating Durable Object, is the evidence for revisiting the transport |
| `aeci.algolia.sync` | count | `apps/api/src/scheduled.ts` (daily cron) + `apps/api/src/routes/promote.ts` (`syncAlgoliaAfterPromote`) + `apps/api/src/routes/vendor-integration-retire.ts` (by-id re-index after a retire or restore, AECI-1010) | `trigger` (cron / promote / vendor), `entity` (products / vendors / integrations / all), `outcome` (ok / failed / skipped_no_creds) |
| `aeci.algolia.index_drift` | gauge | `apps/api/src/scheduled.ts` (daily cron) + `apps/api/scripts/reconcile-algolia-drift.ts` (CLI / deploy-staging hook) | `entity` (products/vendors/integrations), `index` (physical index name) |
| `aeci.algolia.orphans_removed` | gauge | `apps/api/src/scheduled.ts` (daily drift cron, post-report sweep) + `apps/api/scripts/reconcile-algolia-drift.ts` (CLI) — AECI-266 | `entity` (products/vendors/integrations), `index` (physical index name) |
| `aeci.algolia.orphans_skipped_cap` | gauge | `apps/api/src/scheduled.ts` (daily drift cron) — AECI-266; emitted only when the safety cap refuses a large purge | `entity` (products/vendors/integrations), `index` (physical index name) |
| `aeci.algolia.sync.records` | count | `apps/api/src/lib/algolia-sync-metrics.ts` (`emitAlgoliaSyncMetrics`, from the cron, the promote hook and the retire route) | `trigger` (cron / promote / vendor), `entity` (products / vendors / integrations), `op` (saved / deleted) |
| `aeci.algolia.sync.duration_ms` | distribution | `apps/api/src/lib/algolia-sync-metrics.ts` (`emitAlgoliaSyncMetrics`, from the cron, the promote hook and the retire route) | `trigger` (cron / promote / vendor) |
| `aeci.search.query` | RUM action — **retiring** | `apps/web/src/app/search/search-rum.ts` (`emitSearchQuery`), called by `search-controller.ts` (per-index `connectStats` render + instance `error` event) and `autocomplete-controller.ts` (`runSearch`) — AECI-174. The autocomplete half has its own PostHog event since AECI-717, `autocomplete_searched`; see "Browser search telemetry" below | `index` (products/vendors/integrations/federated), `status` (ok/error), `results_bucket` (none/1-5/6-20/21+), `duration_ms`. **This action and its two RUM-sourced Phase-3 dashboard widgets die with AECI-651** (§3.9). The same four fields now also ride the **`search_performed` PostHog event** (AECI-643) — including a `status: 'error'` row, without which the search error rate would be unrecoverable. `search-rum.ts` is deliberately untouched so RUM keeps emitting through the dual-run. **The narrowing is real and is accepted:** the RUM action saw *every* search; the event sees the **consented** slice only |
| `aeci.stats.compute` | count | `apps/api/src/lib/home-stats-metrics.ts` (`emitHomeStatsMetrics`, from the daily cron + the debounced post-promote refresh) + an inline pre-compute-crash count in `apps/api/src/scheduled.ts` and `apps/api/src/lib/home-stats-refresh.ts` | `trigger` (cron / promote), `outcome` (success / partial / failed) |
| `aeci.stats.refresh_requested` | count | `apps/api/src/lib/home-stats-refresh.ts` (`requestHomeStatsRefresh`, the promote hook) — AECI-1509 | `outcome` (queued = delayed `STATS_QUEUE` message sent / inline = enqueue failed, refreshed on the promote) |
| `aeci.stats.debounce` | count | `apps/api/src/lib/home-stats-refresh.ts` (`runDebouncedHomeStats`, the `STATS_QUEUE` consumer) — AECI-1509 | `outcome` (ran / coalesced = an earlier run already covered the request) |
| `aeci.stats.compute.duration_ms` | distribution | `apps/api/src/lib/home-stats-metrics.ts` (`emitHomeStatsMetrics`, from the cron + the debounced promote refresh) | `trigger` (cron / promote) |
| `aeci.stats.compute.key` | count | `apps/api/src/lib/home-stats-metrics.ts` (`emitHomeStatsMetrics`, from the cron + the debounced promote refresh) | `trigger` (cron / promote), `key` (the `home.*` stats_cache key), `outcome` (written / skipped / failed) |
| `aeci.stats.compute.key.duration_ms` | distribution | `apps/api/src/lib/home-stats-metrics.ts` (`emitHomeStatsMetrics`, from the cron + the debounced promote refresh) | `trigger` (cron / promote), `key` (the `home.*` stats_cache key) |
| `aeci.metrics_snapshot.run` | count | `apps/api/src/lib/metrics-snapshot.ts` (`emitMetricsSnapshotMetrics`, from the daily 00:15 UTC snapshot cron) + an inline pre-compute-crash count in `apps/api/src/scheduled.ts` | `trigger` (cron), `outcome` (ok / partial / failed) — always emitted, so this doubles as the cron-liveness heartbeat |
| `aeci.vendor_snapshot.run` | count | `apps/api/src/scheduled.ts` (`runVendorSnapshotJob`, from the daily 00:30 UTC per-vendor snapshot cron — **AECI-1210**, `DATABASE_SCHEMA.md` §9.12) | `trigger` (cron), `outcome` (ok / failed) — **always emitted, so this doubles as the cron-liveness heartbeat.** `ok` means the rows for the prior UTC day were written, one per activated vendor; the count is in `job_runs.detail.vendors`. `failed` means the run threw; the queue consumer retries it, and the `(day, vendor_id)` upsert makes a retry replace rows rather than add them. The job sends nothing. Two series |
| `aeci.traffic_classify.run` | count | `apps/api/src/scheduled.ts` (`runTrafficClassifyJob`, from the daily 00:45 UTC traffic classification cron — **AECI-1345**, `DATABASE_SCHEMA.md` §9.7) | `trigger` (cron / manual), `mode` (backfill, on a backfill run only), `outcome` (ok / failed / skipped) — **always emitted, so this doubles as the cron-liveness heartbeat.** The liveness sweep counts only `trigger:cron` (`"trigger": "cron"` on its `liveness.crons` entry, AECI-1444), so a manual run cannot hide a missed nightly one. `ok` means the day was classified. The counts are in `job_runs.detail` (`rowsSeen`, `rowsWritten`, `countsByClass`, and `backfill` + `through` on a backfill day). `failed` means the run threw, and the queue consumer retries it. A same-version retry writes nothing new. A backfill `failed` pages the combined cron alert like a nightly one. `skipped` is a refused backfill message (AECI-1444): acked, not retried, and not a failure. Its warn log `aeci.traffic_classify.backfill_refused` carries `reason` (`malformed_day` / `day_after_through` / `too_old` / `evidence_open` / `no_queue`). Other log lines `aeci.traffic_classify.stored`, `.crashed` and `.enqueue_failed`, source `traffic-classify-cron`. Runbook: `docs/runbooks/alerts.md` "Backfill traffic classifications". Cardinality: 2 cron series, 2 for a manual force-run, and 3 for a backfill, so 7 per live version, up from 2 |
| `aeci.sitemap.rebuild.run` | count | `apps/api/src/scheduled.ts` (the `sitemap-rebuild` job, `7-59/15 * * * *`; metric name `SITEMAP_REBUILD_RUN_METRIC` in `apps/api/src/lib/sitemap-rebuild.ts`) — **AECI-1505** | `trigger` (cron), `outcome` (ok / skipped / failed) — **always emitted, so this doubles as the cron-liveness heartbeat.** `skipped` means nothing was dirty and is the common case. `ok` means a fresh build was stored and the `sitemap` tag purged. The count and size are in `job_runs.detail` (`urlCount`, `bytes`, `durationMs`). |
| `aeci.vendor_claim_nudge.job` | count | `apps/api/src/scheduled.ts` (`runVendorClaimNudgeJob`, the `vendor-claim-nudge` job, `0 15 * * *`; metric name `VENDOR_CLAIM_NUDGE_JOB_METRIC`) — **AECI-1305** | `trigger` (cron), `outcome` (ok / failed) — **always emitted, so this doubles as the cron-liveness heartbeat.** Most runs send nothing once the backlog drains. The candidate, skip and send counts are in `job_runs.detail`, and in the `aeci.vendor_claim_nudge` log line. Each send also counts on `aeci.email.send` under `template:vendor-claim-nudge`. |
| `aeci.brand_assets.removal.run` | count | `apps/api/src/scheduled.ts` (`runBrandAssetRemovalJob`, the `brand-asset-removal` job, `0 16 * * *`; metric name `BRAND_ASSET_REMOVAL_RUN_METRIC`) — **AECI-1618** | `trigger` (cron / manual), `outcome` (ok / failed) — **always emitted, so this doubles as the cron-liveness heartbeat.** A run with a failed company throws, so it reports `failed` and the queue retries. Counts are in `job_runs.detail` and in the `aeci.brand_assets.removal` log line. |
| `aeci.agreement.evidence_removal.run` | count | `apps/api/src/scheduled.ts` (`runAcceptanceEvidenceRemovalJob`, the `acceptance-evidence-removal` job, `0 17 * * *`; metric name `ACCEPTANCE_EVIDENCE_REMOVAL_RUN_METRIC`) — **AECI-1636** | `trigger` (cron / manual), `outcome` (ok / failed) — **always emitted, so this doubles as the cron-liveness heartbeat.** A crash throws, so it reports `failed` and the queue retries. `removed`, `batches`, `truncated` and `cutoff` are in `job_runs.detail` and in the `aeci.agreement.evidence_removal` log line, which is `warn` when `truncated` is true. Log lines `.crashed` and `.enqueue_failed`, source `acceptance-evidence-removal`. Cardinality: 2 cron series, 2 for a manual force-run |
| `aeci.plan_snapshot.run` | count | `apps/api/src/scheduled.ts` (`runPlanSnapshotJob`, the `plan-snapshot` job, `11-59/15 * * * *`; metric name `PLAN_SNAPSHOT_RUN_METRIC` in `apps/api/src/lib/plan-snapshot-sweep.ts`) — **AECI-1621** | `trigger` (cron / manual), `outcome` (ok / skipped / failed) — **always emitted, so this doubles as the cron-liveness heartbeat.** `skipped` means no `UPLOADS` binding, which no deployed tier has. A row that fails is recorded on the row and retried next run, so the run stays `ok`; a crash throws and the queue retries. `due`, `written`, `adopted` and `failed` are in `job_runs.detail` and in the `aeci.plan_snapshot` log line (sent only when something was due, `warn` when a row failed). Log lines `.crashed` and `.enqueue_failed`, source `plan-snapshot-sweep`. Overdue rows are the `plan_snapshot_overdue` data-quality check. Cardinality: 3 cron series, 3 for a manual force-run |
| `aeci.acceptance_chain.run` | count | `apps/api/src/scheduled.ts` (`runAcceptanceChainJob`, the `acceptance-chain` job, `0 18 * * *`; metric name `ACCEPTANCE_CHAIN_RUN_METRIC` in `apps/api/src/lib/acceptance-chain-export.ts`), **AECI-1680** | `trigger` (cron / manual), `outcome` (ok / skipped / failed). **Always emitted, so this doubles as the cron-liveness heartbeat.** `skipped` means no `UPLOADS` binding, which no deployed tier has. A failed DigiCert timestamp does not fail the run: each one is a `warn` log `aeci.acceptance_chain.timestamp_failed` naming the seq and the reason, and a later run backfills it. A crash throws and the queue retries. `seq`, `entries`, `rows`, `adopted`, `tsa`, `backfilled` and `tsaFailed` are in `job_runs.detail`. ADR 0057 |
| `aeci.metrics_snapshot.run.duration_ms` | distribution | `apps/api/src/lib/metrics-snapshot.ts` (`emitMetricsSnapshotMetrics`) | `trigger` (cron) |
| `aeci.metrics_snapshot.metric` | count | `apps/api/src/lib/metrics-snapshot.ts` (`emitMetricsSnapshotMetrics`) | `trigger` (cron), `metric` (the `metrics_daily` key. `ADMIN_SNAPSHOT_METRIC_KEYS` holds 30 since AECI-818 added the eight search console stocks and AECI-816 added `queue.reindex_tier12_pending`, and the snapshot writes 29 of them: `traffic.page_views_human_after_automation` is in `FROZEN_METRIC_KEYS` since AECI-1460, 2026-10-23), `outcome` (written / absent / failed. `absent` is the one key that writes no row by design, `queue.reindex_oldest_tier12_age_days`, on a day with no tier-1 or tier-2 re-index row) |
| `aeci.metrics_snapshot.recheck.run` | count | `apps/api/src/lib/metrics-snapshot.ts` (`emitMetricsRecheckMetrics`, the AECI-827 trailing pass) | `trigger` (cron), `outcome` (ok / skipped / failed) — a **separate family** from the primary counters on purpose: the two halves of this cron fail for different reasons and a monitor must be able to say which one broke without reading `job_runs.detail`. Always emitted, including on a quiet night, so "the pass stopped correcting" is distinguishable from "there was nothing to correct". `skipped` is a deliberate refusal (see ADR 0027), not a fault |
| `aeci.metrics_snapshot.recheck.run.duration_ms` | distribution | `apps/api/src/lib/metrics-snapshot.ts` (`emitMetricsRecheckMetrics`) | `trigger` (cron) |
| `aeci.metrics_snapshot.recheck.correction` | count | `apps/api/src/lib/metrics-snapshot.ts` (`emitMetricsRecheckMetrics`) | `trigger` (cron), `metric` (the `traffic.*` key rewritten). One per `(day, metric)` corrected, and **only on a run that wrote** — a `skipped` run reports what *would* have moved in `job_runs.detail.recheck.corrections` but emits no count here, so this counter never overstates the pass. Zero is the normal steady state — a handful a month is retro-join drift converging |
| `aeci.metrics_snapshot.recheck.refused` | count | `apps/api/src/lib/metrics-snapshot.ts` (`emitMetricsRecheckMetrics`) | `trigger` (cron), `metric`, `reason` (`increase` / `raw_rows_absent`). Both reasons mean the guard held rather than the data converged: an increase cannot come from the retro-join, and absent raw rows mean the day's source is gone. **Worth an alert** — a non-zero series here is evidence about the data, not about the cron |
| `aeci.pageviews.write` | count | `apps/api/src/lib/page-view-ingest.ts` (the page-view queue consumer, AECI-2260; a prepare failure on the request path in `routes/page-views.ts` also counts `failed`) | `outcome` (ok / failed / **deduped**); on `outcome:ok` also `bot` (true / false — the ingest-time UA+ASN classification, AECI-526) so the human/bot ratio is queryable in the metrics plane without waiting for the daily digest, and `privacy` (true / false, AECI-1386: the request sent `Sec-GPC: 1` or `DNT: 1` and the row is an anonymous counter). Cardinality: `ok` is 2 `bot` × 2 `privacy` = 4 series, plus `failed` and `deduped`, so 6 per live version, up from 4. The `aeci.pageviews.raw` `privacy_signal` outcome adds 1 series |
| `aeci.pageviews.raw` | count | `apps/api/src/lib/page-view-raw.ts` (`writeRawEnvelope`), and a catch in `capturePageView` that tags only `outcome:failed` (AECI-1384, ADR 0041) | `outcome` (ok / failed / skipped / **privacy_signal**), `ip_hash` (present / no_secret / no_ip; absent on the `capturePageView` catch and on `privacy_signal`). One per capture that reaches `capturePageView`, whatever the D1 outcome. `privacy_signal` (AECI-1386) is emitted by `capturePageView` itself for a DNT/GPC capture, which builds no envelope on any outcome. The alert does not watch it. `failed` is a `send()` that threw or an envelope that could not be built. `skipped` means the `PAGE_VIEW_RAW` binding is absent: expected locally and on demo, a missing `pipelines` entry in production. **Alert:** `pageviews-raw-unsent`, fires when `failed` plus `skipped` sums to more than 0 in 1 h, hourly, production only. Runbook: `docs/runbooks/alerts.md` "Raw page-view store missed a capture" |
| `aeci.pageviews.turnstile` | count | `apps/api/src/routes/page-views.ts`: `verifySpaTurnstile` (in-app beacon, before the insert) and `applyTurnstileVerdict` (`POST /api/page-views/turnstile`, landing view) (AECI-1457, ADR 0049) | `verdict` (pass / fail / unknown / absent), `writer` (spa / arrival); on `writer:arrival` also `outcome` (updated / no_row / failed). **Emitted only where `TURNSTILE_SECRET_KEY` is set**, which is every deployed tier (CI-pushed and deploy-required since 2026-10-29). `absent` is a `browser-spa` write with no token: an old client, a widget timeout, a client that never ran the widget, a visitor in an excluded region (AECI-1581), or a tier with no `TURNSTILE_SITE_KEY`. On production `absent` now means an excluded visitor, an old client, or no token. The alert ignores `absent`. `no_row` after the one 2 s retry is expected on never-cached landing routes, which get no arrival row (ruled accepted 2026-10-28). Coverage: in-app and landing views on tracked routes, never DNT/GPC visitors, never `/admin` or `/account`. Cardinality: 4 `spa` + 9 `arrival` (3 verdicts × 3 outcomes) = 13 series per live version. **Alert:** `pageviews-turnstile-unknown`, fires when `unknown` is over 20% of `pass + fail + unknown` in 1 h with at least 20 verdicts, hourly, production only. A wrong secret reads as about 100% `unknown`. Runbook: `docs/runbooks/alerts.md` "Turnstile verdicts unknown" |
| `aeci.pageviews.browser_evidence` | count | `apps/api/src/routes/page-views.ts` (`applyBrowserEvidence`, the deferred `POST /api/page-views/browser-evidence` UPDATE) (AECI-1713) | `evidence` (ran / interacted), `result` (updated / no_match / error / disabled). One per accepted report, after the one 2 s retry a report of either word may take. `no_match` is expected for a replay, a downgrade, a never-cached landing route with no arrival row, and a privacy row. `error` also logs the warn `aeci.api.page_view.browser_evidence_update_failed`. `disabled` is a post on a tier whose API `BROWSER_EVIDENCE_ENABLED` is not `"true"`, counted at once with no UPDATE. 8 series. No alert yet. The `browser-spa` insert writes `ran` without this metric |
| `aeci.pageviews.speculative` | count | `apps/web/src/server-runtime.ts` (`firePageView`, called by the gateway's `recordGatewayArrival` since AECI-1297) | none — a browser prefetch/prerender the gateway refused to count as an arrival (AECI-743). Counted on a cache HIT and a MISS alike |
| `aeci.auth.signin` | count | `apps/web/src/server/routes/auth-callback.ts` (the SSR `/auth/callback` handler — **carries `service:aeci-web`**, AECI-206) | `method` (google / microsoft / linkedin / magic_link / unknown), `outcome` (success / failed), `reason` on failure (link_invalid / **provider_failed** / missing_code / auth_not_configured / **profile_unavailable**). Since AECI-2251 and AECI-2252 a failed Microsoft, LinkedIn or Google sign-in carries `provider_failed`, and `link_invalid` is for emailed links only (before then a Google failure read `link_invalid`). Since AECI-770 `success` fires only after the profile-ensure succeeds, and an ensure that fails every retry is `failed` with `reason:profile_unavailable` |
| `aeci.auth.profile_ensure` | count | `apps/web/src/server/routes/auth-callback.ts` (**`service:aeci-web`**) and `apps/api/src/lib/profile-provisioning.ts` (`healMissingProfile`, the `GET /api/account` self-heal) | `source` (auth-callback / self-heal). On `auth-callback`: `outcome` (ok / failed) and `attempts` (1–3). On `self-heal`: `outcome` (created / existing / erased / failed). AECI-770. **Any `outcome:failed` is a user who met the no-profile state**: at sign-in they were signed out, on self-heal they saw a 503. `AUTH_AND_RLS.md` §3.1a. **Alert (AECI-1099):** `profile-ensure-failed`, fires when `outcome:failed` sums to more than 0 in 1 h across both sources, hourly, production only. Runbook: `docs/runbooks/alerts.md` "Account record could not be created at sign-in" |
| `aeci.account.erasure.auth_delete` | count | `apps/api/src/routes/account.ts` (`runAccountErasure`, AECI-531): `DELETE /api/account` and, since AECI-2356, the operator erasure `POST /api/admin/users/:id/erase`. The error log's `source` is `account` or `admin` | `outcome` (`deleted` / `already_gone` / `skipped_no_creds` / `failed` / `skipped_non_production`). One count per erasure, after the D1 batch commits, for the seam-#3 delete of the `auth.users` row (`AUTH_AND_RLS.md` §8 step 4). `already_gone` is a GoTrue 404. **`skipped_no_creds` and `failed` each mean a person whose data was erased but whose sign-in identity survived**: `skipped_no_creds` is no `SUPABASE_SERVICE_ROLE_KEY` on the API Worker (never expected, since only production reaches the seam), `failed` is GoTrue refusing or timing out. Both also write an error log carrying `user_id`, which is the id to clean up. No id is on the metric. **`skipped_non_production` is healthy (AECI-1468):** staging, demo and local dev keep the shared login on purpose (ADR 0017), log nothing, and the alert does not count it. **Alert (AECI-531):** `erasure-auth-delete-orphaned`, fires when those two outcomes sum to more than 0 in 1 h, hourly, production only. Runbook: `docs/runbooks/alerts.md` "Erasure left an `auth.users` row behind" |
| `aeci.review.submit` | count | `apps/api/src/routes/reviews.ts` (`createSubmitReviewHandler`, AECI-206) | `outcome` (ok / duplicate / product_not_found / **rate_limited**) — `rate_limited` added by AECI-773 for the §15.1 hourly per-user cap (3 per rolling hour, a D1 count). It is distinct from the burst bucket's own rejection, which lands on `aeci.api.ratelimit` instead, so the two windows stay separable |
| `aeci.moderation.action` | count | `apps/api/src/routes/admin-reviews.ts` (`createModerateReviewHandler`, AECI-206) | `action` (approve / reject / remove / withdraw, remove since AECI-1643, withdraw since AECI-2339), `outcome` (ok / invalid_state / author_banned, the last since AECI-2232: an approve refused because the reviewer is banned) |
| `aeci.toxicity.api` | count | `apps/api/src/lib/toxicity.ts` (`scoreToxicity`, AECI-206 / AECI-258) | `outcome` (ok / failed), `reason` on failure (http_error / malformed / timeout / network) |
| `aeci.toxicity.api.duration_ms` | distribution | `apps/api/src/lib/toxicity.ts` (`scoreToxicity`, AECI-206 / AECI-258) | `outcome` (ok / failed) |
| `aeci.moderation.queue_depth` | gauge | `apps/api/src/lib/moderation-metrics.ts` (`emitModerationQueueMetrics`, from the daily 06:00 UTC moderation cron) | — |
| `aeci.moderation.queue_oldest_age_hours` | gauge | `apps/api/src/lib/moderation-metrics.ts` (`emitModerationQueueMetrics`, from the daily 06:00 UTC moderation cron) | — |
| `aeci.linear.issue` | count | `apps/api/src/lib/linear.ts` (`createLinearIssueForRequest`, AECI-211 — the request→Linear `ctx.waitUntil` task) | `outcome` (ok / failed / skipped_exists), `kind` (claim / correction, and `contest` since AECI-1008 for the `REVIEW - ` issue `createLinearIssueForContest` files on an AECi contest accept), `reason` on failure (http_error / graphql_error / timeout / network / empty_response / db_error) |
| `aeci.linear.issue.duration_ms` | distribution | `apps/api/src/lib/linear.ts` (`createLinearIssueForRequest`, AECI-211) | `outcome` (ok / failed) |
| `aeci.webhooks.linear.receipt` | count | `apps/api/src/routes/webhooks.ts` (`createLinearWebhookHandler`, AECI-212 — the inbound `POST /api/webhooks/linear`, emitted after a valid HMAC verify) | `type` (Linear webhook resource, e.g. `Issue`), `action` (`create` / `update` / `remove`) |
| `aeci.webhooks.linear.hmac_failure` | count | `apps/api/src/routes/webhooks.ts` (`createLinearWebhookHandler`, AECI-212 — emitted before the 401 when `Linear-Signature` is missing/invalid) | — |
| `aeci.email.delivery` | count | `apps/api/src/routes/webhooks.ts` (`createResendWebhookHandler`, AECI-1222 — the inbound `POST /api/webhooks/resend`, emitted after a valid Svix signature). Value = 1 per event: an event naming several addresses is stored once, unattributed, and counts once | `event` (sent / delivered / delivery_delayed / bounced / complained; `other` on an ignored type), `template` (the registry id; `unknown` on every drop and when the event names no registry id; `supabase-sign-in` for the sign-in stream), `tier` (the receiving tier, `auth` for the sign-in stream, or the foreign tier of a drop; anything outside the known labels is `other`), `outcome` (`recorded` / `replay` / `other_tier` / `untagged` / `ignored`). **Never an address or a recipient hash.** One Resend account serves every tier, so `other_tier` is normal: it is the other tiers' mail reaching this endpoint. `untagged` on production means mail Resend sent that neither our code nor the Supabase sign-in match produced. `replay` is a Svix retry of an event already stored. **Alerts (AECI-1222):** `email-bounce-rate` and `email-complaint-rate`, on `outcome:recorded` only. `docs/email.md` §Delivery webhooks |
| `aeci.webhooks.resend.signature_failure` | count | `apps/api/src/routes/webhooks.ts` (`createResendWebhookHandler`, AECI-1222 — emitted before the 401) | `reason` (`missing_secret` / `bad_secret` / `missing_headers` / `stale` / `mismatch`). A steady `missing_secret` means the tier's `RESEND_WEBHOOK_SECRET` was never pushed while a Resend endpoint points at it. On production that now fails the promote (AECI-1438). Zero delivery events with no `signature_failure` either means the endpoint is on the wrong Resend team (`email.md` "Two Resend teams exist"). No alert yet |
| `aeci.cron.failure_email` | count | `apps/api/src/lib/cron-failure-alert.ts` (`sendCronFailureAlert`, AECI-1587) | `job`, `outcome` (`sent` / `failed` / `unknown` / `skipped` / `suppressed` / `duplicate`, the send's `EmailOutcome`) — one per scheduled-job failure the Worker tried to email. `failed`, `unknown` and `skipped` reach the backstop alert below |
| `aeci.billing.unaccepted_terms_charge` | count | `apps/api/src/lib/stripe-licenses.ts` (`runStripeSubscriptionSync`, after a monthly renewal charge commits, from the Stripe webhook or the daily reconcile — **AECI-1690**, ADR 0047 decision 9) | `source` (`stripe-webhook` / `stripe-reconcile`). **A tripwire: it should never fire.** It counts a monthly charge whose committed batch moved a subscription across a Managed Plan Agreement version with `requires_acceptance` that no acceptance of the company covers. A warn log of the same name carries `stripe_subscription_id`, `vendor_id`, `billing_account_id` and `terms_version`. The reconcile's monthly catch-up counts `termsBound` in `job_runs.detail` when it binds a later version. The 45-day notice logs `aeci.entitlement.expiry.pdf_refused` at error level (`document`, `version`, `pdf_key`, `problem`) when the version's PDF is missing or does not match its published hash, and sends without the attachment. Runbook: `docs/runbooks/subscriptions.md` "Unaccepted terms charge". Cardinality: 2 series |
| `aeci.stripe.reconcile.run` | count | `apps/api/src/scheduled.ts` (`runStripeReconcileJob`, from the daily 01:15 UTC Stripe reconcile — **AECI-1503**, `STAGE_2_PAID_TIERS_SPEC.md` §7.6 point 2) | `trigger` (cron / manual), `outcome` (ok / failed / skipped) — **always emitted, so this doubles as the cron-liveness heartbeat.** `skipped` means `STRIPE_SECRET_KEY` is unset: nothing is read or changed. `ok` with `changed` above 0 in `job_runs.detail` means a webhook was missed, and the run emails `SUPPORT_EMAIL` (`stripe-reconcile-alert`) on production and demo only. Staging and local record `alert: 'suppressed'`. The other counts are `listed`, `truncated`, `synced`, `retrieved`, `granted`, `ended`, `banCancelsNow`, `acceptancesBackfilled`, `billingEmailsBackfilled`, `termsBound` (AECI-1690: monthly subscriptions bound to a later agreement version), `unlinked` and `failed`. `banCancelsNow` counts ban-dead Stripe subscriptions the run cancelled: live in Stripe while the subscriptions on it ended `banned`, because the termination's own cancel never landed (AECI-1589, AECI-1623). `acceptancesBackfilled` counts Checkout agreement acceptances the run recorded because the webhook's was missing. `billingEmailsBackfilled` counts empty billing emails the run set to the buyer's from the Checkout Session. Both count toward `changed`, so either alerts. `failed` means the list walk failed or a Stripe subscription did not sync: the run throws and the queue consumer retries it, which is safe because the sync converges. A failed run sends the `cron-job-failed-alert` email. Log lines `aeci.stripe.reconcile` (warn when it changed anything), `.skipped`, `.crashed` and `.enqueue_failed`, source `stripe-reconcile`. Three warn lines carry `stripe_subscription_id` and `reason`: `aeci.stripe.sync.ban_dead_cancelled` (the sync cancelled a ban-dead Stripe subscription instead of granting on it, from the webhook or the reconcile, AECI-1589), `aeci.stripe.reconcile.acceptance_lookup_failed` (the Checkout Session lookup failed, the sync went on) and `aeci.stripe.reconcile.acceptance_skipped` (the acceptance could not be built, for example no `terms_version`; it repeats daily until fixed). Terminate (AECI-1623, which took the cancel over from the last-seat ban) adds warn lines on source `admin-moderation` and `stripe-ban-cancel`: `aeci.stripe.ban_cancel_now_failed` (`vendor_id`, `stripe_subscription_id`, `reason`; the cancel failed and the reconcile repairs it), `aeci.stripe.ban_period_end_unavailable` (Stripe could not be read for the paid term end, the termination went ahead), `aeci.moderation.terminate_followup_failed`, `.terminate_product_read_failed`, `.terminate_purge_failed`, `.terminate_email_failed` (a post-commit step failed, the termination stands; these replace `aeci.moderation.ban_followup_failed` and its siblings), `aeci.stripe.termination_refund_failed` (`vendor_id`, `reason`; a refund was not made, the termination stands and Retry refunds pays it) and `aeci.stripe.termination_refund_record_failed` (Stripe took the refund but the row did not update; check Stripe before retrying). `aeci.moderation.ban` is unchanged and still counts the `PATCH /api/admin/reviewers/:id` attempts, including the refused last-seat ban, which counts as `outcome:invalid_state`. Terminate's seat bans emit no `aeci.moderation.ban` count. Runbooks: `docs/runbooks/subscriptions.md` "Stripe reconcile changed subscriptions" and "Vendor suspension and termination". Cardinality: 3 cron series, 3 for a manual force-run |
| `aeci.webhooks.stripe.signature_failure` | count | `apps/api/src/routes/webhooks.ts` (`createStripeWebhookHandler`, AECI-1500 — emitted before the 401) | `reason` (`missing_secret` / `missing_header` / `malformed_header` / `stale` / `mismatch`). A steady `missing_secret` means the tier's `STRIPE_WEBHOOK_SECRET` was never pushed while a Stripe endpoint points at it; Stripe then retries every event for three days and disables the endpoint. Staging has no reachable Stripe endpoint by design, so zero events there is normal. No alert yet |
| `aeci.linear.sync` | count | `apps/api/src/lib/linear.ts` (`pushRequestResolutionToLinear`, AECI-213 — the site→Linear resolve/reject `ctx.waitUntil` push; since AECI-1421 also every claim decision: admin Grant/Reject, owner Accept/Decline and the Accept-guard reject, so `kind:claim` now fires) | `outcome` (ok / failed / skipped_no_issue), `kind` (claim / correction), `to_status` (resolved / rejected), `reason` on failure (http_error / graphql_error / timeout / network / empty_response / db_error) |
| `aeci.linear.sync.duration_ms` | distribution | `apps/api/src/lib/linear.ts` (`pushRequestResolutionToLinear`, AECI-213) | `outcome` (ok / failed) |
| `aeci.linear.reconcile.stuck` | gauge | `apps/api/src/lib/reconciliation-sweep.ts` (`runReconciliationSweep`, AECI-214 — the every-15-min sweep) | — (backlog: count of `open`/unlinked `vendor_requests` older than the stuck threshold; **0 on a clean run**) |
| `aeci.linear.reconcile.attempt` | count | `apps/api/src/lib/reconciliation-sweep.ts` (`runReconciliationSweep`, AECI-214; `runContestIssueReconciliation`, AECI-1008) | `outcome` (cleared / still_failing) — submits the **row count** as the value, so query with `sum:`. The contest pass adds `kind:contest`; the request pass carries no `kind` tag, so filter on `kind:contest` or its absence |
| `aeci.linear.reconcile.persistent_failure` | count | `apps/api/src/lib/reconciliation-sweep.ts` (`runReconciliationSweep`, AECI-214) | — (count of requests stuck past the persistent threshold AND still failing after a retry; the alert signal — submits the row count, query with `sum:`) |
| `aeci.linear.reconcile.email` | count | `apps/api/src/lib/admin-alert.ts` (`sendAdminAlert`, AECI-214; transport AECI-240) | `outcome` (sent / failed / unknown / skipped / suppressed / duplicate; `unknown` since the AECI-1197 review, a timeout or thrown call; `duplicate` since AECI-1203 keyed the stuck-request alert per row and band) — sends via Resend; `skipped` when `RESEND_API_KEY` / `SUPPORT_EMAIL` are absent (the seam is fail-open and the **alert** is the backstop). Since AECI-1198 a non-production tier with no `LINEAR_API_KEY` does not call the seam at all, so this series is silent there while `aeci.linear.reconcile.persistent_failure` still fires |
| `aeci.request.moderation.action` | count | `apps/api/src/routes/admin-requests.ts` (`emitRequestModeration`, AECI-216 / Phase 6.9 — the `PATCH /api/admin/requests/:id` resolve/reject handler) | `action` (`resolve` / `reject`), `outcome` (`ok` / `invalid_state`) — one count per moderation attempt; `invalid_state` is the §6.9 preload guard (422 when the target isn't `open`/`in_review`, or since AECI-1322 is a claim) |
| `aeci.email.send` | count | `apps/api/src/lib/email.ts` (the Resend transactional client, AECI-240 / Phase 7.5, extended by every epic that added a template) | `outcome` (sent / failed / unknown / skipped / suppressed / duplicate / paused), `template` — **the tag is the notification registry id (AECI-1199). The tag list is the email entries of `apps/api/src/lib/notifications/registry.ts`, and `docs/NOTIFICATIONS.md`, generated from it, is its prose mirror.** `EmailTemplate` in `lib/email.ts` is derived from the registry, so a template cannot exist without an entry. Currently: `review-submitted` / `review-submitted-alert` / `review-approved` / `review-rejected` / `vendor-review-published` / `account-deleted` / `mailing-list-welcome` / `stuck-request-alert` / `landing-signup` / `landing-feedback` / `claim-submitted-alert` / `contest-submitted-alert` / `protest-submitted-alert` / `contest-protest-opened` / `contest-protest-reply-reminder` / `contest-declined-protest-window` / `contest-submitted-owner` / `pair-report-submitted-owner` (AECI-2229) / `stale-claim-ticket-alert` / `claim-approved` / `claim-rejected` / `vendor-seat-invite` / `vendor-seat-invite-resend` / `attestation-digest` / `attestation-ops-digest` / `entitlement-expiring` / `entitlement-expiring-admin` / `plan-inquiry-received` / `plan-inquiry-alert` (AECI-1279) / `listing-request-alert` (AECI-1293) / `claim-confirm` (AECI-1435), plus the two cron digests `digest-data-quality` and `digest-analytics`. **Since AECI-1199 an owner's invite re-send carries its own id**, where it used to count under the base template. AECI-1203 retired the `claim-submitted-alert-retry` id. Since the AECI-1197 review the sweep sends the claim alert again under the submit's id and key, so it counts as `claim-submitted-alert`, usually as `duplicate`. **AECI-1204 (2026-10-01) retired the five per-finding attestation ids and added `attestation-digest` and `attestation-ops-digest`, so the attestation sweep now counts one send per recipient per day, not one per finding.** **AECI-1205 added the four protest and decline ids**: one send per vendor seat for the three vendor emails, one per protest for the support alert. **The digests are counted here since AECI-1199 too.** `sendEmail` holds no ExecutionContext, so each digest job in `scheduled.ts` emits this count through `recordEmailSend`, beside its own `aeci.data_quality.email` / `aeci.analytics_digest.email` metric. Fail-open; `skipped` when `RESEND_API_KEY` / `EMAIL_FROM` / the recipient are absent (see `docs/email.md`). `suppressed` (AECI-1198) means the tier delivery policy refused an outside recipient. It appears only on non-production tiers, so **`outcome:suppressed` in the production project is a bug** (`docs/email.md` §Tier delivery policy). **Alerts (AECI-1206):** `email-failure-rate` (failed + unknown over sent + failed + unknown above 20% in 24 h, at least 2 failed or unknown, daily), `email-volume-spike` (sent + failed + unknown above 50 in 24 h, daily) and `email-suppressed-in-production` (any `suppressed` in 1 h, hourly). Board tile: `email-sends-by-template`. `duplicate` (AECI-1202) means the send's dedupe key was already held in `notification_sends`, so no Resend call was made. It is not a failure and not a delivery. `failed` means Resend answered with a non-2xx, so the mail did not go. `unknown` (AECI-1197 review) means the call timed out or threw after the request may have reached Resend. The mail may or may not have gone, and a keyed send keeps its key so a retry is a `duplicate`. The failure-rate alert counts it as failed. One count per recipient send: the `EMAIL_BCC` operator blind copy rides the same send, and the separate `COPY:` of an unsubscribable send is not counted — for the two vendor-addressed sweeps (`attestation-*`, `entitlement-expiring`) that also covers an absent `SUPABASE_SERVICE_ROLE_KEY`, which is the expected local state. **`paused` (AECI-1224)** means an operator paused the template on this tier from `/admin/email` (`docs/email.md` §Sending switches): no Resend call, a `paused` ledger row. It appears only for the 17 pausable ids (15 before AECI-1279 added the pausable `plan-inquiry-received`, 16 before AECI-1293 added `listing-request-alert`). It is a decision, not a failure, so no alert counts it; a rising `paused` count on a template nobody meant to pause is the thing to look for |
| `aeci.email.switches.unavailable` | count | `apps/api/src/lib/email.ts` (`emitSwitchesUnavailable`, AECI-1224) | `layer` (`transactional` / `digest`). One per send call whose read of `notification_settings` failed. The send went ahead (fail-open), so a pause may not have held for that send. Paired with a `warn` log naming the template. The digest layer counts it only when the cron passes its telemetry context, which both digest jobs do. Zero is the normal value. No alert: a D1 read failure shows on the D1 and API error metrics first |
| `aeci.data_quality.job` | count | `apps/api/src/scheduled.ts` (`runDataQualityJob`, daily 04:00 UTC cron, AECI-241 / Phase 7.6) | `trigger` (cron), `outcome` (success / failed) — one heartbeat per completed run (incl. the pre-run crash path); `outcome:failed` is the failure signal, the always-emitted `{trigger:cron}` series is the liveness signal |
| `aeci.data_quality.job.duration_ms` | distribution | `apps/api/src/scheduled.ts` (`runDataQualityJob`, daily cron) | `trigger` (cron) |
| `aeci.data_quality.check` | gauge | `apps/api/src/scheduled.ts` (`runDataQualityJob`, daily cron, AECI-241) | `check` (the check id, e.g. `products_without_vendor` / `promotion_status_invariant` / `reviews_missing_anonymized_at` / `algolia_index_drift` / `license_mirror_drift`), `severity` (error / warn / info) — **value is the issue count or 0** (emitted every run so a monitor can break down by check and detect no-data); a check that threw emits the sentinel **-1**. **`license_mirror_drift` (severity `error` since AECI-1355; shipped at `warn` in AECI-1354) is Guard 2 of the `vendors.verified` mirror invariant** (`STAGE_2_PAID_TIERS_SPEC.md` §2.1): it counts vendors where `verified = 1` XOR a live subscription (`ended_at IS NULL`) on any of the vendor's billing accounts. It shipped at `warn` because it deployed before `ops:backfill-licenses`. AECI-1355 (the E1.6 plan-resolution switch-over) raised it to `error`, since plan resolution now reads subscriptions. Non-zero means something wrote either side by hand (D1 SQL, the `apps/datatool` Worker). The one-off `ops:backfill-licenses` it once proved ran on every tier and was deleted by AECI-1358. Same gauge, no new metric or monitor. *Retired 2026-10-17 (AECI-1375):* its entitlement twin `entitlement_mirror_drift` (AECI-609) compared `verified` to the `vendor_entitlements` row. Subscription grants and revokes now move `verified` and nothing writes that row, so it would have flagged correct vendors. **`arrival_cf_coverage` (severity `error`, AECI-868) is one of the three checks that watch telemetry rather than the catalog**: it fails when full-document `page_views` arrivals exist in the last 24 h and fewer than 95% carry a `cf_asn`, i.e. the SSR arrival write lost `request.cf` (`CACHE_STRATEGY.md` §4a.1). **Its value is 1 when tripped, not a row count** — the finding is a ratio, so a gauge that counted NULL rows would track traffic volume rather than severity. It rides the existing gauge for the same reason `license_mirror_drift` does. **`landing_cf_coverage` (severity `warn`, AECI-876) is the second telemetry check**, watching the second path Cloudflare context reaches D1 by: the lead-capture write into `mailing_list` over `LANDING_CF_HEADERS`. It probes `mailing_list.asn` across a 30-day window, passes below a 10-row minimum, and fails under a 0.90 floor. It is `warn` rather than `error` because that column's only reader is the `/admin/audience` ASN breakdown — a failure is a lost attribute, not an unusable day — so it reaches the dashboard and the digest and never an alert. Its value is 1 when tripped, for the same reason its sibling's is. **`browser_evidence_coverage` (severity `warn`, AECI-1715) is the third**, watching the browser report path: it fails when at least 20 of the previous UTC day's Turnstile-pass arrivals exist and fewer than 80% carry a `browser_evidence` value. Both numbers are starting values. Privacy-signal and held-region rows are in neither number. It is skipped (value 0) while the tier's API var `BROWSER_EVIDENCE_ENABLED` is not `"true"`. Its value is 1 when tripped. Triage: `docs/runbooks/alerts.md` "Browser evidence coverage". **`ownership_sync_unknown_vendor` (severity `warn`, AECI-1418, ruled 2026-10-20)** counts vendors whose latest `ownership_sync_deliveries` row is `permanent` with HTTP 404: the review app answered "unknown vendor" (`REVIEW_APP_PROMOTE_API.md` §4d), so it is not treating that vendor's records as owned. A later successful delivery clears it. It rides this gauge so the gap shows without reading the ledger. Same gauge, no new metric. **`review_mirror_drift` (severity `error`, AECI-1455, epic AECI-1413)** counts owned vendors (`vendors.owned_at` set) whose review-app mirror is missing, holds only a v1 record, holds a different `recordHash` than the live v2 build, or holds the same hash with a `skipped` count above 0 (`partial`, AECI-1488: the receiver accepted the record but did not apply every part of it). A vendor whose own v2 build throws (a stored value fails the v2 content schema) counts as a `build_failed` line, and the other vendors are still checked. It reads `GET {REVIEW_APP_OWNERSHIP_URL}/vendors?ids=…` in chunks of 100 with the ownership bearer token (`REVIEW_APP_PROMOTE_API.md` §4d). It compares hashes, not `updated_at`, because `updated_at` moves on writes the mirror does not carry. It is skipped (value 0) while the tier's `REVIEW_APP_MIRROR_SCHEMA` is not `"2"` or the receiver URL or token is unset. A failed versions read (network, timeout after 10 s, non-2xx, a body that fails the schema) emits **-1**, so it never reads as clean. The existing `data-quality-error` alert pages on it with no alert change. Triage: `docs/runbooks/catalog.md` "Review-app mirror drift" **`algolia_unclaimed_logo` (severity `error`, AECI-1867)** counts unclaimed products and vendors whose search record still carries a `logo_url`, read with getObjects over every unclaimed id. It is skipped (value 0) without `ALGOLIA_APP_ID` / `ALGOLIA_ADMIN_KEY`, and a failed read emits **-1**. Same gauge and the same `data-quality-error` alert. Triage: `docs/runbooks/alerts.md` "Data quality job failed or not running". **`maintained_by_without_owner` (severity `warn`, AECI-1908)** counts vendors with `maintained_by = 'vendor'` and no `owned_at`, and vendor-maintained products no joined vendor owns. Claim-ended rows keep the marker by design (ADR 0051) and are counted in the note only. Same gauge, no alert. **`acceptance_without_retention_date` (severity `warn`, AECI-1914, ruling 50)** is a row count, not a line count: acceptance rows plus grant rows whose vendor has no `vendors` row and no `vendor.deleted` audit row, plus (AECI-1718) Terms acceptances whose profile has no `profiles` row and no `account.deleted` audit row, so the legal retention prune can never date them. It names no vendor id. The note counts NULL-vendor acceptances of an approved claim. Same gauge, no alert **`outbound_links_dead` (severity `warn`) and `outbound_links_unverifiable` (severity `info`), AECI-1060,** count the rows of `outbound_link_checks` (`DATABASE_SCHEMA.md` §9.19) whose URL is still on a public page: dead on two consecutive weekly runs, and unverifiable on the last run. A seeded database is clean, so neither is a seed obligation. Same gauge, no alert. Triage: `docs/runbooks/alerts.md` "Data quality job failed or not running" (the `outbound_links_dead` note) |
| `aeci.data_quality.email` | count | `apps/api/src/scheduled.ts` (`runDataQualityJob` → `lib/email.ts` `sendEmail`, AECI-241) | `outcome` (sent / failed / unknown / skipped / suppressed / not_needed, the last when the run had nothing the tier emails about: production needs an `error` or `warn` finding or a check that failed, demo an `error` finding or a check that failed; `unknown` when the send threw, logged at `error` like `failed`; `suppressed` when a non-production tier's recipient list is entirely outside the internal allowlist, AECI-1198) — **`skipped`** when `RESEND_API_KEY` / `DATA_QUALITY_EMAIL_{FROM,TO}` are unset (fail-open; the **alerts** are the delivery backstop) |
| `aeci.attestation.detector` | gauge | `apps/api/src/lib/attestation-notify-metrics.ts` (`emitDetectorMetrics`, from the daily 10:00 UTC §7 attestation sweep in `apps/api/src/scheduled.ts` `runAttestationNotifyJob`, AECI-302) | `detector` (`silent-counterparty` / `open-conflict` / `stale-version` / `claim-denied` — **renamed from `aeci-denied` by AECI-961, so the old tag value has no series after that deploy**) — **value is the finding count or 0**, emitted for every detector in the union on **every** run (a detector dropped from the registry flatlines at 0 rather than vanishing); a detector that threw emits the sentinel **-1**, the same idiom as `aeci.data_quality.check`. **This zero series is the job's only liveness signal until vendors start attesting** — the detectors match nothing while every attestation in D1 is still `source='aeci'`. **Since AECI-705 the value is the POST-GATE count**: `runAttestationDetectors` drops every vendor-addressed finding on a connector-powered edge (~14% of the catalogue) inside the same `try` that produces this gauge, so it measures what is actually **sent**, not what was found. Ops-routed findings (`vendorId: null` — `claim-denied`'s and `open-conflict`'s AECi rows) are never dropped and still count. Since AECI-961 `claim-denied` also emits a **counterparty** finding, which IS vendor-addressed and so IS dropped on a powered edge |
| `aeci.attestation.notify.job` | count | `apps/api/src/scheduled.ts` (`runAttestationNotifyJob`, daily 10:00 UTC cron, AECI-302) | `trigger` (cron), `outcome` (success / failed) — one heartbeat per run. Unlike the read-only gauge jobs this one **rethrows** after emitting `outcome:failed`, so the queue consumer retries |
| `aeci.attestation.notify.job.duration_ms` | distribution | `apps/api/src/scheduled.ts` (`runAttestationNotifyJob`, daily cron) | `trigger` (cron) |
| `aeci.attestation.notify.sent` | count | `apps/api/src/lib/attestation-notify-metrics.ts` (`emitNotifyOutcomeMetrics`, same sweep) | `detector`, `outcome` (`sent` / `portal-only` / `failed` / `skipped`) — aggregated to one point per (detector, outcome) per run, not one per email. Since AECI-1204 the email is one digest per seat, so this counts **findings**, decided from the seat outcomes for the finding's vendor (rule: `STAGE_2_ATTESTATIONS_SPEC.md` §7.3). **`sent`** means at least one seat got the digest. **`portal-only`** (AECI-1204) means every seat was muted or tier-suppressed on purpose, so the row is written and the vendor sees the finding in the portal. On staging, where the tier policy suppresses outside seats, this is the expected outcome. **`failed`** means no seat got it and a send failed, and writes no row. Only findings the sweep actually attempted to deliver are counted here: **`skipped`** means no resolvable recipient (no `RESEND_API_KEY`, no `SUPPORT_EMAIL`, or `fetchAuthUserEmails` degraded without `SUPABASE_SERVICE_ROLE_KEY`) and writes no ledger row, so it is retried by the next sweep. Findings **suppressed** by an in-window `audit_log` ledger row (§7.3) are filtered out *before* the send loop, so they never reach this metric — the suppressed count lives in the per-run summary log (`aeci.attestation.notify found=… suppressed=…`), not as an `outcome:` tag here |
| ~~`aeci.entitlement.action`~~ | count | **Retired 2026-10-17 (AECI-1375).** Emitted by `PATCH /api/admin/vendors/:id/entitlement` (AECI-532), which is gone. No dashboard or alert in the repo read it. No metric replaces it: a subscription revoke that takes `vendors.verified` down is visible as a `license.revoked` `audit_log` row and in the `license_mirror_drift` check. Historical points stay in PostHog | — |
| `aeci.claim.moderation.action` | count | `apps/api/src/routes/admin-claims.ts` (`emitClaimModeration`, AECI-519; `action:note` added by AECI-739) | `action` (`approve` / `reject` / `note`), `outcome` (`ok` / `noop` / `invalid_state` / `conflict` / `unavailable` / `login_unverified`) — one count per attempt against a vendor claim. `login_unverified` (AECI-2405) is an approve refused with `403 ACCOUNT_LOGIN_UNVERIFIED`; a failed sign-in read counts as `unavailable`. `approve` + `ok` activates a vendor account (it moved in lockstep with the retired `aeci.entitlement.action` grant path until AECI-1367); `conflict` is a 409: the `GRANT_CONFLICT` exclusivity refusal, or (AECI-1353, until AECI-1367) a Managed grant that lost the entitlement activate race (`ENTITLEMENT_CHANGED`, retired by AECI-1358); `unavailable` is the 503 that fires wherever `SUPABASE_SERVICE_ROLE_KEY` is absent, which is expected on local dev and a real incident anywhere else. `action:note` is the AECI-739 operator note (§5.2 step 6) — an annotation, so it grants nothing and its `noop` simply means the submitted text was unchanged. **Undocumented until AECI-739**: the series has existed since AECI-519 and was never catalogued here |
| `aeci.contest.moderation.action` | count | `apps/api/src/routes/admin-contests.ts` (`emitModeration`, AECI-1008) | `action` (`accept` / `decline`), `outcome` (`ok` / `not_open` / `routed_to_owner`) — one count per `PATCH /api/admin/contests/:id` attempt. `not_open` includes the loser of a two-admin race. An `accept` + `ok` is followed by one `aeci.linear.issue{kind:contest}`; a gap between the two is a stuck `REVIEW - ` issue, which the 15-minute sweep retries. No dashboard or alert; read it beside `aeci.linear.issue` |
| `aeci.entitlement.expiry_due` | gauge | `apps/api/src/lib/entitlement-expiry-metrics.ts` (`emitExpiryDueMetric`, from the daily 11:00 UTC §7 sweep in `apps/api/src/scheduled.ts` `runEntitlementExpiryJob`, AECI-613) | — (no tags) — terms inside the warning horizon this run, **before** the `expiry_notice_sent_at` fence. Since AECI-1356 a term is one billing account's live subscriptions on one `ends_at`, so the gauge counts terms, not subscriptions. A gauge, not a count, because it is a stock rather than a flow: it answers "how much is due" and stays flat while nobody renews. **Emitted on every run including zero**, which is what makes it a liveness signal — every monthly subscription and every open-ended complimentary subscription (`ends_at IS NULL`) is structurally invisible to this job, so **0 is the healthy steady state for a long time** and no-data is the failure |
| `aeci.entitlement.expiry_notice` | count | `apps/api/src/lib/entitlement-expiry-metrics.ts` (`emitExpiryNoticeMetrics`, same sweep) | `channel` (`vendor` / `admin`), `outcome` (the `EmailOutcome` verbatim: `sent` / `failed` / `skipped` / `suppressed`, the last only on non-production tiers when every seat address is outside the internal allowlist, AECI-1198) — aggregated to one point per (channel, outcome) per run, not one per email, so a vendor with four seats is not four identical counts. **`channel:vendor,outcome:skipped` on a deployed tier is a real finding** (a missing `SUPABASE_SERVICE_ROLE_KEY`, or a vendor with no unbanned seat) rather than the expected state it is locally; `channel:admin` needs only `SUPPORT_EMAIL` and should always land |
| `aeci.entitlement.expiry.job` | count | `apps/api/src/scheduled.ts` (`runEntitlementExpiryJob`, daily 11:00 UTC cron, AECI-613) | `trigger` (cron), `outcome` (ok / failed) — one heartbeat per run. Unlike the attestation sweep this job **does not rethrow**: a retry would re-send every notice whose fence write is what failed, so an unexpected error is an `outcome:failed` heartbeat and a `failed` `job_runs` row and nothing more. Per-notice send failures and batch failures stay `outcome:ok` with the counts in the summary log — the sweep is fail-open and tomorrow's run picks up exactly what this one missed. Since AECI-1404 a crash of the term-end lapse scan also makes the heartbeat `outcome:failed`, after the warnings run. Since AECI-1512 so does a crash of the unassigned-subscription reminder that runs after them (`unassigned_error` in `job_runs.detail`) |
| `aeci.entitlement.expiry.job.duration_ms` | distribution | `apps/api/src/scheduled.ts` (`runEntitlementExpiryJob`, daily cron) | `trigger` (cron) |
| `aeci.license.lapse.capped` | count | `apps/api/src/lib/license-lapse.ts` (`runLicenseLapse`, the term-end pre-step of the 11:00 job, AECI-1404) | — (no tags) — emitted only when a run hits the 200-term cap (`EXPIRY_BATCH_CAP`). The value is the terms the run could see past the cap, so at least one. The rest lapse the next day. Several days in a row means a backlog worth a look. No alert. The same run's `job_runs.detail` for `entitlement-expiry` carries `lapsed_terms`, `lapsed_licenses`, `carried`, `lapse_capped`, `lapse_batch_failures` and `lapse_email` (one `managed-ended` outcome per address). A crash of the lapse scan sets `lapse_error` and makes the heartbeat `outcome:failed`, while the warnings still run |
| `aeci.waf.ratelimit.blocked` | count | `apps/api/src/lib/waf-metrics.ts` (`emitWafEventMetrics`, from the hourly WAF poll in `apps/api/src/scheduled.ts` `runWafMetricsJob`, AECI-262) | `rule` (CF rule id), `action` (block / managed_challenge / …), `host`, `source` (ratelimit / firewallcustom) — **value is the event count, so query with `sum:`** (Datadog gotcha 3; on PostHog it is an OTLP monotonic sum and the choice disappears); only mitigation actions counted |
| `aeci.api.ratelimit` | count | `apps/api/src/rate-limit-middleware.ts` (`rateLimit()`, AECI-773 / ADR 0026) | `bucket` (token / write), `outcome` (limited / unconfigured), `key_source` (user / vendor / ip / absent) — one count per event, never per request. **Nothing at all is emitted on the allow path**, which is the hot path and where one `submitCount` would be one outbound connection (AECI-666). Deliberately **no `endpoint` tag**: it would multiply the series by the guarded-route count, and the paired `console.warn` already carries path and method — the same argument that dropped the raw `status` tag in AECI-642. Ceiling 2 × 2 × 4 = 16 series against the 1,000-series guardrail. Two readings that matter: **`outcome:unconfigured` on any deployed tier means that tier lost its binding and is limiting nothing**, and it is emitted **once per isolate**, so read it as presence/absence and NEVER as a rate; a rising `key_source:absent` on `bucket:token` means `cf-connecting-ip` stopped arriving and the anonymous limiter has collapsed to a single shared counter (still a limit, a far blunter one). This is the APP-layer series — `aeci.waf.ratelimit.blocked` above is the EDGE one, and they answer different questions (`docs/waf-rate-limits.md` §6.4) |
| `aeci.waf.poll` | count | `apps/api/src/scheduled.ts` (`runWafMetricsJob`, hourly cron, AECI-262) | `trigger` (cron), `outcome` (ok / failed / skipped_no_creds) — one heartbeat per run; the always-emitted `outcome:ok` series is the cron-liveness signal |
| `aeci.cron.no_handler` | count | `apps/api/src/scheduled.ts` (the `scheduled()` dispatch `default:` branch, AECI-661) | `cron` (the unmatched expression). **Any non-zero value is a defect.** `controller.cron` is matched by exact string, so a deployed `triggers.crons` entry that drifts from `lib/cron-schedules.ts` silently does nothing. This used to be a bare `console.warn`, which made a mis-scheduled job indistinguishable from a quiet week — `asn_registry` sat in exactly that state, and the only evidence was an absent `job_runs` row |
| `aeci.analytics_digest.email` | count | `apps/api/src/scheduled.ts` (`runAnalyticsDigestJob` → `lib/email.ts` `sendEmail`, AECI-526, daily 05:00 UTC = noon Jakarta cron) | `outcome` (sent / failed / unknown / skipped / suppressed; `suppressed` records as a `skipped` job run, AECI-1198, and is every non-production tier since AECI-1220 made the digest production-only; `unknown`, a thrown send, records as a `failed` job run) — the daily operator digest. Since AECI-2364 it is a short summary: an eight-row table (new products, listing requests, likely people, unclear visitors, Google crawls, new sign-ups, mailing list sign-ups, vendors that edited), figures only with no arrows since 2026-12-04, over 24h, 7d and 30d windows, then a "Needs you" list of the telemetry outage and the open queues. The Unresolved-client alert left the email in AECI-2390; the PostHog alert `unresolved-client-share` carries it. The class breakdown, the Unresolved lists, the top products and sources tables and the crawler table are no longer emailed (`docs/email.md`). This metric carries only the send outcome — the figures themselves land in `job_runs.detail` (`AnalyticsDigestSummary`, with `summary24h` added by AECI-2364), which is where to look when a number moves and you want the history rather than one morning's email. **`skipped`** when `RESEND_API_KEY` / `EMAIL_FROM` / `SUPPORT_EMAIL` are unset (fail-open); one count per run, so the always-emitted series doubles as the cron-liveness signal (`outcome:failed` also covers a pre-send crash) |
| `aeci.vendor_seat.provision` | count | `apps/api/src/routes/admin-vendors.ts` (`emitSeatProvision`, **AECI-740** — `POST /api/admin/vendors/:id/seats`, the connector-vendor catalogue-maintenance seat) | `outcome` (`ok` / `noop` / `conflict` / `unavailable` / `not_found` / `login_unverified`) — one count per attempt, including the refusals. `login_unverified` (AECI-2405) is the 403 `ACCOUNT_LOGIN_UNVERIFIED`; a failed sign-in read counts as `unavailable`, alongside the `vendor_seat.provisioned` `audit_log` row written in the same `db.batch`. This is the only route that writes `profiles.role = 'vendor_admin'` **on its own** — the claim grant and the invite redeem write it too — so `outcome:ok` is the complete record of a seat handed out with no claim and no invite behind it; it grants no subscription, so a vendor seated this way is deliberately invisible to `license_mirror_drift` (`aeci.entitlement.action` is retired, see its row above) (`STAGE_2_SPEC.md` §8.9(2)/(4)). **`outcome:unavailable` is the one to watch**: it means `SUPABASE_SERVICE_ROLE_KEY` is absent or GoTrue errored, which is EXPECTED on local dev and is an incident anywhere else — nothing was written either way. `outcome:conflict` is the 409 exclusivity refusal (the account is a site admin, or already belongs to a different vendor) and is worth a look on its own: it usually means the operator has the wrong address, not that the rule is wrong |
| `aeci.seat.login_check` | count | `apps/api/src/lib/authz.ts` (`assertGrantableAccount`, AECI-2405) | `path` (`invite_accept` / `claim_grant` / `claim_offer` / `admin_provision` / `seat_unban`), `outcome` (`clean` / `unproven` / `unavailable`). One count per seat-grant sign-in check (`AUTH_AND_RLS.md` §3.2). `unproven` refused the seat and wrote one `vendor_seat.grant_refused` audit row. `unavailable` means the Supabase read failed, so the route answered 503 and wrote nothing. A run of `unavailable` means seat grants are blocked. Runbook: `docs/runbooks/account-requests.md` "A seat was refused for a sign-in we could not confirm" |
| `aeci.connector_catalog.management` | count | `apps/api/src/routes/admin-connector-catalogs.ts` (`emitManagementAction`, **AECI-720** — the `PATCH /api/admin/connector-catalogs/:id` per-iPaaS management cutoff) | `to` (`vendor` / `review` — the state flipped TO), `outcome` (`ok` / `invalid_state` / `not_found`) — one count per attempt, alongside the `connector_catalog.managed_by_vendor` / `.managed_by_review` `audit_log` row written in the same `db.batch`. `to:vendor` + `outcome:ok` is the moment a review lane FREEZES: from then on the connector-catalogue sync refuses that catalogue's pages with `CATALOG_VENDOR_MANAGED`, so a spike in errored connector promote jobs right after one of these is expected, not an incident. `outcome:invalid_state` is the 422 gate (the catalogue is already in the requested state) and is worth watching on its own — it means an operator's model of who controls a lane disagrees with the database |
| `aeci.moderation.ban` | count | `apps/api/src/routes/admin-reviewers.ts` (`emitBanAction`, **AECI-218 / Phase 6.11**; `role` tag added **AECI-524** — the `PATCH /api/admin/reviewers/:id` ban/unban write-path) | `action` (`ban` / `unban`), `role` (`reviewer` / `vendor_admin` — the moderated seat's role), `outcome` (`ok` / `invalid_state` / `forbidden` / `unavailable`) — one count per ban/unban attempt. Since AECI-2405 a vendor-seat unban refused by the sign-in check counts as `forbidden`, and one whose sign-in read failed counts as `unavailable`, alongside the §9 `auditInsert()` + `reviewer_ban` `workflowTransitionInsert()` batch rows |
| `aeci.admin.account_erasure` | count | `apps/api/src/routes/admin-user-erasure.ts` (`emitErase`, **AECI-2356**: `POST /api/admin/users/:id/erase`) | `outcome` (`ok` / `not_found` / `forbidden` / `invalid_state` / `auth_unavailable`). One count per operator erasure attempt. A refusal after a lost race counts its refusal too. No alert. The auth-user half reports on `aeci.account.erasure.auth_delete` |
| `aeci.moderation.ban_rejected` | count | `apps/api/src/routes/admin-reviewers.ts` (`emitBanRejected`, **AECI-1949**: a ban with `reject_pending: true` on `PATCH /api/admin/reviewers/:id`) | `kind` (`review` / `review_update` / `review_response`), `role` (`reviewer` / `vendor_admin`). The value is the number of items of that kind the ban rejected. Emitted after commit, once per kind with at least one item, so a ban that rejects nothing emits none. A sibling of `aeci.moderation.ban`, so that metric's tags stay bounded |
| `aeci.job_runs.write` | count | `apps/api/src/scheduled.ts` (`jobRunSink` → `lib/job-runs.ts`, **AECI-583 / Phase 8.3 P3.1**) | `phase` (start / finish), `job` (the `AdminCronJob` id), `outcome` (ok / failed) — this measures the **recorder, not the job**: a `failed` here means the admin panel's cron liveness under-reports while the job itself completed normally. Emitted on success too, so a silently-broken writer is distinguishable from "no crons ran". 36 series, ~245 points/day. Companion error log: `aeci.job_runs.write_failed`, `source:job-runs`. **Since AECI-1476 also** `apps/api/src/routes/internal-indexnow.ts` (`jobRunSink`) for the one non-cron value, `job:indexnow-send`, `phase:finish` only, once per recorded IndexNow send. Two more series. Its error log carries `source:indexnow-runner` |
| `aeci.asn_registry.refresh` | count | `apps/api/src/scheduled.ts` (`runAsnRegistryJob`, from the WEEKLY Monday 02:00 UTC refresh cron — **AECI-624 / §7.6**) | `trigger` (cron), `outcome` (ok / partial / failed / skipped) — always emitted, so this doubles as the cron-liveness heartbeat. **This is a weekly series**: a no-data monitor on it must use a window of at least two weeks or it will alert every Tuesday. `failed` means the panel is annotating from a stale registry (it never deletes), NOT that annotations disappeared; `skipped` means there were no `page_views` ASNs to classify, which is only ever the expected state on a fresh environment |
| `aeci.asn_registry.coverage` | gauge | `apps/api/src/scheduled.ts` (`runAsnRegistryJob`) | none — a single 0–1 fraction: the share of distinct `page_views.cf_asn` values the registry has a record for. **The number worth watching, and the one nothing else surfaces**: it decays silently between runs as new networks arrive, and freshness cannot detect that — a registry refreshed this morning can still annotate almost nothing. Baseline ≈0.75 in production; §7.6 documents why the tail is poor (PeeringDB has no record, or a blank `info_type`, for ~25% of our traffic) |
| `aeci.retention.prune` | count | `apps/api/src/lib/retention-prune.ts` (`emitRetentionPruneMetrics`, from the daily 03:00 UTC prune cron) + an inline crash count in `apps/api/src/scheduled.ts` (**AECI-584 / Phase 8.3 P3.2**) | `trigger` (cron), `outcome` (ok / skipped / failed), `reason` (on skips only: `metrics_daily_gap`, or since AECI-1228 `archive_gap` / `archive_mismatch`, or since AECI-1917 `concurrent_run`), `replanned:true` (on an ok run whose first plan had stale counts, AECI-1917) — always emitted, so this doubles as the cron-liveness heartbeat. **`skipped` is the one to watch**: a day inside the `page_views` cut window has no `metrics_daily` row (`metrics_daily_gap`), has no archive ledger row (`archive_gap`), or has more rows in D1 than the archive counted (`archive_mismatch`), so the prune refused to delete anything from ANY table. `concurrent_run` is the exception: planned row counts changed before both commit attempts, for example because of overlapping prunes or backdated inserts. Nothing was deleted, and the next night plans from scratch. Runbook: `docs/runbooks/alerts.md` "Retention prune skipped" |
| `aeci.pageviews.archive` | count | `apps/api/src/lib/page-views-archive.ts` (`emitArchiveMetrics`, from the 03:00 retention job before the prune, **AECI-1228 / ADR 0050**) | `trigger` (cron), `outcome`: `archived` (value = days copied and confirmed), `failed` (value = days not confirmed, or 1 for a crashed step), `nothing_due`, `skipped` (no `PAGE_VIEWS_ARCHIVE` binding off production) or `archive_unbound` (no binding in production; the prune then refuses every `page_views` day). At least one point every run. **Alert:** `pageviews-archive-failed`, fires when `failed` plus `archive_unbound` sums to more than 0 in 24 h, checked daily, production only. Runbook: `docs/runbooks/alerts.md` "page_views archive failed" |
| `aeci.retention.rows_deleted` | count | `apps/api/src/lib/retention-prune.ts` (`emitRetentionPruneMetrics`) | `trigger` (cron), `table` (page_views / job_runs / notification_sends / notification_delivery_events / user_activity_daily / ownership_sync_deliveries / page_view_classifications / page_view_product_daily) — **emitted every run for every table, zeros included**, which is what makes a threshold monitor possible. §7.4 asks for a runaway prune to be visible here *before* it is visible as missing data; a series that only appeared when something was deleted could not do that |
| `aeci.retention.prune.duration_ms` | distribution | `apps/api/src/lib/retention-prune.ts` (`emitRetentionPruneMetrics`) | `trigger` (cron) |
| `aeci.retention.prune.truncated` | count | `apps/api/src/lib/retention-prune.ts` (`emitRetentionPruneMetrics`) | `trigger` (cron), `table` — the per-table run budget (`MAX_CHUNKS_PER_TABLE × PRUNE_CHUNK_ROWS` = 10,000 rows) stopped the run short. Not a failure: the next night continues. Persisting for several days means the window is shortening faster than the prune can catch up |
| `aeci.legal_retention.prune` | count | `apps/api/src/lib/legal-retention-prune.ts` (`emitLegalRetentionPruneMetrics`, the `legal-retention-prune` job the 03:00 tick enqueues on `RECONCILE_QUEUE`) + an inline crash count in `apps/api/src/scheduled.ts` (**AECI-1638**, ADR 0058) | `trigger` (cron / manual), `outcome` (ok / skipped / failed). On `ok`, `audit` (`run` / `scoped`: an open vendor hold kept that company's audit rows while other rows remained eligible for the four-year prune; AECI-1970). On `ok`, `replanned:true` when the first plan lost a race. On `skipped`, `reason:litigation_hold` (a global hold) or `reason:concurrent_run` (the plan lost a race twice: nothing deleted, no failure email). `failed` is a crash only, and the queue retries it. Always emitted, so this doubles as the liveness heartbeat. Runbook: `docs/runbooks/alerts.md` "The legal retention prune" |
| `aeci.legal_retention.rows_deleted` | count | `apps/api/src/lib/legal-retention-prune.ts` (`emitLegalRetentionPruneMetrics`) | `trigger`, `table` (`audit_log` / `agreement_acceptances` / `license_grants` / `litigation_holds` / `terms_acceptances`, AECI-1718 / `workflow_instances` / `workflow_transitions`, AECI-1913; the transitions count includes those the instance delete cascades; `dmca_notices`, AECI-1905, counter-notices included). Emitted for every table on every run, zeros included |
| `aeci.legal_retention.prune.duration_ms` | distribution | `apps/api/src/lib/legal-retention-prune.ts` (`emitLegalRetentionPruneMetrics`) | `trigger` |
| `aeci.legal_retention.prune.truncated` | count | `apps/api/src/lib/legal-retention-prune.ts` (`emitLegalRetentionPruneMetrics`) | `trigger`, `table`. A cap stopped the run short (10,000 audit rows, 200 acceptances, 200 grants, 200 Terms acceptances, 200 workflow instances, 200 direct workflow transitions). Not a failure: the next night continues |
| `aeci.ownership_sync.enqueue` | count | `apps/api/src/lib/ownership-sync.ts` (`enqueueOwnershipSync`, **AECI-1418**, post-commit on the claim approval, the ownership-stamping seat provision, a proposal accept or decline and "Return records to AECi"; since **AECI-1413** also `dispatchMirrorSync`, post-commit on every content edit to an owned vendor's records through `afterVendorWrite`, the admin logo PATCH and an admin contest accept that writes here) | `outcome` (ok / failed / unbound), `reason` (claim_approved / seat_provisioned / proposal_accepted / proposal_declined / records_returned / backfill / vendor_edit / admin_edit). Value is the vendor count. `failed` and `unbound` also log a warning: the user's write committed but the review app was not told, and `ops:backfill-ownership-sync` re-sends it. A content edit emits nothing on a tier whose `REVIEW_APP_MIRROR_SCHEMA` is not `"2"` (staging, demo and local; production is `"2"` since AECI-1455) or that has no queue binding: it skips before its D1 read. 24 series at most |
| `aeci.legal_notice.enqueue` | count | `apps/api/src/lib/legal-notice.ts` (`fanOutLegalNotice`, **AECI-1620**, after a material publish on `/admin/legal` and on its re-send) | `outcome` (ok / failed / unbound). Value is the company count (1 for a failed audience read). `failed` and `unbound` also log an error naming the version, and the row keeps `notice_enqueued_at` NULL so the page says the send did not finish. Since AECI-1870 the day-of notice's fan-out (`fanOutFirstEffectiveNotice`, `lib/legal-first-effective-notice.ts`) counts here too, tagged `audience:first-effective`: its value is the account count, and a failure leaves `first_effective_notice_enqueued_at` NULL. 3 series per audience |
| `aeci.legal_notice.delivery` | count | `apps/api/src/lib/legal-notice.ts` (`deliverLegalNotice`, the `aeci-legal-notice-{env}` consumer, **AECI-1620**) | `outcome` (sent / too_late / partial_retry / no_recipients / invalid / unknown_version / not_material / pdf_refused / no_site_url / seats_unavailable / read_failed). One point per message attempt. `partial_retry` (a failed or skipped send), `pdf_refused`, `no_site_url`, `seats_unavailable` and `read_failed` retry and log at error level, naming the version and the company and carrying `reason_code`; each also writes the company's `legal_notice_deliveries` row, `dropped` on the last attempt, and the last attempt says the message is dropped (`docs/runbooks/legal.md` "A legal change notice did not go out"). `too_late` (a message at or after the effective moment) sends nothing, acks, logs an error and clears `notice_enqueued_at`. 11 series. Since AECI-1870 the day-of notice's consumer (`deliverLegalFirstEffectiveNotice`) counts here too, tagged `audience:first-effective`, with `too_early` for a message before the moment (retried, nothing sent) in place of `too_late`, and no PDF or materiality outcome |
| `aeci.ownership_sync.delivery` | count | `apps/api/src/lib/ownership-sync.ts` (`deliverOwnershipSync`, the `aeci-ownership-sync-{env}` queue consumer, **AECI-1418**) | `outcome` (delivered / stale / retry / exhausted / permanent / unconfigured / vendor_missing / read_failed / invalid), `reason` (as above; absent on `invalid`). One point per delivery attempt, each also an `ownership_sync_deliveries` row except `read_failed` and `invalid`. `unconfigured` means the tier has no `REVIEW_APP_OWNERSHIP_URL`/`_TOKEN`, so nothing reached the review app. It is expected on staging and demo. On production it should never appear: since AECI-1427 a promote fails without both secrets, so a production `unconfigured` means a secret was deleted out of band. `exhausted` logs at error level, `permanent` and `unconfigured` at warn. A `permanent` 404 also surfaces on the daily `aeci.data_quality.check{check:ownership_sync_unknown_vendor}` gauge. About 60 series at most |
| `aeci.user_activity.write` | count | `apps/api/src/activity-middleware.ts` (`activityMiddleware`, **AECI-1208**, the per-user daily activity log, `DATABASE_SCHEMA.md` §9.11) | `outcome` (written / failed). **Emitted only when the middleware actually writes**: a request the per-isolate throttle skips emits nothing, so the volume is about one point per signed-in user per 5 minutes per isolate, not one per request. `written` means the upsert ran, not that it inserted: a write for an erased user inserts nothing under the profile gate and still counts `written`. `failed` means the D1 write threw; the request it rode on was unaffected, because the write runs in `waitUntil`. The arrival beacon (`POST /api/activity/arrival`) writes inline and does not count here. Two series |

`aeci.ssr.render` (AECI-103) is one count per SSR render, fired on **every** branch the
Worker runs — the cacheable render (a native-cache MISS) and the non-cacheable branch, which
the `aeci.page.render.duration_ms` distribution skips. Post-WC-3 (AECI-317) edge HITs skip the
Worker under native Workers Cache, so there is **no `cache_status:hit` slice** here (HIT-rate
moves to `Cf-Cache-Status`; WC-8). It is the bounded pipe-health / render-volume signal that
replaced the per-render `ssr.render` *log* firehose. Tags are kept deliberately low-cardinality
(`cache_status` + `status_class`, no path/slug) so cost can't balloon. `cache_status:non_cacheable`
is the slice for the `**` 404 wildcard and non-GET requests.

Every metric also carries the shared vocabulary described under "The attribute
vocabulary" above — `env`, `app:aeci`, `service`, `service.name`, `worker`,
`source`, `version`, `locale` — attached by the transport as OTLP resource
attributes, **without `host`**. The tags listed in the table are the per-point
attributes the call site supplies.

## Cardinality budget (AECI-645 / POSTHOG_MIGRATION_SPEC.md §3.5)

PostHog guardrails metrics at **1,000 series per window**. Datadog had no
comparable ceiling at our volume, so the catalogue above was grown one tag at a
time without anyone doing the sum. This section is that sum, and the standing
rule that comes out of it.

> **The standing rule: no new tag without redoing this arithmetic.**
> Adding one two-valued tag to `aeci.api.query.duration_ms` costs 186 series —
> a fifth of the entire budget — because tag cost is multiplicative, not
> additive. If you add a metric or a tag dimension, update the table below in
> the same PR. A budget nobody recomputes is a budget nobody has.

### Series identity includes the resource attributes

A PostHog metric series is identified by the **whole** attribute tuple — the
per-point attributes *and* the OTLP resource attributes. That second half is
easy to forget because we never write it at the call site: the transport
(`packages/shared/src/posthog.ts`) attaches `service.name`, `env`, `app`,
`service`, `worker`, `version` and `locale` to every point automatically.

Within one project most of those are ×1 (`app` is always `aeci`, `locale` is
always `en-US`, and a given metric is emitted by exactly one `service`). Two
are not:

- **`version` (= `COMMIT_SHA`) is ×2 for the length of a deploy overlap.** Two
  Worker versions are live at once, so every series in the catalogue
  temporarily doubles. It collapses back on its own, but it means the budget
  must be sized against `2 × steady-state`, not steady-state.
- **`env` is ×1 in the production project and up to ×3 in the non-production
  one**, which carries local (`development`), staging and demo together (§3.6 / D4).
  The preview tier was a fourth until it was retired on 2026-10-10 (AECI-1268).
  The non-prod project is therefore the tighter constraint, not the looser one.

### The arithmetic

Per-point series counts, at steady state, for the metrics that actually cost
something. Everything not listed is single-digit; the long tail of ~50 metrics
contributes ≈490 between them.

| Metric | Arithmetic | Series |
|---|---|---|
| `aeci.api.query.duration_ms` | 62 route patterns × 3 `status_class` | **186** |
| `aeci.waf.ratelimit.blocked` | ~5 `rule` × ~3 `action` × ~3 `host` × 2 `source` | ~90 |
| `aeci.stats.compute.key` | 2 `trigger` × 12 `home.*` keys × 3 `outcome` | 72 |
| `aeci.email.send` | 27 `template` ids (25 transactional, 2 digests; AECI-1199, minus five and plus two attestation ids in AECI-1204, minus `claim-submitted-alert-retry` in AECI-1203, plus four protest ids in AECI-1205, plus two plan inquiry ids in AECI-1279, minus those two in E8.1) × 6 `outcome` (`suppressed` since AECI-1198, non-production only; `duplicate` since AECI-1202, only for a sender that passes a dedupe key; `unknown` since the AECI-1197 review, a timeout or thrown call), plus `paused` (AECI-1224) on the 15 pausable ids only | 177 |
| `aeci.email.switches.unavailable` | 2 `layer` (AECI-1224) | 2 |
| `aeci.email.delivery` | recorded: ≤30 `template` (28 email ids including `mailing-list-welcome-operator-copy`, `supabase-sign-in`, `unknown`) × 5 `event` × 1 `tier` per project + replays of the same; drops: 5 `event` × ~7 `tier` × 3 `outcome` with `template:unknown` (AECI-1222). Worst case ≈300. Real volume is a few emails a day, so the series that actually appear in a window are far fewer: a template only makes series for the events it gets | ≤300 (worst), ~20 (expected) |
| `aeci.cache.purge` | consumer (3 × 4) + `/admin/purge` (3 × 3 × 4 `mode`) | ~48 |
| `aeci.metrics_snapshot.metric` | 29 written `metrics_daily` keys (30 in `ADMIN_SNAPSHOT_METRIC_KEYS`, less the one frozen by AECI-1460) × 2 `outcome`, plus `absent` on one key (AECI-818) | 59 |
| `aeci.job_runs.write` | 2 `phase` × 9 jobs × 2 `outcome` | 36 |
| `aeci.linear.sync` | `outcome` × `kind` × `to_status` × `reason` | ~32 |
| `aeci.stats.compute.key.duration_ms` | 2 `trigger` × 12 keys | 24 |
| `aeci.algolia.sync` | 2 `trigger` × 4 `entity` × 3 `outcome` | 24 |
| *(remaining ~50 metrics)* | mostly `outcome` × one dimension | ≈490 |
| **Steady-state total** | | **≈953** |
| **During a deploy overlap** | ×2 for `version` | **≈1,872** |

> **AECI-1060 adds the weekly link check: `aeci.link_check.run`, 1 `trigger` × 3 `outcome`, and
> `aeci.link_check.result`, 3 `outcome` × 2 `trigger`, 9 series at worst.** It also adds one job to
> `aeci.job_runs.write`, 4 more series. Production is the only tier that checks links, so the
> non-production project sees only `outcome:skipped`. The table's totals are left as AECI-645
> computed them.
>
> **AECI-2025 adds `aeci.cache.tags.truncated`: 3 `route_class` × 2 `reason`, 6 series at
> worst.** A series exists only for a page type that cut its tag list in the window. The largest
> live product had 57 partners on 2026-11-23, so the expected count is 0. The table's totals are
> left as AECI-645 computed them.
>
> **AECI-1587 adds `aeci.cron.failure_email`: 24 `job` × 6 `outcome`, 144 series at worst.** A
> series exists only for a job that failed in the window, so the expected count is single digits.
> The table's totals are left as AECI-645 computed them.
>
> **AECI-1279 adds 13 series to `aeci.email.send`: six outcomes for each of the two plan inquiry
> ids, and `paused` on the pausable receipt.** E8.1 (2026-10-19, AECI-1398) removed the two ids,
> so those 13 series are gone again and the table's row above leaves them out. The totals below
> it are left as AECI-645 computed them.
>
> **AECI-1224 adds 17 series: `outcome:paused` on the 15 pausable `aeci.email.send` ids and
> the two-valued `aeci.email.switches.unavailable`.** That takes the steady state to ≈973 and
> the overlap to ≈1,946. Real volume is lower: a `paused` series exists only for a template
> someone paused.
>
> **AECI-1222 adds `aeci.email.delivery` at ~20 expected series (row above), taking the
> steady state to ≈956 and the overlap to ≈1,912.** The table's totals are left as AECI-645
> computed them. The worst case of ≈300 is reachable only if every template bounces, delays
> and is reported as spam in one window. Drops carry `template:unknown` and a bounded `tier`
> so another tier's traffic cannot multiply the count.

**≈936 is 94% of the guardrail before any multiplier, and a deploy overlap puts
us at ~1.8× over it.** That is the finding. Two decisions follow, both taken in
AECI-645 and implemented in AECI-642.

### Decision 1 — the raw `status` tag is dropped

`aeci.api.query.duration_ms` used to carry both raw `status` and `status_class`.
Because `status` determines `status_class`, the pair costs 62 × ~15 distinct
codes ≈ **930 series from a single metric** — over the entire budget on its own,
before every other metric in the catalogue. Keeping `status_class` costs 186.

The exact status code is not lost. It lives on the error log, which is where you
were going to look anyway once a rate moved: a metric tells you *that* 5xx rose,
the log tells you *which* endpoint returned *what*.

The same defect existed on the web side — `aeci.page.render.duration_ms` carried
a raw `status_code` beside `status_class`. Dropped for the same reason.

### Decision 2 — `host` is a log attribute, not a metric attribute

This is a deliberate exception to the "one tag vocabulary on all pipes"
invariant, and it is the reason the arithmetic was worth doing.

Until 2026-10-10 (AECI-1268), the **non-production** project's preview tier deployed
**one Worker per pull request** (`aeci-web-pr-123.<subdomain>.workers.dev`). That tier
is retired. The reasoning below was written for it and still holds. If `host` were a
metrics resource attribute, every series in the catalogue would fork per hostname,
and no amount of tag discipline elsewhere would recover it. In production it is a more modest
×2 (`aecintegrations.com`, `www.` — a third, `prod.`, was retired by AECI-807) but
for no analytical gain, since `env` already identifies the tier and the apex 301s
to `www` anyway.

So `host` stays on **logs** — cheap there, high-cardinality is the norm for
logs, and "which hostname served this" is a real question when reading one.
It is **not** attached to metric points or metric resources.

Note the one place `host` legitimately remains on a metric:
`aeci.waf.ratelimit.blocked` carries it as a *per-point* attribute, because a
WAF event is intrinsically about a hostname and the set is the small, fixed list
of zone hostnames. That is bounded and deliberate.

### Value-bearing counts map to OTLP monotonic sums

Several metrics submit a **row count** as the value rather than incrementing by
one — `aeci.api.promote.skipped`, `aeci.api.promote.stale_id`,
`aeci.linear.reconcile.attempt`, `aeci.linear.reconcile.persistent_failure`,
`aeci.waf.ratelimit.blocked`. Under Datadog these were the "query with `sum:`,
not `count:`" gotchas: `count:` counted *submissions* and silently under-reported,
which is a genuinely nasty class of bug because the graph looks plausible.

**That gotcha dies with the migration.** Every one of them maps to an OTLP `sum`
with `isMonotonic: true` and DELTA temporality, so the submitted value *is* the
delta and any aggregation over the series adds up correctly. There is no
`count:`-vs-`sum:` choice left to get wrong.

Gauges (`aeci.algolia.index_drift`, `aeci.moderation.queue_depth`,
`aeci.data_quality.check`, `aeci.attestation.detector`,
`aeci.entitlement.expiry_due`, …) stay OTLP `gauge` — they report a level as of
submission, not a delta, and summing them is meaningless.

### Never a user, person, or session id on a metric

Not once, not "just for debugging". An identifier tag is cardinality equal to
the user base, so a single such tag would blow the entire budget the first day
it saw traffic — and it would do it silently, by pushing *other* metrics out of
the window rather than by failing.

Person-level correlation has a designed home: `posthogDistinctId` as a **log**
attribute on genuinely-authed requests (AECI-644 / §AW3), which is the exact
name PostHog joins on. An unhandled 500 is one click from the person via the
log. The metric stays anonymous and bounded.

## `job_runs` is a second recording surface, not a replacement (AECI-583)

Since AECI-583 every cron also writes a `job_runs` row in D1 (`DATABASE_SCHEMA.md`
§9.4, `ADMIN_PANEL_SPEC.md` §7.2), and `/admin/system` renders it. That does **not**
retire anything below. The two surfaces answer different questions, and the split
is not a matter of taste:

- **Something outside the Worker owns absence.** A job that does not run writes no
  `job_runs` row either, so its absence is invisible in D1 *by construction*. "The
  08:00 sync stopped firing" can only be answered by a checker that is not itself
  the thing that died. **That is the CI liveness sweep**
  (`scripts/ci/posthog-liveness-sweep.sh`), which took the job over from Datadog's
  `notify_no_data` monitors at AECI-651. It is emphatically **not** a PostHog alert — no PostHog tier
  has `notify_no_data`, and an alert that evaluates "count < 1" over an empty
  window returns no rows rather than a breach.
- **`job_runs` owns the record.** Outcome, duration, and a per-job payload, in
  product, no vendor login, over a 90-day window. For the data-quality job that
  payload is the whole result set, which is a thing no metric can carry.
  This independence is also what mitigates PostHog Metrics being alpha: if the
  metrics plane were wrong tomorrow, the in-product record would still be right.

**The invariant a reviewer can check: every cron emits both.** A `job_runs` row with
no matching heartbeat, or a heartbeat with no row, is a bug in the instrumentation
— not a discrepancy to reconcile by hand.

**Coverage widened in the port.** Datadog watched **six** of these crons for
absence; the CI sweep watches all **twenty-four** (`observability/posthog/project-config.json`
holds the registry, one row per cron with its own staleness allowance). **A new cron ships its
entry with an `activeFrom` (AECI-1221).** The sweep reads production, where a new cron has never
run, so its row would report MISSING from merge until the first production run. Before
`activeFrom` a missing heartbeat prints `PENDING` and does not fail the sweep. After it the row
is ordinary. Delete `activeFrom` once the cron's first production heartbeat is in. `gsc-inspect`
carries one until its first production run (AECI-1236), and so do `claim-owner-fallback` (AECI-1368), `traffic-classify` (AECI-1345), `sitemap-rebuild` (AECI-1505), `vendor-claim-nudge` (AECI-1305), `brand-asset-removal` (AECI-1618), `acceptance-evidence-removal` (AECI-1636), `plan-snapshot` (AECI-1621) and `search-ingest` (AECI-820). AECI-1232 removed it from
`protest-reply-reminder` and `vendor-snapshot` on 2026-10-05, after both heartbeats appeared in
production. AECI-1439 removed it from `request-confirmation-expiry` on 2026-10-22, after its first
production run at 2026-10-21 14:30 UTC. AECI-1680 removed it from `acceptance-chain` on
2026-11-19, after its first production export passed the verify. The rule is
`observability/posthog/README.md` §"New crons: activeFrom".
`cron-schedules.spec.ts` fails if a cron has no entry.

| Cron | `job_runs.job` | Its liveness signal |
|---|---|---|
| 00:15 metrics snapshot | `metrics-snapshot` | `aeci.metrics_snapshot.run` (`outcome:success\|partial\|failed`) |
| 00:45 traffic classification | `traffic-classify` | `aeci.traffic_classify.run` (`outcome:ok\|failed`), emitted on every run including failures. Staleness allowance 26 h. Carries an `activeFrom` until its first production heartbeat. Added by AECI-1345 |
| 01:15 Stripe reconcile | `stripe-reconcile` | `aeci.stripe.reconcile.run` (`outcome:ok\|failed\|skipped`), emitted on every run including failures. `skipped` means no `STRIPE_SECRET_KEY` and does not page. Staleness allowance 26 h. Carries an `activeFrom` until its first production heartbeat. Added by AECI-1503 |
| 00:30 vendor snapshot | `vendor-snapshot` | `aeci.vendor_snapshot.run` (`outcome:ok\|failed`), emitted on every run including failures. Staleness allowance 26 h. In the sweep as an ordinary row since AECI-1232 (2026-10-05), after its first production run. Added by AECI-1210 |
| Mondays 02:00 ASN registry (`0 2 * * 2` — CF day-of-week is 1=Sunday) | `asn-registry` | `aeci.asn_registry.refresh` (`outcome:ok\|partial\|failed\|skipped`) |
| 03:00 retention prune | `retention-prune` | `aeci.retention.prune` (`outcome:ok\|skipped\|failed`) |
| 03:00 legal retention prune (queued by the same tick, AECI-1638) | `legal-retention-prune` | `aeci.legal_retention.prune` (`outcome:ok\|skipped\|failed`) |
| 04:00 data quality | `data-quality` | `aeci.data_quality.job` (`outcome:success\|failed`) |
| 05:00 analytics digest | `analytics-digest` | `aeci.analytics_digest.email` |
| 06:00 moderation snapshot | `moderation-snapshot` | `aeci.moderation.queue_depth` (gauge; no per-run heartbeat) |
| 07:00 home stats | `home-stats` | `aeci.stats.compute` (`outcome:success\|partial\|failed`) |
| 08:00 Algolia sync | `algolia-sync` | `aeci.algolia.sync` (`trigger:cron`) |
| 09:00 index drift | `algolia-drift` | `aeci.algolia.index_drift` (gauge; no per-run heartbeat) |
| 10:00 attestation detector sweep | `attestation-notify` | `aeci.attestation.notify.job` (`outcome:success\|failed`) — plus the per-detector `aeci.attestation.detector` gauge, which is emitted for every detector on **every** run including zeros. That zero series is the real liveness signal until vendors start attesting: the detectors match nothing while every attestation in D1 is `source='aeci'`, so "0 findings" is the healthy steady state and no-data is the failure. Added by AECI-302; this row by AECI-608. **Since AECI-1536 the job first runs the private-thread 2-year retention sweep** (`STAGE_2_ATTESTATIONS_SPEC.md` §15.10, `lib/claim-thread-lifecycle.ts`). It has no cron or job key of its own. Its counts ride this job's `job_runs.detail.threadRetention` (`deleted`, `pages`, `truncated`, `raced`, `cutoff`, or `failed` with the error). It logs `aeci.thread.retention deleted=… pages=…` at `info` (`warn` when a page raced a new message), and `aeci.thread.retention.crashed` at `error`, after which the attestation sweep still runs and the row stays `ok`. A `truncated: true` run means more than 1,000 threads were due; the next day continues |
| 11:00 entitlement term expiry | `entitlement-expiry` | `aeci.entitlement.expiry.job` (`outcome:ok\|failed`) — plus the `aeci.entitlement.expiry_due` gauge, emitted every run including zero. As with the 10:00 sweep the zero series is the real liveness signal, and for a longer time: every monthly subscription (`ends_at IS NULL`) is structurally invisible to the partial `licenses_ends_idx` the sweep scans since AECI-1356, so "0 due" is healthy and no-data is the failure. Added by AECI-613. Since AECI-1404 the same run ends passed terms first, and reports them in its `job_runs` row |
| `*/15` request reconcile | `request-reconcile` | `aeci.linear.reconcile.stuck` (gauge) |
| `7-59/15` sitemap rebuild (minutes 7, 22, 37, 52) | `sitemap-rebuild` | `aeci.sitemap.rebuild.run` (`trigger:cron`, `outcome:ok\|skipped\|failed`), emitted on **every** run. Most ticks are `skipped` because nothing was dirty, so the heartbeat, not the rebuilds, is the liveness signal. Staleness allowance 90 min. Carries an `activeFrom` until its first production heartbeat. Added by AECI-1505 |
| `5 0 * * *` IndexNow drain (daily since AECI-1136; `*/20` before) | `indexnow-drain` | `aeci.indexnow.drain` (`outcome:ok\|failed\|skipped`; `refused` until AECI-1476) — emitted on **every** run. Since AECI-1476 the cron only expires stale rows and reports the gauges; the send is the runner's (next row). Staleness allowance 26 h, the daily-job house value (90 min while it ran every 20 minutes) — the margin is for the *sweep's* lateness, not the job's. Added by AECI-826 |
| `20 0 * * *` IndexNow send, **a GitHub Actions workflow, not a cron** (`indexnow-send.yml`) | `indexnow-send` (`scheduler: github-actions`) | `aeci.indexnow.batch` (`outcome:ok\|empty\|skipped`) — emitted by `POST /api/internal/indexnow/batch` on every **authenticated** call, so a stopped schedule, a missing `INDEXNOW_RUNNER_TOKEN` (401) and a dead API Worker all read as absent. Without it a stopped runner is silent: the refusal alert needs three submissions in 72 h. Staleness allowance 28 h, two more than a daily cron, for GitHub's schedule delay. Added by AECI-1476 |
| 12:00 protest reply reminder | `protest-reply-reminder` | `aeci.contest.protest_reminder.job` (`outcome:ok\|failed`), emitted on every run including the ones with no protest due, plus the `aeci.contest.protest_reminder.due` gauge. Staleness allowance 26 h. In the sweep as an ordinary row since AECI-1232 (2026-10-05), after its first production run. Added by AECI-1205 |
| 12:00 day-of legal notice | `legal-first-effective-notice` | `aeci.legal_first_effective.run` (`outcome:ok\|failed`), emitted on every run including the ones with nothing to send. Staleness allowance 26 h. Carries `activeFrom` until its first production heartbeat. Added by AECI-1870 |
| `25 */6` claim staleness | `claim-stale-check` | `aeci.linear.claim_stale.job` (`outcome:ok\|failed`) — emitted on **every** run, including the ones that find nothing and the ones where the Linear read failed. Staleness allowance 8 h (one cadence plus margin). Added by AECI-862 |
| `0 13 * * *` Google URL Inspection (AECI-1236) | `gsc-inspect` | `aeci.gsc_inspect.run` (`outcome:ok\|skipped\|quota\|failed`) — emitted on **every** chunk, including a run with no key and one that halts on Google's quota. Staleness allowance 26 h, the daily-job house value. `quota` is routine and `failed` is the fault. Added by AECI-1236 |
| `0 22 * * 1` search ingest, WEEKLY (AECI-820) | `search-ingest` | `aeci.search_ingest.run` (`engine:google` and, since AECI-821, `engine:bing`; `outcome:ok\|partial\|skipped\|failed`, plus `throttled` for Bing), emitted on **every** run for both engines, including a run with no key. Staleness allowance 20520 min (14.25 days), the `asn-registry` weekly value, and `trigger:cron`, so an operator re-run cannot stand in for a missed week. `partial` is a call failure the run survived. `failed` is the fault. Carries an `activeFrom` until its first production heartbeat. Added by AECI-820 |
| `0 15 * * *` vendor claim nudge (AECI-1305) | `vendor-claim-nudge` | `aeci.vendor_claim_nudge.job` (`trigger:cron`, `outcome:ok\|failed`), emitted on **every** run, including the many that send nothing and the `skipped` runs off production. Staleness allowance 26 h. Carries an `activeFrom` until its first production heartbeat. Added by AECI-1305 |
| `0 16 * * *` brand asset removal (AECI-1618) | `brand-asset-removal` | `aeci.brand_assets.removal.run` (`trigger:cron`, `outcome:ok\|failed`), emitted on **every** run. Staleness allowance 26 h. Carries an `activeFrom` until its first production heartbeat. Added by AECI-1618 |
| `0 17 * * *` acceptance evidence removal (AECI-1636) | `acceptance-evidence-removal` | `aeci.agreement.evidence_removal.run` (`trigger:cron`, `outcome:ok\|failed`), emitted on **every** run. Staleness allowance 26 h. Carries an `activeFrom` until its first production heartbeat. Added by AECI-1636 |
| `11-59/15` plan-change snapshot sweep (minutes 11, 26, 41, 56; AECI-1621) | `plan-snapshot` | `aeci.plan_snapshot.run` (`trigger:cron`, `outcome:ok\|skipped\|failed`), emitted on **every** run, including the many with nothing due. Staleness allowance 90 min, the 15-minute house value. Its first production heartbeat came on 2026-11-18, so it has no `activeFrom`. Added by AECI-1621 |
| `0 18 * * *` acceptance chain export (AECI-1680) | `acceptance-chain` | `aeci.acceptance_chain.run` (`trigger:cron`, `outcome:ok\|skipped\|failed`), emitted on **every** run, including a night with no changes. A failed DigiCert timestamp is a `warn` log, not a failed run. Staleness allowance 26 h. Carries an `activeFrom` until its first production heartbeat. Added by AECI-1680 |
| `0 3 * * *` legal retention prune, queued by the retention tick (AECI-1638) | `legal-retention-prune` | `aeci.legal_retention.prune` (`trigger:cron`, `outcome:ok\|skipped\|failed`), emitted on **every** run. `skipped` means a global litigation hold is open, which is expected while it lasts. Staleness allowance 26 h. Carries an `activeFrom` until its first production heartbeat. Added by AECI-1638 |
| `30 2 * * 2` D1 query-cost report, WEEKLY (AECI-2264) | `d1-insights` | `aeci.d1_insights.run` (`trigger:cron`, `outcome:ok\|failed\|skipped_no_creds`), emitted on **every** run. Staleness allowance 20520 min (14.25 days), the weekly value. Carries an `activeFrom` until its first production heartbeat. Added by AECI-2264 |
| `45 2 * * 3` outbound dead-link check, WEEKLY (AECI-1060) | `link-check` | `aeci.link_check.run` (`trigger:cron`, `outcome:ok\|skipped\|failed`), emitted on **every** run, including the `skipped` runs off production. Staleness allowance 20520 min (14.25 days), the weekly value. Carries an `activeFrom` of 2026-12-16 until its first production heartbeat. Added by AECI-1060 |
| hourly WAF poll | `waf-poll` | `aeci.waf.poll` (`outcome:ok`) |

Two vocabularies meet here on purpose: the dispatcher's internal `ScheduledJob` ids
(`sync`, `drift`, `stats`, …) never reach either surface — `ADMIN_CRON_JOB` in
`apps/api/src/lib/cron-schedules.ts` maps them onto the `AdminCronJob` ids above.

One asymmetry worth knowing: **`home-stats` and `algolia-sync` are natively
partial** (per-key and per-entity respectively), and the metric models that as
`outcome:partial`. `job_runs.outcome` has no such member, so a partial run is
recorded `failed`, derived from the *same* `jobOutcome()` the metric tag uses. The
panel therefore never claims more success than the telemetry does for the same run.

**How a cron reached its job (AECI-1423).** `enqueueOrRun` in `apps/api/src/scheduled.ts` logs
the dispatch path whenever it runs a job inline. There are three paths.

| Path | Log | Where |
|---|---|---|
| Queue-less by design (12 of the 21 jobs) | `console.info` `scheduled: "<job>" is queue-less by design, running inline` | Every tier, every tick. Workers Logs only |
| Queue-backed, binding absent, deployed tier | `aeci.scheduled.queue_binding_missing`, level `error`, source `scheduled-cron`, attribute `job` | PostHog Logs |
| Queue-backed, binding absent, local | `console.warn` `scheduled: no queue binding for "<job>", running inline (local)` | Local only |

The error means the env's `queues` block in `apps/api/wrangler.jsonc` lacks that job's producer
binding. The job still runs inline, so it still writes its `job_runs` row and heartbeat, but it
loses the queue's retries. No alert reads the error, because no general error-log alert exists.
Triage is in `docs/runbooks/alerts.md` §"Cron runs missing or stuck in flight on `/admin/system`". Before
AECI-1423 all twelve queue-less jobs warned "(local)" on every deployed tick, which would have hid
this case.

## D1 query cost (AECI-2264)

On 2026-11-27 the taxonomy counts read twelve times the catalog per request, and nothing watched query cost until D1 overloaded (AECI-2253). Two halves watch it now.

**The CI half: public read plans (built).** `apps/api/src/test/public-read-plans.spec.ts` runs in the Unit tests lane, which is a required check. It calls every hot public GET handler against the seeded database, records each statement, and plans it with `EXPLAIN QUERY PLAN`. The handlers are the products index and detail, the facets, the pair page and its alternatives, vendors, `/api/taxonomy`, and the taxonomy lists and details. A bare `SCAN` of `integrations`, `products` or `page_views` fails the spec. `SCAN … USING INDEX` passes, and so does the scan of a one-row co-routine that Drizzle's relational reads produce. Two scans are allowed by name, each with its reason, because their size is the catalog: the products index and its total, and `total_products` on `/api/taxonomy`. The third, the integrations index and its total, went when AECI-2394 retired `GET /api/integrations`. A second case drops the integrations endpoint indexes and proves the spec then fails on the pair page.

The limit to know: SQLite plans the seeded database without `ANALYZE` statistics, so it assumes large tables. Production D1 has statistics and can choose differently. The `OR` that scanned `integrations` on production planned as a `MULTI-INDEX OR` here. So this check catches a missing index or a new unindexed predicate, not every planner choice. The run-time half catches the rest.

**The run-time half: the weekly insights report (built).** The `d1-insights` cron runs Mondays at 02:30 UTC (`scheduled.ts` `runD1InsightsJob`, `lib/d1-insights.ts`). It reads the seven whole UTC days before the run from Cloudflare's `d1QueriesAdaptiveGroups` and `d1AnalyticsAdaptiveGroups`, the datasets `wrangler d1 insights` reads, for the env's own database (`D1_INSIGHTS_DATABASE_ID`). It authenticates with `CF_ANALYTICS_API_TOKEN`, which carries Account Analytics: Read as well as Zone Analytics: Read since 2026-12-04. Since AECI-2402 it rides the reconcile queue (`aeci-reconcile-{env}`), the `sitemap_rebuild` precedent, so an operator can run it by hand: push `{"job":"d1_insights"}` onto that queue. A manual run takes the same code path and tags its heartbeat `trigger:manual`. Steps are in `docs/runbooks/alerts.md` "D1 query cost over budget".

| Signal | Kind | Meaning |
|---|---|---|
| `aeci.d1_insights.run` | count, `outcome:ok\|failed\|skipped_no_creds`, `trigger:cron\|manual` | The heartbeat. On the liveness sweep at 14.25 days. |
| `aeci.d1_insights.over_budget` | gauge | Read queries over budget this week. 0 on a clean week. |
| `aeci.d1_insights.rows_read` | gauge, `week:current\|previous` | Total rows read on the env's database. |
| `aeci.d1_insights.rows_read_growth` | gauge | This week's rows read over last week's. Not sent when last week read nothing. |
| `aeci.d1_insights.over_budget`, `.top_query`, `.week` | PostHog Logs, source `d1-insights-cron` | One line per over-budget query, one per top-15 query by rows read, and the week's summary. One batched request. |

A query is over budget when it is a read (`SELECT` or `WITH`), averages more than 5,000 rows per run, runs at least 5 times in the week, and is not on `D1_BUDGET_ALLOWLIST`. The stats carry SQL text only, never the request that ran it, so "public read" cannot be read off a query. The budget therefore holds every read and names its exceptions, each with its reason (Chris's ruling on AECI-2264, 2026-12-04). The exceptions are the operator and analytics tables (`page_views`, `page_view_classifications`, `audit_log`, `job_runs`), the sitemap build, the daily count reconciler, the admin catalog overview, the home-stats most-active-category read and the Algolia vendor sync (AECI-2393). The 5-run floor drops one-off operator queries and migrations.

The live integration count is not an exception. Home-stats and the admin totals count live rows through `countLiveIntegrations` and `countLiveEvidencedPairs` (`lib/live-integration.ts`, AECI-2393). They read about one row per edge, where `count(*)` under the live predicate read six. The public `GET /api/integrations` also sent the old text until AECI-2394 retired it (2026-12-07). If the old text shows up in the report again, it is a new caller: find it and move it to the cheap counts.

Since AECI-2395 (2026-12-07) every live read is cheaper. The predicate's hidden-endpoint probe reads the partial `products_hidden_idx` by name, not the `products` primary key. `count(*)` under the live predicate now reads about four rows per edge, not six. The allowlist does not change. The two background reads still read the catalog by definition, only less of it. Measured locally on a production-sized catalog (527 products, 2,233 integrations, 1,560 evidenced pairs, 6 hidden):

| Read | Rows read before | After |
|---|---|---|
| `count(*)` under `liveIntegrationWhere` | 13,670 | 8,933 |
| `count(*)` under `liveEvidencedPairWhere` | 10,700 | 6,194 |
| `GET /api/vendors?per_page=30` (vendor reach) | 2,573 | 2,118 |
| `computeMostActiveCategory` (allowlisted) | 36,002 | 26,759 |
| Algolia vendor read, full window (allowlisted) | 49,920 | 34,061 |

Two alerts, each on its own insight (`alert-d1-read-over-budget`, `alert-d1-rows-read-growth`), evaluate daily over a 1-day window, so a bad week sends one email: a read over budget (`over_budget_queries > 0`), and rows read up more than 50% on the week (`rows_read_growth > 1.5`). Triage is in `docs/runbooks/alerts.md` §"D1 query cost over budget".

To read the same figures by hand:

```bash
cd /tmp && CLOUDFLARE_ACCOUNT_ID=004dc1af737b22a8aa83b3550fa9b9d3 env -u CLOUDFLARE_API_TOKEN npx wrangler d1 insights aeci-app-production-us --timePeriod 7d --sort-by reads --sort-direction DESC --limit 30 --json
```

Name the database `aeci-app-production-us`, the one `wrangler.jsonc` binds by id. The retired copy named `aeci-app-production` was deleted on 2026-12-04.

## Measuring the D1 read-replication latency win (AECI-250)

The edge-read-latency thesis (ADR 0016) is realized by the D1 Sessions API:
reads default to the `'first-unconstrained'` session anchor and are served by the
nearest replica. **The signal is the existing `aeci.api.query.duration_ms`
distribution** (no new metric) — split by `endpoint`, it already isolates the
representative reads (`/api/products`, `/api/products/:slug`, `/api/vendors/:slug`,
`/api/integrations/:id`).

To quantify the delta: capture a baseline p50/p95 on those `endpoint` slices, then
enable read replication on the database (Cloudflare dashboard → D1 → *db* →
Settings → Enable Read Replication, or REST `read_replication:{"mode":"auto"}`)
and compare. The win is **prod-only** (local runs a single un-replicated
SQLite; `getDb` falls back to the plain binding there) and only appears **after**
the per-database flip — the code ships inert-safe before it. Replica reads also
surface in the D1 binding's own analytics (`served_by_region` / `served_by_colo`
on query results) for a region-routing sanity check.

`aeci.api.data_gap` (AECI-115) surfaces curated-data gaps that used to be hidden by
silent fabrication. A product with no `ProductVendor` row now renders an empty state
instead of a fake `/vendors/unknown` link; the metric (plus a paired `warn` log naming
the product slug, `data_gap:missing_vendor`) makes the gap visible to operators. A
gap-free DB emits nothing.

`aeci.algolia.sync` (AECI-139) is one count per entity per run of the Algolia index
sync — the daily cron (`trigger:cron`), the post-promote hook (`trigger:promote`) and the by-id sync after an owner or admin write (`trigger:vendor`).
`outcome:failed` means a batch push to Algolia failed (the watermark for that entity is
held for the next cron to retry; a failure is also logged — `aeci.algolia.sync.*` /
`aeci.api.promote.algolia_sync_failed`). `outcome:skipped_no_creds` is the graceful
no-op when the Worker has no Algolia credentials (local). The dashboard widget +
the `outcome:failed` monitor (a daily cron that silently fails leaves a stale index with
no page-level symptom) are owned by AECI-141 (search observability); this issue only
emits the signal.

`aeci.algolia.index_drift` (AECI-140) is the §23.1 daily data-quality check: the signed
difference (`supabase − algolia`) between the promoted-row count per entity in Supabase
and the object count of the matching Algolia index. It is **emitted every run, including
when clean (value 0)** — one gauge point per `entity`/`index` — so the monitor below can
tell "ran clean" from "didn't run". Positive = the index is missing rows; negative =
orphans. Report-only: repair a positive drift with a full rebuild via the datatool's
`POST /api/reindex` (the AECI-138 bulk sync this line named never landed). Emitted as a **gauge** (a
level, not a delta) via the shared transport's `submitGauge` (AECI-140 added it alongside
`submitCount`); the daily 09:00 UTC (= 04:00 EST) run is the API Worker cron (`apps/api/src/scheduled.ts`),
and the deploy-staging hook + manual triage reuse the same comparison via
`apps/api/scripts/reconcile-algolia-drift.ts`.

`aeci.algolia.orphans_removed` / `aeci.algolia.orphans_skipped_cap` (AECI-266) promote the
drift check from report-only to **self-healing** for the negative-drift case. Right after the
`index_drift` report, the same 09:00 cron sweeps each index (`apps/api/src/lib/algolia-orphans.ts`):
browse every objectID, diff against the authoritative promoted-id set from D1, and
`deleteObject` the orphans (objects with no promoted D1 row — what the incremental sync
can't see to delete). `orphans_removed` is a per-`entity`/`index` gauge (0 on a clean run);
`orphans_skipped_cap` is emitted **only** when the safety cap (≤50 objects and ≤20% of an
index per pass) refuses an unexpectedly large purge — the `AECi — Algolia orphan sweep capped`
alert (PostHog — "Algolia orphan sweep capped") pages on a non-zero
value, and the operator runs `db:reconcile-algolia-drift --apply --force` after confirming it's
intended. The sweep is delete-only; **positive** drift (records missing from the index) is not
repaired here. The 08:00 incremental sync fixes it only for rows whose own `updated_at` is still
inside that run's watermark window — anything older needs a full rebuild (AECI-789; see
`docs/runbooks/alerts.md` "Algolia index drift"). The next day's `index_drift` reads 0 once the orphans are
gone.

**The sweep's authoritative promoted-id set spans both delivered-tier tables** — `integrations`
and `connector_evidenced_pairs` — since AECI-789 (`STAGE_1_5_SPEC.md` §13.5 sites 15 and 16). It
was single-table for the window between AECI-721 and that fix, which would have deleted every
connector-evidenced pair from any `<env>_integrations` index that held them.

`aeci.algolia.sync.records` and `aeci.algolia.sync.duration_ms` (AECI-141) round out the
sync-health picture the `aeci.algolia.sync` outcome count only hinted at. Both are emitted for
a **completed** run by the shared `emitAlgoliaSyncMetrics` (`apps/api/src/lib/algolia-sync-metrics.ts`),
called by both writers of the index — the daily cron and the post-promote hook — so the two
can't drift. `…records` is the count of objects pushed, split `op:saved` (upserts) / `op:deleted`
(removals), per `entity`; **its value is the record count, not 1, so query it with `sum:`, not
`count:`** (see Datadog gotcha 3). `…duration_ms` is one distribution point per run (wall-clock of the push
work), tagged only by `trigger`. The cron's pre-push early-returns (`outcome:skipped_no_creds`,
and the `outcome:failed` when the watermark read/write throws) stay as inline single counts — they
are not completed-run signals and don't flow through the helper.

`aeci.stats.compute*` (AECI-180, the 4.5 analogue) is the home-stats compute health picture for the
daily cron (AECI-178, 07:00 UTC = 02:00 EST). A **completed** run flows through the shared
`emitHomeStatsMetrics` (`apps/api/src/lib/home-stats-metrics.ts`): one job-level `aeci.stats.compute`
count (`outcome:success` = every key written/skipped cleanly, `partial` = some wrote + some failed,
`failed` = nothing wrote and ≥1 key failed), one job-level `aeci.stats.compute.duration_ms`
distribution, plus per-key `aeci.stats.compute.key` (`outcome:written|skipped|failed`) and
`aeci.stats.compute.key.duration_ms` so a dashboard/monitor sees *which* `home.*` key failed or
slowed without reading logs. The pre-compute crash path (a DB-client-init throw before `runHomeStats`)
stays an inline single `aeci.stats.compute{outcome:failed}` count — like the Algolia crash path, it
isn't a completed run. Because every completed invocation (and the crash path) emits exactly one
job-level `aeci.stats.compute{trigger:cron}` point regardless of outcome, that series is the
**liveness heartbeat** the "not running" monitor watches via `notify_no_data` (the same
always-reports pattern as the index-drift gauge).

The same `runHomeStats` also fires after successful promotes (`trigger:promote`, AECI-305 —
so the home banner reflects a promotion within about a minute rather than lagging until the cron),
emitting the identical metric family with a `promote` trigger tag (and its own inline
pre-compute-crash count in `lib/home-stats-refresh.ts`). Since AECI-1509 it is debounced: the
promote sends a 60 s delayed `STATS_QUEUE` message and the consumer runs it once per burst, so
`trigger:promote` points now come from the consumer, not one per promote. `aeci.stats.debounce`
counts `ran` against `coalesced`; a high `coalesced` share is the saving working, not a fault.
Since AECI-2379 a `trigger:promote` run reads no `page_views`: the two view-ranked keys re-hydrate
the ranking the cron stored, so their per-key duration on that trigger is a catalog read, not the
30-day ranking. The ranking's own cost shows on `trigger:cron` only, and since AECI-2262 it reads closed days from the `page_view_product_daily` rollup and only about one day of raw `page_views`. The "not running" liveness monitor keys on `{trigger:cron}` only — promote runs are
event-driven and mustn't feed a fixed-cadence heartbeat — but the "compute failed" monitor is
trigger-agnostic, so a failed *promote* refresh alerts the same as a failed cron run (a genuine
"home stats didn't refresh" signal). A failed promote refresh also self-heals at the next daily cron.

`aeci.metrics_snapshot.*` (AECI-581 / `ADMIN_PANEL_SPEC.md` §7.1) is the same shape one layer over:
the daily 00:15 UTC cron that captures the prior **complete** UTC day into `metrics_daily`, the admin
panel's long memory. A completed run emits one job-level `aeci.metrics_snapshot.run` count
(`outcome:ok` = no metric failed, `partial` = some wrote + some failed, `failed` =
nothing wrote), one `aeci.metrics_snapshot.run.duration_ms` distribution, and a per-metric
`aeci.metrics_snapshot.metric{outcome:written|absent|failed}` so a dashboard sees *which* key failed without
reading logs. The pre-compute crash path (a DB-client-init throw before `runMetricsSnapshot`) stays an
inline single `aeci.metrics_snapshot.run{outcome:failed}` count, exactly as `aeci.stats.compute` does.

**Since AECI-827 the same cron emits a SECOND family, `aeci.metrics_snapshot.recheck.*`** (ADR 0027).
The 00:15 job now runs a correction-only pass after the capture, re-checking the trailing ~33 days
because `NOT_INTERNAL`'s operator retro-join makes a stored day a function of rows that arrive later.
Read the two families separately and do not sum them: the primary family answers *did we capture
yesterday*, the re-check family answers *is the last month still converging*. Three readings matter.
`recheck.run{outcome:ok}` with zero `recheck.correction` counts is the healthy steady state.
`recheck.run{outcome:skipped}` is the guard refusing to rewrite a permanent record — the named repair
is `ops:backfill-metrics-daily`, dry-run first — and `recheck.refused` says which guard fired. A
`recheck` **failure** collapses the job's `job_runs.outcome` to `failed` in step with §7.2; a refusal
does not.

Two things make this worth a monitor rather than just a dashboard. The cron is **queue-less**, so a
failed invocation is not retried — and unlike the other read-only crons, a missed run leaves a
permanent hole: the *stock* metrics (catalog totals, queue depths, subscriber counts) cannot be
reconstructed after the fact (§4), so a day not captured is a day lost. Recovery for the flow metrics
is `pnpm --filter @aeci/api ops:backfill-metrics-daily`, which is the same idempotent
`(day, metric)` upsert. **This cron has never had a dedicated Datadog monitor** — a known gap
(`PHASE_8_COMPLETION.md` §F5), and the worst one to have on a queue-less job whose missed *stock*
metrics are unrecoverable. AECI-583's `job_runs` row plus the always-emitted
`aeci.metrics_snapshot.run{trigger:cron}` series are the only signals today. **The PostHog port
closes it from both sides without anyone filing an issue:** `metrics-snapshot` is one of the six
previously-unwatched crons picked up by the combined cron-failure alert (now the `cron-job-failed-alert` email, AECI-1587), and one of the crons in
the CI liveness sweep's registry (26 h window). The sweep is **already running**, so its red is
worth reading even during the dual-run.

**`aeci.pageviews.queue` (AECI-2260)** counts what the page-view queue did with a message that did not settle at once. Tags are `outcome` (`retried` / `dead_letter` / `send_failed`) and `kind` (`view` / `turnstile_verdict` / `browser_evidence`). `retried` is a batch that failed and will run again, usually a D1 overload. It is not a lost row: a retried row that later saves counts once, as `aeci.pageviews.write{outcome:ok}`. `dead_letter` is the attempt after the 20th retry. It also counts `aeci.pageviews.write{outcome:failed}` and writes a `failed` raw envelope, and the message is kept on `aeci-page-view-ingest-dlq-{env}` for a replay. A replay that saves the view counts it again, as `ok`, with a second envelope. So a replayed view counts twice in this metric, once failed and once ok, and the raw store holds both envelopes for it. `send_failed` is a send the queue refused; that view was written inline instead. Cardinality: 3 × 3 = 9 series at most.

`aeci.pageviews.write` (AECI-180) is the write-health signal for the `POST /api/page-views` insert
(AECI-177): one count per attempted insert, `outcome:ok` after a successful `page_views` write and
`outcome:failed` in the swallow-and-log catch. The bot-score sampled-out early return emits nothing
— it's an intentional skip, not a write, and must not pollute the error-rate denominator. The
endpoint already returned 204, so a failing insert is user-invisible; this metric makes the
regression visible as an error **rate** *before* it silently zeroes `home.trending_products` and
`home.popular_products` at the next daily compute. AECI-743 added a third outcome, `deduped`, for a view refused by the
one-document-one-row guard (`dedupe_key`, `API_CONTRACTS.md` §6.9). It is counted rather than
dropped silently for the reason this whole issue exists: an unobserved miscount is
indistinguishable from an ingest outage, and the original double-fire survived undetected into the
digest's most trusted figure. **Keep it out of the error-rate denominator's numerator** — a
`deduped` is a correct refusal, not a failure. If it ever climbs to a large share of total writes,
that is a signal about the traffic (a prerendering client, a retry loop), not about ingest health.
Its writer-side counterpart is `aeci.pageviews.speculative`, emitted by the SSR Worker when it
declines to count a prefetch/prerender; a sudden rise there is worth reading alongside the digest,
since those loads used to be counted as arrivals. Note it is monitored on error-rate **only**, never liveness/no-data: page_views
is traffic-driven, so zero writes (no visitors) is normal at pre-launch and a no-data alert would
fire constantly — unlike the fixed-cadence stats cron.

`aeci.auth.signin` / `aeci.review.submit` / `aeci.moderation.action` / `aeci.toxicity.api*` /
`aeci.moderation.queue_*` (AECI-206, the Phase 5.15 auth + reviews analogue) cover the four new
write surfaces:

- **`aeci.auth.signin`** is emitted from the **SSR Worker** (`apps/web`, `service:aeci-web` — the only
  Phase 5 metric not on `aeci-api`) at `/auth/callback`, one count per sign-in *completion*,
  `method` (`google`/`magic_link`/`unknown`) × `outcome` (`success`/`failed`, with a failure `reason`
  reusing the user-facing error codes). **"Attempts" = the sum over `outcome`** (success + failed); the
  failure **rate** is the "auth error-rate spike" monitor. The `method` tag is plumbed as a `method`
  query param on the callback URL by the browser auth service (`app/auth/auth.service.ts`). Browser-side
  **initiation** attempts — the magic-link *send* and the OAuth *redirect-out* — happen direct
  browser→Supabase with no Worker hop, so they're a **deferred RUM** signal, not a Worker metric (the
  same deferral as the AECI-141 browser search-query metric → AECI-174). A user who requests a link but
  never returns to the callback therefore isn't counted; the server-observable signal is the completion.
- **`aeci.review.submit`** is one count per `POST /api/reviews` outcome (`ok` after the insert,
  `duplicate` for either dedup path — the app pre-check and the unique-index race — and
  `product_not_found`). `outcome:ok` is the AC's "review submit count". 5xx failures are already covered
  by `aeci.api.query.duration_ms{status_class:5xx}`.
- **`aeci.moderation.action`** is one count per `PATCH /api/admin/reviews/:id` attempt, `action`
  (`approve`/`reject`/`remove`, the last since AECI-1643) × `outcome` (`ok` on a committed transition,
  `invalid_state` at the preload guard (422) or the concurrent-race guard (409
  `REVIEW_ALREADY_MODERATED` since AECI-1203)).
- **`aeci.toxicity.api`** + **`aeci.toxicity.api.duration_ms`** are the toxicity-scoring health
  pair (`lib/toxicity.ts`, Claude Haiku, called once per review submit). Scoring is **fail-open** — an
  outage (or no key) stores `toxicity_score = null` and the review still enters the queue — so the count
  is an *outage/triage-loss* signal, never user-facing. The **absent-key** path is a silent no-op that emits
  **nothing** (an intentional skip, like Algolia's `skipped_no_creds`), so it can't pollute the
  error-rate denominator. `…duration_ms` is the latency distribution (enable percentile aggregations).
- **`aeci.moderation.queue_depth`** + **`aeci.moderation.queue_oldest_age_hours`** are **gauges** from
  the daily moderation cron (`scheduled.ts`, 06:00 UTC = 01:00 EST; `lib/moderation-metrics.ts`). The
  queue's standing state has no request to ride on — if nobody moderates, no action fires — so the cron
  snapshots `count(pending)` + the oldest pending review's age (0 when empty). Both report on **every**
  run, so the always-emitted point doubles as the cron-liveness heartbeat (the same always-reports
  pattern as the index-drift gauge). Runs **inline** (no ADR-0013 queue): a two-read gauge needs no retry.

`aeci.linear.issue` / `aeci.linear.issue.duration_ms` (AECI-211, Phase 6.4) are the first of the
Phase 6 request→Linear pipeline metrics. One count per request→Linear `ctx.waitUntil` attempt:
`outcome:ok` on a created+linked issue, `outcome:skipped_exists` when the request is already linked
(idempotent re-fire), `outcome:failed` (with a `reason` tag) when Linear or the link-back write fails —
the row then sits `open`/`linear_issue_id=null` for the §6.7 reconciliation sweep. The absent-key path
(no `LINEAR_API_KEY`, the expected non-prod state) emits **nothing**, mirroring `aeci.toxicity.api`,
so it never pollutes the error-rate denominator.

> **That silence has a cost, and AECI-854 bought it back on a different channel.** Because the
> absent-key path emits no metric, PostHog cannot distinguish "no key" from "no traffic" — which is
> how production ran two months with no `LINEAR_API_KEY` and no signal anywhere (AECI-851). The
> metric stays silent on purpose, but `createLinearIssueForRequest` now **returns**
> `{ status:'failed', reason:'no_api_key' }`, and the §6.7 sweep puts that reason in its operator
> email and in the `persistent_failure` log's `reasons` array. That log is `error`, except on a
> non-production tier with no key, where every row is stuck by design and it is `info`. So the cause is queryable in
> Logs even though it is absent from Metrics. Do not "fix" the gap by emitting a metric here.

`aeci.linear.reconcile.*` (AECI-214, Phase 6.7) are the §6.7 reconciliation-sweep metrics — the
every-15-min backstop that retries those stuck rows. `aeci.linear.reconcile.stuck` is the **backlog
gauge** (count of `open`/unlinked `vendor_requests` past the stuck threshold; 0 on a clean run, so a
no-data monitor distinguishes "ran clean" from "didn't run"). `aeci.linear.reconcile.attempt`
(`outcome:cleared|still_failing`) and `aeci.linear.reconcile.persistent_failure` (still failing past
the persistent threshold) ride the same `source:reconcile` logs; the persistent-failure count + its
`level:error` log are **the alert signal** — the PostHog alert "Linear reconciliation: persistent stuck requests"
today, and `AECi — Linear reconcile: persistent stuck request` in
`observability/posthog/alerts.json` after the cutover (it stays a **separate** alert on merit:
the sweep is healthy, a user-visible vendor request is not).
`aeci.linear.reconcile.email` tracks the admin-alert seam (Resend transport, AECI-240; `outcome:sent|failed|skipped|suppressed`,
`skipped` when the key/recipient are absent). The full Phase-6 **dashboard** + the pipeline-failure / HMAC / sweep-liveness monitors
land in **6.12** (AECI-219, below); AECI-214 shipped only the single stuck-row (persistent-failure)
monitor the §6.2 backstop required.

`aeci.email.send` (AECI-240, Phase 7.5) is the Resend transactional-email transport health metric —
one count per send attempt from `lib/email.ts`, `outcome` (`sent`/`failed`/`unknown`/`skipped`/`suppressed`/`duplicate`/`paused`) × `template`. `paused` (AECI-1224) is an operator's sending switch, not a failure. The
`template` vocabulary is the email entries of the notification registry
(`apps/api/src/lib/notifications/registry.ts`, AECI-1199), and it has grown with every epic that
added a send; the catalog row above carries the current list, and `docs/NOTIFICATIONS.md` (generated from the registry, AECI-1200) is the prose mirror.
Like toxicity scoring, every send is **fail-open and fire-and-forget** (dispatched via `ctx.waitUntil`,
never blocks the triggering action), so the count is an *outage/triage-loss* signal, never user-facing.
`skipped` is the absent-config no-op (no `RESEND_API_KEY` / `EMAIL_FROM`, or an unresolved recipient — the
expected local state), so it doesn't pollute the `failed` error-rate denominator. `suppressed`
(AECI-1198) is the tier delivery policy refusing an outside recipient on demo or local, or a
tier-limited entry on any non-production tier. Staging redirects every recipient to the support inbox
instead, so a staging send counts `sent` (2026-10-09, `docs/email.md` §Tier delivery policy). It is
also kept out of the `failed` denominator, and it should never appear in the production project.
`duplicate` (AECI-1202) is the send ledger refusing a send whose dedupe key an earlier send holds
(`DATABASE_SCHEMA.md` §9.9). Nothing went to Resend, and it stays out of the `failed` denominator
too. The per-send record, with the Resend message id, is the `notification_sends` row. The
`stuck-request-alert` template is the same send the `aeci.linear.reconcile.email` seam metric also
records, so a reconcile alert increments both (one transport-level, one seam-level). See `docs/email.md`.

`aeci.linear.sync` / `aeci.linear.sync.duration_ms` (AECI-213, Phase 6.6) are the **outbound-resolution**
counterpart: one count per site→Linear `ctx.waitUntil` push when a request is decided on AECi (an admin resolve/reject, and since AECI-1421 every claim decision, owner and system ones included).
`outcome:ok` on a pushed state transition + comment + recorded `workflow_transition`; `outcome:skipped_no_issue`
when the request was never linked to a Linear issue (`linear_issue_id` null — nothing to push, a tolerated
no-op, not a failure); `outcome:failed` (with a `reason` tag) when the Linear `issueUpdate` or the transition
write fails. The `to_status` tag (`resolved` / `rejected`) splits the two terminal pushes. Same absent-key
silence as `aeci.linear.issue`. The dashboard widget + alert for this metric land with the Phase 6.12
observability issue (AECI-219).

`aeci.webhooks.linear.receipt` / `aeci.webhooks.linear.hmac_failure` (AECI-212, Phase 6.5) are the
**inbound** (Linear → Site) half of the sync. `POST /api/webhooks/linear` (`routes/webhooks.ts`)
HMAC-verifies the `Linear-Signature` header against `LINEAR_WEBHOOK_SIGNING_SECRET` and **fails closed**:
a missing/invalid signature emits `aeci.webhooks.linear.hmac_failure` and returns 401 **before** anything
is written. A verified request emits `aeci.webhooks.linear.receipt` tagged `type` (the Linear resource —
`Issue`) × `action` (`create` / `update` / `remove`); only `Issue`/`update` state changes drive a
`workflow_transition` + `vendor_requests.status` update, the rest are acknowledged no-ops. `…receipt` is
the throughput signal (and, paired against a sudden zero, the "secret rotated but not re-pushed → all
deliveries bouncing" tell); `…hmac_failure` is the security/mis-config signal behind the
`monitor-webhook-hmac-failure.json` alert. The full dashboard + alert land in 6.12 (AECI-219, below).

`aeci.moderation.ban` (count, `action:ban|unban` × `role:reviewer|vendor_admin` × `outcome:ok|invalid_state|forbidden|unavailable`, `unavailable` since AECI-2405) **shipped with
AECI-218 / Phase 6.11** (the `role` tag added AECI-524 so a `vendor_admin`-seat ban is distinguishable): the reviewer-**ban management** write-path (`PATCH /api/admin/reviewers/:id`,
admin sets/clears `profiles.banned_at` + `ban_reason`) emits one count per ban/unban attempt via
`emitBanAction` in `apps/api/src/routes/admin-reviewers.ts`, alongside the §9 `auditInsert()` row + the
reversible `reviewer_ban` `workflow_transition`. Phase 5 (AECI-197) only *enforces* an existing ban on
review submit; the *write* path is this Phase 6 handler (the ban *action* is raised from the moderation
queue's repeat-offender prompt — `docs/STAGE_1_PHASE_6_SPEC.md` §9). It rides the Phase 6 dashboard +
monitors shipped by AECI-219 / Phase 6.12, now the PostHog alerts in `observability/posthog/alerts.json`.

`aeci.waf.ratelimit.blocked` / `aeci.waf.poll` (AECI-262, §15.1) surface the Cloudflare WAF
rate-limit + scraper-challenge mitigations (`docs/waf-rate-limits.md`) as metrics. Enterprise
Logpush is the "push" path Cloudflare offers; we were on **Pro** (the zone moved to The WBS Project's Enterprise plan at the 2026-10-04 cutover, AECI-1161. ADR 0045 now sends `firewall_events` to R2 by Logpush as a store with no reader, so the poll stays on purpose as the alerting path), so the API Worker's hourly cron
(`runWafMetricsJob`) **polls** instead — it reads the previous clock hour of the zone's
`firewallEventsAdaptiveGroups` over the GraphQL Analytics API
(`packages/shared/src/cloudflare-analytics.ts`) and `submitCount`s one
`aeci.waf.ratelimit.blocked` point per mitigation group (`rule`/`action`/`host`/`source`). **Its
value is the event count, not 1, so query it with `sum:` / `sum:…{}.as_count()`** (Datadog gotcha 3);
only mitigation actions (block / challenge) are counted — `allow`/`log`/`skip` are dropped. A
quiet hour emits no blocked points (a count series is sparse — silence = no *mitigations*, which is
not the same as no attacks: an **uncovered host** reads identically, the AECI-659 failure mode —
see `docs/waf-rate-limits.md` §5), so
cron-liveness rides the **separate** always-emitted `aeci.waf.poll{outcome:ok}` heartbeat
(`outcome:failed` on a Cloudflare error, `outcome:skipped_no_creds` when `CF_ANALYTICS_API_TOKEN`
is absent — the local/pre-provisioning state, a silent no-op). Same failure + liveness
split as Algolia/stats. The poll is **per-env host-scoped** (each env filters to its own
`PUBLIC_SITE_URL` host) because all envs share one Cloudflare zone — an unscoped query would
count the same zone-wide events under every `env:` tag. The "WAF rate-limit / challenge spike"
monitor alerts on a sustained `aeci.waf.ratelimit.blocked` spike (no `notify_no_data`); there is
no committed dashboard widget yet (this is a post-launch shim — add one if the signal proves
worth a panel).

**Review-app promote observability** (`POST /api/promote`, `docs/REVIEW_APP_PROMOTE_API.md`
§6.1–6.2) makes the **logs plane** the authoritative record of a promotion push's problems, so the
AECi operator diagnoses a failed push without the review app plumbing the HTTP response body
anywhere. The console is the PostHog Logs explorer; `service` is the OTLP resource attribute
`service.name` (`aeci-api` / `aeci-web`), and `trace_id` correlation works the same way it did
under Datadog.
The promote endpoint runs on its own Hono sub-router whose `errorHandler({ logClientErrors: true,
source: 'review-app-promote' })` (`apps/api/src/index.ts` / `apps/api/src/errors.ts`) logs **every**
rejection — not just the unknown-500 branch every other route logs — under `source:review-app-promote`:
one log per 4xx/409 (level `warn`) and 5xx (level `error`), carrying the HTTP status (as
`http_status` — the bare `status` attribute is reserved for the log level on **both** vendors), error `code`, `field`, full
`details` (the Zod `issues[]` for a `VALIDATION_FAILED`, the slug `target` for a
`SLUG_CONFLICT`), `path`/`method`, and the **same `trace_id`** returned in the response envelope
(so a caller-reported `trace_id` pivots straight to the log).

**Since AECI-563 that router only sees the kick-off.** The commit runs in the promote Workflow, so a
`SLUG_CONFLICT` or an unexpected fault during the ingest never passes through `errorHandler` and would
otherwise vanish from the logs. The Workflow logs it itself: an `error`-level
`aeci.api.promote.job_failed` under the same `source:review-app-promote`, carrying `job_id`, the error
`code`, and the reason — pivot on `job_id` rather than `trace_id` for those. Together with
`aeci.api.promote.job{outcome}` this keeps `REVIEW_APP_PROMOTE_API.md` §6.3's "every rejected promote
is logged" true across both surfaces — and, since AECI-642, across both vendors.

Separately, a **partial** promote — a job that reaches `complete` with a non-empty `skipped[]`, which
every outcome metric sees as a clean success — emits a `warn` log
`aeci.api.promote.partial_skipped` (detailing every `{ref, kind, reason}` + per-kind counts) plus the
`aeci.api.promote.skipped` count above, so a curator's silently-dropped entity is visible.

An absorbed commit **replay** (AECI-571) emits a `warn` `aeci.api.promote.replay_detected`
(`job_id`, `via`, the product id the replay is about to return) alongside the
`aeci.api.promote.replay` count above. Nothing is wrong when this fires — the ledger's primary key
rolled the duplicate batch back and the original IDs were returned — but it is the only direct
evidence that the Workflows at-least-once window occurred at all, so capture the `job_id`.

A third silent outcome (AECI-568): a `supabaseId` the caller sent whose row no longer exists. The
ingest now **creates** a replacement rather than issuing a no-op `UPDATE … WHERE id = <gone>` and
reporting it as `updated` with an empty slug, and each fallback emits a `warn`
`aeci.api.promote.stale_supabase_id` (every `{kind, ref, supabaseId}` + per-kind counts) plus the
`aeci.api.promote.stale_id` count above. The promote itself is correct either way — this is the signal
that the review app's copy of that id had gone stale, which is the same divergence
`scripts/ops/2026-09-stranded-row-audit/` sweeps for. Since AECI-796 that sweep is also what
`.github/workflows/promote-strand-audit.yml` runs daily at 09:00 UTC, so this metric and the
daily audit now watch the same divergence from the two ends. (Its 2026-08 predecessor read a
decommissioned Airtable base and its 25 scheduled runs skipped green without auditing
anything; it was deleted in the same change.)

A fourth (AECI-730): an integration written **without** an optional link, because its
`poweredByProduct` / `builtByVendor` didn't resolve. This is not a skip — the row landed — so it
gets its own `info` log `aeci.api.promote.unresolved_link` (every `{ ref, field, supabaseId,
outcome }` + per-field counts) plus the `aeci.api.promote.unresolved_link` count above, and is
deliberately kept **out** of `aeci.api.promote.skipped`. The severity split is the point: some
connectors are never promoted (Make, n8n, Boomi today; Zapier and Workato until AECI-1064 promoted
them on 2026-09-23), so this fires on routine promotes forever, and a
permanent `warn` — or a permanently dirty `skipped` series — is exactly the noise an operator
learns to ignore. `outcome: 'preserved'` means the update left a stored FK alone rather than
nulling it (the clobber guard); `'unset'` means the row was created with the column NULL. The
offline counterpart is `scripts/ops/2026-08-powered-by-backfill/audit.mjs`, whose
`connectorUnpromoted` bucket is the same population.

All of it is fire-and-forget over the shared transports (each leg a no-op without its own config —
`POSTHOG_PROJECT_KEY`, `DD_API_KEY`) and never affects the response. **Fire-and-forget is not
fire-and-ignore:** until AECI-666 the tail could exhaust the invocation's connection budget and lose
every hook silently, so each is now dispatched behind a 20s watchdog and the audit forwards go as one
batched request per vendor (ADR 0021's 2026-08-27 amendment). This is deliberately scoped to
promote — the high-traffic public read endpoints stay silent on 4xx to keep log volume down.

For a `500` (an unhandled throw — e.g. a `db.batch` rejection in promote), the log now also carries a
`cause` attribute: the flattened `err.cause` chain. D1/SQLite put the real reason
(`SQLITE_CONSTRAINT: UNIQUE constraint failed …`, a failing statement, "too many SQL variables") one
link down in `err.cause`, which the bare `err.message` drops — so before this the 500 logged as a
generic "D1_ERROR" with no diagnosable detail (`apps/api/src/errors.ts` → `causeChain`). The same
`cause` is written to the Cloudflare Workers-Observability `console.error`, so `wrangler tail
aeci-api-production` surfaces it live before either telemetry console is consulted.

## Troubleshooting: the key is set but nothing arrives

The transport swallows its own failures by design, so "the key is set and nothing
arrives" is the normal shape of a misconfiguration. The triage below was originally
written against the Datadog intake, where the failure mode was discovered; it
applies unchanged to PostHog, which is now the only intake.

### `POSTHOG_PROJECT_KEY` is set but nothing appears in PostHog

**Same failure mode, same guard — carried over on purpose.** An intake `fetch`
*resolves* on 4xx/5xx, so a throw-only `catch` never fires and a rejected token
drops every log and metric with no indication at all. `packages/shared/src/posthog.ts`
checks `res.ok` and, on a non-2xx, emits `console.warn('<label>: intake rejected
<status>', <body snippet>)` — still swallowed, because observability must never
break the request path.

```bash
wrangler tail aeci-api-production --format pretty
# then look for one of:
#   logToPosthog: intake rejected 401
#   submitCount / submitGauge / submitDistribution: intake rejected 401
#   captureEvent / captureException: flush failed
```

What each status means here:

- **`401`** — the `phc_` token is wrong for the project, **or** it was passed as
  `?api_key=` instead of the `Authorization: Bearer` header. The Bearer header is
  mandatory on both OTLP intakes (see "Pipes"). Fix the `POSTHOG_PROJECT_KEY`
  wrangler `var` — it is a committed var, not a secret, so the fix is a code change
  and a deploy, not a `wrangler secret put`.
- **`404`** — almost always the host split (`us.posthog.com`, the **management**
  API, in place of `us.i.posthog.com`, the **ingest** host), or a `/i/v1/e/` path
  that does not exist. Both 404s read exactly like a config problem.
- **`403` / `413`** — a project quota/plan drop, or a payload over the limit.
- **No `intake rejected` and no `forward failed` line at all** — the intake accepted
  it and the gap is PostHog-side. Broaden the query: filter on the OTLP **resource**
  attribute `service.name` (`aeci-api` / `aeci-web`), not `service` — the Logs
  explorer's service filter reads only the dotted key, so a project full of correct
  logs can look empty.
- **Nothing at all, not even a warn** — check whether the transport no-opped:
  `POSTHOG_PROJECT_KEY` absent is a **total** no-op by design (invariant 3), which
  is the correct behaviour locally and is indistinguishable
  from a broken pipe if you are not expecting it.

### A third silent-loss mode: the invocation ran out of connections

Both symptoms above assume the `fetch` *settled*. There is a third failure in which it
never does. Until AECI-666 the transports left their **success-path response body
unread**. Each unread body holds an open connection; a Worker invocation may hold only
a bounded number of those (and the dual-run spends two per emission); past the limit
the runtime cancels the stalled responses — into `fetch` promises that **never
settle**, so neither the `res.ok` check nor the `catch` above ever runs. Nothing is
logged at all, and if the invocation is still waiting when the event loop empties it
is killed outright.

The tell is not a vendor symptom. It is a burst of Cloudflare runtime warnings:

```bash
# Any hit here means some caller is opening more connections than it releases.
wrangler tail aeci-api-production --format pretty | grep -i "stalled HTTP response"

# Often followed by, on the same invocation:
#   "your Worker's code had hung and would never generate a response"
```

Both transports now release every body, and both expose a batched sender so a caller
with N related lines — the promote's §26.5 audit forwards — costs one request per
vendor instead of N. A promote hook that stays unsettled for 20s is additionally
abandoned with `promote hook "<name>" did not settle within 20000ms`, which is the
signal that was missing entirely while this ran undetected.

**Not every "code had hung" kill is a connection problem.** If the kill arrives with
`An RPC stub was not disposed properly` (or `An RPC result was not disposed properly`) and
**no** stalled-response warnings, look for an object returned across an RPC or Workflow
step boundary instead. That is the AECI-1422 signature, a runtime bug tracked as
cloudflare/workerd#6925. It killed 39 of 303 `PromoteWorkflow` runs in October 2026, after
each commit had landed. The fix is to return a string from every `step.do` and parse it
after the step (ADR 0021, 2026-10-20 amendment).

One PostHog-only trap worth naming separately: `captureEvent` / `captureException`
go through `posthog-node`, which **batches**. Their failures surface as
`<label>: flush failed`, not `intake rejected`, and a missing event may simply mean
the flush never happened — which is exactly what `captureImmediate` /
`captureExceptionImmediate` cause, and why they are banned (see the gotchas below).

## Gotchas when querying

### PostHog (the plane you are migrating to)

1. **Build the client per request, and flush through `waitUntil` — never
   `*Immediate`.** `posthog-node` is constructed per call with `flushAt: 1`,
   `flushInterval: 0`, `fetchRetryCount: 0`, `disableGeoip: true`, and flushed via
   `ctx.waitUntil(client.flush())`. `captureImmediate` /
   `captureExceptionImmediate` resolve **before** the network send finishes: the
   isolate tears down mid-flight and the event vanishes. This is the single most
   expensive mistake available in the transport file, and the file says so at the
   call site.
2. **The 1,000-series budget is real, and tag cost is multiplicative.** ≈894 series
   at steady state, ≈1,788 during a deploy overlap. The arithmetic and the standing
   rule are under "Cardinality budget" above — **no new tag without redoing it.**
3. **PostHog Metrics is alpha.** The insight builder is unsettled and there is no
   read tool, so every insight here is a **HogQL query over `posthog.metrics`**
   rather than a UI-built chart. That is a deliberate choice: the underlying table
   is stable SQL even while the product above it is not.
4. **Two projects, not one `env` filter.** Production is `aec-integrations`
   (**354071**); local (`development`), staging and demo all share `aec-integrations-dev`
   (**525793**). Queries carry **no `env:` predicate** — the project *is* the tier
   boundary. Adding one would be belt-and-braces with a real downside: if the
   transport ever tagged `env` differently, every alert would read 0 forever and
   nothing would fail. If a tier is mis-routed (as demo was, pre-AECI-640), fix the
   routing, not the queries. Note that prod events from **before** AECI-640 carry
   mixed tiers — filter by `$host` when reading history.
5. **`us.posthog.com` is management; `us.i.posthog.com` is ingest.** Trivially easy
   to swap, and the failure is a 404 that never mentions the host.
6. **PostHog does NOT lowercase tag values. Datadog did.** `cache_status` is emitted
   as the literal `MISS` (`apps/web/src/server-runtime.ts`), so a predicate copied
   from a Datadog query as `cache_status:miss` **matches nothing and looks healthy**.
   Every committed query wraps such comparisons in `lower()`. `status_class` is
   already lowercase in source but is wrapped too, because the cost is nil and the
   failure is invisible.
7. **An empty stack is not automatically a source-map problem.** A `$exception` with
   "no stacktrace" is more often an error thrown without one, or a rejection carrying
   a non-`Error` value, than a missing upload. Check that the chunk shows `Uploaded`
   under Symbol sets before assuming the map pipeline broke.
8. **CSP `connect-src` must list both PostHog hosts** — `https://us.i.posthog.com`
   (ingest) **and** `https://us-assets.i.posthog.com` (remote config). The region is
   pinned to US: an EU switch is a code change in `server/seo-headers.ts` as well as
   `POSTHOG_HOST`.
9. **HogQL table namespacing is asymmetric.** `logs` is at the ROOT; metrics and
   spans need the prefix (`posthog.metrics`, `posthog.trace_spans`). A bare
   `FROM metrics` errors with "Unknown table".
10. **There is no `aggregation_temporality` filter, on purpose.** Counters and
    histograms are DELTA by construction and gauges carry none at all, so
    `sum(value)` is correct without the predicate — and a predicate whose literal
    casing is wrong would silently zero every counter alert.
11. **The remote-config gate** — the newest and least-guessable one. See its own
    section below.
12. **Metric labels are not on `posthog.metrics`. Join `posthog.metric_series`.**
    PostHog moved the per-point labels to a separate table without notice (found
    2026-09-24, AECI-1115). A query that reads `m.attributes.outcome` fails with
    `Field not found: attributes`, and an alert built on it shows `Errored`. The
    series table is keyed by `series_fingerprint` and can hold several rows per
    fingerprint, so collapse it before joining. Its `attributes` column is a map,
    so read a label with `['key']`. Every committed query uses this shape:

    ```sql
    FROM posthog.metrics AS m
    LEFT JOIN (
        SELECT series_fingerprint, any(attributes) AS labels
        FROM posthog.metric_series
        WHERE metric_name = 'aeci.auth.signin'
        GROUP BY series_fingerprint
    ) AS s ON m.series_fingerprint = s.series_fingerprint
    WHERE m.timestamp >= now() - INTERVAL 1 HOUR
      AND m.metric_name = 'aeci.auth.signin'
      AND s.labels['outcome'] = 'failed'
    ```

    `LEFT JOIN` keeps a point in the totals even if its series row were missing.
    Ignore the new `has_labels` column. It reads false on points whose series do
    carry labels. `apply.sh` refuses to run if any committed query reads
    `m.attributes.<key>`.

### The remote-config gate — a server-side switch the client cannot override

> **Dated correction — 2026-08-26, re-fetched live.** **The toggles have since been turned
> on.** Both projects now return `capturePerformance.web_vitals: true` and
> `errorTracking.autocaptureExceptions: true`, and **both** return a full `sessionRecording`
> config object. The mechanism described below is unchanged and still the thing to know —
> remote config overrides the client — but three of its conclusions are now historical:
>
> - `$web_vitals` **is no longer blocked**; it fires on every tier, non-prod included. Consequence 1 below is stale.
> - Exception **autocapture** is on for both projects, so `$exception` now also arrives from the window-level path. (Consequence 2 — that *manual* capture was never gated — still holds and is still why the error path worked throughout.)
> - `sessionRecording` is **no longer a project-level confirmation of D5**. Replay is enabled at the project level on **both** projects; the only thing keeping it off is `disable_session_recording: true` in `posthog-client.ts`, on every tier. The closing sentence of this section is wrong as written.
>
> `heatmaps` still differs (prod `true`, non-prod `false`). Full table + consequences:
> `docs/POSTHOG_MIGRATION_SPEC.md` §8.8 addendum.


Found during the live verification pass and **not anticipated anywhere in the
migration spec's §2–§3** (recorded as §8.8). On init, `posthog-js` fetches
`https://us-assets.i.posthog.com/array/{phc_token}/config`, and **that response
overrides client-side config for the two operational signals.** For the non-prod
project it currently returns:

```json
{ "capturePerformance": { "network_timing": true, "web_vitals": false, … },
  "autocaptureExceptions": false,
  "errorTracking": { "autocaptureExceptions": false, … },
  "sessionRecording": false,
  "analytics": { "endpoint": "/i/v0/e/" } }
```

So setting `capture_performance: { web_vitals: true }` in `posthog.init()` is
**necessary but not sufficient** — `$web_vitals` does not fire until web vitals is
enabled in the **project settings**. The same is true of exception autocapture.
Both are operator toggles, not code, and both are needed on **both** projects.

Two consequences worth stating plainly:

1. **A missing `$web_vitals` is this toggle, not the client config.** The toggle was
   flipped on 2026-08-26 and web vitals are live on every tier. If they ever go
   quiet, check the project setting before touching code — and note there is no
   longer a Datadog RUM fallback carrying field Core Web Vitals.
2. **Manual capture is NOT gated.** `posthog.captureException(...)` — the path
   `PosthogErrorHandler` uses, and the load-bearing one, since Angular swallows
   application errors before `window.onerror` — delivers `$exception` events even
   while `autocaptureExceptions` is false. Verified live. What project-level error
   tracking gates is the **issue grouping / Error Tracking product**, not ingestion.
   So the browser error path works today; it just has no console to read it in until
   the toggle is flipped.

~~`sessionRecording: false` in that response is a useful independent confirmation of
D5 — replay is off at the project level as well as in the client config.~~
**No longer true as of 2026-08-26** — see the dated correction at the top of this
section. Replay is enabled at the project level on both projects; D5 is held by the
client alone, everywhere.

## Known coverage limitation (`aeci.page.render.duration_ms`)

The `aeci.page.render.duration_ms` **distribution** is emitted only for **cacheable** routes
(which is exactly where `route_class` ∈ {detail, index, browse} is defined). The non-cacheable
branch — the `**` 404 wildcard and non-GET requests — has no `route_class` and is intentionally
excluded from that histogram. Those requests are covered by the `aeci.ssr.render` **count**
metric (`cache_status:non_cacheable`), which fires on every branch. API-side requests (including
404s) are fully covered by `aeci.api.query.duration_ms`, so the error-rate widget/monitor still
see API errors.

## The `ssr.render` log is a gated smoke signal (AECI-103)

AECI-31 emitted an `ssr.render` structured **log** on every render to prove the
API↔Worker↔logs pipe end-to-end. At production traffic that is one log line per page
render — unbounded ingest volume and cost, now on **two** intakes. The per-render volume signal
lives in the bounded `aeci.ssr.render` count metric above, so the log is demoted to a smoke
signal, gated by `shouldEmitRenderLog` — which AECI-642 moved to the vendor-neutral
`apps/web/src/server-render-log.ts`, because it is **policy, not transport**, and both legs must
gate identically:

- errors (`status >= 400`) are logged in **every** env — full fidelity,
- **all** renders are logged in non-prod (`ENV` ≠ `production`) — dev volume is tiny and useful
  for verifying the pipe,
- prod `2xx` renders are **not** logged — the count metric carries that signal.

The gate is deterministic (no log sampling): a count metric, not a log sample, is the bounded
prod heartbeat. No committed dashboard widget or monitor queries the `ssr.render` log, so this
change skews nothing — the only log-shaped monitor query targets `status:error` logs, which the
gate keeps at full fidelity.

**Angular's proxy-header warning is stripped at the source (AECI-1477).** Until AECI-1477 every
render wrote two Workers Logs `cf-worker` rows. The Cloudflare edge adds `x-forwarded-proto` and
`x-forwarded-for`, and `AngularAppEngine.handle()` drops each untrusted proxy header with a
`console.warn`. The renderer now strips `forwarded` and `x-forwarded-*` before Angular sees the
request (`apps/web/src/server-proxy-headers.ts`). Nothing in SSR read them. If a
`Received "x-forwarded-…" header but "trustProxyHeaders" was not set up to allow it` warning
reappears in Workers Logs, the strip has regressed. Do not fix it by setting `trustProxyHeaders`.

## Front-of-Worker cache: HIT observability (WC-8 / AECI-322)

Native Workers Cache (WC-3) serves cacheable HITs **without running the SSR Worker**, so
egress-time signals that used to re-run on every response don't fire on a HIT. This is by
design. Where each signal lives now:

- **HIT/MISS + edge HIT-rate** → the **`Cf-Cache-Status`** response header
  (`HIT`/`MISS`/`EXPIRED`/`BYPASS`/`DYNAMIC`) and the **Cloudflare Workers observability
  dashboard** (Workers & Pages → `aeci-web` → Observability). **Neither vendor** has a HIT-rate series
  anymore: the `cache_status:hit` numerator went to ~0 when the Worker stopped running on HITs, so
  the `cache hit rate < 70%` monitor **and** its Traffic-dashboard widget were **retired** in WC-8
  (they would otherwise alert / flatline forever). Wrangler/Miniflare is a confirmed local no-op
  for this front cache (no `Cf-Cache-Status`/`Age`); `e2e/edge-cache.spec.ts` verifies exact
  `MISS → HIT` against a deployed cached tier, which is staging, demo or production now (ADR 0020 Q3 / WC-9; PR previews retired 2026-10-10, AECI-1268).
- **SSR render metrics** (`aeci.ssr.render`, `aeci.page.render.duration_ms`) → still emitted, but
  only on the branch where **the Worker actually runs** (a native-cache MISS / non-cacheable) —
  `cache_status:MISS`/`miss`/`non_cacheable`, never `hit`. A fall in MISS volume as HIT-rate climbs
  is **expected** and is **not** "SSR render dropped" / "traffic dropped"; read absolute request
  volume from Cloudflare, not these Worker-side counts.
- **Page views** → the **gateway** writes the arrival (`recordGatewayArrival` →
  `firePageView`, `POST /api/page-views`). It runs on every request, so it counts a HIT and a
  MISS alike (ruling 2026-10-21, AECI-1297). It writes for a `200` HTML `GET` of a cacheable
  route only. The browser `PageViewTracker` (AECI-151) skips the landing and counts in-app
  navigations. Do not move the arrival write back into `Renderer`: a HIT never runs it.
- **`noindex` on HIT** → the crawler-indexing header is baked into the cached payload on the MISS
  render (`docs/CACHE_STRATEGY.md` §7.1), so every HIT serves it without `Renderer` running.

## Dashboards

**Eight PostHog dashboards, 65 committed insights.** They are applied from
`observability/posthog/insights.json` via `apply.sh`. Datadog's five boards were
deleted with the rest of the plane at AECI-651.

> **Live state, 2026-12-06:** Chris ran `apply.sh` against both projects and `--verify` was clean.
> All 8 dashboards, 65 insights and 29 alerts are live. The notes below are history.

> **Live state, read 2026-12-02 (AECI-1958):** all 8 dashboards and 61 of the 62 insights are
> live in production, and 25 of the 26 alerts. The missing pair is `cache-tags-truncated` and its
> source insight `alert-cache-tags-truncated` (AECI-2025). `apply.sh` is still run by hand. The
> daily config check reports what it has not applied yet (see "Scheduled config check" below).
> AECI-2264 then committed two more insights (`alert-d1-read-over-budget`,
> `alert-d1-rows-read-growth`) and their two alerts, so the committed set is 64 and 28. They go live
> on the next `apply.sh` run. AECI-2365 added `alert-unresolved-client-share` and its alert, so the
> committed set is now 65 and 29.

> **The counts in this section describe LIVE state (43 insights, 13 alerts); the
> committed set is 45 and 14 (AECI-826, 2026-09-09).** The two new insights
> (`indexnow-submissions`, `alert-indexnow-failure-rate`) and the
> `indexnow-failure-rate` alert reach PostHog only when `apply.sh` is re-run — the
> applier is not wired into CI, by design. **The alert is the one that matters**:
> until it is applied, the IndexNow channel has no alarm, which is the exact
> condition AECI-826 was filed over. Re-run `apply.sh` and update these numbers
> together with `observability/posthog/README.md`.
>
> **2026-12-02 (AECI-1958):** a read of production found 25 of 26 alerts and 61 of 62 insights
> live. Only `cache-tags-truncated` and its insight were missing. The other 25 alerts matched their
> committed thresholds and on/off state. The new daily config check now reports such gaps.
>
> **Applied 2026-11-10 (AECI-1054):** `apply.sh` ran against both projects and `--verify` was
> clean on both. All 8 dashboards, 61 insights and 25 alerts are live, so the "committed and NOT
> applied" notes below are now applied.
>
> **2026-11-02 (AECI-1581):** production now carries a `TURNSTILE_SITE_KEY`, so
> `pageviews-turnstile-unknown` can fire there once it is applied. It is still committed and NOT
> applied. `verdict:absent` on production now means an excluded visitor, an old client, or no token.
> The committed counts do not change.
>
> **2026-11-10 (AECI-717):** the committed set is now 59 insights and 25 alerts. The two new
> Search-board insights `autocomplete-browser-latency` and `autocomplete-browser-error-rate` read
> `autocomplete_searched`. They are committed and NOT applied. No alert reads them.
>
> **2026-11-03:** the committed set was then 57 insights and 25 alerts. The new
> `api-requests-stalled` alert and its source insight `alert-api-requests-stalled` are committed and
> NOT applied. It fires on 5 or more `aeci.api.request.slow` in 1 h. Apply it after the metric ships.
>
> **2026-10-29 (AECI-1228):** the committed set was then 56 insights and 24 alerts. The new
> `pageviews-archive-failed` alert and its source insight `alert-pageviews-archive-failed` are
> committed and NOT applied. It watches `aeci.pageviews.archive` for any `failed` or
> `archive_unbound` in 24 h and is checked daily. Both reach PostHog on the next `apply.sh` run.
>
> **2026-10-28 (AECI-1457):** the committed set is now 55 insights and 23 alerts. The new
> `pageviews-turnstile-unknown` alert and its source insight `alert-pageviews-turnstile-unknown`
> are committed and NOT applied. Both reach PostHog on the next `apply.sh` run. The alert stays
> silent on every tier until `TURNSTILE_SECRET_KEY` is set there.
>
> **2026-10-23 (AECI-531):** the committed set is now 54 insights and 22 alerts. The new
> `erasure-auth-delete-orphaned` alert and its source insight reach PostHog on the next `apply.sh` run.
>
> **2026-10-22 (AECI-1439):** `apply.sh` ran against production. All 21 committed alerts are
> live, and the cron insights carry the AECI-1435 metric. The older notes below are history.
>
> **2026-10-16 (AECI-1384):** the committed set is now 53 insights and 21 alerts. The new
> `pageviews-raw-unsent` alert and its source insight `alert-pageviews-raw-unsent` are committed and NOT applied.
>
> **2026-10-02 (AECI-1222):** the committed set was then 52 insights and 20 alerts. The two
> delivery alerts are committed and NOT applied.
>
> **2026-10-01 (AECI-1206):** the committed set was then 50 insights and 18 alerts. The live
> numbers above are older than that. Production carried 14 alerts on 2026-09-24, and the dated
> updates in `observability/posthog/README.md` are the latest read.

> **AECI-944 made that alert more sensitive, and this is a behaviour change rather
> than a defect.** `indexnow-failure-rate` fires on >90% of `aeci.indexnow.submit`
> failing over 24 h (72 h since AECI-1136, see below), with a **≥3-submission floor**. The floor exists because
> coalescing makes submissions sparse on purpose: an empty buffer sends nothing, so a
> quiet day could sit under three attempts and never evaluate. The buffer now has a
> second appender, every vendor-portal write by a vendor with an active entitlement (AECI-1186) rather than only promotes, so it is non-empty
> on days it would previously have been empty, the drain attempts more submissions,
> and the floor clears more often. **The threshold and the window are unchanged. What
> changed is how often the alert gets to run at all.** Expect it to become louder in
> proportion to vendor-portal activity, and read that as the alert finally covering
> days it used to skip. **AECI-945 added no alert**, and `docs/runbooks/alerts.md` records why the
> Google worklist deliberately has none.
>
> **Since 2026-09-24 the alert is checked daily, not hourly.** Its window was already 24 h,
> so each hourly check re-read the same day and emailed again while it stayed above 90%.
> The daily check sends at most one email a day (`alerts.json` → `calculationInterval`).
>
> **Since AECI-1136 (2026-09-28) the window is 72 h, not 24 h.** The drain now runs once a
> day, so a 24 h window held at most one submission and the ≥3 floor could never be met: the
> alert was dead. 72 h holds three daily runs. With three samples, > 90% fires only when all
> three were refused, which is three refused days in a row. Renamed "(> 90% over 72 h)". Not
> live until `apply.sh` is re-run against production.
>
> **Since AECI-1476 (2026-10-27) the submissions come from a GitHub Actions runner.** The
> result route emits `aeci.indexnow.submit{source:runner}`. The alert reads every `source`, so
> its query did not change and the window spans the switch. A runner that stops calling makes
> no submissions and so can never trip it; the runner's liveness is the `aeci.indexnow.batch`
> heartbeat in the CI sweep.

### PostHog — 8 dashboards, 61 insights (AECI-647 / §AW6)

**Source of truth: `observability/posthog/`.** Query text and thresholds live in
that directory as JSON, the same way the retired `observability/datadog/` held them — do not
duplicate either here, or the two will drift and the doc will lose.

| File | What it is |
|---|---|
| `observability/posthog/README.md` | The **26-row monitor disposition table** (every Datadog monitor → its new home, with its retired threshold), the AW6 judgement calls, the migration hazards, the drill record, the numbered manual steps and the operator checklist. `docs/runbooks/alerts.md` indexes the current alerts for the on-call reader. |
| `observability/posthog/project-config.json` | Project topology, alert subscribers, and the **cron liveness registry** the CI sweep reads (all thirty watched; an entry may carry an `activeFrom` grace, AECI-1221). |
| `observability/posthog/insights.json` | 8 dashboards, 61 insights (36 board + 25 alert-source), as data. Two are native insights (`queryNode`, AECI-1054): the activation funnel and the contribution trend. Board and tile **names and descriptions are written for the reader** — plain English, no issue ids or metric names; the Datadog lineage lives in a repo-only `notes` field. Convention and the `previousNames` rename mechanism: `observability/posthog/README.md` §"Naming and descriptions". |
| `observability/posthog/alerts.json` | 25 alerts. Each names its source insight by **stable key** (`insightKey`), not by title, and carries the **retired Datadog query verbatim**. Eleven have no Datadog predecessor: `indexnow-failure-rate` (AECI-826), `profile-ensure-failed` (AECI-1099), the three email alerts `email-failure-rate`, `email-volume-spike` and `email-suppressed-in-production` (AECI-1206), the two delivery alerts `email-bounce-rate` and `email-complaint-rate` (AECI-1222), `pageviews-raw-unsent` (AECI-1384), `erasure-auth-delete-orphaned` (AECI-531), `pageviews-turnstile-unknown` (AECI-1457) and `pageviews-archive-failed` (AECI-1228). All but the last three applied 2026-10-22. |
| `observability/posthog/apply.sh` | The applier. `--dry-run` / `--verify`; dashboards + insights to **both** projects, alerts to **prod only**. |

**Every insight but two is a HogQL query over `posthog.metrics`** (or, for the two re-homed
browser search widgets, over `events`) rather than a Metrics-UI chart — see gotcha
3 above. The two exceptions are the native product-analytics insights on
`AECi — Activation` (AECI-1054, `observability/posthog/README.md` "Native insights"). Alert-source insights are aggregates with **no `GROUP BY`**, so they always
return exactly one row and a healthy-but-empty window evaluates to `0` rather than
to "no rows", which is the shape that makes a threshold alert safe.

**Only the six person-linked insights filter internal users.** Four `events` tiles carry
`filters.filterTestAccounts: true` and a `{filters}` placeholder (AECI-858):
`search-browser-latency`, `search-browser-error-rate`, and the two AECI-717 autocomplete
tiles `autocomplete-browser-latency` and `autocomplete-browser-error-rate`. The two native
insights `activation-funnel` and `contribution-over-time` carry
`source.filterTestAccounts: true` on their `queryNode` (AECI-1054). The 55
`posthog.metrics` insights, including every health, cron and alert-source tile, are
unfiltered by design, because server metrics have no person to exclude. `apply.sh`
refuses a half-configured filter and `--verify` reports a flag switched off in the UI.
The list and the reasoning live in `docs/ANALYTICS.md` §9.

**Live dashboards (non-production, project 525793):**
<https://us.posthog.com/project/525793/dashboard> — Traffic `2025785`, Search
`2025786`, Home/Stats `2025787`, Auth/Reviews/Moderation `2025788`,
Vendor requests `2025789`, Scheduled jobs `2025790`, What the alerts are watching `2025791`,
Activation `2328412` (AECI-1054)
(43 insights, ids `11280545`–`11280671`; no alerts exist in 525793 by design).

> **Board titles on both projects are still the old Datadog-derived ones.** Every
> dashboard and insight was renamed and re-described in `insights.json`; the live
> objects catch up on the next `apply.sh` run, which renames them **in place** (ids
> and alert attachments unchanged) and stamps the `aeci-key:` identity tag.

**Production (354071) IS applied** — 2026-08-26, verified live 2026-09-04:
<https://us.posthog.com/project/354071/dashboard> — the same seven boards at ids
`2033129`–`2033136`, with 43 insights at `11342302`–`11342372`. This paragraph
previously said production was still unapplied and pending the `phx_` key; that
was stale for over a week, and it is not a harmless kind of stale — it is the
difference between "the next run creates these" and "the next run edits live
production objects". Production's **`AECi — Activation`** (`2025826`, created by hand for
AECI-649) has been managed by `apply.sh` since AECI-1054, which adopted it and its two
insights (`11280900`, `11280901`) by name.

**What is verified and what is not.** All 43 queries compile and execute; all 13
alert-source queries return exactly one row on an empty table; the
dashboard → insight → alert chain was probed end to end and then deleted. But
**every query returns zero rows today** — `posthog.metrics` was empty on both
projects when AECI-647 landed. Correct *shape* is proven; correct *numbers* are
not — *as of AECI-647*. Production has carried live metrics since the 2026-09-07
promote, and the histogram-p95 reconstruction was verified against the raw bucket
counts on 2026-09-10 (`observability/posthog/README.md` manual step 2). What the live
data showed: PostHog's absolute upper bound is **strict**, so a reading of exactly
`2500` does not fire and only a reading of `5000` or more does. The threshold was
`1500` until that bucket became the typical p95 reading — production's detail renders,
uncached until AECI-1443, put the 95th observation in the 1,000–1,500 ms band about a
third of all hours — so the alert sat on its line and only moved when the next band
fired. Raising to `2500` lets it fire on real p95 above 2.5 s. The remaining latency
in the 1.5–2.5 s range is the cold isolate, tracked as AECI-1575.

## Alerts

Two alert sets, only one of which is armed on production.

> **Applied 2026-10-22 (AECI-1439).** `apply.sh` ran against production, and none of the live alerts is `Errored` after it. The same day, an orphan alert was deleted by hand: "AECi — Search-engine pings refused (> 90% in 24 h)", the pre-AECI-1136 name of `indexnow-failure-rate`. The applier then matched alerts by name, so the 2026-09-28 rename had created a second alert instead of renaming the first, and both emailed. Since AECI-1456 an alert is found by the insight it reads, so a rename updates it in place.
>
> **12 of the 14 live production alerts were `Errored` on 2026-09-24 (AECI-1115).** PostHog moved metric labels off `posthog.metrics` into `posthog.metric_series`, so every query that read `m.attributes` failed validation. AECI-1115 rewrote all 36 affected insights in `observability/posthog/insights.json` to join the series table. Each rewritten query was run read-only against production and compiles. The live alerts leave `Errored` only when `apply.sh` runs against production. See "Gotchas when querying" item 12 for the join.

| | Datadog monitors | PostHog alerts |
|---|---|---|
| Count | **26**, all applied and live | **21** committed, all live since 2026-10-22: 13 cover 16 of those 26, and 8 are net-new (AECI-826, AECI-1099, three in AECI-1206, two in AECI-1222, AECI-1384). Production carries exactly these 21 |
| Applied to | production (and `env`-scoped where relevant) | dashboards and insights on **both** projects. Alerts on **production only**, applied 2026-10-22 |
| Cadence | 5 min – 1 day, per monitor | **hourly**, except five **daily** alerts with a 24 h or longer window: `indexnow-failure-rate` (since 2026-09-24), `email-failure-rate` and `email-volume-spike` (AECI-1206), `email-bounce-rate` and `email-complaint-rate` (AECI-1222, 7-day window) (`every_15_minutes` needs the Boost add-on; `real_time` needs Scale/Enterprise) |
| Absence detection | `notify_no_data`, 8 monitors | **none** — moved out of the vendor entirely, to the CI liveness sweep |
| Delivery | email to `@chrisw@thewbsproject.com` | email `subscribed_users`, today `chrisw@thewbsproject.com`. A recipient must be a PostHog organization member. No Slack/webhook wired — deliberate; AECi has no Slack |
| Pages today? | **Yes** | **Yes**, by email (since 2026-10-22) |

The full **26-row disposition** — every Datadog monitor, its old threshold, and
where it landed — is in `observability/posthog/README.md`. The current alerts are indexed for
on-call in [`docs/runbooks/alerts.md`](./runbooks/alerts.md). The headline split: **13 alerts covering
16 monitors · 8 → the liveness sweep · 2 → the existing daily digests · 2 dual
monitors split across both.** 26 accounted for, none dropped.

**Email alerts (AECI-1206).** Three net-new alerts read `aeci.email.send`. The thresholds
come from 30 days of production data to 2026-10-01. That data held 6 sends, 0 failures, a
daily maximum of 2 and an hourly maximum of 1. The full basis is in each entry's `_note` in
`alerts.json`.

| Alert | Counts | Window, cadence | Fires when |
|---|---|---|---|
| `email-failure-rate` | `(failed + unknown) / (sent + failed + unknown)` | 24 h, daily | over 20%, and only once 2 or more sends failed or were unknown |
| `email-volume-spike` | `sent + failed + unknown` | 24 h, daily | more than 50 |
| `email-suppressed-in-production` | `suppressed` | 1 h, hourly | more than 0 |
| `email-bounce-rate` | `aeci.email.delivery` `bounced / sent`, `outcome:recorded` | 7 days, daily | over 5%, and only once 2 or more bounced |
| `email-complaint-rate` | `aeci.email.delivery` `complained / sent`, `outcome:recorded` | 7 days, daily | over 0.1%, and only once 1 or more complained |

**Turnstile alert (AECI-1457).** `pageviews-turnstile-unknown` reads `aeci.pageviews.turnstile`. It counts `unknown / (pass + fail + unknown)` over 1 h, hourly, and fires above 20% once at least 20 verdicts ran. `absent` is not a verdict and sits on neither side. An `unknown` costs the classifier one piece of evidence and never costs a row. The threshold is initial, set before any enabled tier existed. A local run with test keys saw 2 of 14 siteverify calls hit the 4 s timeout. That is about 14% `unknown` from timeouts alone. Watch the `unknown` share on staging before trusting the 20% threshold, then re-tune it from the first 14 days of production data. A wrong or rotated secret makes siteverify refuse every call, which reads as about 100% `unknown`. So the runbook checks the secret first. Committed, not applied. A tier with the secret but no site key emits only `verdict:absent`, which the alert excludes, so it reads 0 there. Production carries a site key since AECI-1581, so the alert can fire there once applied. An excluded visitor emits only `verdict:absent`, so the ratio counts visitors outside the exclusion.

**Cache tag alert (AECI-2025).** `cache-tags-truncated` reads `aeci.cache.tags.truncated` over 24 h, daily, and fires on any Tier B count (`reason:uncacheable_product_tags_dropped`). That page loads with a 200 but is never stored, so every visit renders it. This alert is a "look at this page" notice, not an outage. Tier A (`degraded_ttl`, cached for 60 s) is the insight's `degraded_renders` column, a watch that does not fire. It is committed and not applied: `apply.sh` is run by hand, and its query has not been run against PostHog. The daily config check reports it as MISSING until it is applied. Runbook: `docs/runbooks/alerts.md` "Cache tags cut to fit".

**The two delivery alerts (AECI-1222) have INITIAL thresholds, set before any delivery data
existed.** Re-tune both from the first 14 days of production data. Until then, at a few emails
a day, the complaint alert fires on any complaint and the bounce alert on a second bounce in a
week. Their source is the Resend delivery webhook (`docs/email.md` §Delivery webhooks), so they
count the sign-in email (tier `auth`) as well. Drops, replays and ignored types count toward
neither. Both are committed and not applied: `apply.sh` is run by hand.

`skipped` and `duplicate` count toward none of them, because neither made a Resend call.
`unknown` (AECI-1197 review) counts as a failure: the call timed out or threw, so it did not
complete, and it may also have sent.
The board tile `Emails sent — which ones, and did they go?` on "Scheduled jobs and data
cleanup" shows every outcome by template and day. Revisit `email-volume-spike` when vendor
seats are granted: `attestation-digest` sends one email per seat per day.

Three things changed in the port and are worth knowing **before** reading a number:

- **Cadence is hourly.** Four Datadog monitors evaluated at 5–15 minutes. The
  Worker error-rate alert (5 min → 1 h) is the **largest single degradation in the
  migration**, and it is a deliberate cost, not an oversight. If it bites, PostHog's
  *other* alert type (`POST /api/projects/:id/logs/alerts/`) supports 5/10/15/30/60-minute
  windows without the Boost add-on — the upgrade path is written up as manual step 4
  in `observability/posthog/README.md`.
- **Ratio alerts gained minimum-denominator floors** (5 / 5 / 20 / 3 samples),
  implemented as `if(total >= N, ratio, 0.0)`. New and deliberate: at AECi's current
  volume one failed sign-in out of two is 50% and would page. Datadog's shorter
  windows had the same exposure and simply got lucky.
- **The WAF threshold was rescaled** 500/15 min → 2,000/1 h. Same sensitivity: the
  source is an hourly cron reading a whole clock hour in one shot, so the 15-minute
  window was always coarser than it looked.

**A failed scheduled job emails the operator from the Worker (AECI-1587).** `withJobRun`
fires once a run has really failed: a report of `failed`, a throw on the last queue attempt
(`message.attempts` above `SCHEDULED_JOB_MAX_RETRIES`), or a throw from an inline run. A
retry that recovers sends nothing. The `cron-job-failed-alert` email goes to `SUPPORT_EMAIL`,
production only, once per job, UTC day and failure reason, and it carries the reason, the
deployed commit and the `job_runs` detail. PostHog could not do this: its alert saw a 24-hour
count, re-notified at each hourly check, and never had the reason.

**PostHog keeps the backstop:** `AECi — Cron failure email not sent, or post-write sync failed`. It fires when a failure
email did not go out (`aeci.cron.failure_email` with `failed`, `unknown` or `skipped`) or a
`trigger:promote` run of `aeci.algolia.sync` or `aeci.stats.compute[.key]`, or a `trigger:vendor`
run of `aeci.algolia.sync`, failed, because those never run under `withJobRun`. Its window is 90 minutes, so one event notifies at most
twice. **Roll out in this order:** deploy the Worker to production first, then run `apply.sh`.
Applying first leaves failed jobs with no alert in the gap.

**History.** Four Datadog failure monitors (Algolia sync, home stats, data quality, retention
prune) first became one combined PostHog alert over every job's failure heartbeat (AECI-647).
Five monitors stayed separate
on merit (data-quality ERROR severity, retention-prune runaway, reconcile persistent
stuck, orphan-sweep capped, webhook HMAC) because each is a different runbook —
"the job succeeded but the DATA is wrong" and "the job failed" are not the same page
at 3am.

### Absence detection moved out of the vendor entirely

**No PostHog tier has `notify_no_data`.** All eight absence monitors are replaced by
**`.github/workflows/posthog-liveness-sweep.yml`** (logic in
`scripts/ci/posthog-liveness-sweep.sh`), a scheduled GitHub Actions job that queries
the production project for a per-cron heartbeat **every 3 hours** and **fails red**.

It runs outside the Worker on purpose — that is the property that made "Datadog owns
absence" true, and a liveness check hosted inside the API Worker cannot detect the
API Worker being dead. **Do not add `continue-on-error` to it.** Every other
telemetry step in this repo is best-effort (`posthog-deploy-marker.sh` always exits
0), so the surrounding convention points the other way; the correct precedent is
`.github/workflows/reconcile-counts.yml`.

Exit codes are deliberately three-valued: **0** = every watched heartbeat fresh (twenty-four today),
or missing but PENDING (a `::notice::`, only for a cron whose `activeFrom` has not passed); **1**
= a heartbeat is MISSING or STALE (with a GitHub `::error::` annotation naming the
cron and its allowance); **2** = the sweep could not run at all (PostHog 5xx, or no
`POSTHOG_CLI_API_KEY`) and reports "UNCHECKED, not healthy". **"The sweep could not
run" is not "the crons are fine"** — both are red, and the annotations say which.
All five paths were drilled against a stub speaking the verbatim PostHog query
envelope before the workflow shipped.

**New dependency, stated rather than discovered: absence detection now depends on
GitHub Actions availability,** which Datadog's server-side `notify_no_data` did not.
The per-cron windows in `project-config.json` carry margin for the sweep's own
lateness (26 h for daily jobs, 90 min for the 15-minute reconcile). `job_runs`,
`/admin/system` and the two daily digest emails remain an independent second record.

### Digest alert: one Unresolved client above 5% of traffic (AECI-1579, AECI-1644, AECI-1647, AECI-2365)

The 05:00 analytics digest job checks three triggers. Any one alone fires the alert.

| Trigger | Issue | `job_runs.detail` field |
| --- | --- | --- |
| One `(user_agent_hash, cf_asn)` pair above 5% of the day's classified, non-internal views | AECI-1579 | `unresolvedClients.aboveLine` |
| One `user_agent_hash` summed across all its networks above the same 5% | AECI-1644 | `unresolvedIdentities.aboveLine` |
| One group of three or more identities sharing a main network above the same 5% | AECI-1647 | `unresolvedNetworkGroups.aboveLine` |

**It is a PostHog alert,** `unresolved-client-share` (daily, production only, AECI-2365). Before
AECI-2365 the digest email was its only delivery, so a paused or failed send lost it. The digest job
sends the gauge `aeci.analytics_digest.unresolved_top_share` before the email, one point per list:

| `list:` tag | Value |
| --- | --- |
| `clients` | The largest `(user_agent_hash, cf_asn)` share of the day's classified, non-internal views |
| `identities` | The largest `user_agent_hash` share, summed across networks |
| `network_groups` | The largest shared-network group share |

The value is 0 for an empty list. It is `-1` when that list's check could not run: the classes
could not be read, the day has none, or the list read failed. The alert's source insight
(`alert-unresolved-client-share`) takes `abs()`, so a check that did not run fires the alert
rather than passing as a clean day. The threshold is 0.05, the same `UNRESOLVED_CLIENT_ALERT_SHARE`
the job_runs counts use, so the two always agree. The label column names each list above the line, with
"(not checked)" beside a list that did not run. One alert covers the three lists, the way the
cron-failure alert names its jobs. No hash, ASN or network name is in the gauge.

**The email no longer carries it (AECI-2390).** Until 2026-12-07 the email kept the alert as a
bridge: one subject suffix, `· UNRESOLVED CLIENT ABOVE 5%`, and one "Needs you" line per row above
the line. The PostHog alert was applied on 2026-12-06 and first evaluated in production at
2026-12-07 01:18 UTC, so AECI-2390 removed the email copy. The gauges and the `job_runs.detail`
counts are unchanged. The alert names the list, not the client. To find the client, use the
queries in [`POST_LAUNCH_MONITORING.md`](./POST_LAUNCH_MONITORING.md) §3b "Finding the client".
The second trigger catches a client spread over a
residential proxy pool, where no single network crosses. The third catches a program that rotates
its browser name, where no single identity crosses. The three `job_runs.detail` fields above still
record the counts. What to do when it fires is in
[`POST_LAUNCH_MONITORING.md`](./POST_LAUNCH_MONITORING.md) §3b.

**As-built 2026-12-03 (AECI-2364).** The email stopped listing the Unresolved clients behind the
alert. It kept the alert sentence, the subject suffix and a "did not run" line until AECI-2390. A
trigger that cannot be evaluated now shows as `(not checked)` in the PostHog alert's label, through
the `-1` gauge value.

### CI operator alert: the nightly Lighthouse run

A red nightly Lighthouse run alerts a human through Linear and email. It is not a PostHog alert. It is not a registry entry either, because no product event triggers it. `docs/NOTIFICATIONS.md` points here.

The alert runs in the `alert` job of `.github/workflows/lighthouse.yml`, on scheduled runs only. The logic is `scripts/lighthouse-alert.mjs`. `docs/CICD_PLAN.md` §11c covers the triggers and the demo promote gate.

| Nightly result | Linear (team AECI) | Email to `support@aecintegrations.com` |
| --- | --- | --- |
| Red, no open `lighthouse-regression` issue | Files a Bug. Labels `Bug` and `lighthouse-regression`. Assigned to Chris. The title names the failing assertions. The body has the SHA, the run link, a table of failing assertions, and a note that main regressed. | Yes. Links the run and the new issue. |
| Red, an open `lighthouse-regression` issue exists | Comments on it with the SHA, run link and failing assertions. | No. The open issue already told a human. |
| Red, and the Linear step failed | Nothing filed. | Yes, without an issue link. The red is still heard. |
| Green, an open issue exists | Comments "Recovered at `<sha>`, run `<url>`". Never closes the issue. Only when the `success` status was posted on the commit (AECI-2030). | No |
| Green, no open issue | Nothing | No |
| Skipped: main HEAD already passed, or an earlier nightly already alerted on its failure | Nothing | No |

Details a reader needs:

- **"Open" means any state except completed or canceled.** Close the issue when the fix lands and a nightly passes. The next red then files a fresh issue and emails again.
- **The label is created on demand.** If no `lighthouse-regression` label is usable on AECI, the first alert creates it on the team. A missing `Bug` label or assignee logs a warning and files the issue anyway.
- **The two steps are independent.** The email step runs even when the Linear step fails. Either step failing turns the run red with an `::error::` annotation.
- **A run that fails before assertions still alerts.** If `assertion-results.json` is missing, for example because `dev:bound` never booted, the issue says "no assertion results" and points at the run log.
- **Sender.** Email goes from `AEC Integrations <notifications@aecintegrations.com>`, the only verified sender (`docs/email.md`). It uses a Resend idempotency key per run attempt.
- **Secrets.** `LINEAR_API_KEY` and `RESEND_API_KEY` are repo secrets (`docs/CICD_PLAN.md` §7.1). Missing either one fails that step red.
- **Test without sending.** `node scripts/lighthouse-alert.mjs linear --outcome=failure --dry-run --results=<file>` prints every GraphQL payload. `email --dry-run` prints the Resend payload. Unit tests: `scripts/lighthouse-alert.test.mjs`.

### CI operator alert: the nightly accessibility run

A red nightly accessibility run alerts a human through Linear only. It sends no email. Like the Lighthouse alert, it is not a PostHog alert or a registry entry. `docs/NOTIFICATIONS.md` points here.

The alert runs in the `alert` job of `.github/workflows/a11y-nightly.yml`, on scheduled runs only. The logic is `scripts/a11y-nightly-alert.mjs`, which reuses the Linear client of `scripts/lighthouse-alert.mjs`. `docs/CICD_PLAN.md` §11a-quater covers the trigger and the skip rule.

| Nightly result | Linear (team AECI) |
| --- | --- |
| Red, no open `a11y-nightly-regression` issue | Files a Bug. Labels `Bug` and `a11y-nightly-regression`. Assigned to Chris. The title names the failing surfaces. The body has the SHA, the run link, the totals, a table of failing tests, and a note that main regressed. |
| Red, an open `a11y-nightly-regression` issue exists | Comments on it with the SHA, run link and failing tests. |
| Green, an open issue exists | Comments "Recovered at `<sha>`, run `<url>`". Never closes the issue. |
| Green, no open issue | Nothing |
| Skipped: main HEAD already passed, or an earlier nightly already alerted on its failure | Nothing |

Details a reader needs:

- **"Open" means any state except completed or canceled.** Close the issue when the fix lands and a nightly passes. The next red then files a fresh issue.
- **The label is created on demand.** If no `a11y-nightly-regression` label is usable on AECI, the first alert creates it on the team. A missing `Bug` label or assignee logs a warning and files the issue anyway.
- **No email.** AECI-1875 asked for Linear only. If the Linear step fails, the run goes red with an `::error::` annotation, and that red run is the only signal.
- **A failed alert retries the next night.** The suite posts a nightly failure as `(nightly, alert pending)`. The `confirm-alert` job rewrites it to `(nightly)` only after the Linear step succeeds. The skip rule matches only `(nightly)`, so an alert that did not land is sent again on the next scheduled run, even with no new commit.
- **A run that fails before the tests still alerts.** If `a11y-nightly-summary.json` is missing, for example because `dev:bound` never booted, the issue says "No test summary, see the run log".
- **A known failure is not a red.** A test marked with `knownFailure('AECI-<n>', …)` passes while it fails. It goes red, and alerts, only when it starts to pass (`docs/TESTING_STRATEGY.md` §8.4).
- **Secret.** `LINEAR_API_KEY` is a repo secret (`docs/CICD_PLAN.md` §7.1). Missing, the step exits 2 and the run goes red.
- **Test without sending.** `node scripts/a11y-nightly-alert.mjs linear --outcome=failure --dry-run --summary=<file>` prints every GraphQL payload. Add `--dry-run-open-issue` to see the comment path. Unit tests: `scripts/a11y-nightly-alert.test.mjs`.

## Browser search telemetry (`search_performed`)

Search is queried **client-side**, direct to Algolia with the search-only key
injected as `window.__AECI_ALGOLIA__` (`apps/web/src/algolia-bootstrap-inject.ts`),
so its latency and error rate were never a Worker metric. From AECI-174 they were a
Datadog **RUM** action, `aeci.search.query`. AECI-643 re-homed `status` /
`duration_ms` / `results_bucket` onto the **`search_performed` PostHog event**
(including a `status: 'error'` row, without which the search error rate would be
unrecoverable), and **AECI-651 deleted the RUM action and its two Phase-3 dashboard
widgets**. The event is now the only carrier.

Property contract, emit sites and the naming rules live in
[`ANALYTICS.md`](./ANALYTICS.md) §4; the payload type is `SearchPerformedEvent` in
`apps/web/src/app/search/search-controller.ts`, and the shared vocabulary
(`SearchStatus`, `ResultsBucket`, `resultsBucket()`) is
`apps/web/src/app/search/search-telemetry.ts`.

### What the swap changed about the numbers

> **Retired 2026-10-23 (AECI-1460).** The digest no longer reads PostHog. `fetchPosthogTraffic`, the
> `$pageview` line, the browser-starts line and `AutomationExclusion` are gone, and the digest's
> tables filter by the D19 classification record instead. `posthog-query.ts` and
> `posthog-browser-starts.ts` are deleted, so neither the digest nor `?recompute=1` on the overview
> makes a PostHog query. `POSTHOG_QUERY_API_KEY` / `POSTHOG_PROJECT_ID` were retired at AECI-1466:
> no workflow pushes them and `env.ts` no longer declares them. This callout is history.
>
> **The server side now reads PostHog back (AECI-660).** For months this was write-only:
> AECI-239 shipped the instrumentation and nothing consumed it, so the daily digest reported one
> number with no second opinion. `apps/api/src/lib/posthog-query.ts` closes that loop — the 05:00
> digest runs one HogQL query for the reported UTC day, scoped to the env's own `$host`, and prints
> the result **beside** the D1 figure.
>
> The pair matters because the two sources fail in opposite directions. `page_views` is written
> server-side on every full-document load including cache hits, so a crawler that never runs
> JavaScript still counts: an **upper bound**. (Since AECI-741 that raw figure is no longer the
> email's headline — the headline is the count remaining after the automation filter, and it sits
> *between* this upper bound and the PostHog floor.) PostHog fires only when JS runs *and* the visitor
> consented, so a real person who declines is invisible: a **lower bound**. On 2026-08-23 the digest
> said "48 human views"; PostHog saw **5 pageviews from 1 person**, and those five were the operator's
> own session, which the digest had already excluded.
>
> **History: this describes the email before AECI-2364, which removed the products and sources tables.**
>
> **One population per email (AECI-747).** The headline is `raw − flagged`, and since AECI-747 the
> "Most viewed products" and "Traffic sources" tables exclude the SAME flagged clients — the
> `AutomationExclusion` the cron hands `collectAnalyticsMetrics`. Before that the email led with a
> filtered number over unfiltered rows, and on 2026-08-30 showed a bot-driven page as the day's top
> product. The exclusion predicate is the exact complement of `swarm-detection.ts`'s
> `countFlaggedViews`, and is NULL-safe on purpose: a row with a null UA hash AND a null ASN counts
> in the headline, so it must survive the tables too.
>
> **Three axes since AECI-744**, not two: the exclusion carries `verdicts` alongside `uaHashes` and
> `asns`, because `client_verdict IN ('inconsistent','non-browser')` now flags a row on its own with
> no view floor. It is passed unconditionally — the union count always includes the verdict matcher,
> so the complement must too — and it repeats the same NULL-safe `IS NULL OR NOT IN` shape, because
> every row written before 2026-08-26 has a NULL verdict and counts in the headline. **The admin panel still passes no exclusion**,
> so `/admin/overview` top-products remain unfiltered — a known parity gap, not a second definition.
>
> Pure transport, like `cloudflare-analytics.ts`: it never throws, and every failure path returns a
> structured `{ ok: false, reason }` that the email renders as "unavailable". It must **never** report
> a `0` on failure — a fabricated zero beside a real count reads as a finding rather than as missing
> data, which is the specific way this kind of pairing goes wrong. Needs `POSTHOG_QUERY_API_KEY`
> (a **personal** `phx_` key scoped to `query:read`, API Worker only) + `POSTHOG_PROJECT_ID`; absent,
> the digest is byte-identical to what it sent before, plus one note. Outcomes are recorded in the
> `job_runs` detail (`posthogPageViews` / `posthogPeople` / `posthogSkipped`) so a join that silently
> stops running is visible without diffing emails.

**How it loads (cache-neutral, opt-in).** The SSR Worker inlines the public config as
`window.__AECI_POSTHOG__ = {key, host}` before `</head>` (`posthog-bootstrap-inject.ts`)
— deployment-env-only, so it's safe to cache (§9.1a). In the browser, the `Analytics`
service loads `posthog-js` (dynamic import) and calls `posthog.init()` **only after the
visitor accepts the consent banner** (`consent-banner.ts`); Do-Not-Track is honored as a
hard decline (no load, no banner). The banner is held off `/auth/terms`
(`bannerHeldOn`, AECI-1637, 2026-11-20) so the Terms tick box has the one "Accept". An
undecided visitor there stays undecided, so nothing loads, and the banner returns on the next
page. Init uses `capture_pageview: 'history_change'` (auto
pageviews incl. SPA navigations), `autocapture: false`, and
`disable_external_dependency_loading: true` (so the CSP `script-src` stays untouched —
only the two `connect-src` PostHog US hosts are needed).

Three differences are permanent and are the reason a pre-AECI-651 search chart does
not line up with a post- one:

1. **Consent.** The RUM action was consent-independent and saw *every* search;
   `search_performed` is Tier 3 and sees the **consented slice only**. Search volume
   read from PostHog is a funnel, not a census. `docs/ANALYTICS.md` §5 is the general
   statement of this rule; this is the one place the migration changed what a number
   *means* rather than where it lives.
2. **One event per search, not per index.** RUM emitted once per index. The event
   fires once per search and carries `results_products` / `results_vendors`, which
   answer the question RUM's `index` dimension answered ("which entity type did this
   query find?") without turning one search into two events (spec §8.10). Residual:
   `duration_ms` is the root (products) index's `processingTimeMS` rather than
   per-index, and RUM's `integrations` value has no successor — `/search` never
   queried that index.
3. **The header autocomplete has its own event.** It had no PostHog emit, only the
   RUM one, so deleting the RUM leg left it dark from AECI-651 until AECI-717. It now
   emits `autocomplete_searched` (`docs/ANALYTICS.md` §4), Tier 3 like
   `search_performed`. Its `duration_ms` is the client round-trip, not Algolia's
   `processingTimeMS`, so the two latency tiles are not on one scale.

Four insights on the PostHog Search dashboard are sourced from `events` rather than
`posthog.metrics`: the two re-homed `search-browser-*` tiles and the two
`autocomplete-browser-*` tiles (AECI-717).

## The browser plane (AECI-239 → AECI-643)

**The product-event catalogue is not here.** It lives in
[`ANALYTICS.md`](./ANALYTICS.md) §4, with the naming rules, the privacy rules, the
activation funnel, identity/groups and feature flags. This section covers only the
*operational* half of the browser plane — the part that answers "is it healthy" —
and the loading mechanism both halves share.

**Three tiers, one client** (spec §3.3 / decision D2, implemented in AECI-643):

| Tier | Runs for | Carries | Persistence | Consent |
|---|---|---|---|---|
| **1 — server** | always | Worker logs, all metrics, §26.5 audit forwards, cron heartbeats, promote-job events, deploy markers | n/a | no concept of it |
| **2 — browser operational** | **every visitor, DNT/GPC included** | `$exception`, `$web_vitals`, `app_started` | **memory only** — no identifier, no localStorage, no cookie | not gated |
| **3 — product analytics** | consented visitors only | `$pageview` + the event catalogue, `identify`, groups | localStorage | banner-gated; DNT/GPC are a hard deny |

Tier 2 is the direct replacement for the consent-independent Datadog RUM it retired,
and that equivalence is the whole justification for running it un-gated: it is
operational telemetry with no identifier attached, which is opt-out-exempt in normal
practice, and it is disclosed in the privacy policy. Tier 3 **upgrades the same
client in place** on consent, so the anonymous id and queued state carry across
rather than being re-minted.

Two operational consequences of Tier 2's anonymity, both accepted:

- **Error counts are occurrence counts, not affected-visitor counts.** Each page
  load gets a fresh anonymous id because nothing persistent is written. There is no
  "3 users hit this" number pre-consent and there will not be one.
- **`respect_dnt` is deliberately `false`, and that is not a loosening.** Verified
  against `posthog-js` source: with `respect_dnt: true` a DNT browser resolves to
  DENIED → `isOptedOut` → `capture()` returns early, which drops **every** event on
  the instance including `$exception` and `$web_vitals` — exactly what D2 forbids.
  DNT/GPC gating lives in `consent.ts`, where it governs the product slice only.
  Do not set it back.

**`PosthogErrorHandler` is the load-bearing piece,** not `capture_exceptions`.
Angular swallows application errors before `window.onerror`, so autocapture alone
reports almost no application errors; the Angular `ErrorHandler` → `captureException`
path is what actually delivers them (and it still `console.error`s). It is also the
path that is **not** blocked by the remote-config gate — see that section above.

**A chunk-load failure is reported and then recovered (AECI-1493).** A deploy deletes
the previous build's hashed chunks, so a tab opened before it fails its next lazy route
or `@defer` block (`NG0750`, or the browser's "Failed to fetch dynamically imported
module"). `PosthogErrorHandler` still captures the `$exception`, so the PostHog issue
stays the regression signal. It then asks `AppUpdateService` to compare the page's
build stamp with `GET /_version`, which shows the "new version" banner when they
differ. A failed route chunk is handled by `withNavigationErrorHandler` instead: it runs
the same check and makes the navigation a full page load only when a new build is
confirmed. That confirmation is the loop guard, so nothing is written to browser
storage. Expect a short burst of these after each deploy from tabs that were open
across it. The same messages also come from fetches the visitor's side aborted (a
frozen tab), so a match alone does not prove a deploy.

**Exceptions from browser-injected scripts are dropped before send.** Some browsers
inject their own script into every page. Brave on iOS injects a wallet shim that runs
`window.ethereum.selectedAddress = undefined` and throws on a page with no wallet
provider. Its frame points at our page URL, line 1, so PostHog files it as an in-app
error. The `before_send` hook runs `dropInjectedScriptExceptions` from `posthog-exception-filter.ts` first. It drops an
`$exception` event only when every exception in it matches a listed injected-script
pattern. Add a pattern only for an error proven to come from injected code.

**A masked cross-origin "Script error." is logged, not reported.** A browser hides the
detail of an error thrown by a script from another origin. `window.onerror` gets an
`ErrorEvent` that says only "Script error.", with no file, line or stack. Our one
cross-origin script is Cloudflare Turnstile's `api.js`. Browser extensions and Brave's
shields scripts raise the same event. It reaches PostHog by two paths, and each has a
filter. Angular's `ErrorHandler` path: `isMaskedCrossOriginError` in
`posthog-error-handler.ts` skips `captureException` and still logs to the console.
PostHog's own `window.onerror` wrapper (from `capture_exceptions`): `dropMaskedScriptError`
in `posthog-exception-filter.ts` drops the synthetic, frameless exception in `before_send`.
An error that names its file or carries stack frames still reports.

**The self-contained bundle is deliberate.** `posthog-js/dist/module.full.no-external`
is imported rather than the default ESM entry, because the default lazy-loads
web-vitals and the exception-autocapture wrappers from PostHog's CDN — which
`disable_external_dependency_loading: true` refuses and `script-src` would block
anyway, so `$web_vitals` would simply never fire. The alternative was opening
`script-src` to a third-party origin, overturning AECI-239's documented decision to
keep it closed. Measured cost on a real production build: 61,450 B → 131,483 B
brotli on a **post-hydration lazy chunk**; the initial bundle total is unchanged.
Reversible in one import line.

**How it loads (cache-neutral).** The SSR Worker inlines the public config as
`window.__AECI_POSTHOG__ = {key, host}` before `</head>`
(`posthog-bootstrap-inject.ts`) — deployment-env-only, so the response stays
visitor-state-neutral and safe to cache (§9.1a). **This injection stays** and is the
one place AECi deliberately diverges from the sibling repo's migration (§3.2 / O2):
AECi promotes **one build by SHA** across staging → demo → prod, so the artifact
carries no tier knowledge — only the Worker does. A committed per-tier constant in
the bundle would be wrong on two of the three tiers. `__AECI_DD__` is injected the
same way and is deleted at AECI-651; `__AECI_POSTHOG__` is not.

**Dimensions on every event.** `locale` + `theme` ride everything, registered as
super-properties in the `loaded` callback before anything is captured. `theme` is
always `light` (dark removed in AECI-226; the Stage 2 reintroduction was dropped —
`STAGE_2_SPEC.md` §9) but the dimension is still emitted so the schema stays stable if
dark is ever revisited.

**Region is pinned to US.** `POSTHOG_HOST` defaults to `https://us.i.posthog.com`;
the static CSP `connect-src` allowlists `us.i.posthog.com` + `us-assets.i.posthog.com`.
Switching to EU is a code change — the host default **and** the two CSP hosts, since
the CSP is static and cannot read per-env config.

**Session replay is off** (D5), in the client config *and* at the project level.
Enabling it is a separate privacy review, not part of this migration.

## Credentials

`docs/environments.md` is the authoritative secret matrix; this table is the
observability-shaped view of it.

### PostHog

| Credential | Used by | Where it lives | Notes |
|---|---|---|---|
| **PostHog Worker secrets (emit path)** | — | **nowhere. There are none.** | **Read this row rather than skipping it — the absence is a design property, not an omission.** All three PostHog intakes (OTLP logs, OTLP metrics, event capture) authenticate with the publishable `phc_` project token, so Worker telemetry secrets went **4 → 0** with the migration. The READ path held one, `POSTHOG_QUERY_API_KEY` (a `phx_` personal key), for the AECI-660 digest join. AECI-1460 removed the join and AECI-1466 retired the secret. Beyond that, a Worker-side PostHog personal key is a design change, not a provisioning step. |
| `POSTHOG_PROJECT_KEY` | Worker runtime (logs + metrics + events) **and** the browser | **Committed per-env `vars` entry in both `apps/web/wrangler.jsonc` and `apps/api/wrangler.jsonc`** | Publishable `phc_` token. Was the CI-pushed secret `POSTHOG_KEY`; AECI-640 made it a committed var. Treating it as a secret bought nothing — the SSR Worker renders it into the served HTML on every page — and cost the weeks-dark prod analytics of AECI-326, where the push step ran, the secret was absent, and the warn-and-skip said so only in a log nobody read. A committed var has **no provisioning step to forget**, and local dev gets telemetry for free. Per-tier value follows the D4 topology: local/staging/demo → `aec-integrations-dev` (**525793**), production only → `aec-integrations` (**354071**). Absent → the whole transport no-ops (invariant 3). |
| `POSTHOG_HOST` | both Workers + the browser | Wrangler `vars`, per env | `https://us.i.posthog.com` — the **ingest** host. `us.posthog.com` (no `.i`) is the management API used by annotations and `apply.sh`; swapping them yields a confusing 404, which is why the marker script carries two separate host variables. Defaulted in code when unset. |
| `POSTHOG_CLI_API_KEY` | **CI + operator only** — source-map upload, the deploy-marker annotation leg, `apply.sh`, the liveness sweep | GitHub secret + operator keychain. **Never a Worker secret** — a personal key reaches the whole org | Personal `phx_` key. **One key needs the union of scopes**: insight write · dashboard write · alert write · project read · **query read** (the sweep) · **error tracking write** · **organization read** (the last two are source-map upload, §8.3 — §7's original list missed them). Optional + fail-open everywhere: absent, source maps are still *deleted* before deploy (the safety property survives), the marker's queryable `deployment` event still ships on the publishable token, and the liveness sweep exits **2** — "unchecked", which is not a pass. `apply.sh` also reads it as `POSTHOG_PERSONAL_API_KEY`; it cannot read the GitHub secret, so an operator running it locally must export the value separately. **Provisioned as a GitHub repo secret 2026-09-04** — the annotation leg and the liveness sweep are live from their next run, and source-map upload is live on all four deploy paths (`promote-to-prod.yml` gained its missing step the same day — `CICD_PLAN.md` §9.1a). |
| `POSTHOG_CONFIG_VERIFY_KEY` | CI only, the daily config check (`posthog-config-verify.yml`, AECI-1958) | GitHub secret. **Never a Worker secret** | Personal `phx_` key with **read scopes only**: project read, dashboard read, insight read, alert read. Kept apart from `POSTHOG_CLI_API_KEY` so a check that should only read cannot write. Absent, the check exits **2** and shows red. **Not provisioned yet**: Chris creates the key and the secret. |
| `POSTHOG_PROJECT_ID_PROD` / `_NONPROD` | CI (marker annotation, liveness sweep, `apply.sh`) | Repo **variables** | `354071` / `525793`. **Not set** — the workflows fall back to those literals, so this is a repoint convenience rather than a prerequisite. |
| `POSTHOG_KEY_STAGING` / `POSTHOG_KEY_PRODUCTION` | — | GitHub secrets | **Now unused.** Deleting them is an operator step (§8.7). |

**Why there is no browser-specific credential row.** There isn't a second token:
the browser and both Workers use the same publishable `POSTHOG_PROJECT_KEY`, which
is why the SSR bootstrap injection (§3.2) can hand it to the client directly.

## Deploy markers

Every deploy path emits a best-effort PostHog marker. It cannot fail a deploy:
`scripts/ci/posthog-deploy-marker.sh` always exits 0 and every skip prints a GitHub
`::warning::` that lands on the job page rather than only in the log body — the
AECI-326 failure mode in reverse. (A second, Datadog `/api/v1/events` marker fired
alongside it until AECI-651 deleted it.)

The PostHog marker has **two legs, and one of them works without any operator step**
(§8.6):

| Leg | What it is | Auth | Works today? |
|---|---|---|---|
| Project **annotation** | the vertical line PostHog draws across every insight — what makes "the p95 stepped up at 14:02" readable at a glance | personal `phx_` (`POSTHOG_CLI_API_KEY`) + a numeric project id, via the **management** host `us.posthog.com` | **Yes** — the key was provisioned 2026-09-04; it warn-skipped before that |
| `deployment` **event** | the annotation is decoration; the event is *data* — what a HogQL query joins against to answer "which deploy introduced this error" | publishable `phc_`, via `POST /capture/` on the **ingest** host | **Yes**, including on forks |

The event carries `env` / `service` / `version` / `deploy_kind` and was verified
live arriving with all four intact. `deploy_kind` is one of
`deploy` | `promote` | **`auto_rollback`** — the prod rollback path in
`promote-to-prod.yml` emits its own marker with `auto_rollback`, and the script
switches the annotation emoji for it, because **an auto-rollback is an incident
marker, not a release marker** and a HogQL query needs to be able to separate the
two. It also sets `$process_person_profile: false`: a deploy is not a user, and
minting a person per deploy would corrupt every person-linked view.

## Applying dashboards and alerts

Neither plane is Terraform-managed.

### PostHog (`observability/posthog/apply.sh`)

```bash
export POSTHOG_PERSONAL_API_KEY=phx_...       # or POSTHOG_CLI_API_KEY
./observability/posthog/apply.sh --dry-run    # plan only; no key needed
./observability/posthog/apply.sh              # apply
./observability/posthog/apply.sh --verify     # read-only drift report
```

Dashboards + insights go to **both** projects; alerts go to **production only**.
The applier is idempotent by stable key, preflights every optional scope and reports all
misses at once, completes the run before reporting failures (with a per-project
summary), and runs on stock macOS bash 3.2. An alert has no tag in PostHog, so it is found
by the insight it reads (AECI-1456). Apply and `--verify` report a second alert on one
insight as `DUPLICATE`, and a live `AECi —` alert that matches no entry as `ORPHAN`.
Neither is deleted. Delete it by hand.

**Fix drift in the JSON and re-run — never in the UI**, because the next run will
not know. `--verify` reports a live query that no longer matches the committed one.
That holds for alerts too. An existing alert has its name, subscribers, cadence, on/off
state, condition, threshold and query config reconciled, and `--verify` reports a live
threshold that differs from `alerts.json` as DRIFT (AECI-1667). Change a threshold in
`alerts.json` only.
That is the opposite of the Datadog convention below, and the inversion is
deliberate: Datadog's objects were authored in the UI and exported for record, which
is why "the live monitor is source of truth" appears there and not here.

Two things `apply.sh` deliberately does not do, each with a recreate recipe printed
instead of a guessed API call: **tile layout** (positions carry no contract, and
pinning them would make every cosmetic tweak a repo change) and **non-email alert
delivery** (`subscribed_users` is the only channel wired; Slack/webhook delivery is
a separate `cdp-functions` object, and AECi has no Slack). Both are numbered manual
steps in `observability/posthog/README.md`.

#### Scheduled config check (AECI-1958)

`.github/workflows/posthog-config-verify.yml` runs `apply.sh --verify` every day at 01:35 UTC,
and on demand from the Actions tab. It compares the committed JSON with both projects and goes
red on any `MISSING`, `DRIFT`, `DUPLICATE` or `ORPHAN` line. Before it, a committed alert could
sit unapplied for weeks and nothing said so.

It never writes. `apply.sh` branches on the mode before every write. Its `api()` helper also
refuses any request other than `GET` outside apply mode, as a backstop.
`scripts/posthog-apply-verify.test.mjs` pins both. Applying stays a manual step.

It reads the secret `POSTHOG_CONFIG_VERIFY_KEY`, a personal `phx_` key with read scopes only:
project, dashboard, insight and alert read. It does not reuse `POSTHOG_CLI_API_KEY`, which can
write. Without the secret the job exits 2 and shows red, because an unchecked config is not a
pass.

A red run names each object and what differs. Fix the JSON if it is wrong, then run `apply.sh`.
Delete a `DUPLICATE` or `ORPHAN` alert by hand.



## Post-deploy pipe verification

Run this after a deploy that touches telemetry, and after any operator step that was
supposed to un-block a pipe. The results recorded beside each check are what the
**live pass on 2026-08-24** actually returned (spec §8.9), not what was expected —
where a check has never passed, the reason is named so you do not re-debug working
code.

**Generate traffic first:**

```bash
TELEMETRY_TRAFFIC_GEN=1 PLAYWRIGHT_BASE_URL=https://<staging-url> \
  pnpm --filter @aeci/web exec playwright test e2e/traffic-gen.spec.ts
```

~20 representative pages (static / index / browse / detail), twice. Under native
Workers Cache the **first pass is a MISS (the Worker runs → one datapoint in each
vendor)** and the **second pass is a front-of-Worker HIT that skips the Worker** — so
pass 2 adds no second datapoint anywhere. Confirm the HIT via the
**`Cf-Cache-Status: HIT`** response header instead (staging, demo and production, where
`cache.enabled` is on).

| # | Check | Status as of the last pass |
|---|---|---|
| 1 | **Worker metrics reach the intake.** `POST /i/v1/metrics` → 200 | ✅ repeatedly. PostHog Metrics is alpha and has **no read tool**, so "split by `endpoint`" is not verifiable from a terminal — the intake accepting is the available evidence, and the dashboard is where you see the split |
| 2 | **Worker logs filtered by `service.name`** (`aeci-api` / `aeci-web`) with `env` + `version` | ✅ both Workers. All nine resource attributes arrive complete, `version` = the real `COMMIT_SHA`. The AECI-103 gated `ssr.render` log ported as-is and fires |
| 3 | **A §26.5 audit forward is visible as a PostHog log.** Trigger an audit-bearing write (e.g. a review submit) | ⚠️ partial — local tracing showed outbound `fetch` spans to `us.i.posthog.com/i/v1/logs` returning 200, which is the mechanism, but no audit-bearing write was triggered in that pass. **Re-run this one** |
| 4 | **Browser Tier 2 pre-consent:** `app_started` + `$web_vitals` fire before consent; nothing persistent is written; `$pageview` is absent; a DNT/GPC browser still emits Tier 2 | ✅ for `app_started` (twice, pre-consent, with a stored `denied` decision, carrying `locale`/`theme`), ✅ zero PostHog keys in `localStorage`/`sessionStorage`, ✅ `$pageview` correctly absent. ❌ `$web_vitals` — **blocked by the remote-config gate, not by the code** |
| 5 | **Angular error capture** via the dev-only bench-route throw button | ✅ an uncaught error through Angular's global listener → `ErrorHandler` → `captureException` arrived as `$exception`. The bench button is correctly **absent** from the production bundle (verify the marker string is gone from `dist/`), so the global-listener path stands in for it there. Devtools-console throws are not a substitute |
| 6 | **Source maps:** prod stack unminified; every chunk `Uploaded` under Symbol sets; **zero** `sourceMappingURL` comments in served JS | ✅ 122 `.map` emitted, 0 `sourceMappingURL` in served JS, 0 `.css.map`; the skip path deleted all 122 maps while leaving the 122 chunks |
| 7 | **A promote run:** kick-off + job metrics and the `job_failed` / `partial_skipped` / `replay_detected` log paths visible | ❌ not run — needs `REVIEW_APP_TOKEN`, absent from local `.dev.vars` |
| 8 | **The liveness sweep drill:** simulate a missing heartbeat, watch the workflow fail red | ✅ drilled against a stub speaking the real query envelope — fresh → exit 0; missing → exit 1; stale → exit 1; PostHog 5xx / no key → exit 2 |
| 9 | **An email/side-effect pipe:** trigger one; the metric and any mirrored event arrive with the expected `outcome` + `template` | ❌ not run **deliberately** — local `.dev.vars` holds a live Resend key, so triggering it sends real mail |
| 10 | **`pnpm dev:agent` boots and serves an SSR 200** — separately from `pnpm build` (the pnpm strict-layout trap: a green build does **not** prove dev resolves) | ✅ SSR 200, `/api/health` 200, `__AECI_POSTHOG__` injected with the committed key (`__AECI_DD__` was still injected at the time of this pass; AECI-651 removed it) |

**The fan-out was proven end to end during the dual-run.** In one run, a single set of
call sites produced `us.i.posthog.com/i/v1/{logs,metrics}` → **200** *and* the two
Datadog intakes → **202**, concurrently — which is the evidence that the PostHog leg
carried everything the Datadog leg did before AECI-651 removed the latter.

**Harness note for whoever re-runs check 4.** `posthog-js` batches captures and
flushes on the visible→hidden transition. An automation tab that was *never* visible
never makes that transition and its timers are throttled, so events sit in the queue
and the check looks like a failure. Dispatch a `pagehide` event on `window` to force
the flush.

**What to look at.** `aeci.page.render.duration_ms` (split by `cache_status` — expect
`MISS` only — and `route_class`), `aeci.api.query.duration_ms` (split by `endpoint`),
`aeci.cache.purge`. The dashboards should show data on the render / API / error-rate
/ purge widgets; the HIT-rate slot is a note pointing at the Cloudflare Workers
observability dashboard (WC-8). With one vendor there is no cross-check any more, so
a metric that is simply *absent* is the finding — see check 1 on why "the intake
accepted it" is the strongest available evidence for the metrics plane.

## Known limitations

Stated here rather than discovered later. Each is a real cost of the migration, and
each was accepted with its eyes open (spec §3.8).

- **Alert cadence is hourly.** Four Datadog monitors evaluated at 5–15 minutes;
  every PostHog alert evaluates at 1 hour. `every_15_minutes` needs the Boost
  add-on and `real_time` needs Scale/Enterprise. **The Worker error-rate alert
  (5 min → 1 h) is the single largest degradation in the migration.** The escape
  hatch, if it bites, is PostHog's log-alert type — 5/10/15/30/60-minute windows,
  no add-on, max 20 per project — written up as manual step 4 in
  `observability/posthog/README.md`.
- **There is no `notify_no_data`, at any PostHog tier.** Absence detection is a CI
  sweep, which means **absence detection now depends on GitHub Actions
  availability** — a dependency the old model did not have. Mitigations: the
  per-cron windows carry margin for the sweep's own lateness, and `job_runs` +
  `/admin/system` + the two daily digests are an independent second record.
- **PostHog Metrics is alpha, and AECi leans on custom metrics far harder than the
  sibling repo that ran this migration first.** The entire cron-health model is
  custom metrics. There is no read tool for the metrics plane, and the insight
  builder is unsettled — which is why every insight here is HogQL over a table
  rather than a UI chart. The dual-run window and the independence of `job_runs`
  are the two mitigations; both are deliberate.
- **No APM, no distributed tracing.** None was ever provisioned in Datadog either,
  so nothing was lost in the swap — but PostHog has no answer here, so this is the permanent
  state rather than a gap awaiting a fix. `trace_id` in the API error envelope is a
  `crypto.randomUUID()`, not an APM span id. Local `wrangler dev` OTel tracing is
  unaffected (`docs/local-tracing.md`).
- **Server-side feature-flag checks cost a network round-trip per call.** Local
  evaluation is genuinely unavailable rather than unimplemented: it would require a
  personal API key inside the client, and that must never become a Worker secret.
  See `ANALYTICS.md` §10.5.
- **Browser search telemetry is consent-scoped.** The RUM action saw every search;
  `search_performed` sees the consented slice. The only place the migration changed
  what a number *means* — see "Browser search telemetry" above.
- **`$web_vitals` and exception *autocapture* are gated on project settings**, not
  code. Manual `captureException` is not gated. See "The remote-config gate".
- ~~**Field Core Web Vitals currently live only in Datadog RUM.**~~ **Resolved
  2026-08-26** — the project toggle was flipped on both projects, so `$web_vitals`
  now flows to PostHog on every tier and this is no longer a hole blocking the
  AECI-651 Datadog deletion. (It was the one signal where deleting Datadog before
  flipping the toggle would have left a real gap.)
