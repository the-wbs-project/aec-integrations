# Post-launch Monitoring Runbook

**Version:** 1.1 · **Date:** 2026-08-24 (v1.0 2026-07-11) · **Owner:** Chris ·
**Issues:** AECI-279 (Phase 8.1); reworked for the dual-run by AECI-648 (§AW7 of
`POSTHOG_MIGRATION_SPEC.md`); daily and weekly checklists rewritten for the live surfaces by AECI-2366 (2026-12-03)

The repeatable **daily / weekly** procedure for watching real production traffic and stabilizing.
This is the *operate* companion to the record docs:

- [`OBSERVABILITY.md`](./OBSERVABILITY.md) — the metric **catalogue**, the pipes, dashboards, and alerts (what each signal is).
- [`docs/runbooks/alerts.md`](./runbooks/alerts.md) — the **incident** response guides (what to do when an alert fires), and the alert → runbook index.
- [`.github/workflows/launch-checks.yml`](../.github/workflows/launch-checks.yml) — the weekly run of the **launch signals** (§2 item 1).
- [`ANALYTICS.md`](./ANALYTICS.md) — the **product** side: event catalogue, funnels, identity, flags.
- [`ANALYTICS_BASELINE.md`](./ANALYTICS_BASELINE.md) — the traffic/signup/CWV **numbers** procedure.
- [`POST_LAUNCH_HEALTH_REPORT.md`](./POST_LAUNCH_HEALTH_REPORT.md) — the dated **health-report log** this procedure feeds.

## Which console you are reading

The consoles are not interchangeable. Name the one a number came from before you write it into a
health report, or the report will mix a census with a funnel.

| Surface | Authoritative for | Not authoritative for |
|---|---|---|
| **PostHog** (`aec-integrations`, **354071**, production only) | The eight dashboards and the alerts in `observability/posthog/`, person-linked logs (`posthogDistinctId`), `$exception` grouping, deploy `deployment` events, and the product funnels in `ANALYTICS.md` | Anything consent-gated read as a census. Never read a production number off the non-production project (525793) |
| **`/admin/*`** (`job_runs`, `page_views`, `metrics_daily`) | Scheduled-job run records, the consent-independent traffic count, D1 footprint | Absence ("it never ran" writes no row, by construction) |
| **The CI liveness sweep** (`posthog-liveness-sweep.yml`, every 3 h) | Scheduled-job **absence**, across every job in `observability/posthog/project-config.json` (a job production has not run yet prints `PENDING` until its `activeFrom`, `observability/posthog/README.md`) | Anything about *why* a job failed |
| **Cloudflare** (Workers observability, Security → Events) | Edge cache HIT rate, absolute request volume, per-IP WAF detail | Application-level anything |

---

## 0. Precondition — is telemetry actually flowing?

**Run this when a PostHog number looks wrong, and after a deploy that touched the browser
bootstrap.** It is not a daily step: it has passed since 2026-08-24, and the daily checklist (§1)
does not repeat it (AECI-2370). The browser global injects only when its Worker config exists.

```bash
curl -s https://www.aecintegrations.com/ | grep -oE '__AECI_POSTHOG__'
```

- **Printed** → the PostHog snippet is injected. This is the current state. Since **AECI-640**
  `POSTHOG_PROJECT_KEY` is a committed wrangler var, not a secret, so no operator step can leave
  it out.
- **Not printed** → a deploy regression in the PostHog bootstrap inject. Treat it as a defect.
  Server-side signals are unaffected and still valid: Worker metrics and logs, and the
  `page_views` and `mailing_list` tables in D1. `/admin/audience` (AECI-586) keeps signup volume,
  churn and campaign attribution readable.

The Datadog global `__AECI_DD__` was removed with Datadog in AECI-651. Its absence is correct.

### 0a-bis. `app_started` is the browser-side liveness precondition (AECI-870)

> **Retired 2026-12-17 (AECI-2568).** The client no longer sends `app_started`. The Privacy Policy
> allows only error reports and performance measurements before consent. The rule below still
> holds, with a different signal. Read D1 `page_views.browser_evidence` instead. A row with `ran` or
> `interacted` means our page script ran in that browser (AECI-1713). Zero such rows on a day with
> full-document arrivals is the defect. Privacy-signal rows and held regions carry NULL there, so the
> check covers the rest of the traffic only. The rest of this section is history.

**The `curl` in §0 answers "is the PostHog snippet injected". It cannot answer "did
the bundle actually execute in a real browser".** `app_started` does, and since
AECI-870 the 05:00 digest reads it back and prints it as **"browser starts"** beside
the consented `$pageview` figure.

> **As-built 2026-10-23 (AECI-1460):** the digest and `/admin/overview` no longer read or print
> browser starts or the `$pageview` figure. The rule below still holds. Read `app_started` in
> PostHog directly. The "Browser starts: unavailable" paragraph at the end of this section is history.

**The rule: zero browser starts on a day that had full-document arrivals is a
defect, not a quiet site.** D1 counts an arrival when the SSR Worker serves the
document; `app_started` fires only when the JavaScript bundle boots. The two
disagreeing in that direction means one of three things, in rough order of
likelihood:

1. **A broken or unshipped bundle** — a deploy regression in the browser entry
   point. Check `GET /_version` against `/api/version` first (AECI-92); a stale SSR
   Worker is the usual cause.
2. **A blocked collector** — the client posts straight to `us.i.posthog.com` with
   no reverse proxy, so anything that blocks that host silences every browser.
   Verify from a clean profile before blaming the code.
3. **Genuinely no browser traffic at all**, i.e. every arrival that day was a
   crawler or a proxy pool. That is a real and reportable finding, and it is the
   reading the digest exists to make visible.

**What a non-zero number does and does not license.** It licenses "the bundle
runs". It does **not** license a person count — Tier 2 uses memory persistence, so
persons ≈ starts — and it does not license "these were humans", because a real
headless browser produces a start. Never subtract it from, or add it to, the
unresolved-origin headline: the populations overlap and one of them is not
consent-gated.

**Two boundaries to hold when reading the series.** The event has **zero
production rows before 2026-09-07** (it arrived with the Stage 2 promote), so any
comparison across that date measures the deploy rather than the traffic. And the
figure is silenced entirely by a tracker blocker, so it is a floor with an
unmeasured gap rather than a census.

If the digest prints *"Browser starts: unavailable"* instead of a number, the read
itself failed and the reason is in the parentheses — `posthog_credentials_missing`
(the `phx_` `POSTHOG_QUERY_API_KEY`), `posthog_http_*` (a vendor outage), or
`admin_lookup_failed` (D1). That is a missing check, not a passing one, and it is
the same fail-open posture as the `$pageview` join beside it.

### 0a. Two operator toggles gate PostHog signals that the code cannot

