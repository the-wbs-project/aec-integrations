# Post-launch Health Report

**Version:** 1.0 · **Date:** 2026-07-11 · **Owner:** Chris · **Issue:** AECI-279 (Phase 8.1)

The dated **health-report log** for the first weeks of production traffic — the AECI-279 AC "capture a
first week / first month health report." Each entry is a point-in-time snapshot produced by running the
[`POST_LAUNCH_MONITORING.md`](./POST_LAUNCH_MONITORING.md) daily + weekly checks. Companion to
[`ANALYTICS_BASELINE.md`](./ANALYTICS_BASELINE.md) (the pre-marketing baseline / numbers procedure) and
[`OBSERVABILITY.md`](./OBSERVABILITY.md) (the metric catalog).

Like the analytics baseline, the early entries are **about instrumentation, not numbers** — AECi is
pre-marketing and (as of the first entry) client analytics is still dark, so traffic and field CWV read
nil-to-negligible. The value is a known zero to accrue against.

**Cadence:** append an entry weekly through the first month, then at the one-month mark. Newest entry first.

---

## Observable-vs-blocked matrix (as of the latest entry)

| Signal | Status | Source |
|---|---|---|
| Worker error rate / APM | ✅ live | `aeci.api.query.duration_ms`, SSR error logs |
| Edge cache hit rate + render latency | ⚠️ split (WC-8) | render latency (MISS) `aeci.page.render.duration_ms{cache_status:miss}`; **edge hit-rate moved off Datadog** to the Cloudflare Workers observability dashboard + `Cf-Cache-Status` (a native-cache HIT skips the Worker; AECI-322) |
| 17 scheduled crons (health/liveness) | ✅ live | per-cron heartbeat + the AECI-647 external CI liveness sweep (**absence** — PostHog has no `notify_no_data`); `job_runs` + `/admin/system` (**the record**, unchanged). The thirteenth (`asn-registry`, AECI-624) arrived with the AECI-750 reconcile and is **weekly**, so the sweep's window had to widen to 15 days for it; the fourteenth (`indexnow-drain`, AECI-826) ran every 20 min with a 90-min staleness allowance until AECI-1136 made it daily at `5 0` with the 26-h daily-job allowance; the fifteenth (`claim-stale-check`, AECI-862) runs every 6 h and carries a 480-min allowance (`observability/posthog/project-config.json`); the sixteenth (`protest-reply-reminder`, AECI-1205) is daily at 12:00 with the 26-h allowance; the seventeenth (`vendor-snapshot`, AECI-1210) is daily at 00:30, queue-backed, with the 26-h allowance. Both new crons sat behind an `activeFrom` grace (AECI-1221) until AECI-1232 removed it on 2026-10-05, after both first production heartbeats |
| Moderation queue depth / age | ✅ live | `aeci.moderation.queue_*`, `/api/admin/*` |
| Request → Linear pipeline | ✅ live | `aeci.linear.*`, `aeci.webhooks.linear.*` |
| Authoritative signups | ✅ live | `mailing_list` D1 + `aeci.email.send{template:landing-signup}`; `/admin/audience` |
| Server pageviews / entry pages | ✅ live | `page_views` D1 via the admin panel's read endpoints (`API_CONTRACTS.md` §6.10) |
| Whether a "human" page view really is one | ⚠️ **partial, and now says so out loud** | `is_bot` is a hand-maintained ASN list written once at ingest. Since AECI-624 the panel annotates each row with what the network is *registered as* (`ADMIN_PANEL_SPEC.md` §7.6) without altering `is_bot` — but PeeringDB has no usable signal for ~25% of our traffic. Since **AECI-683** the digest and `/admin/overview` print a **corroborated floor** (named external referrer) beside the upper and lower bounds, and report what the operator-pair retro-join removed. On the one day decomposed so far, the honest figure was **8 views / 7 visitors against a headline of 102** — so this row is closer to answered than it has ever been, and the answer is that the headline is roughly an order of magnitude high. **AECI-743** then found the floor itself could be inflated by a double-fire — one arrival written twice — fixed at ingest from 2026-09-01, with two published days corrected in the entry below. **Since AECI-1460 (2026-10-23)** the floor and the bounds are retired from both surfaces. The D19 traffic classes answer this row now, and the operator-pair figure sits on their internal line |
| Algolia query latency / error rate | ⚠️ live but low-sample, **and narrowing** | browser RUM `aeci.search.query` — **retiring** (ADR 0024 §3.9): `status` / `duration_ms` / `results_bucket` fold into the `search_performed` PostHog event, which is on the **consented** slice, where the RUM action saw every search |
| **PostHog** pageviews + signup funnel | ✅ live | `__AECI_POSTHOG__` injected in prod HTML since 2026-08-12. Since **AECI-640** the `phc_` token is a committed wrangler var, not a secret — there is no provisioning step left to fail. Production is the only tier on project 354071 |
| **Field Core Web Vitals** (LCP/CLS/INP) | ✅ live | PostHog `$web_vitals` (ADR 0024), on the Tier 2 anonymous slice: every visitor, DNT and GPC included. It needs a project-settings toggle (`POST_LAUNCH_MONITORING.md` §0a). Datadog RUM and its `__AECI_DD__` global were removed at AECI-651 |
| **Error tracking** (browser exceptions) | ⚠️ **not yet capturing** | PostHog error tracking is an **operator toggle that is still off on both projects** — a provisioning gap, not a code gap. Source maps already upload before every deploy (AECI-646) |

---

## Entry template (copy for each new snapshot)

```markdown
## <YYYY-MM-DD> — <week N / first month>

**Prod SHA / deploy:** <sha> · <deployedAt>
**Analytics injection (§0 gate):** <output of `curl … | grep __AECI_POSTHOG__`>

**Errors / APM:** <5xx rate; any spikes>
**Edge cache hit rate:** <%; per route_class notes>
**Render latency:** <p95 detail MISS>
**Algolia:** <query p95 + error rate; sync outcome; drift>
**Scheduled crons:** <all 10 green on `/admin/system`? any missed heartbeat / failure in the alerting console — Datadog today, PostHog + the CI liveness sweep after AECI-651>
**Request→Linear + moderation:** <pipeline failure rate; stuck; HMAC; queue depth + oldest age>
**Core Web Vitals (field):** <p75 LCP / CLS / INP per page type vs §12 — or "blocked, RUM dark">
**Traffic / signups:** <weekly visitors (PostHog); mailing_list count; top entry pages>

**Regressions / tickets filed:** <Linear issue links, or "none">
**Threshold tuning:** <any monitor threshold changed + why, or "none">
**Actions / follow-ups:** <next steps>
```

---

## Entries

## 2026-12-17 — AECI-1715: production browser-evidence capture on

**Capture change, not a snapshot.** This entry dates a seam in the production `page_views` series.
From this deploy, production rows can carry `browser_evidence` (`ran` or `interacted`). Rows written
before it are NULL in both columns, so the columns are not comparable across the seam.