**Neither is a code problem and neither will be fixed by a deploy.** Until they are
flipped, do not chase the missing signal (`OBSERVABILITY.md` → "The remote-config
gate"):

- **Web vitals** must be enabled in **project settings** on both projects.
  `posthog-js` fetches `/array/{token}/config` on init and that response **overrides**
  the client's `capture_performance: { web_vitals: true }`. So `$web_vitals` does not
  fire yet. This is the one
  signal where letting AECI-651 run before the toggle is flipped would leave a real
  hole.
- **Error tracking (exception autocapture)** must be enabled on both projects too.
  **Manual capture is not gated** — `PosthogErrorHandler` → `captureException` already
  delivers `$exception` events — so the browser error path works; it just has no
  Error Tracking console to read it in until the toggle is on.

### 0b. Is the server-side plane still *complete*? (AECI-868)

**The `curl` above answers "is the browser plane injected". It cannot answer "are the
D1 rows still carrying what they used to carry" — and that is the failure that
actually happened.** From 2026-09-07 to 2026-09-11, production wrote every
full-document arrival into `page_views` with NULL `cf_asn` / `cf_country` /
`cf_colo` / `cf_as_organization` / `tls_version` / `http_protocol`. Nothing errored,
the row count was normal, and the digest kept arriving. A cache-gateway change had
replaced `request.cf` on the SSR loopback instead of merging into it
(`CACHE_STRATEGY.md` §4a.1). Four days.

**The precondition is now a data-quality check, not a morning command.**
`arrival_cf_coverage` (severity `error`, `apps/api/src/lib/data-quality.ts`) runs in
the 04:00 UTC suite and fails when full-document arrivals exist in the last 24 h and
fewer than **95%** of them carry a `cf_asn`. It passes when there were no arrivals —
an empty night is not a defect. Read it on **`/admin/system`** with the rest of §1
row 1; it needs no separate step.

**Why this belongs in §0 rather than only in the checklist.** Every traffic number
this runbook tells you to read — the human/bot split, the swarm and ASN-rotator
groupings, the AECI-683 operator-pair retro-join, the §9.8 `(user_agent_hash,
cf_asn)` visitor definition — takes `cf_asn` as an input and treats NULL as *no
evidence* rather than as an error. So a failing `arrival_cf_coverage` invalidates the
day's traffic figures rather than merely annotating them: **stop reading the numbers
and fix the pipeline first.** A day that failed this check is not comparable with one
that passed, and no later re-run can recover it — the columns are not reconstructable
from D1.

**The lead-capture write has its own tripwire, and it is weaker on purpose (AECI-876).**
Cloudflare context reaches D1 down two independent paths. The one above is the SSR
arrival write into `page_views`. The other is `POST /api/subscribe`, which fills seven
`mailing_list` columns from the trusted `LANDING_CF_HEADERS` the SSR Worker sets — and
nothing checked that they arrived. `landing_cf_coverage` (severity **`warn`**) now does,
probing `mailing_list.asn` over a **30-day** window, passing below a **10-row** minimum,
and failing under a **0.90** floor. Read it on `/admin/system` beside its sibling.

Three differences, and each one costs something you should know about. It is **`warn`, so
it never alerts** — the only reader of `mailing_list.asn` is the `/admin/audience` ASN
breakdown, so a failure is a lost attribute rather than an invalidated day, and §1 row 1 routes WARN to the dashboard and
the digest only. The **window is thirty days with a row minimum**, because `mailing_list`
is deduplicated by email and a day's signups are not a denominator a ratio can stand on;
the floor and the minimum below were chosen as a pair so one legitimate NULL cannot trip
it. And therefore **detection takes days, not a day** — at a few signups a day a total
loss needs roughly three to five days to pull the window under the floor. That is the
honest latency of a low-volume ratio, and no threshold buys both stability and same-day
detection. Unlike the arrival case, a failure here does **not** invalidate any figure you
are asked to read; fix the pipeline, but do not stop reading the numbers.

One thing it does not cover, deliberately: `feedback`. That table stores no `asn` column
at all, and both tables are filled by the same `readLandingCfFromHeaders` call on the same
hop, so a break NULLs them together and one probe sees it.

The rest of the outstanding operator checklist (the internal-user exclusion, running
`apply.sh` against production, deleting the two unused `POSTHOG_KEY_*` GitHub secrets)
is in `observability/posthog/README.md`. The `phx_` personal key is **done** —
`POSTHOG_CLI_API_KEY` was set as a GitHub repo secret on 2026-09-04, so the liveness
sweep, deploy annotations and source-map upload all run for real. **If it is ever
rotated away the sweep exits 2 on every run — "unchecked", which is not a pass** — and
annotations and source-map upload go back to warn-skipping.

---

## 1. Daily monitoring checklist

A five-minute pass, top to bottom, in this order. Nothing in rows 1 to 10 should need action on a
healthy day. The point is to catch a regression before an alert does. PostHog alerts are checked
**hourly** at best (`docs/runbooks/alerts.md` "Two limits of the alert model"), so this pass is the
check that does not wait for an alert window.

**Row 11 is the exception, on purpose.** The Google re-crawl worklist is work, not a signal, and a
healthy day is when it has rows on it. It is on the daily list because Google's Request Indexing
quota is per day, so a skipped day is quota lost (AECI-946).

Every PostHog board named below is in `observability/posthog/insights.json` and is applied to
production (project 354071). The tile names are quoted as they appear on the board.

| # | Where | What to read | Healthy | If not |
|---|---|---|---|---|
| 1 | **`/admin/system`**, data-quality panel | The last stored 04:00 UTC run (AECI-583), stamped with its own time. "Run data-quality checks" re-runs the suite live to confirm a fix. **Read `arrival_cf_coverage` first**: it is the §0b precondition, and a failure means the day's traffic numbers are unusable | Every check *Passing*. `algolia_index_drift` *Skipped* off production. `browser_evidence_coverage` *Skipped* is not normal on any tier since AECI-1715 turned production capture on | `docs/runbooks/alerts.md` "Data quality job failed or not running". ERROR findings also page through the daily `data-quality-error` alert. WARN findings reach only this page and the digest. Four WARN checks are not catalog defects. `vendor_suspension_past_window` is a suspension past its window, which keeps billing a locked-out vendor until you lift it, re-send the notice or Terminate. `termination_refund_unsettled` is a refund the vendor is owed: choose Retry refunds on the vendor page. Both are in `docs/runbooks/subscriptions.md` "Vendor suspension and termination". `landing_cf_coverage` means new `mailing_list` rows lose their network fields, and invalidates no figure (§0b). `browser_evidence_coverage` means the browser report path is broken (`alerts.md` "Browser evidence coverage") |
| 2 | **`/admin/system`**, scheduled jobs and search index | Each job's last run, outcome and duration from `job_runs` (§1a lists every job). The Algolia sync watermark per entity and the last orphan sweep | Every job shows a recent run with outcome *ok* or an expected *skipped* | `alerts.md` "Cron runs missing or stuck in flight on `/admin/system`". A job that never started writes no row, so read absence in row 4, not here |
| 3 | **Support inbox** (`support@aecintegrations.com`) | `[AECi] Scheduled job failed: <job>` emails (`cron-job-failed-alert`, AECI-1587), the 05:00 analytics digest, and the 04:00 data-quality digest, which is sent only when a check found something | No failure email. The analytics digest arrived, and each line of its "Needs you" list is handled. The Unresolved-client alert comes from PostHog since AECI-2390 | `alerts.md` "A scheduled job failed", then the job's own section |
| 4 | **GitHub Actions** | The latest run of `posthog-liveness-sweep` (every 3 h) and of `promote-strand-audit` (daily, 09:00 UTC). Read each run's conclusion, not only the inbox | Both green | Sweep exit 1: a cron heartbeat is missing or stale, and the `::error::` names it. Sweep exit 2: the sweep could not run, which is not a pass (`alerts.md` "Two limits of the alert model"). Strand audit: `docs/runbooks/catalog.md` "Promote strand audit is red" |
| 5 | **PostHog "AECi — Traffic, speed and errors"** | "Failed requests per hour" and "Page speed spread — how many were fast, how many were slow". The deploy annotation line on each tile | 5xx under 1% of requests. Detail pages (cache MISS) p95 under 2.5 s. Any step change lines up with a deploy marker | `alerts.md` "High Worker error rate" and "High p95 detail render". A `deploy_kind: auto_rollback` marker you did not expect is an incident: start there |
| 6 | **PostHog "AECi — Search"** | "Catalogue to Algolia — did the sync run and did it work", "Is Algolia out of step with our database?" and "Searches that failed outright, by day" | Daily sync `outcome:ok`. Drift 0. Failed searches near 0 | `alerts.md` "Algolia sync failed" and "Algolia index drift". The failed-search tile reads the consented `search_performed` event only, so it is a sample, not a census |
| 7 | **PostHog "AECi — Vendor requests and their Linear issues"** | "Request-to-Linear failure rate per hour", "Stuck requests and the retry sweep" and "Messages coming in from Linear — and ones we refused" | Failure rate under 50%. No request stuck across several sweeps. No burst of refused messages | `alerts.md` "Linear pipeline failure (issue creation / sync)", "Linear reconciliation — stuck requests" and "Linear webhook HMAC failures" |
| 8 | **PostHog "AECi — Sign-ins, reviews and moderation"**, then **`/admin/reviews`** | "Moderation queue — how deep, and how long the oldest has waited". `GET /api/admin/summary` returns the same depths with `pending_reviews`, `pending_requests` and `pending_claims` | Oldest pending review under 48 h (target 24 h, `STAGE_1_SPEC.md` §17) | **Nothing pages on a backlog.** This row is the only check. Work the queue oldest first (`alerts.md` "Moderation queue backlog") |
| 9 | **PostHog Web vitals** (production project 354071) | p75 LCP, CLS and INP | LCP ≤ 2.5 s, CLS ≤ 0.1, INP ≤ 200 ms (`STAGE_1_PHASE_2_SPEC.md` §12) | No alert. §2 item 3 is the weekly read per page type. An empty page means the project-settings toggle is off (§0a) |
| 10 | **Cloudflare** → Workers & Pages → `aeci-web-production` → Observability | Edge cache HIT rate, and `Cf-Cache-Status` on a spot check. No telemetry plane sees a native-cache HIT (WC-3, WC-8) | HIT majority on detail, browse, taxonomy and static routes | No alert (`AECi — Cache hit rate low` was retired in WC-8, AECI-322). `alerts.md` "Low cache hit rate" |
| 11 | **`/admin/reindex`** (AECI-946) | The Google re-crawl worklist. Its depth is on the Re-index entry's own badge in the open Operations panel, and in `GET /api/admin/summary` as `pending_reindex`. The closed Operations badge and the header badge leave it out | Worked down to the quota most days. No tier-1 or tier-2 row older than about 48 h. A standing tail of tier-4 rows is normal | No alert, by decision (`alerts.md` "There is no runbook for an unworked Google queue, and that is a decision"). **This row is a do, not a read:** work the list with `docs/runbooks/gsc-reindex.md`, then click Done |

> **Don't confuse field CWV with the SSR render metric.** PostHog's Web vitals page is field
> data from real browsers. The page-speed tiles on the Traffic board are the Worker's own render
> time. They answer different questions and will not agree.

> **PostHog has two projects that matter, and no `env:` filter.** `aec-integrations`
> (**354071**) is production. `aec-integrations-dev` (**525793**) carries local dev, staging and
> demo together. Both carry the same eight dashboards. The project *is* the tier boundary, so a
> board read in the wrong project is silently another tier's numbers. Production events from
> **before** AECI-640 carry mixed tiers (demo used the production key), so filter by `$host` when
> reading history that far back.

### 1a. The scheduled jobs (rows 2 to 4 detail)

Every Cloudflare cron below runs through `runScheduledJob` in `apps/api/src/scheduled.ts`, which writes a
`job_runs` row that `/admin/system` renders, and emits a heartbeat on every run. The registry of
heartbeats and their allowances is `observability/posthog/project-config.json` → `liveness.crons`. The two
GitHub Actions jobs in the table, `indexnow-send` and `outbound-clicks-export`, have a heartbeat and a sweep row. The
IndexNow result route writes a `job_runs` row, but `/admin/system` does not show it. The click export writes none.

> **Read the record off `/admin/system`. Read absence off something outside the Worker.** The
> screen shows each job's real last run, outcome and duration, including the data-quality run's
> full result set. But a cron that never starts writes no `job_runs` row either, so
> `/admin/system` can never prove "a job stopped firing". The screen will not show a green tick it
> has not earned: a job with no row reads *Unknown*, a run with no finish stamp reads *In flight*
> (never *ok*), and the two jobs that leave a `stats_cache` side effect can show an *Inferred*
> timestamp, which proves the job **ran**, not that it **succeeded**. Full reconciliation in
> `OBSERVABILITY.md`.
>
> **The CI liveness sweep owns absence.** It runs outside the Worker on purpose, because a
> liveness check inside the API Worker cannot detect the API Worker being dead. No PostHog tier
> has `notify_no_data`, and a "count < 1" alert over an empty window returns no rows rather than
> breaching. So **absence detection needs GitHub Actions to be up**, and the sweep's exit **2**
> means "unchecked", not "healthy". A job whose first production run has not happened yet prints
> `PENDING` until its `activeFrom` date (`observability/posthog/README.md`).

The last column names what reports each failure. "Combined" means the Worker's
`cron-job-failed-alert` email (AECI-1587), which names the job and the reason. "Sweep" means the CI
liveness sweep, with its staleness allowance.

| Cron (UTC) | Job | `job_runs.job` | Failure / liveness coverage |
|---|---|---|---|
| `15 0 * * *` | `metrics_daily` snapshot of the prior complete UTC day (AECI-581 / `ADMIN_PANEL_SPEC.md` §7.1) — 21 metrics, the admin panel's long memory (20 until AECI-869 added `quality.arrival_cf_coverage`). **Since AECI-827 it also re-checks the trailing ~33 days** and rewrites the `traffic.*` days the operator retro-join moved (ADR 0027), emitting the separate `aeci.metrics_snapshot.recheck.*` family | `metrics-snapshot` | **combined + sweep (26 h).** Queue-less, so a failed run is not retried, and the *stock* metrics of a missed day are unrecoverable. Flow metrics recover via `pnpm --filter @aeci/api ops:backfill-metrics-daily`. Runbook: `docs/runbooks/alerts.md` "Metrics snapshot missing or incomplete" |
| `30 0 * * *` | Per-vendor daily snapshot (AECI-1210 / `DATABASE_SCHEMA.md` §9.12) — one `vendor_activity_daily` row per activated vendor (a seat, a plan row or a live invite) for the prior UTC day: seats, live invites, active users over 1/7/30 days, raw and effective plan, open contests owned and filed, live attestations, products total and confirmed. Queue-backed (`aeci-vendor-snapshot-{env}`); the `(day, vendor_id)` upsert makes a retry or a rerun replace rows, never add them. Sends nothing | `vendor-snapshot` | **new with AECI-1210.** `aeci.vendor_snapshot.run{outcome}`, emitted on every run including failures → **combined + sweep** (26 h). Its sweep row is ordinary since AECI-1232 (2026-10-05), after the first production run. A new cron can miss its first 00:30 tick after deploy while the trigger propagates; that is not a bug. There is no backfill: a missed day stays missing, because the stock columns can only be read at run time |
| `0 2 * * 2` | **WEEKLY** (Mondays — Cloudflare's day-of-week is 1=Sunday, so Monday is `2`; this read `0 2 * * 1` and therefore fired on SUNDAY until AECI-661) — `asn_registry` refresh from PeeringDB (AECI-624 / `ADMIN_PANEL_SPEC.md` §7.6): the read-time network annotation behind the Activity feed | `asn-registry` | **combined + sweep (360 h).** The sweep's `lookbackHours` is 360 for it: a WEEKLY heartbeat is absent from a 72 h window six days in seven, which would have read MISSING every day. A `failed` run is not urgent — nothing is ever deleted, so the panel keeps annotating from the last good rows and `/admin/system` marks the registry stale after two missed Mondays. Watch **coverage**, not freshness: it decays silently as new networks arrive |
| `30 2 * * 2` | **WEEKLY** (Mondays, 02:30 UTC) — the D1 query-cost report (AECI-2264, `OBSERVABILITY.md` "D1 query cost"): reads the last seven whole UTC days of Cloudflare D1 query stats and emits the budget and growth gauges two alerts read | `d1-insights` | **combined + sweep (360 h lookback, 14.25 days max age).** A `failed` run is not urgent: it reads and reports only, and the next Monday re-reads. `failed` usually means `CF_ANALYTICS_API_TOKEN` lost Account Analytics: Read. Queued on `aeci-reconcile-{env}` since AECI-2402, so a push of `{"job":"d1_insights"}` re-runs it by hand (`trigger:manual`) |
| `45 2 * * 3` | **WEEKLY** (Tuesdays, 02:45 UTC; Cloudflare day-of-week 3 = Tuesday) — the outbound dead-link check (AECI-1060, `DATABASE_SCHEMA.md` §9.19): reads every public outbound URL and queues chunks of 20 on `aeci-link-check-{env}`, where the consumer checks each URL and upserts `outbound_link_checks`. **Production only** (`LINK_CHECK_ENABLED`); every other tier records `skipped`. Report only: the two data-quality checks `outbound_links_dead` (`warn`) and `outbound_links_unverifiable` (`info`) list the findings | `link-check` | **combined + sweep (360 h lookback, 14.25 days max age).** A `failed` run shows on `/admin/system` and in the `aeci.link_check.crashed` log; the queue-less job is not retried, so next Tuesday is the retry. The sweep row carries an `activeFrom` of 2026-12-16 until the first production heartbeat. A failed chunk retries three times, then lands on `aeci-link-check-dlq-{env}` |
| `0 3 * * *` | §7.4 retention prune (AECI-584 / `ADMIN_PANEL_SPEC.md` §7.4) — the system's only scheduled `DELETE`: `page_views` past 400 days (with their `page_view_classifications` rows, AECI-1345), `job_runs` past 90, in bounded chunks, with one `retention.pruned` audit row per run. Since AECI-1228 it first copies each `page_views` day to the permanent R2 archive at 371 days old (2 on staging), and refuses any `page_views` day the archive has not confirmed (ADR 0050). **Deletes nothing until ~2026-11 (`job_runs`) / ~2027-07 (`page_views`)**, so for now a healthy run is a zero-row run | `retention-prune` | **Runaway is its own PostHog alert** (5,000 rows/table/day). Failed → combined. Not running → sweep (26 h). **Skipped → dashboard and digest, no alert.** The archive step has its own alert, `pageviews-archive-failed` (daily) |
| `0 3 * * *` (same tick, queued) | Legal retention prune (AECI-1638 / ADR 0058 / `STAGE_1_SPEC.md` §26.6): the 03:00 tick enqueues it on `RECONCILE_QUEUE` after the §7.4 prune. Deletes `audit_log` rows older than four years outside the exempt actions, and agreement acceptances and grants six years after the vendor account ends, or five after a grant ends if later. Since AECI-1914 an acceptance with no vendor goes too, six years after its claim was rejected or after it was given, and one of a deleted company six years after its `vendor.deleted` row. One `retention.pruned` row per run. An open litigation hold on `/admin/legal` stops it. Nothing falls due before about 2030 | `legal-retention-prune` | Failed → **combined**. Liveness → sweep (26 h, `activeFrom` until its first production run). `skipped` (a global hold) is expected and not alerted |
| `0 4 * * *` | Data-quality suite (the §23.1 checks) + email digest | `data-quality` | **ERROR findings are their own daily PostHog alert**, `data-quality-error`, which also catches a check that *threw*. **WARN → dashboard and digest, no alert.** Failed → combined. Not running → sweep (26 h) |
| `0 5 * * *` | Operator analytics digest (AECI-526). Since AECI-2364 a short summary: eight rows (new products, listing requests, likely people, unclear visitors, Google crawls, new sign-ups, mailing list sign-ups, vendors that edited) over 24h, 7d and 30d, then a "Needs you" list of the telemetry outage and the open queues. The collector still reads the traffic classes, which `/admin/overview` shows | `analytics-digest` | **combined + sweep (26 h)**, on the `aeci.analytics_digest.email` heartbeat |
| `0 6 * * *` | Moderation queue snapshot | `moderation-snapshot` | **The backlog does not alert.** It is a dashboard read, daily checklist row 8. Liveness → sweep (26 h) |
| `0 7 * * *` | Home-stats compute | `home-stats` | **combined**, including a failed per-key compute. A failed `trigger:promote` refresh runs outside `runScheduledJob` and reaches the `cron-job-failed` PostHog alert instead. Liveness → sweep (26 h) |
| `0 8 * * *` | Algolia incremental sync | `algolia-sync` | **combined + sweep (26 h).** A failed `trigger:promote` or by-id sync reaches the `cron-job-failed` PostHog alert |
| `0 9 * * *` | Algolia drift + orphan sweep | `algolia-drift` | **Drift → dashboard, no alert** (report-only, self-healing). **Orphan-cap is its own PostHog alert.** Liveness → sweep (26 h) |
| `0 10 * * *` | §7 attestation detector sweep + daily digest email (AECI-302; one digest per seat since AECI-1204) — four detectors over the claim/attestation spine, deduped through an `audit_log` ledger | `attestation-notify` | **combined + sweep (26 h).** Read `aeci.attestation.detector` (a per-detector gauge, always emitted incl. 0) and `aeci.attestation.notify.job{outcome}`. **The zero series is the liveness signal**: the detectors match nothing until vendors start attesting, so "0 findings" is the healthy steady state and no-data is the failure |
| `0 11 * * *` | §7 entitlement term-expiry sweep (AECI-613) — warning notices, preceded since AECI-1404 by the term-end lapse, which ends every passed term (`STAGE_2_PAID_TIERS_SPEC.md` §7.6). The lapse reports in the same `job_runs` row (`lapsed_terms`, `lapse_batch_failures`, `lapse_error`) | `entitlement-expiry` | **combined + sweep (26 h).** `aeci.entitlement.expiry.job{outcome}` plus the `aeci.entitlement.expiry_due` gauge, emitted every run **including zero**. Same shape as the 10:00 sweep and for longer: every backfilled entitlement is perpetual (`period_end IS NULL`) and structurally invisible to this job, so **"0 due" is healthy and no-data is the failure** |
| `0 12 * * *` | Protest reply reminder (AECI-1205 / `STAGE_2_VENDOR_PORTAL_SPEC.md` §11b.12.10) — emails the owner's seats of every open protest with no reply whose 14-day deadline falls in the next 3 days. Queue-less and inline. The `notification_sends` key makes it one email per seat per protest across the three daily runs inside the window | `protest-reply-reminder` | **new with AECI-1205.** `aeci.contest.protest_reminder.job{outcome}` for liveness, emitted every run, and the `aeci.contest.protest_reminder.due` gauge, where 0 is the normal value → **combined + sweep** (26 h). Its sweep row is ordinary since AECI-1232 (2026-10-05), after the first production run (`observability/posthog/README.md` §New crons: activeFrom) |
| `0 12 * * *` (same tick) | Day-of legal notice (AECI-1870 / `STAGE_1_SPEC.md` §27.4) — run by the protest reminder's tick, inline. Queues the `legal-first-effective` email to every unbanned account when a document's first in-force version took effect in the last 7 days, then stamps `legal_versions.first_effective_notice_enqueued_at`, so a second run sends nothing. The legal notice queue's consumer sends | `legal-first-effective-notice` | **new with AECI-1870.** `aeci.legal_first_effective.run{outcome}` for liveness, emitted every run, `ok` the normal value with nothing to send → **combined + sweep** (26 h), with an `activeFrom` until its first production heartbeat |
| `*/15 * * * *` | Request→Linear reconciliation sweep | `request-reconcile` | **Persistent-stuck is its own PostHog alert.** Liveness → sweep (90 min, margin for the *sweep's* own lateness) |
| `7-59/15 * * * *` | Sitemap rebuild (AECI-1505 / `CACHE_STRATEGY.md` §5, "The sitemap rebuild") — fires at minutes 7, 22, 37 and 52. Reads `sitemap:dirty` and `sitemap:built_at` from `TAXONOMY_KV`. A clean tick is `skipped` with reason `not_dirty`. A dirty tick builds the catalog fragment, stores it, and purges the `sitemap` tag once. Queue-backed on `RECONCILE_QUEUE`. Its own expression, because `*/15` belongs to `request-reconcile` and dispatch matches the exact string. The `0 5 * * *` digest also marks dirty, so the 05:07 tick rebuilds daily | `sitemap-rebuild` | heartbeat `aeci.sitemap.rebuild.run` on every run (`trigger:cron`, `outcome:ok|skipped|failed`); liveness → sweep (90 min). A failed run shows on `/admin/system` and the queue retries, and the old build keeps serving |
| `5 0 * * *` | IndexNow drain housekeeping (AECI-826 / §20.2; **daily since AECI-1136**, every 20 minutes before; **sends nothing since AECI-1476**) — expires `indexnow_queue` rows past nine days and reports the `pending` / `deferred` gauges. The buffer is filled by the promote hook and (since AECI-944) every vendor-portal write by a vendor with an active entitlement (AECI-1186). The send is the GitHub Actions runner's at 00:20 UTC (`indexnow-send.yml`, next row), which reads the buffer highest tier first through `POST /api/internal/indexnow/batch`, makes **one** outbound IndexNow submission of up to 10,000 URLs from a non-Cloudflare IP, and posts the status to `…/result`, where the Worker logs every URL in `recrawl_submissions` under one `batch_id` (AECI-1183) and deletes what was accepted. Under a rate limit that is exactly one request, because a bare 429 is not retried (AECI-833; a 5xx or a `Retry-After`-bearing 429 can still cost up to three, see §3 "IndexNow drain cadence"). Queue-less **on purpose**: a queue retry re-submits inside the same rate-limit window, so tomorrow's run is the backoff | `indexnow-drain` | **new with AECI-826.** Read `aeci.indexnow.drain{outcome}` — emitted on **every** run including the no-creds ones, which is what makes absence meaningful. Liveness → **sweep (26 h)**. Failure → **combined cron alert** (`aeci.indexnow.drain{outcome:failed}`, added by AECI-864 — AECI-826 had wired only the liveness half). `failed` is a **local** fault only, today an unparseable `PUBLIC_SITE_URL`. Until AECI-1476 a batch IndexNow rejected was `outcome:refused` here; the cron no longer sends, so a refusal is now `aeci.indexnow.submit{source:runner,outcome:failed}`. A run that **throws** (a D1 error) emits no `aeci.indexnow.drain` at all, so it reaches the sweep, not this alert. A sustained refusal ratio has its **own alert** ("Search-engine pings refused", > 90% over 72 h with a ≥3-submission floor; 24 h until AECI-1136). That alert is the check whose absence let the channel fail silently for at least three days |
| `20 0 * * *` (**GitHub Actions**, not a Cloudflare cron) | IndexNow send (AECI-1476) — `.github/workflows/indexnow-send.yml` runs `ops:indexnow-runner` against production: batch call, one IndexNow request, result call. Holds only `INDEXNOW_RUNNER_TOKEN_PRODUCTION`; the key comes back from the batch route | `indexnow-send` (`scheduler: github-actions` in the liveness registry) | **new with AECI-1476.** Liveness → **sweep (28 h)** on `aeci.indexnow.batch{outcome:ok\|empty\|skipped}`, emitted by the batch route on every authenticated call. A red run is our API failing (401 = token) or IndexNow unreachable; a refusal is green with a warning and judged by the 72 h alert. Runbook: `docs/runbooks/alerts.md` "The runner is red, or its heartbeat is missing" |
| `20 2 * * *` (**GitHub Actions**, not a Cloudflare cron) | Outbound click export (AECI-940) — `.github/workflows/outbound-clicks-export.yml` runs `ops:outbound-clicks-export`: one PostHog query per chunk of up to 31 days, then one `POST /api/internal/outbound-clicks/day` per UTC day. Re-pulls the trailing 7 complete days every run, because late events land for a day or two. Holds `POSTHOG_OUTBOUND_CLICKS_API_KEY` (read-only, production project) and `OUTBOUND_CLICKS_INGEST_TOKEN_PRODUCTION` | `outbound-clicks-export` (`scheduler: github-actions` in the liveness registry) | **new with AECI-940.** Liveness → **sweep (28 h)** on `aeci.outbound_clicks.ingest{outcome:ok}`, emitted by the route for every stored day. Its `activeFrom` is a placeholder (2026-12-23) until the first production heartbeat. The `error` data-quality checks `outbound_clicks_stale` and `outbound_clicks_gaps` watch the stored days and page through the daily data-quality alert. A red run is PostHog refusing the key (401 or 403), our API refusing the token (401), or the guard finding a filter that dropped every click. Runbook: `docs/runbooks/alerts.md` "Outbound click export failed or stale" |
| `25 */6 * * *` | Claim-ticket staleness check (AECI-862 / §6.2) — reads the `claim` rows older than 24 h that already have a `linear_issue_id`, asks Linear in **one batched query** what state each of those issues is in, and emails `SUPPORT_EMAIL` a digest (production only since AECI-1220) naming the ones nobody has started. Queue-less and inline. **Minute 25 avoids the `*/15` and hourly expressions** — two jobs cannot share a cron string, because `scheduled.ts` switches on the raw value | `claim-stale-check` | **new with AECI-862.** Read `aeci.linear.claim_stale.job{outcome}` for liveness and `aeci.linear.claim_stale.stale` for the verdict. **A run that finds stale tickets is a SUCCESSFUL run** — `outcome:ok` means the check completed, not that the queue is clean. Two series need reading together: `…claim_stale.checked` is the population and `…claim_stale.stale` the finding, so "0 stale" means something different when 0 claims were eligible. `…claim_stale.read_failure` non-zero means Linear was unreadable and **nothing was asserted** — not that nothing is stale |
| `0 13 * * *` | Google URL Inspection run (AECI-1236 / §20.2, ADR 0031 amendment) — inspects `gsc_recrawl_queue` rows through Search Console's read-only API and deletes the ones Google re-crawled after the page last changed, with one `reindex.auto_cleared` audit row per batch. Up to 1,500 rows a run in chunks of 100, about an hour, chained through the `aeci-gsc-inspect-{env}` queue. Runs after Google's Pacific-midnight quota reset, at 13:00 because the protest reminder owns `0 12 * * *`. Needs `GSC_SA_KEY_JSON` (production only) | `gsc-inspect` | **new with the job.** `aeci.gsc_inspect.run{outcome}` is emitted on every chunk, including no-key and quota-halted runs, so absence means the job stopped → sweep (26 h). `outcome:quota` is a routine Google 429 and not a failure. `outcome:failed` (key refused, chain enqueue failed) → combined alert. See `docs/runbooks/alerts.md` "gsc-inspect halted on quota or failed" |
| `0 14 * * *` | Claim owner fallback (AECI-1368 / `STAGE_2_VENDOR_PORTAL_SPEC.md` §11a.10) — hands to AECi every claim routed to a company's owners 7 days ago that they have not decided: clears `routed_to_owners_at` into `owner_fallback_at` with one `vendor_claim.owner_fallback` audit row per claim in one batch, then one `claim-owner-fallback-alert` digest to `SUPPORT_EMAIL`. Reads D1 only. Queue-less. A second run is a no-op | `claim-owner-fallback` | **new with the job.** `aeci.claim.owner_fallback.job{outcome}` on every run, plus the `aeci.claim.owner_fallback.moved` gauge (zero is normal). Absence → sweep (26 h). `outcome:failed` → combined alert |
| `30 14 * * *` | Pending-confirmation expiry (AECI-1435 / ADR 0043): deletes every `request_confirmations` row past its 7-day link, confirmed or not, up to 500 a run, with one `request_confirmation.expired` summary audit row in the same batch. Since AECI-2428 the same run also deletes claim offers that led to no claim 400 days after they expired or were cancelled, up to 500 a run, with one `claim_offer.pruned` audit row and `offersPruned` in the job detail. Sends nothing. Queue-less. A run with nothing expired writes nothing | `request-confirmation-expiry` | **new with the job.** `aeci.request_confirmation.expiry.job{outcome}` on every run, plus the `aeci.request_confirmation.expiry.deleted` gauge (zero is normal). Absence → sweep (26 h). `outcome:failed` → combined alert |
| `0 15 * * *` | Vendor claim nudge (AECI-1305 / `ACCOUNT_ONBOARDING_SPEC.md` §1.1): the one-time `vendor-claim-nudge` marketing email to `software_vendor` accounts 3 to 365 days old with no seat, claim, pending listing request or pending invite. Production only: every other tier records `skipped` (`not_production`) and reads nothing. **Switched off since 2026-10-31:** production sets `VENDOR_CLAIM_NUDGE_ENABLED="false"`, so it records `skipped` (`disabled`) and reads nothing, with the same `outcome:ok` heartbeat. At most 50 sends a run. Mints each recipient's marketing token first, with its audit row. Queue-backed on `ATTESTATION_NOTIFY_QUEUE`. Most runs send nothing once the backlog drains | `vendor-claim-nudge` | **new with the job.** `aeci.vendor_claim_nudge.job{outcome}` on every run. Absence → sweep (26 h). `outcome:failed` → combined alert, and the queue retries. Per-send counts and skip reasons are in `job_runs.detail` |
| `0 16 * * *` | Brand asset removal (AECI-1618 / `STAGE_2_5_SPEC.md` §11): removes the vendor-set logos of companies whose claim ended, within the 14 days Vendor Terms promise. A hold delays it and is overridden from day 13. Queue-backed on `BRAND_ASSETS_QUEUE` (`aeci-brand-assets-{env}`), 3 retries, batch size 1. A company stays due until its R2 cleanup succeeds, so a failed run retries | `brand-asset-removal` | **new with the job.** `aeci.brand_assets.removal.run{outcome}` on every run, `ok` or `failed`. Absence → sweep (26 h). `outcome:failed` → combined alert, and the queue retries. Counts (`due`, `completed`, `rowsCleared`, `objectsDeleted`, `raced`, `failed`) are in `job_runs.detail`. The pending set is `/admin/vendors`, "Pending logo removals". It carries an `activeFrom` until its first production heartbeat |
| `0 17 * * *` | Acceptance evidence removal (AECI-1636 / `DATABASE_SCHEMA.md` §8.6d): nulls `ip` and `user_agent` on agreement acceptances more than 90 days old, the deletion the Privacy Policy "Retention" promises. Up to 10 batches of 80 a run, one `agreement.evidence_removed` audit row per batch. Rides `BRAND_ASSETS_QUEUE`, 3 retries, batch size 1. The guarded UPDATE makes a retry a no-op | `acceptance-evidence-removal` | **new with the job.** `aeci.agreement.evidence_removal.run{outcome}` on every run, `ok` or `failed`. Absence → sweep (26 h). A failed run sends the `cron-job-failed-alert` email, and the queue retries. `truncated: true` in `job_runs.detail` means rows wait for the next run. It carries an `activeFrom` until its first production heartbeat |
| `0 18 * * *` | Acceptance chain export (AECI-1680 / ADR 0057, `DATABASE_SCHEMA.md` §9.17): writes the SHA-256 fingerprints of the new and changed `agreement_acceptances` and `license_grants` rows, and a tombstone per deleted row, to one hash-chained file in `UPLOADS` under `evidence/acceptance-chain/`, then asks DigiCert for an RFC 3161 timestamp. A file is written every night. Rides `RECONCILE_QUEUE`, 3 retries, batch size 1. A retry adopts a file already in R2 | `acceptance-chain` | **new with the job.** `aeci.acceptance_chain.run{outcome}` on every run, `ok`, `skipped` or `failed`. Absence → sweep (26 h). A failed run sends the `cron-job-failed-alert` email, and the queue retries. A failed DigiCert request is a `warn` log, `aeci.acceptance_chain.timestamp_failed`, not a failed run. It carries an `activeFrom` until its first production heartbeat |
| `0 22 * * 1` | Search ingest, WEEKLY, Sundays 22:00 UTC (AECI-820 / `ADMIN_PANEL_SPEC.md` §5.24.10). Cloudflare's day-of-week is 1 = Sunday. Pulls Search Analytics and the Sitemaps list for the Google Domain property into `metrics_daily` under `SEARCH_INGEST_METRIC_KEYS`, filed under Google's Pacific dates. Six sequential requests on one token. Re-pulls 14 days, so one missed week leaves no gap. Queue-backed on the reconcile queue. Needs `GSC_SA_KEY_JSON` (production only). Since AECI-821 the same run has a Bing lane: three Bing Webmaster Tools reads, needing `BWT_API_KEY` and `BWT_SITE_URL` (production only, both set since AECI-936) | `search-ingest` | **new with the job.** `aeci.search_ingest.run{engine,outcome}` is emitted on every run, one point per engine, so absence means the job stopped → sweep (20520 min, the weekly value). `outcome:partial` means one call failed and the rest wrote, or a key failed under a call that succeeded: read `detail.google.calls` or `detail.bing.calls` on `/admin/system`. `engine:bing,outcome:throttled` is routine unless it repeats. `outcome:failed` (an engine refused the credential) → combined alert. See `docs/runbooks/alerts.md` "Search ingest partial or failed" |
| `0 22 * * 1` | Per-page search pull, WEEKLY, enqueued by the search-ingest tick in the same `sendBatch` (AECI-936 / `VENDOR_PERFORMANCE_SPEC.md` §6.1). One Search Analytics call per Pacific day with the `page` dimension, into `search_console_daily` with the product, vendor or pair each URL names, plus a ledger row per day in `search_console_pulls`. Re-pulls the newest 14 days, and the page and query aggregate for the 28-day windows that end in them. Any older day since 2026-07-05 with no ledger row is backfilled in chained messages, 28 days each. Rides the reconcile queue. Needs `GSC_SA_KEY_JSON` (production only). Bing is not pulled per page (AECI-938) | `search-console-pages` | **new with the job.** `aeci.search_console_pages.run{phase,outcome}` on every message, so absence means the job stopped → sweep (20520 min, the weekly value). `outcome:partial` means a call failed, or Google emptied a day that holds rows. Since AECI-936 any run short of clean records `job_runs` `failed` and sends the `cron-job-failed-alert` email the same day, naming the days and windows and the `ops:search-console-repull` command. Three `error` data-quality checks back it up: `search_console_pull_missed`, `search_console_stale`, `search_console_gaps`. `docs/runbooks/alerts.md` "Search console pages partial or failed". It carries an `activeFrom` until its first production heartbeat |
| `0 22 * * 1` | Google index sweep, WEEKLY, enqueued by the search-ingest tick in the same `sendBatch` (AECI-937 / `VENDOR_PERFORMANCE_SPEC.md` §6.2). Asks Google's URL Inspection API about up to 270 catalog pages, licensed vendors' pages first, then never inspected, then oldest, and stores each answer in `search_console_url_status`. Rides the reconcile queue in messages of 100 requests. Needs `GSC_SA_KEY_JSON` (production only) | `search-console-urls` | **new with the job.** `aeci.search_console_urls.run{target,outcome}` on every message, so absence means the job stopped → sweep (20520 min). A run with a failed page, or one that was stopped, records `job_runs` `failed` on its last message and sends one `cron-job-failed-alert` email the same day, naming the pages and the `ops:search-console-reinspect` command. Two `error` data-quality checks back it up: `search_console_urls_missed`, `search_console_urls_stalled`. `docs/runbooks/alerts.md` "Search console urls partial or failed". It carries an `activeFrom` until its first production heartbeat |
| `11-59/15 * * * *` | Plan-change snapshot sweep (AECI-1621 / ADR 0056): writes each due `plan_change_snapshots` row to R2 under `evidence/plan-snapshots/` in `UPLOADS`, the ranking evidence the Terms rely on. Every plan start or end on a product schedules two rows, one at once and one 30 days later. Up to 25 rows a run. Rides `RECONCILE_QUEUE`, 3 retries, batch size 1. A written row is no longer due and an object already in R2 is adopted, so a retry is safe. Most runs have nothing due | `plan-snapshot` | **new with the job.** `aeci.plan_snapshot.run{outcome}` on every run. Absence → sweep (90 min). A failed run sends the `cron-job-failed-alert` email, and the queue retries. A row failed this run counts in `job_runs.detail.failed` and is retried next run. A row unwritten 24 h after due is the `plan_snapshot_overdue` data-quality check (`error`). It carries an `activeFrom` until its first production heartbeat |
| `45 0 * * *` | Traffic classification writer (AECI-1345 / `ADMIN_PANEL_SPEC.md` §13 D19, `DATABASE_SCHEMA.md` §9.7) — classifies every `page_views` row of the prior UTC day, internal rows included, and stores one `page_view_classifications` row per view for the current classifier version. Queue-backed (`aeci-traffic-classify-{env}`, 3 retries, batch size 1). The consumer classifies the day before the message's `enqueuedAt`, so a retry after the next midnight still writes the intended day. A backfill message names its day instead (`trafficClassify`, AECI-1444) and chains one day per invocation. 00:45, not 00:15, because the SPA follow-up evidence reads 30 minutes past the day's end. A re-run of the same version writes nothing. Then it rebuilds the per-product rollup `page_view_product_daily` (AECI-2262, `DATABASE_SCHEMA.md` §9.18): 32 days ending the classified day, or the one backfilled day. A rollup failure fails the run, and the retry rebuilds again. Sends nothing | `traffic-classify` | **new with AECI-1345.** `aeci.traffic_classify.run{trigger:cron\|manual, outcome:ok\|failed\|skipped}`, emitted on every run including failures → **sweep** (26 h, with an `activeFrom` grace until the first production heartbeat). The sweep counts only `trigger:cron`, so a backfill's `trigger:manual` heartbeats cannot hide a missed night. `skipped` is a refused backfill message and does not page. A `failed` outcome sends the `cron-job-failed-alert` email. Read it on `/admin/system`. A crash rethrows so the queue retries. Log lines `aeci.traffic_classify.stored`, `.crashed` and `.enqueue_failed` |
| `15 1 * * *` | Stripe reconcile (AECI-1503 / `STAGE_2_PAID_TIERS_SPEC.md` §7.6 point 2), the backstop for a missed Stripe webhook. One paged walk of Stripe's non-canceled subscriptions, plus one retrieve per Stripe subscription D1 still holds live subscriptions for that the walk did not return, then the webhook's own sync for each one that is ours. Queue-backed (`aeci-stripe-reconcile-{env}`, 3 retries, batch size 1). The sync converges, so a retry changes only what still differs. Any change emails `SUPPORT_EMAIL` (`stripe-reconcile-alert`). It also cancels a ban-dead Stripe subscription (live in Stripe while its subscriptions ended `banned`, AECI-1589; since AECI-1623 only for a terminated vendor, or a subscription a termination ended), counted as `banCancelsNow`. No `STRIPE_SECRET_KEY` means `skipped` | `stripe-reconcile` | **new with AECI-1503.** `aeci.stripe.reconcile.run{trigger, outcome:ok\|failed\|skipped}`, emitted on every run including failures → **sweep** (26 h, with an `activeFrom` grace until the first production heartbeat). `skipped` does not page. A `failed` outcome sends the `cron-job-failed-alert` email. Read it on `/admin/system`. Runbook: `docs/runbooks/subscriptions.md` "Stripe reconcile changed subscriptions" |
| `0 * * * *` | WAF firewall-event poll | `waf-poll` | **The spike is its own PostHog alert** (2,000 / 1 h). Failed → combined. Poll liveness → sweep (180 min) |

---

## 2. Weekly checklist

1. **Read the latest `launch-checks` run** (GitHub Actions, `.github/workflows/launch-checks.yml`,
   Mondays 07:00 UTC, AECI-2366). It checks production from outside: both Workers report the same
   build (`/api/version` and `/_version`), `/api/health` answers `db:ok`, the apex 301s to `www.`,
   the home page is indexable with a `www.` canonical, `robots.txt` names the sitemap, and every
   sitemap URL is on `www.`. Each failed check prints its own `::error::`. Green needs no action.
   Re-run it from the Actions tab after a fix. The build match is also on **`/admin/system`**, which
   shows both Workers' builds side by side (AECI-580). IndexNow and email delivery are not in this run:
   their own alerts watch them (`docs/runbooks/alerts.md` "IndexNow submissions refused" and the email
   rows of its "Alert → runbook" table).
2. **Review the launch-tunable thresholds** (§3) against the week's data — tighten any that missed a real
   issue, relax any that proved noisy. **Only the enforcement/threshold changes** — never relax a budget
   to make a signal pass (`TESTING_STRATEGY.md` §10.4).
3. **Core Web Vitals read**: PostHog → Web vitals, production project (354071),
   p75 LCP / CLS / INP per page type, against the §12 budgets. The pre-launch lab audit
   ([`PERFORMANCE_AUDIT.md`](./PERFORMANCE_AUDIT.md)) flagged **CLS on detail/browse/taxonomy (0.145–0.326)**
   and **detail-page JS ~227 KB** as the likely field offenders — confirm whether the lab headroom (owned
   by **AECI-221**) actually surfaces in the field before acting. If Web vitals is empty, check the
   project-settings toggle first (§0a). It gates `$web_vitals` server-side.
4. **Audit the digest's traffic classes** (§3b). The classes are only as good as the ASN table
   behind them. The digest no longer lists the Unresolved clients (AECI-2364), so the week's
   candidates are not emailed anywhere. Until AECI-2365 moves the alert to PostHog, read the
   week's "Needs you" alert lines in the digest, and use the census query in §3b for the rest. The
   lists remain recorded as counts in `job_runs.detail`, and there is no screen for them yet.
   Widen the list when it turns up hosting networks reading as human.
5. **Read both search consoles** (see §2a for ownership and the full procedure). Four numbers off
   Google Search Console — indexed page count, the largest "why pages aren't indexed" reason,
   impressions, and average position — each compared against the AECI-799 baseline in
   [`ANALYTICS_BASELINE.md`](./ANALYTICS_BASELINE.md). **State the host filter you read them
   under, or apply none deliberately**: the property is a *Domain* property spanning `www.`
   (indexed) and `demo.` (crawlable-but-noindex by design), so an unfiltered number moves when
   demo moves. Then run the **one-indexable-host tripwire** in §2a — it is the check that would
   have caught `prod.aecintegrations.com` (AECI-807) at the apex cutover in 2026-07, instead of
   two months into the post-launch period.
6. **Glance at the D1 footprint** on **`/admin/system`** — total size and per-table row counts, which
   used to mean a `wrangler d1 execute` per table. Watch `page_views` in particular: it grows ~1,000
   rows/day and `ADMIN_PANEL_SPEC.md` §7.4 sizes the 400-day retention window against it. The table
   list is read from `sqlite_master` at request time, so a table added by a migration shows up without
   a code change. Since AECI-1484 the default load estimates `page_views` and `audit_log` from their
   rowid range, an upper bound. The page's recompute control counts them exactly.
7. **Append a health-report entry** to [`POST_LAUNCH_HEALTH_REPORT.md`](./POST_LAUNCH_HEALTH_REPORT.md)
   (weekly through the first month, then at the one-month mark). **Name the console beside each
   number**: PostHog, `/admin/*` or Cloudflare.

### 2a. Search consoles — ownership, the weekly read, and the one-indexable-host tripwire (AECI-799)

**This section exists because nothing in `docs/` established that the consoles exist.** Before
AECI-799 three separate places told you to "check Search Console" and none of them said who owned
it, what type of property it was, or what to read.

**Ownership and property type.**

| | |
|---|---|
| **Google Search Console** | **Live.** A **Domain** property on `aecintegrations.com`, owned by Chris. Domain properties are DNS-verified by definition, so the verification lives as a TXT record on the `aecintegrations.com` Cloudflare zone — deleting that record un-verifies the property |
| **Sitemap submitted to GSC** | `https://www.aecintegrations.com/sitemap.xml`. The Sitemaps report was **empty** when AECI-799 checked it on 2026-09-09 — no sitemap had ever been successfully submitted, despite an assumption that one had. Submitted under that issue; the confirmation is a **Success** fetch with a discovered-URL count. The prod sitemap is a single `<urlset>`, not a `<sitemapindex>` (`apps/web/src/server/sitemap.ts` defers splitting until 50,000 URLs) |
| **Bing Webmaster Tools** | **Registered 2026-09.** The Google Search Console import failed, so it was verified manually; sitemap submitted and reporting **1.5k URLs discovered**. Search performance needs ~48 h before it reports. This closes AECI-799 AC2. **Ingest built, not yet live (AECI-821).** The weekly `search-ingest` run has a Bing lane that reports daily clicks, impressions, Bing's own index figure (`InIndex`, as reported by Bing), crawled pages, crawl errors, and the `www.` sitemap's URL count and last crawl. It stays `skipped` until the `BWT_API_KEY` secret and the `BWT_SITE_URL` var are set (`docs/environments.md` "Bing Webmaster Tools ingest per tier") |
| **The Bing push channel** | **Rebuilt, unproven.** The IndexNow ping (AECI-236) is the only automated Bing/Yandex channel, and **every production submission failed with HTTP 429** across 2026-09-07..09 — 23 of 23. AECI-826 replaced the per-promote submit with a D1 buffer drained every 20 minutes, so a burst of promotes is now one request. **AECI-1136 made the drain daily (00:05 UTC) and tiered** after prod showed Bing refusing nearly every 20-minute tick and accepting the first one after 00:00 UTC. **It is fixed when `aeci.indexnow.submit{outcome:ok}` is non-zero in production (`source:cron` then, `source:runner` since AECI-1476), not when the code merges** — that needs a prod promote plus a real catalogue write. Two things stay open until then: the key value is still unverified (a 429 throttles before IndexNow fetches `<key>.txt`, so a wrong key looks identical), and IndexNow reports nothing back, so BWT is the only place the effect is visible. **Treat Bing discovery as sitemap-only until the `ok` series appears.** *(Update 2026-09-28: the `ok` series has appeared. Prod PostHog 2026-09-22..28 shows accepted submissions on the first tick after 00:00 UTC on 09-23, 09-25 and 09-27, one of them 1,287 URLs. So the key is accepted and the channel works once a day. AECI-1136 made the drain daily for that reason.)* *(Update 2026-10-27: from 2026-10-13 Bing refused most daily requests from the Worker, while a probe from a GitHub runner was accepted the same day. AECI-1476 moved the send to a GitHub Actions runner at 00:20 UTC; the Worker keeps every decision and ledger write.)* |

**A Domain property spans every host in the zone, and that is the point.** It covers `www.`
(indexed), the apex (301s to `www.`), `demo.` (public, crawlable, `noindex` by decision — see
`apps/web/src/server/robots-policy.ts`), and it *would* have covered `prod.` while that host
existed. So every console number is a **composite by default**. Filter to `www.` when you want a
production number, and when you record a number anywhere, record the filter beside it. A baseline
taken under one filter and compared against a number taken under another is worse than no
baseline.

**Read weekly** (this is checklist item 5):

1. **Page indexing** → indexed count, and the largest row in "Why pages aren't indexed". Compare
   both against the AECI-799 addendum in [`ANALYTICS_BASELINE.md`](./ANALYTICS_BASELINE.md).
2. **Performance** → impressions, clicks, average position, over a window you name.
3. **Sitemaps** → the last-read date and the fetch result. A sitemap that stops being read, or
   starts erroring, is silent — nothing else in our stack notices.
4. The **tripwire** below.

**`/admin/seo` now covers item 2 of this read, and items 1, 3 and 4 stay manual.**
`ADMIN_PANEL_SPEC.md` §5.24 specifies the screen (epic AECI-816). Panel 1 lists the catalog pages
Googlebot or Bingbot has not fetched, with a copy control per URL, beside a link to the re-index
queue. Panel 2 shows, week by week, how many new pages each engine crawled within 7 days and
whether the backlog is shrinking. Panel 3 (AECI-823) shows each engine's funnel over the trailing
28 days: catalog, crawled, indexed, and clicked. Google's indexed stage is the lower bound, pages
with at least one impression. Bing's is Bing's own figure. The clicked stage gives clicks,
impressions, click-through and, for Google, average position. A table under the Google funnel puts
the whole property's last 28 days beside the AECI-799 baseline. So read item 2 on `/admin/seo`.

Three reads stay in the consoles:

- **Item 1, Google's Page indexing count** and "Why pages aren't indexed". No Google API returns
  them. Panel 3's lower bound never replaces them.
- **Item 3, Sitemaps.** The screen does not show sitemap state. Read it in Search Console, or in
  the `search-ingest` run's `job_runs.detail`.
- **Item 4, the tripwire.**

There is no weekly SEO email: Chris dropped it on 2026-11-24 (§5.24.9).

**What the weekly ingest pulls automatically (AECI-820).** The Sunday 22:00 UTC `search-ingest`
job stores items 2 and 3 in `metrics_daily`, so they gain a history:

| Item | Pulled automatically | Stays manual |
|---|---|---|
| 1. Page indexing | A proxy only: `www.` pages with at least one impression in 28 days, all pages and catalog pages | The indexed count and "Why pages aren't indexed". No Google API returns them |
| 2. Performance | Daily clicks, impressions and average position, for the `www_page` scope and the whole `property` | Nothing. Read it on `/admin/seo` Panel 3 |
| 3. Sitemaps | The `www.` sitemap's last download, errors, warnings and URL count. The dates are in the run's `job_runs.detail` | The read itself. `/admin/seo` does not show sitemap state, so read it in Search Console or in the run's `job_runs.detail` |
| 4. Tripwire | Nothing | All of it |

So item 1 stays a manual read every week. The ingest's figure is a lower bound and never replaces
it. Item 2 moved to `/admin/seo` Panel 3 with AECI-823. Item 3 is stored but not on the screen.

**What the Bing lane pulls (AECI-821), once its key and site URL are set.** BWT has no weekly read
list above, so this is new history rather than a replaced read.

| BWT figure | Stored as | Note |
|---|---|---|
| Clicks and impressions, daily | `search.bing.www.clicks`, `.impressions` | Every vertical, Chat included. No position |
| In index, daily | `search.bing.www.in_index` | Bing's own figure, as reported by Bing. Microsoft does not define it. Never add it to a Google figure |
| Crawled pages and crawl errors, daily | `search.bing.www.crawled_pages`, `.crawl_errors` | |
| The `www.` sitemap | `search.bing.www.sitemap_urls`, `.sitemap_crawl_age_days` | The dates are in the run's `job_runs.detail.bing.sitemap` |

**The one-indexable-host tripwire.** Exactly **one** host may be indexable:
`www.aecintegrations.com`. Canonicals are self-referential (ADR 0011 / `core/canonical.ts`) and
both `robots.txt` and `sitemap.xml` build against the serving origin, so a second indexable host
does not point at `www.` — it declares **itself** canonical for all ~1,445 URLs and advertises its
own sitemap. Two hosts each claiming to be the original, and Google picks the winner. That is
precisely what `prod.aecintegrations.com` did for the whole post-launch period until AECI-807
retired it, and it went unnoticed because nobody was reading a console that could see it.

The check, weekly, in the Domain property:

> **Page indexing → View data about indexed pages**, then group by / scan the URL list for any
> host other than `https://www.aecintegrations.com/`. Anything else that is *indexed* — not merely
> known — is the defect. `demo.` appearing under **"Excluded by 'noindex' tag"** is correct and
> expected; `demo.` appearing under **Indexed** is a live incident.

The mechanism that creates the defect is adding a route to an indexed env: `ALLOW_INDEXING` is
per-**env**, not per-host (`robots-policy.ts`), so any hostname routed to `env.production` in
`apps/web/wrangler.jsonc` inherits `"true"`. There is no per-host opt-out by design. Treat a new
production route as an SEO change, not a config change.

**The consoles carry a manual dependency, and since AECI-946 it has a worklist behind it.** Google
discovery is not fully automated. The operator runs **URL Inspection → Request Indexing** against
`/admin/reindex`, which every promote and every vendor write appends to
(`environments.md` → "Request indexing by hand (Google)"). IndexNow covers Bing and Yandex
automatically; Google is a person.

**What changed is the visibility, not the dependency.** The step used to run from memory after a
promote, so an operator who stopped left no trace anywhere. Now the queue depth is a badge on the
Re-index entry inside the Operations panel and a `pending_reindex` count on
`GET /api/admin/summary`, so a skipped week shows up
on the daily checklist (§1, row 11) within a day. **That is a nudge, not a control.** Nothing pages,
and the §3a-bis Googlebot coverage figure is still the only *outcome* signal, degrading slowly with
no alert. Weekly checklist item 5 stays a separate activity: reading the indexed-page count tells you
whether the requests worked, and draining the queue is what makes the requests.

### Standing sanity checks

Items 8 to 11 began as migration-window checks. AECI-651 closed that window, and they stay as
weekly checks on the telemetry itself.

8. **Sanity-check the reconstructed histogram p95.** First done 2026-09-10 against live production
   buckets. It matched on every hour checked, and it also showed PostHog's upper bound is strict: a reading of exactly 2500
   means the slow pages were in the 1.5–2.5 s band and does not fire. Repeat: read the insight
   `Alert: product pages are rendering slowly` against the dashboard widget
   *Page speed spread — how many were fast, how many were slow*, which is a raw bucket read with
   no reconstruction: the alert value should land within one bucket width above where the raw
   buckets put the 95th observation (bounds `5,10,25,50,75,100,250,500,750,1000,1500,2500,5000,7500,10000` ms).
   Implausibly low, or 0 while the widget shows traffic, means the reconstruction is wrong — check
   the `lower(cache_status)` predicate first, then whether `histogram_bounds` is uniform across
   points.
9. **Sanity-check one high-volume metric weekly and record the number.** Pick
   `aeci.api.query.duration_ms` by `endpoint`, or `aeci.ssr.render`. A number that moves for no
   deploy-shaped reason is the finding; the most likely causes are a `lower()`-casing miss, a query
   reading the wrong PostHog **project**, or a metric whose value is a row count being counted
   rather than summed.
10. **Read the liveness sweep's run history**, not just its notifications — specifically for **exit 2**
   runs, which mean cron liveness was *unchecked* for that window. A string of them is a provisioning
   or GitHub Actions problem, not a healthy period.
11. **Confirm telemetry is still arriving at all.** With one vendor there is no second plane to
    cross-check against, so a silent transport failure looks exactly like a quiet system. The
    cheapest check is the deploy marker: every deploy should produce a PostHog `deployment` event
    for that SHA. No marker means the pipe is down, not that nothing deployed.

---

## 3. Launch-tunable thresholds

Every threshold below is a documented **launch placeholder** — set before real traffic existed. Revisit
each weekly. Full rationale per alert is in [`OBSERVABILITY.md`](./OBSERVABILITY.md#alerts); the complete
26-row disposition with old thresholds is in
[`observability/posthog/README.md`](../observability/posthog/README.md) "Monitor disposition".

> **A subscriber, cadence or on/off change is one edit, then re-run `apply.sh`.** Subscribers
> live in `observability/posthog/project-config.json` → `alertSubscribers`, by email. Cadence
> and on/off live in `alerts.json`. Since 2026-09-25 `apply.sh` PATCHes those three fields on an
> alert that already exists. Before that it skipped existing alerts, so no edit reached PostHog.
> **A threshold change is the same one edit.** Since AECI-1667 `apply.sh` also PATCHes the
> condition, threshold and query config of an existing alert, and `--verify` reports a live
> threshold that differs from `alerts.json` as DRIFT. Change a threshold in `alerts.json` only.

| Alert | Retired Datadog threshold | PostHog (live) | Retune signal |
|---|---|---|---|
| Worker error rate high | > 1% / 5m | > 1% / **1 h** | raise the floor only if single failures dominate at low volume. **The cadence, not the threshold, is the thing to watch here** |
| Detail render slow | > 1.5s / 10m (MISS) | > 2,500 ms / 1 h, **≥40-observation floor** (20 until AECI-1137, 2026-09-28) | Reconstruction verified 2026-09-10. Threshold started at 1,500 ms; raised after the 1,500 ms bucket became the typical p95 reading, so the alert sat on its line and only moved when the next band fired. 2,500 ms fires on real p95 above 2.5 s. The 1.5–2.5 s latency is the cold isolate, **AECI-1575** |
| page_views write errors | > 10% / 10m | > 10% / 1 h, **≥20-write floor** | lower toward 1% as volume grows |
| Auth sign-in error rate | > 30% / 15m | > 30% / 1 h, **≥5-attempt floor** | lower once sign-in volume is non-trivial. The floor already removes the "1 of 2 failed = 50%" false page |
| Toxicity scoring outage | > 50% / 15m | > 50% / 1 h, **≥5-call floor** | lower once review volume is non-trivial |
| Moderation queue backlog | > 48h | **no alert** — dashboard + daily checklist row 8 | tighten toward the 24h internal target (§17); move cron hourly if needed. **The daily read is the only control** |
| Linear pipeline failure | > 50% / 1h | > 50% / 1 h, **≥3-attempt floor** | lower once baseline request volume is known |
| Linear webhook HMAC failures | > 3 / 1h | > 3 / 1 h, unchanged | fine as-is (security signal) |
| WAF rate-limit spike | > 500 / 15m | **> 2,000 / 1 h** — the only rescaled threshold | set once baseline mitigation volume is known. The 4× is the window rescale, not a policy change — keep that in mind when re-tuning |
| Retention prune runaway | > 5,000 rows / table / 1d | unchanged | leave it until the prune actually starts deleting (~2026-11) |
| Data-quality check (warn) | any > 0, **non-paging** (AECI-279) | **no alert** — dashboard + digest | mute/relax individual warn checks that prove noisy (e.g. known duplicate candidates) |
| Scheduled job failed (Worker email, AECI-1587) | n/a | every real failure, once per job, UTC day and reason | do not add a floor. A cron failing once is a real event, and the email says why |
| Backstop: failure email not sent, or post-write sync failed | n/a | any > 0 over 90 min, hourly | do not add a floor. An undelivered failure email is the one signal that has nothing behind it |
| *(new)* Per-cron staleness | n/a | 26 h daily jobs, including the `5 0` IndexNow drain (90 min until AECI-1136 made it daily) · 28 h the GitHub Actions `indexnow-send` runner (AECI-1476) and `outbound-clicks-export` runner (AECI-940; GitHub delays scheduled runs) · 90 min the `*/15` reconcile and the `7-59/15` sitemap rebuild · 8 h the `25 */6` claim-staleness check · 180 min the hourly poll (`observability/posthog/project-config.json`) | these are the *sweep's* allowances and already include margin for the sweep's own lateness. Tighten only if a cron's schedule changes |
| *(new)* Claim ticket un-started | 24 h | AECI-862. The age at which a claim ticket that exists in Linear escalates to `SUPPORT_EMAIL`. Set in `STALE_THRESHOLD_HOURS` (`apps/api/src/lib/claim-stale-check.ts`) | this is a **business-response** threshold, not a system one. Lower it if vendors complain about reply latency; raise it if the founders are being paged for tickets they have deliberately parked |
| *(new, AECI-946)* Google re-crawl worklist depth | n/a | **no alert, declined in writing**. `docs/runbooks/alerts.md` records why | the depth is a nav badge and a daily-checklist row, not a page. An alert here would fire on a normal Saturday, because a healthy queue is a non-empty queue. Revisit only if the badge proves ignorable |
| *(new, AECI-826)* Search-engine pings refused | n/a — **never alerted on by either plane**, which is the defect | > 90% of `aeci.indexnow.submit` failed over **72 h**, **≥3-submission floor**, checked **daily** | checked daily, not hourly, since 2026-09-24. **The window moved 24 h → 72 h with AECI-1136**: the drain now submits at most once a day, so a 24 h window never reached the floor of 3 and the alert could not fire. With three samples, > 90% means three refused days in a row. An empty buffer sends nothing, so a quiet stretch reads 0. Do not shrink the window below three days while the drain is daily |

### Home stats-card content tunables (AECI-280 / Phase 8.2)

Unlike the monitors above, these are **compute constants** in `apps/api/src/lib/home-stats.ts` — the
source/weighting knobs for `home.trending_products` and, since AECI-1572, `home.popular_products` (the
home hero's "Most viewed" row; trending is computed but no longer rendered, AECI-1573). Change the constant
and ship via a normal deploy/promote; the daily `0 7 * * *` cron **and** every successful
`POST /api/promote` recompute both keys. Values were set from the **2026-07-12 prod traffic pull** (see
[`POST_LAUNCH_HEALTH_REPORT.md`](./POST_LAUNCH_HEALTH_REPORT.md)); revisit against ~30 days of traffic and
once the PostHog join lands.

| Constant | Current | Retune signal |
|---|---|---|
| `TRENDING_WINDOW_DAYS` | 7 | validated (7d had 646 product-page views across 124 products); widen only if trending routinely under-fills at steady state |
| `TRENDING_LIMIT` | 5 | validated (top-5 well-separated: 17/17/17/12/12); raising it also requires bumping the `home.trending_products` Zod `.max(5)` cap in `@aeci/shared` |
| `POPULAR_WINDOW_DAYS` | 30 | set with AECI-1572 so a quiet month still names five products. Shorten it only if the row goes stale at healthy traffic |
| `POPULAR_LIMIT` | 5 | the hero row's length. Raising it also requires bumping the `home.popular_products` Zod `.max(5)` cap and the hero's `.slice(0, 5)` |
| `TRENDING_MIN_VIEWS` | 3 | the honesty floor. **Since AECI-582 (2026-08-13) `computeTrendingProducts` filters on the digest's `HUMAN` predicate**, so the card and the operator's numbers rank the same population; before that it counted every view, and crawlers dominate — of 1,121 product views in the trailing 7 days, only **74** were human, so the card was ranking products by how hard they were being scraped. Consequence: the floor is **no longer inert**. On the day the filter landed exactly 9 products cleared it on human views (8/8/5/4/4/3/3/3/3) — enough to fill the top-5, but a quiet week can now leave the key short or empty. `popular_products` shares this floor over 30 days on a narrower population, views classified `browser_with_human_evidence` or `unresolved` (AECI-1586). An empty list sends the hero's "Most viewed" row to its largest-categories fallback. Lower it if that row starts disappearing at healthy traffic |

**Population change (AECI-929).** Since the switch date in `ADMIN_PANEL_SPEC.md` §7.3, a view of an
integration pair page counts toward BOTH endpoint products, in trending and in the digest's top-products
table. Expect more products to clear `TRENDING_MIN_VIEWS` than before that date. The digest prints
"Includes integration-page views from <date>." under its table so a cross-date comparison is not misread.

Deferred to the AECI-280 ~30d follow-up: the PostHog-join weighting + recency decay, and the
card-resonance/swap review once PostHog + RUM have real volume.

### IndexNow drain cadence and buffer window (AECI-826 / AECI-1136 / §20.2)

Three constants govern the push channel, and all are config changes rather than redesigns.

| Constant | Where | Value | When to retune |
|---|---|---|---|
| `INDEXNOW_DRAIN_CRON` | `apps/api/src/lib/cron-schedules.ts` **and** the three `triggers.crons` blocks in `apps/api/wrangler.jsonc` | `5 0 * * *` (daily, 00:05 UTC, since AECI-1136; was `*/20 * * * *`) | Move both together — `cron-schedules.spec.ts` asserts they stay byte-equal, and `scheduled.ts` matches `controller.cron` by exact string, so a drift silently stops dispatching the job. Also move `maxAgeMinutes` for `indexnow-drain` in `observability/posthog/project-config.json`, or the liveness sweep misreads it. Two jobs cannot share one trigger, so it cannot be `15 0 * * *` (the snapshot). Daily because prod (2026-09-22..28) showed Bing accepting only the first request after 00:00 UTC. Add a second daily slot only with evidence Bing accepts two a day |
| `GSC_RECRAWL_PRIORITY` (tiers) | `apps/api/src/lib/gsc-recrawl-priority.ts` | reason → 1..4 | Shared with the Google worklist since AECI-1136. A retune moves both queues' order. Hub and facet pages have no reason and are tier 4 in `indexnow_queue`. Only rows buffered after a retune take the new tier |
| `INDEXNOW_QUEUE_MAX_AGE_DAYS` | `apps/api/src/lib/indexnow-queue.ts` | `9` (`INDEXNOW_RESEND_MIN_DAYS` + `INDEXNOW_EXPIRY_MARGIN_DAYS`, 7 + 2) | The containment bound on `indexnow_queue`, not a freshness judgement. A non-zero `aeci.indexnow.expired` means no send reached a URL for nine days: the channel was refusing submissions, or the daily send did not run and is a finding in its own right — fix the channel rather than widening the window |
| `INDEXNOW_RESEND_MIN_DAYS` | `apps/api/src/lib/indexnow-queue.ts` | `7` | How long the drain holds back a URL IndexNow accepted (AECI-1130). The row stays queued and goes out on the first drain after the window. Keep `INDEXNOW_QUEUE_MAX_AGE_DAYS` at least two days longer (AECI-2437). Equal windows let a held row expire unsent when the daily send starts earlier in the day than the accepted one. `indexnow-drain.spec.ts` asserts the margin and replays that case. Plans 1.9 states the 7-day hold and the 9-day stop, so changing either is a Plans bump. Shorten it only if Bing's crawled-to-submitted ratio has recovered and `aeci.indexnow.deferred` is holding back pages that really changed |

**Since AECI-1476 the request is sent by `.github/workflows/indexnow-send.yml` at `20 0 * * *`,
not by this cron.** The cron constant above now schedules only the expiry and the gauges. Moving
the send means editing that workflow's `schedule`; keep it after 00:05 so the expiry runs first,
and move the `indexnow-send` `maxAgeMinutes` in `project-config.json` with it. The table below
counts the runner's requests; the rules did not change.

**The ceiling this buys: one run a day (AECI-1136).** It was 72 ticks a day on the old `*/20`
cadence. Count runs and requests separately — conflating them is what AECI-833 corrected.

| | Requests per run | Requests per day |
|---|---|---|
| Empty buffer | 0 | 0 |
| Normal submission (up to 10,000 URLs) | 1 | 1 |
| **Sustained 429** | **1** | **1** |
| 5xx, transport error, or a 429 naming a `Retry-After` inside 10 s | up to 3 | up to 3 |

So 3 a day is the absolute worst case, and it is **not** the throttled case. On the old cadence
the same table read 72 and 216. Prod for 2026-09-22..28 showed about 60-70 refused requests a
day and one accepted, always the first after 00:00 UTC. That is why the drain is daily. The throttled case
is the one that matters, because it is the one where every request is guaranteed to fail against a
limiter we are waiting on — before AECI-833 it cost three per tick, measured in production as
`status: 429, attempts: 3` on the first real tick (2026-09-09 08:20:11 UTC). The retry rule lives
in `isRetryableStatus` (`apps/api/src/lib/indexnow.ts`): a 429 is retried only when IndexNow itself
names a time to come back. In practice the number is far lower than any row above, because an empty
buffer makes no request at all. The design this replaced produced eleven inside seven minutes.

### Google re-crawl worklist tunables (AECI-945 / AECI-946 / §20.2)

The Google half has **no cadence to tune**, because a person is the drain. What is tunable is the
ranking, and it is a map rather than a threshold, which changes how a retune is done.

| Constant | Where | Value | When to retune |
|---|---|---|---|
| `GSC_RECRAWL_PRIORITY` | `apps/api/src/lib/gsc-recrawl-priority.ts` | An exhaustive `reason` → tier map, tiers 1–4 | **The single place a re-tune happens.** It is deliberately a map rather than `pageTypeRank + changeClassRank`, because `trade.published` already sits outside the formula's two axes and the next exception would force a rewrite instead of an edit. It is typed `Record<GscRecrawlReason, number>`, so adding a reason without a tier is a compile error rather than a row that sorts as `undefined`. Retune when the Search Console outcome disagrees with the ranking, for example if pair pages turn out to be what actually ranks |
| `PAGE_SIZE` | `apps/web/src/app/admin/reindex/reindex-list.ts` | `25` | Rows per page on `/admin/reindex`, and the **only** page size that ships. Big enough that the operator rarely pages, small enough that the table stays scannable; the worklist is ordered, so anything below the cut is lower-tier work by construction. The server caps any `perPage` at `100` (`PageQuerySchema`, `packages/shared/src/api/common.ts`), so raising this past 100 silently fails validation. There is deliberately no second page-size constant in the API Worker: `GET /api/admin/reindex` builds the only worklist query that ships, because it needs the page, the `?priority=` filter and the matching `COUNT(*)` in one `db.batch` |

**There is deliberately no `GSC_RECRAWL_QUEUE_MAX_AGE_DAYS`, and adding one would be a defect.**
Its sibling `INDEXNOW_QUEUE_MAX_AGE_DAYS` (9) exists because a missed IndexNow ping is recoverable:
the sitemap covers the URL within days and nothing was decided by dropping it. A row aged out of the
Google worklist is the opposite. It is work that was queued, never surfaced to a human, and then
deleted, with no metric that would be non-zero afterwards. Unbounded growth is the cheaper failure,
and the table's own bound is the `url` unique index.

**What to watch instead of a threshold.** Queue depth is `pending_reindex` on
`GET /api/admin/summary`. The number to react to is not the total, it is **the age of the oldest
tier-1 or tier-2 row**. A standing tail of tier-4 rows is the design working. A week-old tier-1 row
means a new product page has been invisible to Google for a week, which is the thing this whole
mechanism exists to prevent.

### Search console tunables (AECI-818 / `ADMIN_PANEL_SPEC.md` §5.24.12)

The constants behind `GET /api/admin/seo/queue`, `/trend`, `/funnel` and the `seo.*` snapshot keys. They live
in `apps/api/src/lib/seo-queue.ts` unless the table says otherwise. A change to any of the first
three re-bases the `seo.*` series from the next snapshot. Stored days keep the value they were
written with, so note the date of the change.

| Constant | Where | Value | When to retune |
|---|---|---|---|
| `SEO_CRAWL_LOOKBACK_DAYS` | `lib/seo-queue.ts` | `28` | Search Console's own reports use 28 days. Shorten it only if Google revisits catalog pages more often than monthly and the lane fills with pages it already holds |
| `SEO_UNCRAWLED_GRACE_DAYS` | `lib/seo-queue.ts` | `7` | A page younger than a week is not overdue. Keep it equal to `SEO_CRAWL_COHORT_DAYS`, so Panels 1 and 2 agree on "late" |
| `SEO_CRAWL_COHORT_DAYS` | `lib/seo-queue.ts` | `7` | The "crawled within 7 days" window on Panel 2 |
| `SEO_TREND_WEEKS_DEFAULT` | `packages/shared/src/api/admin-seo.ts` | `12` | A quarter of weeks. `?weeks=` accepts 1 to 26 (`SEO_TREND_WEEKS_MAX`) |
| `SEO_QUEUE_PAGE_SIZE` | `packages/shared/src/api/admin-seo.ts` | `25` | The default `perPage` of the queue. The server caps `perPage` at 100 |
| `CONCRETE_PATH_SINCE` | `lib/seo-queue.ts` | `2026-08-18T03:49:00.000Z` | A fact, not a tunable: the first production row with a `concrete_path`. Never move it |
| `EDGE_VERIFIED_SINCE` | `lib/seo-queue.ts` | `2026-10-13T08:02:33.500Z` | A fact, not a tunable: the first production row with `cf_verified_bot_category`. Read from production on 2026-11-24 with `SELECT min(created_at) FROM page_views WHERE cf_verified_bot_category IS NOT NULL`. Never move it |
| `INSPECTION_TOOL_SPLIT_SINCE` | `lib/seo-queue.ts` | `2026-11-30T00:35:56.000Z` | A fact, not a tunable: when the production API Worker began storing `Google-InspectionTool` as its own `bot_name` (AECI-2061, classifier `tc-2026.11.3`). It is the `DEPLOYED_AT` of prod promote run 46329652653 (`312c6ace`), the first production promote that carried AECI-2061. Recorded on 2026-12-03 (AECI-2222). A crawl read that reaches before it carries `crawler_label_includes_inspection_tool` (`API_CONTRACTS.md` lists the per-endpoint test). AECI-824's clean data starts here. Never move it |
| `SEO_FUNNEL_WINDOW_DAYS` | `lib/seo-funnel.ts` | `28` | The Panel 3 funnel window. Keep it equal to `SEO_CRAWL_LOOKBACK_DAYS` and to the ingest's 28-day counts, or stages 1 and 3 stop describing the same length of time |

### Trade publication floor (AECI-539 / AECI-546)

Also a compute constant rather than a monitor: `TRADE_PUBLISH_MIN_PRODUCTS` in
`packages/shared/src/api/trade-publish.ts`. `TRADES_VOCABULARY.md` §6 names it launch-tunable and points
here, so it is listed for real.

| Constant | Current | Retune signal |
|---|---|---|
| `TRADE_PUBLISH_MIN_PRODUCTS` | 1 | The floor a trade must clear before its `/trades/:slug` page is listed, indexed, sitemapped, and pinged. **Already retuned once: 3 → 1 on 2026-08-14.** The AECI-547 backfill landed and left 7 of the 34 terms carrying products (roofing 5, hvac-mechanical 3, electrical 2, sitework-utilities 2, and three at 1); a floor of 3 published only 2 of them, so the floor — not tagging coverage — was what suppressed the namespace. At 1 it withholds only the 27 zero-product terms, and single-product pages are deliberately admitted. **Raising it back** is justified if published trade pages read as thin *while tagging is healthy* — the §1.1 test is whether the page answers "what understands MY work" rather than duplicating the all-products list — or if the single-product pages measurably underperform in Search Console (impressions without clicks, or exclusion as "Crawled – currently not indexed"). Give them a full indexing cycle first. **Do not raise it to hide an under-tagged catalog**: an under-tagged catalog and an over-permissive floor look identical in the term count, but the fix for the first is tagging, and raising the floor only hides the symptom. There is no headroom left below — 1 is the minimum meaningful value, since 0 would publish all 34 terms including 27 empty pages. |

Changing it is a normal deploy — no migration, no redirect (an unpublished trade already resolves at
its permanent URL, so a term crossing the floor simply becomes indexable). Two follow-ups the deploy
does **not** do for you, both because a floor change moves terms across the gate without any promote
behind it:

1. **Purge `index:trades` and `taxonomy`, and force a sitemap rebuild**, or the edge serves the old
   membership until the TTLs lapse. The automatic purge is a promote hook; there is no promote here.
   The sitemap applies the floor in the API build job (`apps/api/src/lib/sitemap-build.ts`), so put
   `sitemap:dirty` after the API deploy (`docs/runbooks/alerts.md`, "Sitemap is stale"). The next `7-59/15` tick
   rebuilds and purges `sitemap` itself.
2. **Announce the newly indexable term URLs.** The IndexNow ping (Google's was removed in AECI-747 — it only ever accepted `JobPosting`/`BroadcastEvent`) is the same
   promote hook, so nothing tells an indexing service the pages exist. Run
   `pnpm --filter @aeci/api ops:submit-trade-urls -- --env production` (dry-run) to see the set, then
   re-run with `--apply --allow-production`. It verifies each page really serves without `noindex`
   before submitting, so run it **after** the purge — if the edge is still serving the old
   membership, it will correctly refuse rather than ping `noindex` pages.

### 3a-bis. Crawler visibility of the listing pages (AECI-746)

> **A listing page can look perfect in a browser and be empty to Google.** Until
> AECI-746, `/products` and every taxonomy browse page server-rendered their error
> branch — "Couldn't load products. Refresh to try again." — with zero product
> links. The grid fetched its data with a RELATIVE `/api/products` URL, which
> resolves fine in a browser (against the page origin) and does not fetch during
> SSR on the edge. Every crawler reads the raw HTML and does not run our
> JavaScript on its first pass, so every crawler saw the error.
>
> Measured cost, August 2026: **Googlebot reached 177 of the 1,445 sitemap URLs
> (12%)** while **Bingbot reached 940 (65%)**. Bing was assumed fine because IndexNow
> pushes URLs to it directly and it never has to discover anything by crawling
> *(**that assumption was unsupported** — AECI-826 found every production IndexNow
> submission failing with HTTP 429, so Bingbot's 65% was ordinary sitemap crawling and
> nothing else. AECI-826 rebuilt the channel as a buffer plus a drain cron (every 20 minutes,
> daily since AECI-1136), but
> **the fix is unproven until `aeci.indexnow.submit{outcome:ok}` is non-zero in prod**.
> Do not cite this sentence as evidence the push works. *Update 2026-09-28: `outcome:ok`
> is non-zero in prod, once a day, on the first request after 00:00 UTC. The drain is daily
> since AECI-1136 for that reason.*)*; Google
> has no *automated* push channel (its Indexing API is documented for `JobPosting` /
> `BroadcastEvent` only), so it must crawl — and every hub page was a dead end.
> *(Corrected 2026-09-09, AECI-799: Google does have a **manual** push channel and we
> use it — URL Inspection → Request Indexing, run by hand after a promote. It reaches
> a handful of URLs a day at best, so it does not change this paragraph's arithmetic;
> it does mean "no push channel" was never quite true. See §2a. Superseded 2026-09-14
> (AECI-946): the operator works the `/admin/reindex` worklist daily. See §2a.)*
> Googlebot spent 260 of its 983 monthly crawls on `/` alone and fetched the
> sitemap twice.
>
> **Check it with one command, against a DEPLOYED environment:**
>
> ```bash
> ./scripts/check-ssr-listings.sh https://www.aecintegrations.com
> ```
>
> It counts product links in the raw HTML of five listing pages and exits non-zero
> if any is a dead end. Since AECI-840 both promote workflows run it as a blocking
> step against the host they just deployed, so a manual run is a spot check, not
> the gate. Run it after any change to `createPaginatedIndex`, the
> listing routes, or the SSR data path — and as a spot check when Search Console
> coverage looks wrong.
>
> **A non-200 is a FAIL, not a skip (AECI-753).** A page that answers 403 — a
> Cloudflare challenge, most often — is a dead end to a crawler exactly as a blank page
> is, so it exits **1** naming the code. A page that never answers at all exits **2**,
> "could not check". Only `exit 0` means all five pages were actually seen. Before
> AECI-753 every one of those cases printed `RESULT: PASS` and exited 0.
>
> **Local dev cannot answer this question.** Under `wrangler dev` the relative URL
> resolves to `http://localhost:<port>` and succeeds, so local passes with *and
> without* the fix (verified 2026-08-31). A green local run means "no regression",
> not "fixed". Use staging or production.

### 3a-ter. The digest headline is a RESIDUAL, and the telemetry behind it can go missing (AECI-869)

> **Retired 2026-10-23 (AECI-1460).** The residual is gone from the 05:00 email, its subject and
> `/admin/overview`. So are the corroborated line and the PostHog line described below. The four
> D19 traffic classes are the only population figure (§3c step 5). From AECI-1346 (2026-10-22)
> until then the residual sat below the classes as the previous measure. This section is history,
> except the coverage threshold and the telemetry-health line further down, which still qualify the
> classes. Read "the headline" in this section as "the residual".

**What the headline means now.** The 05:00 email and the `/admin/overview` lead tile both read
**"N requests of unresolved origin"**. Same figure, same subtraction, same
`unresolvedRequests()` call (`apps/api/src/lib/analytics-digest.ts`) — the word *human* is what
changed, and only on those two surfaces. It was removed because every exclusion behind the number is
a **negative** test: not on the crawler list, not failing the AECI-658 header checks, not over a
swarm threshold. None of that is evidence of a person.

AECI-868 is why this stopped being a wording preference. For four days production wrote every
full-document arrival with a NULL `cf_asn`, so `countDistinct(cf_asn)` was zero, both swarm ratios
and the ASN-rotator grouping could not fire over a population of any size, and the §13 D15 operator
retro-join could not match. The residual read **364 / 699 / 680** on 2026-09-08/09/10, the email
called all of it human, and nothing anywhere said the exclusions had lost their input. A blind day
is indistinguishable from a quiet one unless something measures the pipe.

**The word "human" now appears on exactly one line** — the corroborated one — because that line names
its own evidence in the same sentence: a NAMED external search or social referrer. It is supporting
evidence, not a verified floor, and it is a **subset** of the headline rather than an addend to it.

**The PostHog line is a separate observation, not a bound.** Its HogQL filters event, date and host
and nothing else (`lib/posthog-query.ts`), so it counts operators and any script that runs
JavaScript; `uniq(person_id)` is an identity count. Twice in August its "1 person" was the operator
(2026-08-23 and 2026-08-26). Do not add it to, subtract it from, or bracket the headline with it. The
email says so in both renderings.

#### The coverage threshold — a launch tunable

| Constant | Value | Where | Why |
|---|---|---|---|
| `ARRIVAL_CF_COVERAGE_MIN` | `0.95` | `apps/api/src/lib/arrival-coverage.ts` | The share of a day's full-document arrivals that must carry a `cf_asn`. Not 1.0, because a small NULL tail is legitimate and permanent — `request.cf` is absent on a non-Cloudflare runtime and the row is still written. The observed healthy state is ~100% and the defect took it to **0%**, so any threshold in this region separates the two. Low enough that normal noise never fires, high enough to catch a partial regression (one entrypoint, one route class) before a human notices a missing bot split |
| `LANDING_CF_COVERAGE_MIN` | `0.9` | `apps/api/src/lib/data-quality.ts` | The share of a 30-day window's `mailing_list` signups that must carry an `asn` (AECI-876). Lower than the arrival floor **because the denominator is smaller, not because the bar is softer.** Read it with the row minimum below — they were chosen as a pair, and neither is meaningful alone |
| `LANDING_CF_COVERAGE_MIN_ROWS` | `10` | `apps/api/src/lib/data-quality.ts` | Below this many signups in the window the check reports "nothing to measure" and passes (AECI-876). For one legitimate NULL to be survivable the denominator must satisfy `N >= 1 / (1 - floor)`; at `0.9` that is ten. **Raising the floor to `0.95` without raising this to twenty would make one odd row a failing run** |
| `BROWSER_EVIDENCE_COVERAGE_MIN` | `0.8` | `apps/api/src/lib/data-quality.ts` | The share of the previous UTC day's Turnstile-pass arrivals that must carry a browser report (AECI-1715). **A starting value, not a ruling.** AECI-1715 records the first production reading, and the floor moves to fit it |
| `BROWSER_EVIDENCE_COVERAGE_MIN_ROWS` | `20` | `apps/api/src/lib/data-quality.ts` | Below this many Turnstile-pass arrivals in the day, the check reports "nothing to measure" and passes (AECI-1715). A starting value, like the floor. At `0.8`, twenty rows survive four missing reports |

**`ARRIVAL_CF_COVERAGE_MIN` was measured on 2026-09-22 and left at `0.95` (AECI-875).** Across the
eight full UTC days after the fix, 2026-09-14 through 2026-09-21, production wrote **20,876 of
20,876** arrivals with a `cf_asn`. The NULL tail was **0.000% on every day**, so the floor is loose by
the whole 5% and no normal day comes near it. The legitimate NULL tail the rationale above allows for
has not yet been observed in production. Lower the floor only if a real tail appears; do not raise it
to `1.0`, because one `.cf`-less request would then fail the day. **The promote day, 2026-09-13, reads
degraded by design.** Its stored `quality.arrival_cf_coverage` is `0.926` (4,870 of 5,257), below the
floor, because the 387 arrivals before the 04:00Z cutover had no ASN. That day was genuinely 7%
blind, so the degraded marker and the suppressed deltas on it are correct, not a calibration miss.

**The landing pair has one reader**, unlike the four below — the nightly check and nothing
else. That is why it lives beside the check in `data-quality.ts` rather than in its own
module: AECI-876 deliberately added no `metrics_daily` series, no digest line and no admin
tile, because nothing downstream consumes the figure the way four surfaces consume the
arrival one.

**`ARRIVAL_CF_COVERAGE_MIN`: one constant, four readers**, and that is the point of it being exported rather than restated: the
nightly `arrival_cf_coverage` data-quality check (§0b), the digest's health line, the
`/admin/overview` tile envelope, and `readDegradedArrivalDays`. Change it in one place and every
surface re-decides, **including every past day** — which is exactly why `metrics_daily` stores the
ratio and never a `degraded` boolean.

**When coverage is below the bar**, both surfaces print: *"Arrival network telemetry unavailable for
this day; network-based exclusions did not run."* It is absent when healthy, and absent on a day with
no arrivals at all — an empty night is not a defect, and a warning that fires every quiet night stops
being read.

#### The degraded-day rule for deltas and charts

`metrics_daily` carries **`quality.arrival_cf_coverage`** (§9.3), written by the 00:15 snapshot and
reconstructable by `pnpm --filter @aeci/api ops:backfill-metrics-daily` — the `cf_asn` values
themselves are gone forever, but the NULLs are still in `page_views`, so a backfill over
2026-09-07 → the fix day marks those days **from the rows themselves** rather than from a list of
dates somebody has to remember. Three rules follow, and all three are enforced in code rather than
left to the reader:

1. **Day-over-day deltas are suppressed, not hedged.** When either the reported day or the prior day
   is degraded, `deltaText` prints *"not comparable with the prior day (arrival network telemetry was
   unavailable)"* and no arithmetic at all. A delta is a single claim, and a claim qualified
   underneath itself is still read as the claim — the figure is what gets quoted. **Either** day, not
   both: a measured day beside a blind one is the case that misleads, because the blind day
   over-reports, so the morning the pipeline breaks prints growth and the morning it is fixed prints
   a collapse.
2. **Sign-ins are exempt.** `accounts.sign_ins_new` buckets `profiles.created_at` and reads no
   network column, so its delta stays a real comparison on a blind day. Suppressing it would be a
   false alarm.
3. **The 30-day chart marks the days rather than dropping them.** Each `series_30d` point carries
   `degraded`, and `series_spans_degraded_days` counts them in the honesty envelope. Since
   AECI-1346 the chart draws the four classes from `classification_series_30d`, and this rule
   applies to the class chart. A day with **no
   stored coverage row is `false`** — "not assessed", never "blind" — because painting every
   unmeasured day red is the one failure mode a telemetry marker must not have.

**Writing those rows to production is a data operation, not a deploy.** The code ships first; the
backfill over the AECI-868 window is sequenced separately and recorded in the issue when it runs.

---

### 3b. Traffic classification — auditing the digest's "humans" (AECI-526 follow-up)

> **The current rules are in `docs/BOT_TRAFFIC_CLASSIFICATION.md`, which wins over this section.**
>
> **Retired 2026-10-23 (AECI-1460).** The residual, `AutomationExclusion`, the corroborated floor
> and the PostHog lower bound are gone from the digest and `/admin/overview`. The detectors in this
> section keep running, as inputs to the D19 classifier (§3c). Their constants are listed in
> `docs/BOT_TRAFFIC_CLASSIFICATION.md` §2.15.
> The banner paragraphs below are history.
>
> **Since AECI-869 the headline is called "N requests of unresolved origin"** — same figure, same
> subtraction, new name and a telemetry-health line beside it. Since AECI-1346 it is the previous
> measure, below the four traffic classes (§3c step 5). **§3a-ter above is the current
> description**; everything below is the history that produced it, and every occurrence of "human
> views after automation" in this section names the figure this one renamed. The word *human* now
> appears on the corroborated line alone.
>
> **Since AECI-741 the digest's HEADLINE is the post-automation figure**, not the raw
> server-side count. Subject and primary stat both carried it, with
> the raw count demoted to a sub-line beside it. Read the sections below with that in mind: where
> they say "the headline is an upper bound" they now describe the **sub-line**.
>
> **Two properties of the new headline that are load-bearing.** Its day-over-day delta is computed
> **filtered-against-filtered** — `detectSwarms` runs over the prior day too, because comparing a
> filtered day against an unfiltered prior day would print a fabricated collapse every morning.
> And "the detector ran and flagged nothing" renders differently from "the detector did not run":
> the second prints the raw count *plus an explicit UNFILTERED warning*, because a failed detector
> must never be able to look like a clean day.
>
> **And since AECI-745 (2026-09-01) you do not have to open the email to read it.**
> `/admin/overview` leads with the same post-automation figure, from the same
> `humanViewsAfterAutomation()` call — the collector now runs the detector, so both surfaces
> subtract one number by construction rather than by two callers agreeing. The daily read below
> can be done on the panel; the email remains the push. Two differences to hold onto when you do:
> the panel's **7-day delta and 30-day chart are RAW** (filtering them means re-running the
> detector over every day they span, and the tile's caption says so), and the filtered *series*
> is the snapshot-only metric `traffic.page_views_human_after_automation`, which **starts the day
> the cron first wrote it** — it is not backfillable, so earlier days are absent rather than zero.
>
> **The raw figure remains an UPPER bound — and since 2026-08-26 the email says so
> itself.** AECI-658 / AECI-660 changed three things, so the number no longer has to be mentally
> corrected by whoever reads it:
>
> - The subject line qualifies the raw count (**"(N raw)"**, or **"up to N human views"** when the
>   filter did not run), and the body labels it an upper bound. `page_views` is written
>   server-side on every full-document load, so any crawler that does not run JavaScript is still
>   in it.
> - A **lower bound** is reported beside it: the PostHog count for the same UTC day and host
>   (`lib/posthog-query.ts`). PostHog fires only when JS runs *and* the visitor consented, so a real
>   person who declines is invisible. The truth is between the two, and a large gap means most
>   arrivals never ran our JavaScript. Needs `POSTHOG_QUERY_API_KEY` + `POSTHOG_PROJECT_ID`; absent,
>   the email says the floor is unavailable and never prints a fabricated `0`.
> - An **Automation signal** line appears when the swarm detector (below) flags anything.
> - Since **AECI-683** a **corroborated floor** is printed beside the two bounds: human views that
>   arrived with a NAMED external search or social referrer, and the §9.8 visitors behind them.
>   It is the only one of the three figures a rotating-proxy pool cannot inflate — a proxy sends
>   no `Referer` at all. Read it as a floor (Referrer-Policy strips real referrals into `Direct`)
>   and remember it rests on a **claim** (§9.7 — production holds one confirmed forgery).
>   A **third caveat, and the one that actually bit** (AECI-743): the floor counts ROWS, and until
>   2026-09-01 nothing guaranteed one document load wrote one row. The 2026-08-29 digest printed
>   "Google — 2 views" off a single arrival counted twice, 83 ms apart — a 100% error on the very
>   figure chosen because it could not be inflated. Ingest now refuses a duplicate
>   (`API_CONTRACTS.md` §6.9, "One document load, one row"), but **rows written before that date are
>   not repairable**, so any floor quoted from an earlier day needs checking against
>   `scripts/ops/2026-09-page-view-duplicates/find-duplicates.sql`. Two days are wrong:
>   2026-08-29 (2 → 1) and 2026-08-18 (4 → 3).
>
> The worked example that forced this: on **2026-08-23** the digest emailed "48 human views."
> PostHog for the same day recorded **5 pageviews from 1 person**, and those five were the
> operator's own session, which the digest had already excluded. The 48 produced **zero**
> client-side events.
>
> **And the example that forced AECI-683, three days later.** On **2026-08-26** the digest emailed
> "up to 102 human views" and the PostHog floor read "47 page views from 1 person" — so it looked
> like the pair was working. It was not: that *one person was the operator*, whose client tracker
> has no operator suppression. Decomposed against prod D1, the 102 were ~22 operator views a
> **lapsed admin session** left unflagged, 26 correctly-flagged swarm, ~35-40 automation sitting
> under the thresholds, and **8 views from 7 visitors** that a named external referrer corroborates.
> Both bounds were measuring the operator; only the third figure tracked people.

#### The rotating-proxy swarm detector (AECI-658)

`lib/swarm-detection.ts` groups a window's human views by `user_agent_hash` and flags a hash whose
views came overwhelmingly from *different networks*. The 2026-08-23 shape it was built from: 48 views
across **44 ASNs and 31 countries** but only **18 UA hashes**, with one hash reading nine different
pages from nine different countries on nine different networks and never repeating one.

`cf_asn` shatters a swarm like that into 44 apparent visitors; `user_agent_hash` reassembles it into
seven. It is the same join AECI-582's backfill used retroactively (`recover-ua-names.sql`), pointed
forward at live traffic.

**Since AECI-742 a hash is not re-adjudicated from scratch every morning.** The ratio test was
evaluated per-day and independently each day, so a swarm that happened to reuse one network on a
quiet day dropped under `SWARM_MIN_ASN_RATIO` and was counted as a person for that day.
`53304b2e...` was flagged on 8/29 at ratio 1.00 and escaped on 8/30 at 0.70; `02048353...` did the
exact inverse. Between them that was **18 of the 37 residual views** across those two days - the
largest single bucket left in the post-automation headline, and not a different client but the same
one on a quieter day.

`detectUaHashSwarms` now carries a **prior**: a hash flagged on `SWARM_PRIOR_MIN_FLAGGED_DAYS` of the
previous `SWARM_PRIOR_LOOKBACK_DAYS` days is held to `SWARM_RECURRING_ASN_RATIO` /
`SWARM_RECURRING_MIN_VIEWS` instead of the standing pair, and `SwarmCandidate.priorFlaggedDays`
records how much history justified it. **Three properties are load-bearing, and any retune has to
preserve all three:**

- **The prior is built at FULL strength only** - never from a relaxed flag. Otherwise the memory
  bootstraps itself: a relaxed flag would justify tomorrow's relaxed flag, and a hash that once
  crossed the line could never get back out however it behaved.
- **The lookback ends at the reported window's start**, so a day never counts toward its own prior.
- **The bar is lowered, not removed.** `SWARM_RECURRING_ASN_RATIO` must stay above zero, or the
  prior becomes a permanent one-way list.

It also **binds a fixed number of parameters** (ten in the emitted statement — the window bounds, the
path prefixes, and the retro-join's two offsets) regardless of how many hashes exist, for the reason
the operator retro-join is written the same way.

**The one thing that read is expensive without: `page_views_operator_pair_idx` (migration 0019).**
`NOT_INTERNAL`'s retro-join is a correlated `EXISTS`, so absent that partial index the planner runs a
full `SCAN op` per candidate row rather than a covering-index lookup. Measured over 41k rows that is
**8 ms with the index against 4.3 s without**; against prod-shaped data a 14-day window costs
**14 s and 42.7M rows read** with the index missing, versus 5 ms for the same grouping with the
retro-join removed entirely. The index ships in the same migration as the retro-join that needs it
and `promote-to-prod` applies migrations, so the two cannot separate in a promoted environment — but
**if this read ever looks slow, check `sqlite_master` for that index before tuning any threshold.**

**Swept over production for the 16 days to 2026-08-30** (read-only `SELECT` against prod D1), the
relaxed bar adds **82 views** and - this is the number that matters - **every hash it newly flags is
already one of the eight known swarm hashes.** No hash outside that set is admitted on any day. The
digest also says out loud when the lower bar applied, because a reader comparing the note against the
day's own rows would otherwise find a candidate sitting under the published threshold and conclude
the detector had drifted.

#### The user-agent rotator detector — the exact inverse (AECI-683)

A grouping is blind to whatever it groups **on**. Rotate the user-agent instead of the IP and the
detector above collapses: on **2026-08-26**, AS47544 (IQ PL Sp. z o.o., Poland) read five product
pages under **four distinct UA hashes**, so every group was a singleton, every one was under
`SWARM_MIN_VIEWS`, and the day counted five visitors.

`detectAsnRotators` is the mirror image — group by `cf_asn`, flag one network serving nearly a new
fingerprint per request. Between them the two groupings cover both ways a client dilutes itself:
many networks behind one fingerprint, or many fingerprints behind one network.

**The request-shape verdict is a HARD GATE here, and that is the difference.** For a UA hash,
spanning many networks is anomalous on its own and `nonBrowserViews` is corroboration a reader
weighs. For an ASN it is the reverse — a high UA-hash ratio is the *normal* shape of any shared
network (an office NAT, a campus, a café), so cardinality alone would flag real people constantly.
A rotator cannot launder the shape of its own requests. Without the gate this is a
shared-connection detector wearing a bot detector's name.

#### The verdict as sufficient evidence, with no floor (AECI-744)

Both groupings above check a **view-count floor before any evidence is weighed** (`SWARM_MIN_VIEWS` /
`ASN_ROTATOR_MIN_VIEWS`, enforced in SQL as `HAVING count(*) >= …`). A group under the floor never
reaches the code that reads its `client_verdict`, so a low-volume automated client was invisible no
matter how obviously non-human its requests looked.

Decomposed against production D1 on **2026-08-31**, that was **~7 of the 37 residual views** for
2026-08-29/30. The clearest case: `87012404…` — three views, three different US networks (Charter,
**Rockion LLC**, Airfiber), one fingerprint, seventeen hours apart, ASN ratio **1.00**, and every one
of the three carrying `client_verdict = 'inconsistent'`. Under the floor by exactly one view. Four
more singletons the same two days carried `non-browser` / `inconsistent` on cloud and hosting ASNs
(Shanghai UCloud AS23724, "365 Group" AS18450, a DE "Private Customer", a KR host).

**The floors are right for what they protect, and wrong here.** They exist because a *ratio* over a
tiny sample is meaningless — one view is trivially "1 ASN for 1 view". But `client_verdict` is not a
ratio and not an inference over a sample: it is a direct observation about the headers of *that*
request. It needs no sample size to mean something. So `detectNonBrowserClients` flags **per row**,
with no floor, no grouping and no ratio, and reports a descriptive by-network rollup
(`verdictCandidates`) purely so the operator can see which networks without querying D1.

That makes **three** uses of `client_verdict`, deliberately not interchangeable — the module header
names which call site uses which, and so does this table:

| Use | Where | Meaning |
|---|---|---|
| **Hard gate** | `detectAsnRotators` | Required. Cardinality alone is the normal shape of any shared network. |
| **Corroboration** | `detectUaHashSwarms` | Reported beside the ratios (`nonBrowserViews`); filters nothing. |
| **Sufficient** | `detectNonBrowserClients` | Decides on its own, per row, no floor. |

All three are **NULL-safe**, and that is a constraint not a detail: `IN` against a NULL verdict is
NULL, so every row written before the column shipped (and every `'browser'` / `'unknown'` row) counts
as **no evidence**, never as "not a browser". `page-view-predicates.ts`'s `notFlagged()` complement
carried the same NULL-safety on the same axis until AECI-1460 deleted it on 2026-10-23. The verdict
now reaches reports only through the classifier.

**Still read-side only.** No `is_bot` write, and the commercial proxy/seedbox ASNs this surfaced
(RapidSeedbox AS214483, Web2Objects AS62874, UAB code200/Oxylabs AS27411, Rockion AS199737) did
**not** join `DATACENTER_ASNS` — see the standing rule below.

`swarmFlaggedViews` is a **union** across all three shapes, never a sum: a view can match more than
one, and adding the totals would report more suspicious views than the day contained.

**Launch-tunable thresholds.** The table of constants moved to `docs/BOT_TRAFFIC_CLASSIFICATION.md` §2.15 (AECI-1577). Change a value there and in its module in the same PR. `bot-traffic-classification-doc.spec.ts` fails CI when the two differ.

History follows. It describes the rule from before the freeze, not the current one.

**Before 2026-10-23: tuning any threshold in the tunables table obsoleted the stored `traffic.page_views_human_after_automation`
series, and nothing detected it (AECI-827 / ADR 0027).** The AECI-827 re-check converges
`metrics_daily` when a raw count moves, and recomputes the filtered key alongside it. A threshold
change moves `flagged(X)` for **every** stored day with no change to any raw count, so the re-check's
trigger set is empty, the pass does nothing, and the stored series silently mixes two definitions.
That key is snapshot-only and in `NOT_BACKFILLABLE`, so there is no repair tool at all —
`ops:backfill-metrics-daily` cannot reach it. So: **before changing a value here, decide what the
stored series means afterwards, and record the date in `POST_LAUNCH_HEALTH_REPORT.md` so a later
reader can see the seam.** The three raw `traffic.*` keys are unaffected; they do not read these
constants.

**Measured false-positive rate, and the honest caveat on it.** Swept across production for the 30
days to 2026-08-27, the ASN detector fires **exactly once** — AS47544 on 2026-08-26 — and flags no
other network. But `client_verdict` did not exist before the AECI-658 deploy landed on **2026-08-26**
(0 rows carry one on 08-25, 877 of 918 on 08-26), and the gate treats a NULL verdict as *no
evidence*. So that sweep is really **two days of evidence, not thirty**. Re-run it after a month of
verdict coverage before concluding the thresholds are right.

```bash
cd apps/api && pnpm exec wrangler d1 execute aeci-app-production --env production --remote \
  --command "WITH pop AS (SELECT * FROM page_views WHERE created_at >= date('now','-30 days')
                 AND is_bot = 0 AND path NOT LIKE '/admin%' AND path NOT LIKE '/account%'
                 AND (is_operator IS NULL OR is_operator = 0))
             SELECT substr(created_at,1,10) d, cf_asn, max(cf_as_organization) org, count(*) views,
                    count(DISTINCT user_agent_hash) uas,
                    sum(CASE WHEN client_verdict IN ('inconsistent','non-browser') THEN 1 ELSE 0 END) nb
               FROM pop WHERE cf_asn IS NOT NULL GROUP BY 1,2
              HAVING views >= 4 AND (uas*1.0/views) >= 0.8 AND nb > views/2.0 ORDER BY 1 DESC"
```

#### The operator session-lapse retro-join (AECI-683)

`is_operator` is decided **once, at ingest**, and `lib/operator-session.ts` resolves every failure to
`false` — deliberately, so an auth hiccup costs a flag rather than the page-view row. **An expired
access token used to be one of those failures.** An operator browsing across a token expiry therefore
wrote flagged rows, then unflagged rows, then flagged rows again, and nothing on the unflagged ones
distinguished them from a visitor. On 2026-08-26 that was **22 views in one 105-minute gap**, ending
on `/auth/login` — which is what a lapse looks like from the outside.

> **Narrowed at the write side by AECI-689 (§13 D22, 2026-09-14).** A token whose signature, issuer
> and audience all verify but whose `exp` passed less than `OPERATOR_TOKEN_GRACE_SECONDS` (24 h) ago
> now flags. The clock moved and nothing else did — the signature is still checked and `profiles.role`
> is still re-read — so the flag stays unclaimable. The retro-join below is **unchanged** and is still
> what covers an expiry older than that window, plus every row written before 2026-09-14. Expect the
> `operator_leak_excluded` figure to fall once this reaches production, and read that as the write
> side working rather than as the inference weakening. Since AECI-1460 (2026-10-23) the figure is
> read as `internal_excluded.operator_leak_inferred` on the classes' internal line.

`NOT_INTERNAL` (`lib/page-view-predicates.ts` since AECI-745; `lib/analytics-digest.ts` when this was written) now carries a third half: a correlated `NOT EXISTS` that
excludes a row sharing a `(user_agent_hash, cf_asn)` pair with a verified operator row within
`OPERATOR_PAIR_LOOKBACK_DAYS`. Four things about it are load-bearing:

- **The pair, never either half.** Measured 2026-08-19 (`operator-pairs.sql`): the operator's second
  browser hash spans **6 ASNs across 5 countries**, so flagging the hash deletes real visitors in
  four countries; and "everything from Indonesia" was 44% false positives at 50% recall. The pair is
  also exactly the tuple §9.8 already calls a "visitor".
- **Anchors come from `is_operator = 1` only.** The ops backfill could also prove a pair from an
  `/admin*` row, because no visitor reaches one. That is gone: since AECI-575's write-side guard,
  untracked routes are not written **at all**. `/account` would be wrong regardless — every
  signed-in member reaches it.
- **It is an INFERENCE, so it is reported.** The path and session halves are facts about the request
  and are excluded silently. This one is a judgement about identity, so the digest prints
  `operatorLeakViews`, `job_runs` records it, and `/admin/overview` returns
  `operator_leak_excluded` with an `operator_leak_is_an_inference` note. Since AECI-1460
  (2026-10-23) both surfaces report it on the classes' internal line as
  `internal_excluded.operator_leak_inferred`. The wire field and its note are gone. Silence here would be the
  same failure the headline number itself was guilty of. **All three suppress themselves when the
  figure is zero** (AECI-836 brought the note into line with the other two): there is no inference
  to disclose on a day the retro-join removed nothing, and a caveat with no number beside it
  teaches the reader to skip the ones that have one.
- **It does not reach every leaked row, by design.** On 2026-08-26 the decomposition put ~26 views on
  the operator; the rule recovers **22**. The other four sit on UA hashes that never carried an
  `is_operator = 1` row of their own, so no pair proves them. Recovering those would mean widening to
  the ASN, which is the rule measured to be wrong in both directions.

It is served by the partial index `page_views_operator_pair_idx` (`(user_agent_hash, cf_asn,
created_at) WHERE is_operator = 1`), which stores entries only for operator rows — a few hundred of
~27k — so the write cost on the app's hottest table is effectively zero. Confirm with
`EXPLAIN QUERY PLAN`; it should read `SEARCH op USING COVERING INDEX page_views_operator_pair_idx`.

**Known ceiling — it works because we are small.** A `user_agent_hash` is a browser *build*
fingerprint, not a person: thousands of unrelated people share "Chrome 128 on Windows 10" exactly, so
at real volume a popular hash legitimately spans many ASNs and cardinality alone would light up
constantly. The signal that survives growth is the **combination** with `client_verdict` — a
high-cardinality hash whose rows are *also* mostly `inconsistent` / `non-browser`. That is what
`nonBrowserViews` and `isCorroboratedByRequestShape()` are for; read them alongside the ratios, never
the ratios alone. Revisit both thresholds when human volume passes a few hundred views/day.

**It never writes `is_bot`, and must not start.** The rule from AECI-582 is unchanged and applies
doubly here: do **not** widen `DATACENTER_ASNS` to catch a residential-proxy swarm. Those ASNs are
genuine consumer ISPs — that is the entire point of a residential proxy — and the map drives the
**live** classifier, so listing them would classify real people's ISPs as datacenters.


The digest's headline **Traffic (humans)** filters on `page_views.is_bot IS NOT 1`, written at ingest by
`classifyTraffic(ua, asn)` (`apps/api/src/lib/bot-classification.ts`). The UA half is reliable — crawlers
self-name. The **ASN half is a hand-maintained list** and is the weak point: CF Pro yields no bot score, so
a headless browser on a hosting IP with a spoofed Chrome UA reads as human until its ASN is on the list.
This is not hypothetical — the 2026-08-03 digest reported **166 "humans" of which ≥149 were
datacenter/VPN/scanner networks**, 107 from one unlisted colocation provider (AS47007).

**Since AECI-624 the panel does part of this audit for you — but only part.** The §7.6 `asn_registry`
annotates each Activity row and each `dimension=asn` group with what the network is *registered as*
(`/admin/traffic` → Networks; a group reading "not a browsing network" with real view counts is the
tell). It deliberately does **not** change `is_bot`, so the census below is still the thing that
decides whether an ASN joins `DATACENTER_ASNS`. Two limits worth holding in mind while reading the
annotation: PeeringDB has no usable signal for ~25% of our traffic, and `Content` includes Google and
Netflix — it means "not an eyeball network", never "hosting". The annotation narrows the list of ASNs
worth censusing; it does not replace the judgement.

**Naming a client (AECI-1580).** `page_views` stores only a hash of the user agent. To turn a hash and
an ASN back into the string, and to see what the client fetched and how many IPs it used, run:

```bash
pnpm --filter @aeci/api ops:identify-traffic-client -- --asn 14618 --hash 7484a43e --day 2026-11-01
```

It reads Cloudflare zone analytics with `CF_READONLY_API_TOKEN`, stores nothing, and prints no IP. It
checks only the network's 100 busiest user agents that day, so a quiet client on a busy network can
miss the list. It says what a client sends, not who runs it. A generic user agent on rented addresses stays unnamed, and a
name found this way is still not a reason to widen `DATACENTER_ASNS`.

> **As-built 2026-12-07 (AECI-2364, AECI-2390): the digest email prints none of these lists and
> no alert.** AECI-2364 cut the lists. AECI-2390 cut the alert sentences and the subject suffix.
> The PostHog alert `unresolved-client-share` (AECI-2365) is the only delivery, and its label names
> the list that crossed, not the client. `job_runs.detail` keeps the counts only, and there is no
> screen for the lists yet. The reads (`readTopUnresolvedClients` and its two siblings) still run
> and feed the alert's gauges. The paragraphs below describe the lists as AECI-1579, AECI-1644 and
> AECI-1647 built them. Wherever a step says "the callout", take the row from "Finding the client"
> instead.

**Finding the client (AECI-2390).** Run the query for the list the alert names, with the alert's
day. Each reads the day's Unresolved views on its latest classifier version. Neither excludes the
operator's own traffic, so the figures can run a little above the alert's. They point to the row.
They are not a recount. For `clients`, the top row gives the hash and the network:

```bash
cd apps/api && pnpm exec wrangler d1 execute aeci-app-production --env production --remote \
  --command "SELECT pv.user_agent_hash, pv.cf_asn, max(pv.cf_as_organization) org, count(*) views
              FROM page_view_classifications c JOIN page_views pv ON pv.id = c.page_view_id
              WHERE c.view_day = '2026-11-02' AND c.class = 'unresolved'
                AND c.classifier_version = (SELECT classifier_version FROM page_view_classifications
                  WHERE view_day = '2026-11-02' GROUP BY classifier_version
                  ORDER BY max(evaluated_at) DESC LIMIT 1)
              GROUP BY pv.user_agent_hash, pv.cf_asn ORDER BY views DESC LIMIT 10"
```

For `identities`, the top row gives the reference and its network count:

```bash
cd apps/api && pnpm exec wrangler d1 execute aeci-app-production --env production --remote \
  --command "SELECT pv.user_agent_hash, count(DISTINCT pv.cf_asn) networks, count(*) views
              FROM page_view_classifications c JOIN page_views pv ON pv.id = c.page_view_id
              WHERE c.view_day = '2026-11-02' AND c.class = 'unresolved'
                AND pv.user_agent_hash IS NOT NULL
                AND c.classifier_version = (SELECT classifier_version FROM page_view_classifications
                  WHERE view_day = '2026-11-02' GROUP BY classifier_version
                  ORDER BY max(evaluated_at) DESC LIMIT 1)
              GROUP BY pv.user_agent_hash ORDER BY views DESC LIMIT 5"
```

For `network_groups`, run the `clients` query and look for one `cf_asn` that recurs across several
hashes of similar size. That network number is the one the steps below take.

**Daily candidate list: the digest's "Top Unresolved clients" (AECI-1579).** Until AECI-2364 the 05:00 email listed
the ten largest Unresolved clients of the prior UTC day: user-agent hash prefix, ASN, holder, views,
share, distinct URLs and reason codes. A client is one `(user_agent_hash, cf_asn)` pair. Requests with
no User-Agent header form one "no user agent" client per network. Privacy-signal rows are never
listed, and neither is a row with no user agent and no network. The read is
`readTopUnresolvedClients`, on the day's latest classifier version, with `NOT_INTERNAL` applied. It
reports only. It writes no class, no `is_bot` and no `DATACENTER_ASNS` entry, and it emits no
`audit_log` row (ADR 0022).

**When the alert fires.** One client passed 5% of the day's classified, non-internal views
(`UNRESOLVED_CLIENT_ALERT_SHARE`). The PostHog alert `unresolved-client-share` fires (AECI-2365),
and its label names the list that crossed (`docs/runbooks/alerts.md` "One unresolved client
above 5% of traffic"). Since AECI-2390 the email carries no part of the alert. Find the client with
"Finding the client" above. `job_runs.detail.unresolvedClients` records counts only. Do this:

1. Name the client from the hash and ASN with `ops:identify-traffic-client`, above. A "no user agent"
   client has no hash to match, so omit `--hash` and read the `(blank)` row in the list it prints.
2. Decide what it is. A new crawler goes to the normal rule-change path (§3c). A real audience does not.
3. Record the finding on an issue. Nothing changes automatically, and the alert repeats daily until the client's share falls.

Three limits. **An ASN can already be listed.** `asn_datacenter` in the reason codes means the
network is in `DATACENTER_ASNS`, so that row is not a widening candidate. **The census below filters
`is_bot = 0`, so it never shows those networks**, and the digest list is the only routine view of
them. **One network with many identities splits across rows and does not alert.** On 2026-10-23,
eight hashes on AS214483 (RapidSeedbox) held about 1% each.

The worked example: replayed against production on 2026-11-02, 2026-10-23 at `tc-2026.10.3` had
6,940 classified, non-internal views. `7484a43e` on AS14618 held 791 of them, 11.4%, on 791 distinct
URLs. It was the only client above the line. The next largest held 1.3%.

**The same browser across many networks (AECI-1644).** The list above misses a client that spreads
over many networks, because each network holds a small part. The digest closes that gap with a
second list right after it, "The same browser across many networks". It lists the five largest
browser identities of the same population, each summed across every network it used, with its views,
its share and its count of distinct networks. The read is `readTopUnresolvedIdentities`. A row with no
user agent never joins an identity, so privacy rows and "no user agent" clients are not in it. It
reports only, like the list above.

An identity above 5% fires the same subject suffix and gets its own callout, which says it is the
count across networks. `job_runs.detail.unresolvedIdentities` records counts only. Do this:

1. Take the 8-character reference from the callout. `ops:identify-traffic-client` needs a network as
   well, and the email does not print one for this list. Find the identity's busiest networks that
   day with one read-only query. The example uses the 2026-11-02 reference.
2. Run `ops:identify-traffic-client` with the reference as `--hash` and two or three of those
   networks as `--asn`, one run each. Pass the digest's day as `--day`. Without it the script reads
   yesterday, which is the wrong day once the email is more than a day old.
3. Decide and record as in steps 2 and 3 above.

```bash
cd apps/api && pnpm exec wrangler d1 execute aeci-app-production --env production --remote \
  --command "SELECT cf_asn, max(cf_as_organization) org, count(*) views FROM page_views
              WHERE created_at >= '2026-11-02' AND created_at < '2026-11-03'
                AND user_agent_hash LIKE '069245a2%'
              GROUP BY cf_asn ORDER BY views DESC LIMIT 10"
```

The query counts every view of that identity, not only its Unresolved ones. It is a pointer to
networks, not a recount of the list.

The worked example: on 2026-11-02 `069245a2` held 14.6% of classified, non-internal views on 389
networks. The largest single pair held 1.2%, so the list above was silent. This list names it.

**Several browsers, one main network (AECI-1647).** Both lists above miss a program that keeps
changing the browser name it reports, because each name holds a small part. The digest closes that
gap with a third list, "Several browsers, one main network". For each browser identity of the same
population it takes the main network, its busiest one: the network that carried more of its views than any other. Identities that share
a main network form a group, three or more to a group. The list shows the three largest groups:
views on every network, share, member count, and the main network's holder and number. The read is
`readTopUnresolvedNetworkGroups`. It reports only, like the lists above.

A group is an inference. Unrelated people whose busiest network is the same large provider group
together, so the email calls a group a lead, not a verdict. A group above 5% fires the same subject
suffix and gets its own callout. `job_runs.detail.unresolvedNetworkGroups` records counts only. Do
this:

1. Take the network number from the callout. Run `ops:identify-traffic-client` with it as `--asn`,
   no `--hash`, and the digest's day as `--day`. It lists the network's busiest user agents, so a
   rotating program shows as several near-identical browser strings of similar size.
2. Decide and record as in steps 2 and 3 of the first list. A network with no browsing audience is
   a `DATACENTER_ASNS` candidate only through §3c, never because this list named it.

```bash
pnpm --filter @aeci/api ops:identify-traffic-client -- --asn 214483 --day 2026-10-24
```

The worked example: on 2026-10-24 eight identities, Chrome and Edge 142 to 145 on Mac and Windows,
each held 3.4% to 3.7% of classified, non-internal views. Neither list above warned. Their main
network was AS214483 (RapidSeedbox). As a group they held 2,356 of 8,461 views, 27.8%. Six of them
started within the same second and they split the crawl, sharing at most 3 pages between any two.
Replayed from 2026-10-18 to 2026-11-08, the group line warned on 9 of 22 days, every time on
AS214483. No ordinary provider's group passed 3.8%.

**Weekly audit** — census the ASNs that came through as human, and name them:

```bash
cd apps/api && pnpm exec wrangler d1 execute aeci-app-production --env production --remote \
  --command "SELECT cf_asn, COUNT(*) n, COUNT(DISTINCT user_agent_hash) uas, COUNT(DISTINCT path) paths
             FROM page_views pv WHERE created_at >= date('now','-7 days') AND is_bot = 0
               AND path NOT IN ('/admin','/account') AND path NOT LIKE '/admin/%' AND path NOT LIKE '/account/%'
               AND (is_operator IS NULL OR is_operator = 0)
               AND NOT EXISTS (SELECT 1 FROM page_views op WHERE op.is_operator = 1
                                AND op.user_agent_hash = pv.user_agent_hash AND op.cf_asn = pv.cf_asn
                                AND op.created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', pv.created_at, '-30 days')
                                AND op.created_at <= strftime('%Y-%m-%dT%H:%M:%fZ', pv.created_at, '+30 days'))
             GROUP BY 1 ORDER BY n DESC LIMIT 40"
# then, per suspicious ASN:
curl -s "https://stat.ripe.net/data/as-overview/data.json?resource=AS47007" | jq -r .data.holder
```

Tells that an "ASN" is really automation: one ASN dominating the day; a handful of UA hashes covering
dozens of paths; many single `/` hits from many countries inside one short window (a residential-proxy
sweep); a holder name containing hosting / cloud / server / VPS / colo / datacenter.

The `is_operator` clause (§13 D13) matters here more than anywhere else, because **the operator's own
ASN is the single most likely "one ASN dominating the day"** and misreading it as automation is how a
residential ISP ends up in `DATACENTER_ASNS` — the exact false positive the membership rule below
forbids. It only covers rows written from 2026-08-19 onward; on older windows the operator's own
network will still show up near the top and must be recognised rather than listed.

The `NOT EXISTS` clause beside it is the AECI-683 retro-join, and it matters here for the same
reason and then some: the rows it catches are the operator's, they carry no flag saying so, and a
census that counts them will rank the operator's ISP first on exactly the days their session
lapsed. Both clauses, always — `NOT_INTERNAL` is one predicate in code precisely so a hand-written
query is the only place they can come apart.

**Widening the list** (the fix): add `[asn, 'Datacenter (Holder)']` to `DATACENTER_ASNS`, then regenerate
`scripts/ops/backfill-page-view-bots.sql` to match — `bot-classification.spec.ts` parses that SQL and fails
CI on drift. The membership rule and the deliberate exclusions (Apple/Private Relay, Zscaler and other
corporate proxies, Tor, mixed consumer/IDC networks, tier-1 transit) are documented at the top of the map;
**a false positive silently deletes a real visitor, which is worse than counting a crawler** — verify the
holder before adding.

**Backfilling history — done 2026-08-13 (AECI-582), on all four tiers.** Rows captured before the
classifier shipped had `is_bot IS NULL` and read as **human**, so every historical day and every
day-over-day delta over-counted humans. Production's 17,784 such rows are now classified and its
"reads as human" total fell **18,322 → 2,096**. Re-run after a widening with the guarded runner, which
dry-runs, exports `page_views` and verifies around both SQL files:

```bash
scripts/ops/2026-08-page-view-bot-backfill/run.sh --env production            # dry-run
scripts/ops/2026-08-page-view-bot-backfill/run.sh --env production --apply --allow-production
```

Two things to know before relying on it again. **(1)** It only reaches rows that are still null, and the
2026-08-13 run swept every remaining row to `is_bot = 0` — so newly-listed ASNs now need a targeted
`UPDATE page_views SET is_bot = 1, bot_name = '…' WHERE is_bot = 0 AND cf_asn IN (…)`, and the
"never classified" signal no longer exists to find them by. **(2)** The runner applies
`2026-08-page-view-bot-backfill/recover-ua-names.sql` *first*, which recovers a crawler's **real name**
by matching `user_agent_hash` against rows the live classifier has since named. That works because
`classifyTraffic()` tests the UA before the ASN, so such a verdict is UA-derived and transfers across
ASNs — it is how 885 `Applebot` rows on **AS714 (Apple)** were classified without adding Apple to
`DATACENTER_ASNS`. Reach for that technique before widening the list against an ASN the map excludes
on purpose: the map drives the live classifier too, and the exclusions exist to protect real people.

The path-exclusion clauses above mirror the digest, which since **AECI-575** excludes the operator-only
routes (`/admin/*`, `/account`) from every `page_views` read. Leave them in or the census will rank the
operator's own ISP first and you will spend the audit chasing yourself — on the 2026-08-10 digest day
**67 of 92 "human" views were the operator** (AS23700, Jakarta). Drop them only when you deliberately want
the unfiltered table.

**Known ceiling**: the durable fix is not a longer list — it is capturing Cloudflare's `asOrganization`
(available on all plans, unlike the bot score) at ingest and matching on the holder name, plus the PostHog
join (AECI-239) as the human source of truth. AECI-575 removed the one slice of internal traffic that could
be excluded **precisely** (operator navigation on authed surfaces, zero false positives); what remains is
genuine visitors sharing the operator's ISP, which only `ANALYTICS_INTERNAL_ASNS`
(`ADMIN_PANEL_SPEC.md` §13 D10 — **built**: `apps/api/src/lib/internal-asns.ts`, read by
`admin-analytics.ts`; the env var ships **unset**, which is the shipped default rather than a gap)
or the holder-name fix can separate. Until then, treat the digest's
human count as an **upper bound**.

**Half of that fix has landed: `page_views.cf_as_organization`** (AECI-585 / §13 D10) captures the holder
name at ingest, so from that deploy forward the `curl stat.ripe.net` step above is only needed for
**older** rows — the census query can select `cf_as_organization` directly and read the holder off the
result. It changes nothing about the audit's doctrine: the name is a **read-side label**, it never feeds
`is_bot` at ingest, and widening `DATACENTER_ASNS` remains the only thing that writes a classification, with
the same "a false positive silently deletes a real visitor" rule. Two limits to keep in mind — it is null on
every row written before the deploy and is not backfillable, and matching *on* the holder name is still
unbuilt: this is the capture, not the classifier.

### Attestation detector + vendor-portal tunables (AECI-302 / `STAGE_2_ATTESTATIONS_SPEC.md` §7.1; AECI-516 / `STAGE_2_REALTIME_SPEC.md` §4.4)

Like the home-stats knobs, these are **compute constants**, not monitor thresholds — change the
constant and ship via a normal deploy/promote. The **first six** live in the API Worker and govern
the daily `0 10 * * *` sweep that emails vendors one daily digest about one-sided, conflicting or stale attestations (one email per seat, since AECI-1204, not one per finding).
The **last two rows** cover **four named exports** from the **web** bundle that govern how often a
signed-in vendor portal revalidates itself: per ADR 0023 the portal **polls a freshness cursor
rather than holding a socket**, so the interval *is* the freshness contract and is deliberately
operator-visible here. They are exported (rather than module-private literals) specifically so the
component specs assert against the constant and an operator can grep one name.

**Three of these now set vendor-facing copy, so a retune changes what the portal says
(AECI-961).** `SILENT_COUNTERPARTY_DAYS`, `OPEN_CONFLICT_DAYS` and `STALE_VERSION_MONTHS` moved to
`packages/shared/src/attestation-thresholds.ts`; `lib/attestation-detectors.ts` re-exports all three
under their existing names, so nothing that imported them from there moved. The vendor portal's
claim lane interpolates the same values into sentences like *"we ask {other} to answer after 14
days"* (`STAGE_2_ATTESTATIONS_SPEC.md` §6.2). Sharing them is what makes the copy structurally
unable to drift from the detector, but it also means **retuning one is a user-visible copy change**:
read §6.2's table before you move a number. The other three rows below are unaffected.

**`aeci-denied` is now `claim-denied` (AECI-961).** The metric tag value changed with it, so
`aeci.attestation.detector{detector:aeci-denied}` has no series after that deploy. The detector also
stopped being ops-only: it now emails the counterparty vendor too, with no age threshold, which is
the one detector row with no constant in this table.

**Read the detector rows against adoption, not against the calendar.** Every detector keys off a *vendor's*
attestation, and nothing in D1 has one yet (promote only ever writes `source='aeci'`), so all four
fire on **zero rows** until the vendor portal is genuinely in use. Do not tighten anything on the
evidence of a quiet first month.

**And read them against a corpus roughly 14% smaller than the catalogue.** Since AECI-705
(`STAGE_2_ATTESTATIONS_SPEC.md` §14) a **connector-powered** edge — `powered_by_product_id` set, or
`mechanism_kind = 'iPaaS'`, which was 132 of 946 production edges on 2026-08-31 — can neither be
attested nor generate a vendor nudge. Those edges never enter the funnel at all, so the first three
constants below govern a smaller population than a naive `claims` count suggests: on the numbers at
merge that is **179 claims across 67 edges and 41 vendors** that will never appear in any of them.
Ops-routed findings are unaffected.

| Constant | File | Current | Retune signal |
|---|---|---|---|
| `SILENT_COUNTERPARTY_DAYS` | `packages/shared/src/attestation-thresholds.ts` (re-exported by `lib/attestation-detectors.ts`; **rendered in portal copy**) | 14 | How long a claim may sit `single_source` before the silent side is nudged. Lower if vendors are responsive and the lag is the bottleneck; raise if nudges land before vendors have plausibly seen the portal. |
| `OPEN_CONFLICT_DAYS` | `packages/shared/src/attestation-thresholds.ts` (re-exported by `lib/attestation-detectors.ts`; **rendered in portal copy**) | 7 | An unresolved `conflict` past this nudges both disputants **and** raises AECi ops. Tightest of the three by design (lowest volume, highest signal). Raise only if ops finds it noisy. |
| `STALE_VERSION_MONTHS` | `packages/shared/src/attestation-thresholds.ts` (re-exported by `lib/attestation-detectors.ts`; **rendered in portal copy**) | 12 | Age at which a stampless vendor attestation is asked to re-confirm. **Do not lower without thinking about the corpus**: nothing carries version stamps, so this effectively schedules a re-confirm ask for *every* vendor attestation N months after it was made. 12 = annual cadence. |
| `NOTIFICATION_SUPPRESSION_DAYS` | `lib/attestation-notify.ts` | 30 | The anti-nag control: how long a recorded notification blocks a repeat of the same (claim, detector, recipient). The single most important knob if vendors report feeling chased. |
| `NOTIFY_BATCH_CAP` | `lib/attestation-notify.ts` | 200 | Findings per run (sends per run before AECI-1204). A first-adoption backstop, not a design limit — the next daily sweep continues the backlog, and a capped run logs the dropped count (`aeci.attestation.notify.capped`, a **warn log** — there is no metric, so it is invisible to every alert on both planes). Raise if that log recurs. |
| `NOTIFICATION_HISTORY_DAYS` / `NOTIFICATION_PAGE_SIZE` | `routes/vendor-notifications.ts` | 90 / 50 | The in-portal list's window and cap. The window is deliberately longer than the suppression window so a vendor can see the nudge currently suppressing a repeat. |
| `VENDOR_SYNC_FOCUSED_INTERVAL_MS` / `VENDOR_SYNC_UNFOCUSED_INTERVAL_MS` (hidden = no timer) | `vendor/vendor-live-sync.ts` (web) | 20 s / 60 s / paused | How fast a live portal notices a change it did not make (AECI-629 / `STAGE_2_REALTIME_SPEC.md` §4.1). **The `aeci.api.vendor.updates{changed:none}` ratio is the evidence** — a high `none` share means the cadence outruns how often the portal actually changes, so **lengthen the interval first**; a high `some` share is the opposite finding and is ADR 0023's third re-open condition (adopt a Durable Object), not a reason to poll harder. **Read `some` as an upper bound** — the endpoint is stateless, so the tag means "a cursor moved within 60 s of this response", and one write can be tagged `some` on three consecutive polls of a focused client (`OBSERVABILITY.md`). Hidden is **paused with no timer** rather than slowed: the tab polls immediately on `visibilitychange`, so a resumed tab is correct in one round trip. `online` is answered immediately **only while visible** — a flapping connection would otherwise wake a hidden tab repeatedly. |
| `VENDOR_SYNC_BACKOFF_BASE_MS` / `VENDOR_SYNC_BACKOFF_CAP_MS` | `vendor/vendor-live-sync.ts` (web) | 20 s / 160 s | The error backoff: `min(20 s × 2ⁿ, 160 s)`, reset on the first success. **It is floored at the current poll interval** (`Math.max(base, backoff)`), so a *focused* tab sees 20 → 40 → 80 → 160 s while an *unfocused* one sees 60 → 60 → 80 → 160 s — without the floor the first backoff step (20 s) would be shorter than the unfocused cadence (60 s) and an outage would be answered with three times the healthy load. The cap is sized so a portal left open through an API outage settles at roughly one request every three minutes and still recovers on its own without the vendor reloading. Raise only if an outage's tail traffic is itself the problem; lowering it trades recovery latency for load during exactly the window the API is already unwell. |

### 3c. Changing a classifier: evaluation and recording (AECI-872)

This is the operational half of `ADMIN_PANEL_SPEC.md` §13 **D19**, agreed on 2026-10-14. Steps 1 to 3
run with the offline shadow runner. The stored classification record in step 4 shipped with
Phase 2 (**AECI-1345**, 2026-10-21). The seam in step 5 shipped with Phase 3 (**AECI-1346**,
2026-10-22), which also switched the digest and `/admin/overview` to the classes. Every threshold
here is listed in `docs/BOT_TRAFFIC_CLASSIFICATION.md` §2.15.

Before D19 a threshold change was one edit to a constant in `lib/swarm-detection.ts` and a note in
`POST_LAUNCH_HEALTH_REPORT.md`. That was the whole record. Two gaps followed from it: a change moved
`traffic.page_views_human_after_automation` for every stored day with no change to any raw count,
so nothing detected it (closed by AECI-1460, which froze that key on 2026-10-23); and there is no measured false-positive cost, so
"did this help?" is answered by re-reading one production day. D19's answer is a five-step loop.
A **classifier** here means any of: a `DATACENTER_ASNS` entry, a `NAMED_BOTS` pattern, a rule-input
constant in `BOT_TRAFFIC_CLASSIFICATION.md` §2.15, the `NON_BROWSER_VERDICTS` vocabulary, or a whole new rule.

**1. Propose.** Open a Linear issue in the **AECi** team naming: the rule or constant, its current
value, the proposed value, and **the specific rows it is meant to reach**. A proposal that cannot
name rows is a hunch. Quote the rows from a read-only `SELECT` against the tier's D1, not from
memory — §3b's census and sweep queries are the starting point.

**2. Shadow-run.** The new version runs **beside** the current one and reports; it decides nothing.
The runner is `apps/api/scripts/traffic-classification-shadow.ts`:

```bash
pnpm --filter @aeci/api ops:traffic-shadow -- --from 2026-09-13 --to 2026-10-13
```

It reads production D1 read-only, from `/tmp`, with the operator's wrangler OAuth login. Every
statement passes a SELECT-only guard. It loads the rows into a local SQLite built from the real
migrations, runs `detectSwarms` and `NOT_INTERNAL` unchanged, and classifies every row with
`lib/traffic-classifier.ts`. Its JSON and Markdown reports go to `.context/aeci-872/`, which is
gitignored. Each report header carries the classifier version, the rule fingerprint, the git SHA and
the evidence window. Add `--local` for a dry run against the local D1. Before trusting a production
run, confirm the target with `wrangler d1 info aeci-app-production-us` from `/tmp`. Then check one
day's row count against that day's digest `page_views` total. The report's "Reproduces digest"
column must read `yes` on every day, or the runner is not seeing the digest's population.

Three constants are new with the classifier and are shadow-only until cut-over:
`SUSPECTED_MIN_SIGNAL_FAMILIES` (2), `SPA_FOLLOWUP_WINDOW_MINUTES` (30) and the runner's
`SHARED_PROXY_MIN_UA_HASHES` (5). All three are in `BOT_TRAFFIC_CLASSIFICATION.md` §2.15. The
first two are rule inputs, so changing either bumps the classifier version.

The run must be exercised against the D19(d) reviewed sample, which has to contain all six of:

| Sample slice | Why it is in the set |
|---|---|
| Labelled operator sessions | The population D12 / D13 / D15(a) exclude by identity. A classifier that re-labels them as automation has broken the exclusion, not improved it. |
| Known bots | The easy half. If these move, the change is wrong for a reason that needs no statistics. |
| **Privacy-hardened browsers** — DNT / GPC set, no `Sec-CH-UA`, third-party requests blocked | The highest-risk false positive in this whole system. These are real people whose browsers deliberately look like the thing the detectors hunt. |
| Ambiguous shared-proxy cases | Office NAT, campus, café. D15(c) is entirely about this shape. |
| Real traffic with unknown labels | The actual population. Without it the sample measures the sample. |
| **Held-out days the tuning never saw** | The only slice that can show over-fitting to a decomposed day. |

**Building the labelled slices.** The operator and privacy-hardened slices come from labelled
browsing sessions, matched by time window and home network, or by hour and page for a DNT/GPC row.
The runner builds the other slices itself: known bots from edge verification (a non-null `cf_verified_bot_category`; `cf_verified_bot` is always NULL, AECI-1348) or a named crawler label,
`privacy_unlabelled` for every other DNT/GPC row (AECI-1582), shared-proxy candidates from
eyeball ASNs carrying many UA hashes in one hour (listed for review, never auto-labelled), and
unknown for the rest. Since AECI-1582 the unknown slice no longer holds privacy rows, so its counts
are lower than in an older report. The protocol for the labelled sessions:

1. Browse `www.aecintegrations.com` for about 10 minutes per session. Open listing, category and
   pair pages, and follow at least three in-app links per session. Run each privacy-hardened session
   signed out, in a browser never used for admin sign-in. The operator session is the one exception.
2. Run four sessions: Safari with default settings; Firefox with Enhanced Tracking Protection on
   Strict and Global Privacy Control on; Brave with Shields up; and one Chrome session signed in as
   admin, which is the operator slice.
3. For each session, write down the browser and the start and end time in UTC. For a Firefox or
   Brave session, also write down every page you opened, as its path with no query or locale. Pick
   low-traffic pages, because a privacy row is matched by page. Then read your home ASN off one of
   the session's rows on `/admin/activity`, after the session ends. A session with GPC on has no such
   row, so it goes without an ASN. Do not run two sessions at the same time, and give two privacy
   sessions different pages or different UTC hours. The runner refuses a labels file where two
   sessions share a page in one hour.
4. Record the sessions in `.context/aeci-872/labels.json`. The shape is
   `apps/api/scripts/traffic-shadow-labels.example.json`. A session needs `cfAsn`, `paths`, or both.
   Declare the held-out days in the same file **before** the first tuning run, and never move a day
   into or out of that list afterwards.

A row with a network matches a session when it falls inside the window and carries the session's ASN.
A privacy row has no network and matches by page and hour, as described below. A stranger on
the same ISP in the same ten minutes would match too, which is why the sessions are short. The
classifier computes a class for every row, internal ones included, so the operator slice measures
false exclusions. Both labelled slices are real browser activity, so any row the classifier places in
an automation class is a false exclusion.

**How a privacy row is labelled (AECI-1582).** A row sent with DNT or GPC stores no ASN and has its
time cut to the hour (AECI-1386). So it matches a session when `privacy_signal` is true, its
`concrete_path` is in the session's `paths`, and its time falls between the start of the session's
first hour and the session's end. A session can carry both `cfAsn` and `paths`, so you need not know
whether Brave sent GPC. The report's "Of which privacy rows" column says which it was. A stranger with
GPC on the same page in the same hour would match too, so compare "Matched rows" with the pages you
opened. A wrong match can only add a row to read as a false exclusion. It cannot hide one. This match
uses only columns the row already keeps. It never reads the edge log, because a privacy row must not
join to request detail (`ANALYTICS.md` §11a).

**The rest of the privacy rows (AECI-1582).** Every other DNT/GPC row falls in `privacy_unlabelled`,
unless edge verification or a named crawler label puts it in known bots. A scanner can send `DNT: 1`
as well, so this slice has truth unknown and reports no false exclusions. It shows how many privacy
rows a rule reaches.

**A fifth session (AECI-1578).** Add one when a change could reach a row that keeps its network:
Firefox on Strict with GPC **off**, recorded as `privacy_hardened`. It measures a hardened browser
that the privacy rows do not cover. A rule that needs an ASN cannot reach a privacy row at all, and
its spec should prove that rather than rely on this slice.

**Reading a new rule's reach (AECI-1578).** The report has five sections for this. "Moved by the
crawl-shape and burst families" classifies each row with those two families on and off, and lists
every class change by slice and partition, `privacy_unlabelled` included. "Clients carrying a new family" lists each client-day by
UA hash and ASN. "Day test beside the trailing test" counts the views each test reached, in three
columns: day test only, trailing test only, both. "False-exclusion review" lists each pair crawl
shape moved to automation with the test it passed, lowest volume first, because a real person on a
VPN looks like that and no rule can tell them apart. "Pairs the hop veto stopped" lists each pair
that would have a crawl shape but for a browser-verified hop, fewest hops first, because one person
on a shared pair can hide a crawler. The runner also pulls `privacy_signal` since AECI-1578, so its classes match the nightly
writer's on privacy rows.

**Reading a hash-level candidate (AECI-1584).** A crawler on a residential proxy pool splits across
pairs, so the report also measures rules that read one hash across all its networks. They live in
`lib/traffic-shadow-candidates.ts` and are report-only: the classifier does not import that file, so the
version and fingerprint do not move. Each candidate overlays the classifier's result for the row. Six
sections read it. "Comparison" gives every variant and threshold cell the three numbers below, for the
tuning days. "Reach" gives the target client's views by class per day, under the widest cell of each
variant. "False-exclusion review" lists each hash any cell moved to automation, lowest volume
first, with its networks, referred views and Turnstile split. It reads the widest `hash_distinct` and
`hash_and_swarm` cells, because `hash_and_swarm` alone misses a pair crawl-shape row under the swarm bar. "Hop-dependent hashes" lists hash-days that
pass a shape test and are saved only by a hop, fewest hops first. These are the real-browser hashes
closest to a false exclusion. "Later hops" lists flagged hashes that ran our app on a later day. A rule
could not read that, so it measures error. "Digest candidate" sets the largest Unresolved hash beside the
largest pair against the 5% line. A pair is what the digest lists, so a no-user-agent client on one network
counts as a pair and never as a hash. Held-out figures sit in a last section of their own, so choose a cell
on the tuning days before reading them. The runner pulls `turnstile_verdict` for the review table only.
A NULL verdict is not evidence, because capture started on 2026-11-02 and skips some regions.
Ruled 2026-11-07: two hash-level signals count as one family, so these candidates cannot reach
Suspected on their own (`BOT_TRAFFIC_CLASSIFICATION.md` §2.13). A rule that ships from this loop also
backfills the full history at its new version (`docs/runbooks/alerts.md`, "Backfill traffic classifications").

**Reading the coordinated-identities candidate (AECI-1659).** One crawler rotates its browser string
across eight to ten identities on one main network, so every per-hash and per-pair rule passes it. This
candidate groups identities by main network and asks whether the group behaves as one program. The
detector is `lib/coordinated-identities.ts` and the overlay is `lib/traffic-shadow-coordinated.ts`.
The classifier imports neither, so the version and fingerprint do not move. A member row gains the
candidate family on top of the running classifier's result and still needs a second family to reach
Suspected. The report has five sections for it. "Groups" lists every coordinated group and the three
largest others per day, with each test's raw measure, so a threshold can be read off rather than
guessed. "Reach per day" counts member rows, rows moved to Suspected, rows with no other family, rows
moved from human evidence to Unresolved, and rows on an ordinary network. A member with human evidence is never counted as single-signal, because it reads `conflicting_signals`. Tuning and held-out days sit in
separate tables. "Second family on rows moved to Suspected" counts the families each moved row already
had. A hash-level family there is the case the 2026-11-07 ruling must settle. "Slice metrics with the
coordinated family" gives the three step-3 numbers under the overlay, and "Moved by the coordinated
family" lists every class change by slice. The values are in `BOT_TRAFFIC_CLASSIFICATION.md` §2.15.
They are starting values, and a rule follows only from a ruling on the issue.

**Reading the browser-report candidates (AECI-1716).** The runner pulls `browser_evidence` and
reads it as two candidates in `lib/traffic-shadow-browser-evidence.ts`. The classifier does not
import that file, so the version and fingerprint do not move, and the "Reproduces digest" column is
unchanged. `interacted` is a human override. It outweighs swarm, rotator, crawl shape and
coordinated identities and, since the 2026-11-22 ruling, the network family. It reads
`browser_with_human_evidence` when no other family is left. It never outweighs an identified row or a
stored `is_bot`. It leaves a request-shape family standing, and by the 2026-11-23 ruling a burst too.
So an `interacted` row with a burst reads `unresolved`, or Suspected with a second standing family,
and it stays in the forgery check. The ASN rule writes `is_bot` on every `DATACENTER_ASNS` row at
ingest, so the network drop reaches `asn_non_eyeball` rows, not listed datacenter rows. `ran` is
counted and is never human evidence. `no_browser_report` is one automation family and still needs a second family
to reach Suspected. A row carries it only when every condition holds: it is an `ssr-arrival`, it has
no privacy signal and no held-region country (`isHeldRegionCountry`, a NULL country included), it was
written on or after the capture start, it was at least 10 minutes old when read, `is_bot` is not set,
`client_verdict` is `browser`, and `browser_evidence` is NULL. The gateway writes an arrival only for
a 200 HTML response, so an errored page has no row. A privacy-signal or held-region row reads "not
collected" on its own line, and its NULL is never evidence.

```bash
pnpm --filter @aeci/api ops:traffic-shadow -- --from 2026-12-01 --to 2026-12-14 --capture-from 2026-12-01
```

Two inputs are new. `--capture-from` takes the day or UTC instant the tier began capturing
reports. Every row before it is NULL by construction and reads "capture off", never "no report".
Without the flag the runner uses the first `ssr-arrival` that carries a report, which can only be
later than the true start. Give the flag for production, because capture there starts when Privacy
Policy 1.1 is in force. `--exclude-ids` takes ids or ranges, such as `492-537,412937-412951`, and
leaves those rows out of the browser-report sections only. Use it for a live check's test rows. The
digest columns keep them, so "Reproduces digest" still reads `yes`. A tier whose `page_views` was
copied from another tier (AECI-1986, demo from production on 2026-11-19) reads the source tier's
reports on the copied rows.

The report has these sections. "Arrivals by report state" and "In-app views by report state" count
every row by state, per day. "Not collected" is the line for privacy and held-region rows, with a
count of any that carry a report anyway, which should be 0. "Blocker loss" counts Turnstile-pass
arrivals that could report and did not. A pass proves our script ran, so each one is a lost or
blocked report and a false-exclusion floor for `no_browser_report`. Its last column counts
`no_browser_report` rows whose client made a browser-verified in-app hop within 30 minutes, another
lost report. "Moved by" lists class changes under each signal by network, and again by slice with the
step-3 metrics. "Coordinated identities beside `no_browser_report`" counts AECI-1659 member rows that
pair with the missing report. "Interacted share" gives the share for `is_operator = 1` rows and for
each labelled session, and says "none supplied" when the labels file has no session. The share has a
seam on 2026-11-20: before AECI-1987 and AECI-1988, a click that opened an in-app page or a new tab
left the view at `ran`. The "Forgery check" lists `interacted` rows that also carry an automation
family, by network, and the client-days with the most `interacted` rows. A `network` family is
listed like any other. A `burst` row is listed and never rescued. "Network drop only" counts the rescues the 2026-11-22 ruling adds, and "Held:
known bot" counts the rows the override declines. The `interacted` "Moved by" table has the same
split in its "By the network drop" column. A client that runs our script can post `interacted` for
itself, so this is the cheap check. It cannot see a forger whose rows carry no family.

Three limits to read the report with. The runner cannot see a tier whose capture was switched off
after it started. Its later NULLs would read `no_browser_report`, so give a window that capture
covered throughout. A repeat load of the same page by the same client within about
20 seconds writes no row, and its report matches nothing. If the first load closed before its script
reported, that first row reads `no_browser_report` although a browser ran: a false one, not only a
lost report. An in-app row stores its real path in `path`, and an arrival stores the route pattern.
No browser-report section groups by `path`, so this does not change them.

The values are in `BOT_TRAFFIC_CLASSIFICATION.md` §2.15. They are shadow-only. A rule follows only
from a ruling on the issue.

**3. Measure — three numbers, always reported together.** One of the three alone is a way to look
good.

| Metric | What it counts | Why it decides |
|---|---|---|
| **False exclusions** | Real browser activity the new version classified as automation | The cost that is invisible and permanent. D10's rule, restated: a false positive silently deletes a real visitor, which is worse than counting a crawler. |
| **Missed automation** | Automated clients the new version left in the reported population | The benefit being claimed. Measure it against the held-out days, not against the days that motivated the change. |
| **Unresolved share** | Rows the new version could not place in any class | The honesty check. A version that moves rows out of *unresolved* into a confident class without new evidence has become more decisive, not more accurate. |

A change that improves one and degrades another is a **trade to be stated in the issue**, not a
result to be reported as a win.

**4. Record.** A version change is recorded in four places. The first two make the stored series
legible afterwards:

- **The classification record itself** (`DATABASE_SCHEMA.md` §9.7, built in Phase 2, AECI-1345)
  carries the classifier version on every row it writes, so a day evaluated under two versions is
  visible in the data rather than in someone's memory. The shadow report header also carries the
  version and fingerprint. `traffic-classifier.spec.ts` pins both, so a rule edit that does not
  bump `TRAFFIC_CLASSIFIER_VERSION` fails CI.
- **`job_runs.detail`** carries the version and the constant values the run actually used. Built in
  Phase 2 (AECI-1345): the `traffic-classify` run records `classifierVersion`, `fingerprint` and
  `constants` (`SUSPECTED_MIN_SIGNAL_FAMILIES`, `SPA_FOLLOWUP_WINDOW_MINUTES`, the swarm constants, and since AECI-1578 `CRAWL_SHAPE_LOOKBACK_DAYS`, `CRAWL_SHAPE_MIN_VIEWS`, `CRAWL_SHAPE_MIN_DISTINCT_PATH_RATIO`, `BURST_MIN_VIEWS` and `BURST_WINDOW_SECONDS`)
  beside `rowsSeen`, `rowsWritten` and `countsByClass`. Since Phase 3 (AECI-1346) the analytics
  digest's detail also records the classes it led with: `classifierVersion`, `classViews` (views
  per class, or null), `classificationSeam` (the version seam and the §3d rows over the prior day
  and the reported day) and `classificationReadFailed`. Since AECI-1460 it also records `tablesUnclassified`. Since AECI-1579 it records `unresolvedClients` (`listed`, `aboveLine`, `topViews`, or null when the read failed), counts only. Since AECI-1644 it records `unresolvedIdentities` (`listed`, `aboveLine`, `topViews`, `topNetworks`, or null when the read failed), counts only. Since AECI-1647 it records `unresolvedNetworkGroups` (`listed`, `aboveLine`, `topViews`, `topIdentities`, or null when the read failed), counts only. Its detector counts
  (`swarmCandidates`, `asnRotatorCandidates`, `swarmFlaggedViews`, `swarmTruncated`,
  `verdictFlaggedViews`, `nonBrowserCandidates`) were removed from the digest's detail by AECI-1460
  on 2026-10-23, with the report-side exclusion they described, together with the `posthog*`,
  `pageViewsHumanNetAutomation` and `corroborated*` fields. The raw `pageViewsHuman` stays.
- **`POST_LAUNCH_HEALTH_REPORT.md`** gets the dated entry, with the three metrics from step 3.
- **`docs/BOT_TRAFFIC_CLASSIFICATION.md`**, the record of truth, changes in the same PR. So does its
  plain-language Part 1 when the change alters what it says. This also applies to a classification
  change that needs no version bump, such as `client-signals.ts`, `NOT_INTERNAL` or a report's reader.
  A changed threshold changes its §2.15 row in the same PR. `bot-traffic-classification-doc.spec.ts`
  pins the file's values to the code, and `classification-doc-check.yml` fails a PR that touches a
  classification file without changing it (AECI-1577).

**5. Show the seam.** On the day a version switches, the digest and `/admin/overview` say so. Built
in Phase 3 (AECI-1346): the `classification_version_seam` note on the overview's 30-day window,
null class deltas across the change, and a seam line in the email. §3d's collection-method rows are
a second seam source with the same treatment. The
rule is D19(c): **days under different classifier versions are flagged, never blended.** Concretely,
for the day of the switch and for any window spanning it, three things hold.

- A note names the change and the two versions. It is emitted **unconditionally** for a spanning
  window, because it describes what a permanently-present figure means. That is D15(b)'s rule for
  an ungated caveat, which `corroborated_is_a_referrer_floor` followed until AECI-1460 removed it.
- The stored series is **not** retroactively recomputed to the new definition unless the change was
  explicitly approved as a re-evaluation. A new version writes new classification rows beside the
  old ones, so both stay readable. `traffic.page_views_human_after_automation` is frozen since
  AECI-1460 (2026-10-23) and no longer moves with a version change.
- A chart crossing the boundary shows the boundary. It does not average across it.

**Approved re-evaluations.** A stored day is recomputed at a new version only when it is listed
here. The mechanism is the AECI-1444 backfill (`DATABASE_SCHEMA.md` §9.7, `docs/runbooks/alerts.md` "Backfill
traffic classifications"). The older rows stay beside the new ones.

| Approved | Ruled by | Days | Version written | Why |
|---|---|---|---|---|
| 2026-10-27 | Chris | Every nightly day a tier stored at `tc-2026.10.2` before it took AECI-1386, as part of its full-history backfill. Staging: 2026-10-21 and 10-22. Demo: 2026-10-22 to 10-25. Production: 2026-10-22 to 10-25 | `tc-2026.10.3` | The series then carries one version, so `versionSeamFor`'s one-boundary rule stays correct (AECI-1444) |
| 2026-11-02 | Chris | Every stored day before the first nightly run at `tc-2026.11.1`, run 2026-11-02. Staging: 2026-10-12 to 11-01. Demo and production: 2026-06-23 to 11-01 | `tc-2026.11.1` | The crawl-shape and burst families change what a stored day reads, and one version across the series keeps every day comparable (AECI-1578) |

**What does not change.** The classifier is still **report-only**: no step above writes `is_bot`, and
no ASN joins `DATACENTER_ASNS` without a human decision on a named holder (§3b, "Widening the list").
Shadow mode is a way to earn that decision, never a way to skip it.

### 3d. Page-view collection method changes

A change to **how** `page_views` rows are written moves every count built on them, with no change in
traffic. This table is the dated record. A comparison window that spans a row here is flagged, never
blended (the same rule as §3c step 5).

**What reads it (AECI-1346).** The code form is `COLLECTION_METHOD_CHANGES` in
`apps/api/src/lib/collection-method-changes.ts`. `collection-method-changes.spec.ts` parses this
table and asserts it equals the constant, so a doc row without a code row fails CI, and the reverse
too. A new row is one PR that edits both. The match is on the tier (`ENV`). A local run matches no
row.

Each row gets one of two treatments, set by the last column:

- **Arrivals comparable: no.** The same treatment as a classifier seam. On `/admin/overview` the
  class `delta_day` is null. Until AECI-1460 (2026-10-23) the residual's `delta_day` and `delta_7d`
  were nulled too, when their days spanned the row. Until AECI-2364 the 05:00 email printed "not comparable with the prior day (collection method
  changed)" in place of those deltas. From AECI-2364 to 2026-12-04 the email suppressed arrows
  for windows spanning the change. Since 2026-12-04 it prints no arrows at all. The chart draws a boundary.
- **Arrivals comparable: yes.** Informational. The `collection_method_seam` note fires, and the
  chart draws a boundary labelled as comparable. The overview deltas remain eligible.

Either way the note fires for every 30-day chart window that contains the row. So production's
2026-10-22 row shows on the overview until 2026-11-21.

| Date (UTC) | Tier | Change | Effect on the series | Arrivals comparable |
|---|---|---|---|---|
| 2026-10-21 10:38 (`faa81a01f`) | staging | AECI-1297: the SSR gateway writes the arrival row on a native-cache HIT and on a MISS. Before this, `Renderer` wrote it on a MISS only. | Arrival rows on staging rise from this deploy. Every landing served from cache was missing before it. Demo and production run uncached today, so their series does not move at this deploy. | no |
| 2026-10-22 02:40 (`957951a08`) | demo | Native cache enabled (AECI-1443). Arrival rows survive a HIT. | Demo arrival counts are comparable across the seam, because the gateway already wrote every arrival. Render counts and the render-duration metric now count misses only. | yes |
| 2026-10-22 03:53 (`88cedfbc3`) | production | Native cache enabled (AECI-1443). Arrival rows survive a HIT. | Production arrival counts are comparable across the seam, because the gateway already wrote every arrival. Render counts and the render-duration metric now count misses only. | yes |
| 2026-10-23 04:02 (`fedd6e1e7`) | staging | AECI-1460: residual and AutomationExclusion retired; `traffic.page_views_human_after_automation` frozen. | Class counts unchanged. The residual series ends. | yes |
| 2026-10-26 01:30 (`08033ebd6`) | demo | AECI-1460: residual and AutomationExclusion retired; `traffic.page_views_human_after_automation` frozen. | Class counts unchanged. The residual series ends. | yes |
| 2026-10-26 08:15 (`0cb6f1203`) | production | AECI-1460: residual and AutomationExclusion retired; `traffic.page_views_human_after_automation` frozen. | Class counts unchanged. The residual series ends. | yes |
| 2026-12-21 02:50 (`70cc86f0`) | production | AECI-940: in-app (SPA) views of product and vendor pages name their product or vendor. | Per-product and per-vendor view counts rise from this deploy. Totals and classes do not move. 2026-12-21 is a partial day: views before 02:50 name no product or vendor. | yes |

The writer itself does not change at a cache flip. A HIT skips the render, so from each tier's
flip the render counts and the AECI-839 p95 measure misses only.

**The AECI-1460 cut-over is recorded here as a reporting method change (decided 2026-10-23).** The
residual and `AutomationExclusion` left the digest and `/admin/overview`, and
`traffic.page_views_human_after_automation` stopped being written. The writer of `page_views` did not
change, so each tier has one informational row with arrivals comparable: **yes**. Class counts are
unchanged. The residual series ends. A row carries the deploy SHA, so the three rows above were added
after the last tier deployed (AECI-1465). Each of those three times is the `DEPLOYED_AT` the deploy
passed to `wrangler deploy`, cut to the minute. Production's row shows on the overview until 2026-11-25.

**AECI-940: in-app navigation names its product or vendor (ruled 2026-12-16). Production's row is added, staging's and demo's are pending.**
From this deploy, ingest stores `product_id` or `vendor_id` on an in-app (SPA) view of a product or
vendor page, by the slug in its path, as it already did for an arrival. No row is added or removed,
and no class changes. So the overview's arrival and class series do not move, and each tier's row
reads arrivals comparable: **yes**. What moves is every per-product and per-vendor count: home
trending and "Most viewed", the `/admin/traffic` product breakdown, the digest's top products and the
vendor Performance report. Each tier gets one row, added after that tier deploys, with its SHA and
the `DEPLOYED_AT` cut to the minute, in the same PR as the matching `COLLECTION_METHOD_CHANGES`
entry. The row's change cell reads "AECI-940: in-app (SPA) views of product and vendor pages name
their product or vendor". Its effect cell reads "Per-product and per-vendor view counts rise from
this deploy. Totals and classes do not move." The Performance report carries its own dated note
for the same change, driven by `SPA_ENTITY_ATTRIBUTION_STARTS_AT` (`VENDOR_PERFORMANCE_SPEC.md`
§4.4). It is set to production's deploy day, 2026-12-21, in the same PR as production's row. The
evidence: production's SPA rows name a product or vendor from that day (10 of 27), and on no earlier
day. A run of
`scripts/ops/2026-12-spa-entity-backfill/` fills older rows. It is not a collection change and adds
no row here. Its README says how it moves the Performance seam.

---

## 4. Triage → ticket loop

When a signal regresses beyond a known launch item:

1. **Confirm it isn't expected** — e.g. a warn-severity data-quality finding (informational), a
   threshold known to be a low-volume placeholder (§3), or one of the **dual-run-specific**
   non-findings: `$web_vitals` absent (project toggle, §0a), the liveness sweep exiting 2 (no `phx_`
   key yet, §0a), a PostHog production dashboard being empty (`apply.sh` has not been run against
   354071), or a PostHog number reading lower than Datadog's on a **consent-scoped** signal — which
   is `search_performed` and every other Tier 3 event, by design.
2. **Capture evidence** — the metric name, **which plane and which PostHog project** it came from,
   the dashboard/alert link, and the time window. During the dual-run, *name the console*: "5xx rate
   1.4%" means two different things depending on where it was read, and a health-report entry that
   omits it cannot be re-checked later.
3. **Decide whether it is a product defect or a migration artefact.** These need different tickets
   and different owners. A migration artefact — a query that reads 0 because a `lower()` was missed,
   an alert that never fires because it landed in the wrong project, a number that halved because a
   signal became consent-scoped — belongs against the AECI-639 epic, not against the feature.
4. **Open a Linear issue** in the **AECi** team, label `infra`, referencing the evidence and the
   governing runbook section. Per the checkpoint convention, this pass **documents** regressions for
   Chris to file rather than auto-creating issues.
5. **Record it** in the current [`POST_LAUNCH_HEALTH_REPORT.md`](./POST_LAUNCH_HEALTH_REPORT.md) entry so
   the trend is visible week over week.

---

## 5. Applying alert changes (ops)

Neither plane is Terraform-managed, and the two have **opposite** conventions about where the truth
lives. Get this backwards and a change silently reverts.

### PostHog — the JSON is the truth

```bash
export POSTHOG_PERSONAL_API_KEY=phx_...       # or POSTHOG_CLI_API_KEY
./observability/posthog/apply.sh --dry-run    # plan only; no key needed
./observability/posthog/apply.sh              # apply
./observability/posthog/apply.sh --verify     # read-only drift report
```

Dashboards + insights go to **both** projects; **alerts go to production only**. Idempotent by stable key: an alert is found by the insight it reads.
An existing alert has its name, subscribers, cadence, on/off state, condition, threshold and query
config reconciled (AECI-1667).
**Fix drift in `observability/posthog/*.json` and re-run — never in the UI**, because the next run
will not know. That includes alert thresholds. `--verify` reports a live query or alert threshold
that no longer matches the committed one.

Two things it deliberately does not manage, each with a printed recreate recipe rather than a guessed
API call: **dashboard tile layout** (positions carry no contract) and **non-email alert delivery**
(`subscribed_users` is the only channel wired; AECi has no Slack).

**Not yet run against production (354071)** — that is operator step 3 in
`observability/posthog/README.md`, and it needs the `phx_` key. Until then the production PostHog
project has dashboards and alerts only in JSON.

### At AECI-651 — what "delete Datadog" actually means

`apply.sh` cannot and must not touch Datadog, so the teardown is manual and is an **operator** task,
not a code one. In order: delete the 26 live monitors and 5 dashboards in the Datadog UI; delete the
per-env `DD_API_KEY` Worker secrets; delete the `DATADOG_API_KEY` / `DD_APPLICATION_ID` /
`DD_CLIENT_TOKEN` GitHub secrets; then decide the Datadog account's fate. The code deletions
(transport legs, RUM, `observability/datadog/`, the `DD_SITE` vars, the CSP intake hosts) ride the
AECI-651 PR. **The gate is `stage-2 → main` plus a 2–4 week prod soak plus §2's dual-run checks
green** — in particular the histogram-p95 spot-check (§2.7) and `$web_vitals` actually arriving after
the project toggle is flipped (§0a).