**Prod SHA / deploy:** `fcaab679`, `deployedAt` 2026-12-17T05:56:18Z from `GET /api/version`. The switch itself merged as `2ca2bef7` (PR #1452) at 04:57 UTC.
**Privacy Policy 1.2 in force from:** 2026-12-16, 12:00 UTC. The deploy came after it.

**What turned on.** `BROWSER_EVIDENCE_ENABLED` is `"true"` in the production block of both Workers.
The SSR Worker injects `window.__AECI_BROWSER_EVIDENCE__`, the page tracker posts `ran` and
`interacted`, and the API stores them. A DNT, GPC or held-region row still gets nothing. The
`browser_evidence_coverage` data-quality check now measures production. Its first run reads the deploy
day, part of it from before the deploy, so a failure that morning is expected. The first full day is
read the second morning.

**Verified on production:**

| Check | Result |
|---|---|
| An arrival row from a test visit gains `ran`, then `interacted` | Pass. A headless Chrome visit to `/` at 06:00 UTC posted `ran`, then `interacted` after a click, both `204`. Row 663553 stores `interacted`, stamped 06:00:19 UTC |
| A GPC visit's row stays NULL in both columns | Pass. A visit with GPC on at 06:00 UTC posted no report, and no `page_views` row carries its ray |
| First full-day `browser_evidence_coverage` reading (coverage, row count) | Not yet read |

**Regressions / tickets filed:** not yet read. **Threshold tuning:** none yet. The floor of 0.8 and the
20-row minimum are starting values. AECI-1715 records the first reading.
**Actions / follow-ups:** day-7 blocker-loss read on AECI-1715. Day-14 shadow run (AECI-1716,
AECI-2013).

## 2026-12-10 — AECI-762: classifier `tc-2026.12.1`, one label per crawler purpose

**Version change, not a snapshot.** `NAMED_BOTS` splits the labels that mixed purposes. `OpenAI`
becomes `OAI-SearchBot (OpenAI)` and `ChatGPT-User (OpenAI)`. `Meta` becomes
`Meta-ExternalAgent (Meta)` and `Facebook (link preview)`. `Perplexity-User` leaves `PerplexityBot`,
and `DuckAssistBot` leaves `DuckDuckBot`. `Claude-SearchBot (Anthropic)`, `MistralAI-User` and
`CCBot (Common Crawl)` are new. Each new label maps to its purpose in `BOT_PURPOSE_BY_LABEL`.
`RETIRED_NAMED_BOT_LABELS` keeps `OpenAI` and `Meta` self-declared on stored rows. Ingest also stores
`page_views.bot_purpose` (migration `0159`), which the classifier does not read. No class or family
rule changes.

**The shadow run moves nothing on stored rows, by construction.** The classifier reads the stored
`bot_name`. No stored row has a new label, and the two retired labels still read
`ua_self_declared` at `purpose_unknown`, as before. A production shadow run was not made for this
entry.

**The three §3c metrics.**

| Metric | Result |
|---|---|
| False exclusions | None possible on stored rows. From the deploy forward, a `MistralAI-User` fetch is `is_bot = 1`. It read as a person before, because its user agent has no "bot" token. |
| Missed automation | Fewer. The `MistralAI-User` rows above. Claude-SearchBot and CCBot were already bots, under `Other bot`. |
| Unresolved share | Unchanged on stored rows. New rows with a split label stay Identified. |

**Side effects from the deploy forward.**

- The 05:00 digest's crawler groups and the `/admin/traffic` crawler breakdown show the new labels.
  `OpenAI` and `Meta` stop growing. The bot total is unchanged, apart from `MistralAI-User`.
- Backfill surviving page-view days at the new classifier version after each tier deploy, following
  `runbooks/alerts.md`, "Backfill traffic classifications". Until the trailing 30 days are backfilled,
  the home page's "Most viewed" row falls back to categories and refills one day at a time.
- The new data-quality check `ai_crawler_rows_absent` runs from the next 04:00 job.
- `bot_purpose` is NULL on stored rows until
  `scripts/ops/2026-12-page-view-bot-purpose-backfill/` runs on the tier. It has not run anywhere.

## 2026-11-26 — AECI-2061: classifier `tc-2026.11.3`, a `Google-InspectionTool` label

**Version change, not a snapshot.** `NAMED_BOTS` gains `Google-InspectionTool`, above the `Googlebot`
rule, mapped to `purpose_monitoring`. The `Googlebot` rule loses the `google-inspectiontool` token. It
applies to rows captured from the deploy forward. No class or family rule changes.

**The shadow run moves nothing, by construction.** The classifier reads the stored `bot_name`, and no
stored row has the new label. Both labels are `ua_self_declared` named crawlers, so a row that moves
from one to the other stays Identified. Only its purpose changes, and only when Cloudflare did not
verify it. A production shadow run was not made for this entry.

**The three §3c metrics.**

| Metric | Result |
|---|---|
| False exclusions | None possible. The rule only renames rows that already had `is_bot = 1` from the `Googlebot` rule. |
| Missed automation | None added. No row changes `is_bot`. |
| Unresolved share | Unchanged. The class stays Identified. |

**Side effects from the deploy forward.**

- The 05:00 digest's crawler table gains a `Google-InspectionTool` line on days it fetched, and the
  `Googlebot` line loses those rows. The bot total is unchanged.
- The search console's Google crawl predicate (`ADMIN_PANEL_SPEC.md` §5.24.4) no longer counts a live
  test as a crawl. Rows written before the deploy keep `Googlebot` and cannot be split.
- Backfill surviving page-view days at the new classifier version after each tier deploy, following
  `runbooks/alerts.md`, "Backfill traffic classifications". Until the trailing 30 days are backfilled,
  the home page's "Most viewed" row falls back to categories and refills one day at a time.
- `INSPECTION_TOOL_SPLIT_SINCE` in `lib/seo-queue.ts` is `null` until the production date is recorded
  (`POST_LAUNCH_MONITORING.md` §3, "Search console tunables"). Until then every crawl read carries
  `crawler_label_includes_inspection_tool`.

## 2026-11-05 — AECI-1626: classifier `tc-2026.11.2`, a `Claude-User` label

**Version change, not a snapshot.** `NAMED_BOTS` gains `Claude-User (Anthropic)`, mapped to
`purpose_assistant_retrieval`. It applies to rows captured from the deploy forward. No class or family
rule changes.

**The shadow run moves nothing, by construction.** The classifier reads the stored `bot_name`, and no
stored row has the new label. Over 2026-10-26 to 11-01 the run matches the stored `tc-2026.11.1` rows on
every class:

| Class, 39,647 views | `tc-2026.11.1` stored | `tc-2026.11.2` shadow |
|---|---:|---:|
| Identified automation | 29,866 | 29,866 |
| Suspected automation | 6,910 | 6,910 |
| Browser with human evidence | 61 | 61 |
| Unresolved | 2,810 | 2,810 |

**The rule's real reach, read by hash.** The raw user agent is not stored, but its hash is an unsalted
SHA-256. Cloudflare listed 11 exact `Claude-User` strings on `www` from 2026-10-26 to 11-04. Hashing them
finds 57 stored rows in the same seven days. The new rule would have labelled all of them.

| Stored at `tc-2026.11.1`, 2026-10-26 to 11-01 | Rows |
|---|---:|
| `is_bot = 0`, Suspected | 31 |
| `is_bot = 0`, Unresolved | 11 |
| `is_bot = 1` from the ASN rule, Suspected | 14 |
| `is_bot = 1` from the ASN rule, Identified | 1 |

`aa7f8260` on AS14593 is `Claude-User (claude-code/2.1.316; +https://support.anthropic.com/)`. It holds 30
of the 31 Suspected rows with `is_bot = 0`.

**The three §3c metrics.**

| Metric | Result |
|---|---|
| False exclusions | Not measured against labelled sessions: this run had no labels file. The rule matches only the `claude-user` token, which a browser does not send. |
| Missed automation | 42 rows in the window had `is_bot = 0` and would now be Identified. All 42 are in the seven days above. Older `claude-code` strings were not hashed, so this is a floor. |
| Unresolved share | 7.09% to 7.06% for the window, had the rule been live. Stored rows do not change. |

**Side effects from the deploy forward.**

- Row counts rise a little, because bot rows skip ingest dedupe.
- `traffic.page_views_human` and public trending lose these rows. Neither carries a version seam.
- The digest crawler list gains a line.
- A row Cloudflare verified keeps Cloudflare's category for its purpose. Stored `a6087f59` rows show only `AI Assistant`.

**Ruling, Chris, 2026-11-05: no backfill and no re-evaluation.** Stored rows keep their values, and the
seam note shows until the switch leaves the 30-day window. All-time, the 11 hashes find 129 rows, 55 of
them with `is_bot = 0`. That is a floor, because older `claude-code` strings were not hashed.

## 2026-11-02 — AECI-1578: classifier `tc-2026.11.1` and the full-history re-evaluation

**Version change, not a snapshot.** Two signal families joined the classifier: crawl shape and burst.
A row still needs two families to reach Suspected, so each one alone stays Unresolved. Production took
the version on 2026-11-02 at 09:45 UTC (`d2a2a0dd5`). The same day, the backfill wrote `tc-2026.11.1`
rows for every stored day, beside the older rows.

**The re-evaluation on production.** The stored rows match the shadow run on every class.

| Class, 2026-06-23 to 2026-11-01, 295,184 views | `tc-2026.10.3` | `tc-2026.11.1` |
|---|---:|---:|
| Identified automation | 211,763 (71.7%) | 211,763 (71.7%) |
| Suspected automation | 20,418 (6.9%) | 40,365 (13.7%) |
| Browser with human evidence | 628 (0.2%) | 625 (0.2%) |
| Unresolved | 62,375 (21.1%) | 42,431 (14.4%) |

Older months stay mostly Unresolved because their rows lack newer evidence. On the last three days,
2026-10-30 to 11-01, Unresolved fell from 2,792 of 13,239 views (21.1%) to 946 (7.1%).

**The three §3c metrics.**

| Metric | Result |
|---|---|
| False exclusions | 0 of 49 matched rows in the labelled sessions. 40 of 13,673 rows counted as human before the change reach Suspected across the range |
| Missed automation | 0 of 174,134 known-bot rows. The rule was built to reach `7484a43e` on AS14618, a Chrome-like crawler on AWS. It reads Suspected on every day from 2026-10-22. A residential-proxy crawler, `069245a2`, still reads mostly Unresolved (AECI-1584) |
| Unresolved share | 21.1% to 14.4% across the range |

**Limits of this evidence.**

- The labelled sessions ran up to 3 minutes each, not the 10 §3c asks for, by Chris's ruling. They were
  Safari, Brave, Firefox on Strict with GPC off, and Chrome as admin. Firefox with GPC on was dropped,
  because a privacy row cannot be matched (AECI-1582). Brave sent a privacy signal, so it matched 0 rows.
- No session reached 15 arrivals, so a real person on a shared pair is untested. The sessions do show
  that a real visit records in-app hops, which is what vetoes crawl shape.
- The hop veto stopped 0 pair-days across the range. The false-exclusion review lists 1,082 pair-days.
  Chris has not read them.
- Human evidence differs by 3 rows, and the new families did not move them. The cause was not traced.

**Rulings.** AS214483 (RapidSeedbox) stays Unresolved and off `DATACENTER_ASNS`. From 2026-10-22 to
11-01 it held 2,923 of the 3,015 rows that have crawl shape as their only signal.

---

## 2026-10-21 — AECI-1297: staging arrival counts change method

**Method change, not a snapshot.** This entry exists to date a seam in the staging `page_views`
series, not to read the dashboards.

**What changed.** From the staging deploy of `faa81a01f` at 2026-10-21 10:38 UTC, the SSR gateway
writes the `navigation = 'arrival'` row on every 200 HTML GET of a cacheable route, cache HIT or MISS.
Before it, `Renderer` wrote the row on a MISS only, so a landing served from the native cache wrote
nothing. Staging has run cached since WC-3, so its arrival counts were low by the HIT share until
this deploy.

**What it means for reading numbers.** Staging arrival counts before and after this time are not
comparable. Demo and production were uncached at this deploy, so their series is unchanged. They get
their own seam on the day AECI-1443 enables caching. The dated table is
`POST_LAUNCH_MONITORING.md` §3d.

**Regressions / tickets filed:** none. **Threshold tuning:** none.

## 2026-09-13 — AECI-590: the reverse-proxy question is closed on a measurement

Scope: **a measurement plus a doc sweep.** No instrumentation changes, no schema change, no
threshold moves.

**What was measured.** AECI-590's acceptance criterion was to size the blocker-lost delta before
building a first-party PostHog proxy. Production project 354071, `app_started`,
`$host = 'www.aecintegrations.com'`, 2026-09-07 → 09-11: **121 events, of which 80 come from
persons firing exactly once and 41 from a single person.** Tier 2 runs `persistence: 'memory'`, so
a one-event person is one browser page load and the 41-event person is the operator's own consented
Tier 3 session. External browser traffic is therefore **~16 page loads a day**. At PostHog's cited
10–30% blocker recovery a proxy returns **2–5 a day**.

**No loss ratio was produced, deliberately.** D1 holds no JS-gated first-party counter to divide by:
`page_views` `arrival` rows are written server-side, so a headless fetcher that never runs
JavaScript produces one. That quotient is not a blocker rate. The full reasoning, the caveat that
the window sits inside the AECI-868 arrival-metadata gap, and the two build findings kept for a
re-open are in the dated AECI-590 addendum in `ANALYTICS_BASELINE.md`.

**Correction to the 2026-08-14 entry below.** That entry lists **three** issues as consciously open,
[AECI-590](https://linear.app/aec-integrations/issue/AECI-590) among them. Per §14.3's rule it is
left byte-identical — a dated log gets a new entry, not an edit. Read it as **two**: AECI-591 and
AECI-592 remain open; AECI-590 is closed on its own AC, which named "the number does not justify the
work" as a valid outcome.

**Regressions / tickets filed:** none.
**Threshold tuning:** none.
**Actions / follow-ups:** re-run this measurement when `app_started` sustains **200+ page loads a
day** for a week, or immediately after the first paid or outbound marketing campaign lands. That is
the named re-open trigger; the scale, not the mechanism, is what would make the proxy worth it.
(2026-12-17: AECI-2568 retired `app_started`, so the page-load half of this trigger needs restating.
See `ANALYTICS_BASELINE.md`.)

## 2026-09-09 — AECI-827: the long memory now corrects itself

Scope: a **code change to the 00:15 cron**, no schema change, no new cron, no new binding. Closes the
finding the AECI-688 entry below opened, and the one open note in `ADMIN_PANEL_SPEC.md` §13 **D15**.

**The defect, restated in one line.** `NOT_INTERNAL`'s operator retro-join is a correlated `EXISTS`
anchored on each page view's **own** timestamp with a symmetric ±30-day window, so whether a view
counts as human depends on `is_operator = 1` rows that may not exist yet. The 00:15 job wrote only
yesterday and never returned, so every completed day inside the trailing 30 was provisional and the
drift did not converge. The evidence is the table in the entry below: **2026-08-31 stored 224 and
recomputes 222, and that day postdates the AECI-683 fix.**

**What shipped.** A second, correction-only pass inside the same job, running after the capture. It
diffs the three raw `traffic.*` keys over the trailing ~33 days, writes only the days that moved, and
recomputes `traffic.page_views_human_after_automation` alongside any day whose raw half moved.
Steady-state cost is **seven extra reads and zero writes**. ADR 0027 carries the reasoning; the four
things worth knowing operationally:

- **A day is provably final at `day + 31`**, because anchors are only ever written at `now`. That is
  what makes a bounded window complete rather than merely cheap. The one exception is the §7.3
  operator-page-view backfill, which sets `is_operator` on *historical* rows — a run of it
  un-finalises days by the amount it reaches, and its documented follow-up is already a re-run of
  `ops:backfill-metrics-daily`.
- **It refuses more than it writes.** No inserts (one row would clear the 03:00 prune to delete a
  day's `page_views` while every unrecoverable stock key was missing), no day whose raw rows are gone,
  no *increase* (the retro-join can only remove rows), and nothing at all above ten moved days. The
  refusals are reported, not swallowed — `docs/runbooks/alerts.md` has the triage table.
- **A re-check failure turns the run red; a refusal does not.** A silently-broken correction pass is
  the defect class this closes, so it cannot hide behind a green tick. The guard working is not a
  fault.
- **`computed_at` no longer means "roughly `day` + 15 minutes."** On a corrected row it is weeks
  later. Nothing reads it at runtime; `job_runs.detail.recheck` and the new
  `aeci.metrics_snapshot.recheck.*` counters are the forensic record.

**The chart says so too.** `GET /api/admin/metrics/timeseries` now emits
`series_within_operator_lookback` on any `traffic.*` window overlapping the last 30 days, naming how
many of the returned days are still soft. D15(b) reports the pair match rather than applying it
silently because it is an inference about identity; its non-finality is reported for the same reason.

**Not closed, and stated rather than implied.** Tuning `SWARM_MIN_VIEWS`, `SWARM_MIN_ASN_RATIO` or the
`ASN_ROTATOR_*` thresholds moves `flagged(X)` for **every** stored day with no change to any raw count,
so the re-check's trigger set is empty and the stored
`traffic.page_views_human_after_automation` series silently mixes two definitions. That key has no
backfill. Recorded as an obligation beside those constants in `POST_LAUNCH_MONITORING.md` §3: before
changing one, decide what the stored series means afterwards and date it here.

**Two adjacent gaps closed while in the file.** `scheduled.spec.ts`' `ALL_CRONS` table listed **12 of
the 14** crons — `metrics-snapshot` and `attestation-notify` were both absent, so the 00:15 job had no
dispatch test and no ADR-0022 no-audit-row assertion, and this change would have shipped into an
untested dispatch path. Both added. And `OBSERVABILITY.md` still said the cron writes **19** keys in
two places (the metric-tag row and the cardinality table); it writes 20, and the AECI-688 sweep below
missed those two. Fixed.

**Verification:** 2,824 API unit tests green, including 19 new ones for the pass and its guards, plus
a boundary test in `page-view-predicates.spec.ts` pinning the ±30-day reach the window is derived from
— which nothing pinned before. Not yet observed against production traffic; the first real evidence
will be a `recheck.correction` count after the next promote.

**Regressions / tickets filed:** none.

## 2026-09-09 — AECI-752: correcting a standing claim this log makes about every number it quotes

Scope: **copy only.** No numbers move, no instrumentation changes, nothing is re-derived.

**What was wrong.** The 2026-08-14 entry below says, under "properties that bound every number
this log will quote from the panel", that because `ANALYTICS_INTERNAL_ASNS` ships unset
"no internal-traffic figure is available and every number is unfiltered". The first half is
still true. **The second half has been false since 2026-08-27.** AECI-683 added the
operator-pair retro-join to `NOT_INTERNAL`, and AECI-745 made the `/admin/overview` headline
the post-automation figure. On 2026-08-31 the panel reported 222 server-side views as 59.

Per §14.3's rule the 2026-08-14 entry is **left byte-identical** — a dated log gets a new
entry, not an edit. Read that bullet as scoped to the ASN filter alone.

**What changed in the tree.** The same over-broad wording was live on `/admin/overview`,
`/admin/activity` and `/admin/traffic`, and in the `message` a `curl` of those endpoints
returns. All of it is narrowed to the ASN axis. `docs/environments.md`'s seam-var row carried
the same claim and is corrected there, since that table is a live reference rather than a log.

**Nothing here is a measurement.** No entry's figures are affected. The bound this log should
apply going forward: a panel number is ASN-unfiltered, and separately may be net of the
automation filter and the operator-leak match — check the response's own notes, which now say
which.

## 2026-09-09 — AECI-688: re-backfilling the long memory, and what it says about the long memory

Scope: an **ops run plus a doc sweep**, not a health sweep. No new instrumentation, no schema change.

**What it corrected.** AECI-683 (2026-08-27) added the operator-pair retro-join to `NOT_INTERNAL`. Every
future `metrics_daily` write picked it up; rows already written did not, and
`GET /api/admin/metrics/timeseries` serves snapshot-first for completed days.
`ops:backfill-metrics-daily` was re-run over `2026-06-23 → 2026-09-08` on production, staging and demo.

Production, `traffic.page_views_human` — six days, net **−51**:

| Day | Before | After | Δ |
|---|---|---|---|
| 2026-08-19 | 30 | 29 | −1 |
| 2026-08-20 | 95 | 94 | −1 |
| 2026-08-24 | 109 | 87 | −22 |
| 2026-08-25 | 80 | 77 | −3 |
| 2026-08-26 | 102 | 80 | −22 |
| 2026-08-31 | 224 | 222 | −2 |

`traffic.page_views_bot` moved on two days (−2) and `traffic.unique_visitors` on six (−6).
`catalog.products_created` and `accounts.sign_ins_new` did not move at all — the cron's audit-derived
values already agreed with the `created_at` reconstruction. Staging additionally needed the operator
page-view backfill first (81 rows) and then gained days that had no stored row at all. Demo mirrors
production, plus 2026-09-03.

**The finding that outlives the run: a snapshotted day is not final.** 2026-08-31 is in that table, and it
**postdates the fix** — snapshotted correctly under the new predicate, then went stale. The retro-join is
anchored on each row's own timestamp with a ±30-day window, so whether a view counts as human depends on
operator rows that may not exist yet. The 00:15 cron writes only the prior day and never returns. Every
completed day inside the trailing 30 days is therefore provisional, the drift does not converge on its own,
and nothing detects it. Filed as **AECI-827** — and closed the same day by the trailing re-check (ADR 0027); see the entry above.

**Two stale facts found and corrected while doing it.** `ADMIN_PANEL_SPEC.md` §7.3 marked the operator
page-view backfill **PENDING** on every tier; production and demo had in fact already been applied, and only
staging was outstanding. That status had been wrong for about three weeks and it drove an ordering decision
in this issue's plan. The script's README now carries a run log. Separately, six documents plus two source
comments said the snapshot cron writes **19 keys**; it writes **20** — AECI-745 added a ninth flow key and no
count was updated.

**Preview was not corrected in this run — closed later the same day by AECI-828.** Its D1 sat at migration
`0015` against a repo head of `0029`, so `page_views.is_operator` did not exist and every statement in the
predicate failed. AECI-828 repaired the migration ledger, applied the 12 pending migrations, ran the `is_bot`
and `is_operator` backfills, and completed this backfill for preview: 624 `metrics_daily` rows across 78 days,
all gap fill (preview's `metrics_daily` was entirely empty), and a re-run reports no change on all eight
series. `deploy.yml`'s `migrate-preview` job now keeps the tier current.

**What was deliberately not done: the duplicate `page_views` rows** (AECI-743). The stored counts are
`count(*)` before and after. The 00:15 cron has been counting duplicates since this table shipped, so the
inflation was already in the permanent record and this run did not deepen it. Deduplicating in the backfill
alone would have made reconstructed days disagree with every live surface — the defect this issue existed to
remove, reintroduced at a different date — and purging has no defensible keep-rule: 589 of the 664 suspected
human pairs predate AECI-585 and carry a null `navigation`. Measured effect on the corroborated floor is
still two days: 2026-08-29 (2 → 1) and 2026-08-18 (4 → 3). Reasoning recorded in `ADMIN_PANEL_SPEC.md` §7.1.

**Traffic / signups:** unchanged as a matter of fact — the numbers above restate history, they are not new
traffic. Every "human page views" figure quoted in this log for 2026-08-19, -20, -24, -25, -26 or -31 is high
by the delta in the table.

**Regressions / tickets filed:** AECI-827 (`metrics_daily` goes stale again).
**Threshold tuning:** none.
**Actions / follow-ups:** decide AECI-827. Preview's migration gap is filed as **AECI-828**.


## 2026-09-01 — AECI-743: the corroborated floor was counting one arrival twice

**Correction, not a snapshot.** This entry exists to restate two published figures, not to read the
dashboards.

**What was wrong.** `page_views` had no guarantee that one document load wrote one row, and nothing
in the writers or the schema refused a second. Production held two byte-identical rows 83 ms apart
for a single arrival on `/products/leap-crm` — both `navigation = 'arrival'` carrying the resolver's
route pattern, i.e. two full SSR cache-MISS renders. That pair *was* the entire "Google — 2 views"
traffic-source table of the 2026-08-29 digest and its whole corroborated-referrer population. The
corroborated floor is the one figure AECI-683 built specifically because a rotating-proxy pool
cannot inflate it, and it was inflated 2× — by us.

**The corrections.** Swept with `scripts/ops/2026-09-page-view-duplicates/find-duplicates.sql`,
exactly two days in the table are affected:

| Day | Corroborated views, as published | Corrected |
|---|---|---|
| 2026-08-29 | 2 | **1** |
| 2026-08-18 | 4 | **3** |

The 2026-08-26 decomposition in the entry below — **8 corroborated views from 7 visitors against a
headline of 102** — is **unaffected**; that day has no duplicate pairs.

**Wider (unquantified) effect on every pre-2026-09 figure.** Inside the 20 s window the same sweep
finds 52 human `arrival` pairs, 23 human `spa` pairs, and 589 pairs whose `navigation` is null
(rows written before AECI-585, which cannot be attributed to a writer). Some fraction of those are
genuine reloads rather than double-fires — tightening the window to 3 s cuts the human arrival
figure to 19 — so this is a direction, not a subtraction. Every historical "human page views" number
in this log reads slightly high for this reason, on top of the operator-leak component the entry
below describes. **The rows are not repairable**: the stored row cannot distinguish a double-fire
from two genuine arrivals, and deleting them was rejected because D1 Time Travel reaches only ~30
days and `metrics_daily` has already snapshotted the affected days.

**What changed, from 2026-09-01.** Ingest refuses a second row for the same
`(concrete_path, user_agent_hash, cf_asn)` within ~10–20 s (`dedupe_key` + a UNIQUE index, migration
`0020`); the SSR Worker no longer counts speculative (`Sec-Purpose: prefetch`/`prerender`) loads or
non-GET requests; and the browser tracker no longer fires on a query-only re-navigation. Suppression
is counted (`aeci.pageviews.write{outcome:deduped}`, `aeci.pageviews.speculative`) rather than
silent — an unobserved miscount is what let this reach the digest in the first place. Mechanism:
`API_CONTRACTS.md` §6.9, "One document load, one row".

**Actions / follow-ups:** re-run the ops sweep after a week of post-fix traffic and confirm no new
human `arrival` pairs appear inside the window. The guard is deliberately a floor on precision, not
a claim of exactness — bot rows and rows with no `user_agent_hash` stay unconstrained, so crawler
volume remains a raw count.

---

## 2026-08-27 — AECI-683: decomposing one digest day, and what it cost the numbers

Scope: a **single-day forensic**, not a weekly sweep. UTC day **2026-08-26** — the first day the
AECI-658/660 instrumentation was live end to end, and therefore the first day the digest could be
checked against itself.

**What the email said:** "up to **102** human views", an Automation-signal line flagging 26, and a
PostHog floor of "**47** page views from **1 person**". Read casually, a 102/47 bracket looks like
the two bounds working.

**What the day actually was**, decomposed against prod D1 + prod PostHog:

| Bucket | Views | How it was identified |
|---|---|---|
| Operator self-traffic that leaked | ~26 | UA hash `d37ac4d2…` on AS23700 was `is_operator=1` at 02:48–04:42 and again from 07:33; the 05:46–07:32 burst (**22 views**, ending on `/auth/login`) was unflagged because the admin session had lapsed. Four more AS23700 one-offs on other hashes. |
| Flagged swarm (reported correctly) | 26 | 5 UA hashes at ≥4 views, ASN-ratio ≥0.8. |
| Automation under the thresholds | ~35–40 | AS47544 (PL) took 5 product pages under 4 UA hashes; two more hashes at 3 views with ASN-ratio 1.0; ~13 one-hit `/` knocks from singleton hashes across 8 countries. |
| **Plausible real visitors** | **8 views / 7 visitors** | Every one a US-residential arrival with a named external referrer (Google → leap-crm, clearsync-ap, raken ×2, /vendors/illoca, jobtread; Bing → 2 integration pages). |

**The finding that matters most: the PostHog floor was the operator.** Person `174286d5…`, South
Tangerang ID, active 02:44–23:25 — matching the `is_operator` windows in D1 exactly. The client
tracker has no operator suppression, so on a low-traffic day the "lower bound" measures the operator
and not a visitor. **A bracket whose ends are both the same person is not a bracket.**

**Threshold tuning:** three new constants, all documented in `POST_LAUNCH_MONITORING.md` §3b —
`ASN_ROTATOR_MIN_VIEWS` 4, `ASN_ROTATOR_MIN_UA_RATIO` 0.8, `OPERATOR_PAIR_LOOKBACK_DAYS` 30. The UA
ratio is **validated at exactly 0.8**: the AS47544 shape is 4 hashes over 5 views = 0.80, so 0.85
would have missed the very case it was built for. No existing threshold changed.

**Measured effect on the numbers.** The retro-join removes **22** of the day's 102 (102 → 80). It
deliberately does not reach the other four leaked views — they sit on UA hashes that never carried
an `is_operator = 1` row, so no pair proves them, and reaching them would mean widening to the ASN,
the rule measured wrong in both directions in 2026-08-19's entry. Across the 30 days to 2026-08-27
the ASN-rotator detector fires **once** (AS47544) and flags no other network.

**The caveat on that clean false-positive record, stated because it is easy to over-read.**
`client_verdict` did not exist before 2026-08-26 — 0 of 1,026 rows carry one on 08-25, 877 of 918 on
08-26 — and the detector's hard gate treats a NULL verdict as *no evidence*. So the 30-day sweep is
**two days of evidence**. Re-run it after a month of verdict coverage before calling the thresholds
settled.

**Traffic / signups:** the honest read for 2026-08-26 is **8 corroborated views from 7 visitors**,
against a headline of 102. Every prior day in this log that quotes a digest "human" figure is high
by the operator-leak component, which recurs whenever the session cookie expires mid-browse. The
2026-08-13 entry's ~2,100-page-view baseline for the site's first seven weeks is *further* an
over-count for the same reason, by an amount nobody has measured.

**Actions / follow-ups:** `metrics_daily` rows written before today keep the old definition and
`/api/admin/metrics/timeseries` serves snapshot-first, so a chart steps at the boundary until
`ops:backfill-metrics-daily` is re-run — **DONE 2026-09-09 (AECI-688)**, see the entry above; this day's
own figure moved exactly as predicted, 102 → 80, and five other days moved too for a net −51. Two more
spun out and deferred: reporting
singleton `/`-only Direct hits as "door-knocks", and fixing the lapse at its source (the SSR
passthrough forwards an expired access token rather than refreshing it, so this change corrects the
rows on read but does not stop them being written).

---

## 2026-08-14 — Phase 8.3 admin-panel epic (AECI-572) closeout

Scope: the **instrumentation snapshot at the close of the admin-panel epic**, not a weekly traffic
sweep. This entry exists because the epic changes what is observable at all — three of the ten rows
in the matrix above moved, and two of them had been `❌ dark` since this log's first entry
(2026-07-11). Written at AECI-587 (the §12 docs closeout), against `admin-panel` **before** its
squash merge to `main`.

**Prod SHA / deploy:** `c461a883…` · `2026-08-13T07:53:37Z` (`/api/version` = `/_version`, no stale
SSR). That is a **`main`** commit — AECI-571's `promote_jobs` ledger. **None of the epic's 15
commits is deployed anywhere**: per §13 D1 the epic integrates on `admin-panel` and reaches `main`
as one squash merge, so staging never exercised the panel and per-PR preview Workers were the
verification surface. Read every "now live" below as *true in the repo, not yet true in production*.

**Analytics injection (§0 gate):** `curl -s https://www.aecintegrations.com/ | grep -oE
'__AECI_(POSTHOG|DD)__'` returns **both** (verified 2026-08-14). This is the AECI-279 **§F1
blocker clearing** — `PHASE_8_COMPLETION.md` recorded AC3 as blocked because the secret *values*
were unset and there was zero field CWV data. They are set. The first field CWV read against the
`STAGE_1_PHASE_2_SPEC.md` §12 budgets is now possible and is the next thing this log owes.

**Errors / APM:** unchanged — the epic adds no public request path. Its eight endpoints are all
`GET`, admin-gated, read-only, and reachable only over the SSR→API service binding.
**Edge cache hit rate:** unchanged. `/admin/*` is deliberately absent from `ROUTE_CACHE_PATTERNS`
(`CACHE_STRATEGY.md` §4) and every panel response is `private, no-store`.
**Algolia:** unchanged; the panel reads the sync watermark and drift result rather than writing.

**Scheduled crons: 7 → 10.** The 00:15 UTC `metrics-snapshot` (AECI-581) and the 03:00 UTC
`retention-prune` (AECI-584) join the eight already running. More consequential than the count:
since AECI-583 every cron writes a `job_runs` row on entry and completes it on exit, so **a cron's
outcome is now a record rather than only a metric**. The split that matters operationally — *the
panel owns the record, Datadog owns absence*. A cron that never starts writes no `job_runs` row
either, so only a no-data monitor can catch it.

**Known gap:** `metrics-snapshot` has **no dedicated Datadog monitor**. It is queue-less, so a
failed run is not retried, and the *stock* metrics of a missed day are unrecoverable — the one cron
where absence is permanently lossy is the one without an absence monitor. Runbook added at
`docs/runbooks/alerts.md` → "Metrics snapshot missing or incomplete"; the monitor is a punt
(`PHASE_8_COMPLETION.md` §F5).

**`page_views` has a read surface.** This log previously described it as "write-only; query
directly" — the matrix row above is corrected. The consent-independent read path is the panel's
endpoints behind `requireAdmin()` (`ADMIN_PANEL_SPEC.md` §6, `API_CONTRACTS.md` §6.10). Two honesty
properties carried over from the epic and worth restating here, because they bound every number
this log will quote from the panel:

- **The human count is an upper bound.** `is_bot = 0` means "not known to be a bot".
  `ANALYTICS_INTERNAL_ASNS` is built but **ships unset on every tier** (§13 D10 constraint 3), so
  no internal-traffic figure is available and every number is unfiltered.
- **Pre-2026-08-12 counts read lower than the emails sent at the time**, silently — AECI-575's
  `/admin` + `/account` exclusion filters on read as well as write (§13 D12).

**Retention is now enforced** (§7.4 / AECI-584): `page_views` 400 days, `job_runs` 90,
`metrics_daily` indefinite. Nothing is deleted yet — the first run that removes anything is
`job_runs` around **2026-11-11**, and `page_views` not until **~2027-07**. The prune refuses its
whole run if any day inside the cut window lacks a `metrics_daily` row, which is why the snapshot
gap above is a retention concern and not only an analytics one.

**Traffic / signups:** not re-read here; the authoritative correction is the 2026-08-13 entry below
(~2,100 real human page views across the site's first seven weeks). `mailing_list` and `feedback`
were both **0 rows** at the 2026-08-12 census and now have a screen (`/admin/audience`) rather than
an operator email as their only record.

**Regressions / tickets filed:** none from this closeout. Three issues spun out of the decision gate
remain **consciously open**, none blocking: [AECI-590](https://linear.app/aec-integrations/issue/AECI-590)
(reverse-proxy PostHog, Low) · [AECI-591](https://linear.app/aec-integrations/issue/AECI-591) (the
`*/15` reconcile sweep's real §26.1 violation, Medium) · [AECI-592](https://linear.app/aec-integrations/issue/AECI-592)
(data-quality check #2 is unreachable, Medium).

**Threshold tuning:** none.

**Actions / follow-ups:**
1. **First field CWV read** — §F1's remaining half, now unblocked. Datadog RUM → Optimize Vitals,
   `aeci` app, `env:production`, p75 LCP/CLS/INP vs `STAGE_1_PHASE_2_SPEC.md` §12. Closes AC3.
2. **Add a `metrics-snapshot` no-data monitor** (§F5).
3. **At the `admin-panel → main` merge**, discharge `ADMIN_PANEL_SPEC.md` §12a
   ([AECI-596](https://linear.app/aec-integrations/issue/AECI-596)) — the placeholder dates in
   `ANALYTICS_BASELINE.md`, the migration-deploy note in §7.3, migrations `0010`–`0014` per tier,
   and retiring the branch. **Re-read this entry's "now live" claims after that merge**: they are
   true in the repo and become true in production only then.

## 2026-08-13 — AECI-582 page-view bot backfill (historical rewrite)

Scope: a **one-time reclassification of `page_views.is_bot`**, run on all four tiers, not a weekly
monitoring sweep. This entry exists because the run **rewrites the past**: every "human page views"
number this log, the 05:00 digest, and the admin panel reported for June and July was wrong, and is
now different. Anyone asking later why July traffic collapsed should land here.

**Prod SHA / deploy:** unchanged; this is a data operation, no deploy.
**Ran via:** `scripts/ops/2026-08-page-view-bot-backfill/run.sh --env production --apply --allow-production`
(dry-run → `page_views` export + Time Travel bookmark → apply → verify).

**The defect.** Rows captured before the traffic classifier shipped carry `is_bot IS NULL`, and every
read predicate in the app is the NULL-safe `is_bot IS NOT 1` (`HUMAN`, `analytics-digest.ts`). An
unclassified row therefore *counted as a human*. **17,784 of 26,671 prod rows were unclassified.**

**Before → after (production, whole table):**

| Month | Rows | Unclassified before | Read as human before | Human after | Bot after |
|---|---|---|---|---|---|
| 2026-06 | 750 | 750 (100%) | 750 | **45** | 705 |
| 2026-07 | 15,748 | 15,748 (100%) | 15,748 | **1,144** | 14,604 |
| 2026-08 | 10,173 | 1,286 (13%) | 1,824 | **907** | 9,266 |
| **Total** | **26,671** | **17,784** | **18,322** | **2,096** | **24,575** |

In the digest population (excluding `/admin` + `/account`) the headline is **18,318 → 2,095 human
page views. About 89% of all traffic ever recorded as human was bots.** June and July were ~94% and
~93% bot respectively. The real human baseline for the site's first seven weeks is roughly **2,100
page views**, not eighteen thousand.

**How the 17,784 resolved:** 4,941 by User-Agent hash to a true crawler name · 441 to one identified
crawler cohort · 10,844 by datacenter ASN · 1,558 swept to human.

**Recovering real crawler names (the part that was thought impossible).** The raw UA is discarded at
capture, so the standing assumption was that old rows can only be classified by ASN. But
`classifyTraffic()` tests the UA *before* the ASN, so any row the live classifier named from its UA
was decided by the UA alone — and the SHA-256 UA hash *does* persist. Joining old rows to that hash
transfers the verdict exactly, whatever ASN they came from. That recovered **4,941 rows** with real
names (`Bingbot` 2,519, `Applebot` 885, `OpenAI` 275, `Googlebot` 123, …) that the ASN rule would
have stamped with a hosting-provider label, and it reached rows on ASNs the ASN rule deliberately
does not list. Top crawlers now: Bingbot 3,401 · Other bot 3,244 · Datacenter (Tencent) 2,262 ·
Datacenter (AWS) 2,073 · SemrushBot 1,750 · Applebot 1,089.

**A false trail worth recording.** The 885 `Applebot` rows sit on **AS714 (Apple)**, and the obvious
fix was to add AS714 to `DATACENTER_ASNS`. That would have been a mistake: `DATACENTER_ASNS` drives
the **live** classifier too, and Apple's network carries iCloud Private Relay, so production would
have begun marking real Apple visitors as bots — the same error as the one being fixed, pointed the
other way. Same for AS9808/AS56045 (China Mobile's consumer network). **`DATACENTER_ASNS` was not
touched**; the UA-hash rule reached those rows without it.

**Bot classification is trustworthy from 2026-08-03**, measured — not the ~2026-08-05 the admin-panel
spec estimated. The first live-classified rows land on 08-03 (0 classified on 08-02, 838 on 08-03),
and every day from 08-04 on was already fully classified.

**No digest discontinuity.** Because nothing after 08-03 was unclassified, the backfill moves **zero**
rows in the digest's reported day or its prior-day comparison. The 2026-08-14 email should read the
same as it would have; the correction is entirely historical.

**Regressions / tickets filed:** none. Two adjacent defects fixed in the same PR: `home.trending_products`
counted bot views (1,121 product views in the trailing 7 days were only **74** human, so the public
card ranked products by how hard they were being scraped — it now uses the digest's `HUMAN`
predicate), and the admin Traffic page rendered two honesty notes with a blank number
(`admin-note-list.ts` read `params.count`; the API sends `rows`).

**Threshold tuning:** none, but `TRENDING_MIN_VIEWS = 3` **stops being inert** now that trending
counts humans only — 9 products clear it on human views (8, 8, 5, 4, 4, 3, 3, 3, 3), still enough to
fill the top-5, but the margin is thin and a quiet week will now fall back to recently-added.

**Actions / follow-ups:** the human count remains an **upper bound** — `ANALYTICS_INTERNAL_ASNS` is
still unset, and the ASN list is hand-maintained, so `is_bot = 0` means "not known to be a bot".
Rule C also hard-set every remaining row to `is_bot = 0`, so the "never classified" signal is gone
and a future `DATACENTER_ASNS` widening must reach those rows by ASN, not by null. Capturing
`cf_as_organization` at ingest (§7.3 / AECI-585) is the durable fix — **shipped 2026-08-13**,
though it only labels rows written from its production deploy onward and is not backfillable, so
the ASNs in this snapshot still have to be looked up by hand.

## 2026-07-12 — AECI-280 trending data pull (week 1, stats-pipeline slice)

Scope: a **targeted read of the `stats_cache` + `page_views` pipeline** for AECI-280 (Phase 8.2 — tune
the home trending card on real traffic), not a full weekly monitoring sweep. Read-only prod-D1 SELECTs
(`wrangler d1 execute aeci-app-production --env production --remote`).

**Prod SHA / deploy:** unchanged from the launch cutover (`8348297…`, 2026-07-05); measurement only.

**Traffic / signups (server `page_views`, consent-independent):**
- **4,917** total rows since 2026-06-23; **3,237** in the last 7 days; **646** product-page views in 7d.
- **124** distinct products viewed in 7d — essentially the whole catalog (`total_products` = 124).
- ⚠️ **`cf_bot_score` is null on 100% of rows** — Cloudflare **Pro** provides no bot score, so
  `PAGE_VIEWS_MIN_BOT_SCORE` is inert and the volume is **unclassified** (bot / crawler / synthetic vs
  human). Treat these as *pipeline-health* numbers, not human-demand numbers; PostHog (dark) is still the
  human-traffic signal. See `ANALYTICS_BASELINE.md` (AECI-280 addendum).

**`stats_cache` freshness / values** (computed `2026-07-12T07:00:52Z` — today's `0 7 * * *` cron, fresh):
- `total_integrations` **385** · `integrations_added_30d` **296** · `total_products` **124**
- `most_integrated_product` **Procore Project Management** · `most_active_category` **Construction Management**
- `trending_products` populated (top: **ServiceTitan**, 17 views) · `recently_added_products` populated.
  Pipeline healthy end-to-end (cron → `stats_cache` → `/api/stats/home`).

**Trending validation (AECI-280 AC):**
- 7-day per-product distribution: top-5 = **17 / 17 / 17 / 12 / 12** views (clear, well-separated).
- ≥2 views: 115 of 124 products · ≥3: 92 · ≥5: 66 · exactly 1 view: only 9.
- **Window (7d) and top-N (5) are validated — left unchanged.** Added a `TRENDING_MIN_VIEWS = 3`
  honesty floor (the only bot guard, given no CF bot score). **Inert at current traffic** (top-5 clear it
  4–5×); it exists to keep "trending" honest in low-traffic windows / after a page-views regression, where
  trending falls back to recently-added.

**Regressions / tickets filed:** none. Follow-up proposed (not filed): ~30d re-evaluation of window/top-N +
PostHog-join weighting + card-resonance review.

**Threshold tuning:** documented the three trending constants as launch tunables in
`POST_LAUNCH_MONITORING.md` §3 (new "Home stats-card content tunables" table).

**Actions / follow-ups:** set `POSTHOG_KEY_PRODUCTION` (still the blocker for human analytics **and** the
deferred trending PostHog join); re-read this pull at the ~30-day mark.

## 2026-07-11 — pre-launch baseline (week 0)

**Prod SHA / deploy:** `8348297d1b549393bd8f75d85974b2c23ab01003` · `2026-07-05T18:10:27Z` (the apex/www
launch cutover; `/api/version` and `/_version` agree — no stale SSR).

**Analytics injection (§0 gate):** `curl -s https://www.aecintegrations.com/ | grep -oE '__AECI_(POSTHOG|DD)__'`
returned **nothing** — the served HTML injects only `__AECI_ALGOLIA__` + `__AECI_SUPABASE__`. **PostHog and
Datadog RUM are dark in production** (secret *values* unset; AECI-326 wired the CI push but not the values).

**Errors / APM:** no reading captured in this structural entry — server metrics are live but pre-marketing
volume is negligible, so rates are dominated by synthetic/monitoring traffic. Baseline to be read weekly.

**Edge cache hit rate / render latency:** live; not meaningfully sampled yet. Note the home `/` responds
`cache-control: private, no-store`, so cache-hit rate reflects the cacheable route classes
(detail / browse / taxonomy / static), not the home.

**Algolia:** search UI live; `aeci.search.query` RUM emitting on a thin sample. Daily sync + drift crons
healthy by design.

**Scheduled crons:** all 7 defined on staging/demo/prod (`apps/api/wrangler.jsonc`); liveness is now fully
covered after AECI-279 added the WAF-poll no-data monitor. Confirm each heartbeat weekly.

**Request→Linear + moderation:** pipeline live; queue effectively empty pre-launch. `GET /api/admin/summary`
`pending_reviews` and the moderation-queue gauges are the daily read.

**Core Web Vitals (field):** ❌ **Blocked** — no field data (RUM dark). **Not read this pass** (per AECI-279
scope decision). Interim lab reference only: [`PERFORMANCE_AUDIT.md`](./PERFORMANCE_AUDIT.md) (AECI-245) —
lab perf 0.79–0.89, LCP ~3.5–3.9s under throttle, **CLS 0.145–0.326 on detail/browse/taxonomy**, detail JS
~227 KB; its thin field snapshot (p75 LCP 0.25–0.49s, CLS ~0.023, INP 32–40ms) was **not** prod. The
CWV/perf budgets are warn-only in CI and the fixes are owned by **AECI-221**; AECI-279 will validate them
against real field data once RUM is un-darkened.

**Traffic / signups:** pre-launch / pre-marketing. Weekly visitors nil-to-negligible; home `/` is the sole
broadly-shared entry point; authoritative signup count (`mailing_list` D1) ≈ 1 (per `ANALYTICS_BASELINE.md`).

**Regressions / tickets filed:** none.

**Threshold tuning:** none — the split of the data-quality monitor into error (paging) + warn
(non-paging) and the new WAF-poll liveness monitor shipped in AECI-279; all other thresholds remain their
launch placeholders (`POST_LAUNCH_MONITORING.md` §3), to be tuned once real traffic sets a baseline.

**Actions / follow-ups:** **#1 blocker — provision the analytics secrets** (`DD_APPLICATION_ID`,
`DD_CLIENT_TOKEN`, `POSTHOG_KEY` values) so PostHog + RUM start capturing; then re-read this entry ~1 week
later for the first real numbers and the first field CWV read. Apply the three AECI-279 monitor changes
(`POST_LAUNCH_MONITORING.md` §5).
