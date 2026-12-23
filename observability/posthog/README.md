# PostHog observability plane (AECI-647 / PH-6)

Spec: `docs/POSTHOG_MIGRATION_SPEC.md` §AW6 (+ §3.4, §5, §8). This directory is the
committed source of truth for the PostHog dashboards, insights and alerts. It replaced
`observability/datadog/`, which **AECI-651 deleted** — so the disposition table below is
now the only record of the retired monitors' thresholds anywhere in the repo. The disposition table below is mirrored in
`docs/runbooks/alerts.md` (lifted there by AECI-648) — **this file is the origin**, so
change it here first and carry the edit across; keep the table clean and liftable.

| File | What it is |
|---|---|
| `project-config.json` | Topology (both projects, hosts, alert subscribers) + the **liveness registry** the CI sweep reads: all twenty-four crons, plus the GitHub Actions IndexNow runner (`indexnow-send`, `scheduler: github-actions`, AECI-1476). An entry for a cron that has not run in production yet carries an `activeFrom` (see New crons: activeFrom). |
| `insights.json` | 8 dashboards, 65 insights (36 board + 29 alert-source), as data. Names and descriptions are written for a **reader**, not for an archaeologist — see "Naming and descriptions". |
| `alerts.json` | 29 PostHog alerts. Each names its source insight by **stable key** (`insightKey`, never by title) and carries the **retired Datadog query verbatim**. Its `runbook` field is for a reader of this file. `apply.sh` never sends it to PostHog, so a pointer edit needs no apply. Each pointer names a heading as `docs/<file>.md — 'Exact heading'`, and `pnpm lint` fails on one that does not resolve (`scripts/check-alert-runbook-pointers.mjs`, AECI-1940). |
| `apply.sh` | Thin applier over the three JSON files. Dashboards + insights to both projects, alerts to prod only. |
| `../../scripts/ci/posthog-liveness-sweep.sh` | The absence detector. Replaces all eight `notify_no_data` monitors. |
| `../../.github/workflows/posthog-liveness-sweep.yml` | Runs it every 3 hours, outside the Worker, and **fails red**. |

---

## Monitor disposition — all 26 retired Datadog monitors

Every monitor that landed anywhere **other** than a PostHog alert keeps its old Datadog
threshold in this table, so re-promoting one is a config change and not archaeology.
`observability/datadog/` was deleted at AECI-651, so this table is the only place those
thresholds survive. `docs/runbooks/alerts.md` stopped mirroring it on 2026-11-12 and now indexes the
current alerts only.

| # | Datadog monitor | Old threshold | New home | Why |
|---|---|---|---|---|
| 1 | Worker error rate > 1% (5m) | `5xx / total * 100 > 1` over `last_5m` | **PostHog alert** — "Worker error rate > 1% (1 h)" | Fixed by spec §5. Cadence 5 min → hourly is the single biggest degradation in the set. |
| 2 | Algolia sync failed (daily cron) | `sum:aeci.algolia.sync{outcome:failed} > 0` over `last_1d` | **Combined alert** — "Cron job failed (any daily/hourly job)" | AW6 judgement, below. |
| 3 | Home stats compute failed | `sum:aeci.stats.compute.key{outcome:failed} + sum:aeci.stats.compute{outcome:failed,trigger:cron} > 0` over `last_1d` | **Combined alert** | AW6 judgement, below. |
| 4 | Data quality job failed | `sum:aeci.data_quality.job{outcome:failed} > 0` over `last_1d` | **Combined alert** | AW6 judgement, below. |
| 5 | Data quality check — ERROR severity | `max:aeci.data_quality.check{severity:error} by {check} > 0` over `last_1d` | **PostHog alert** — kept separate | AW6 judgement, below. |
| 6 | Retention prune failed | `sum:aeci.retention.prune{outcome:failed} > 0` over `last_1d` | **Combined alert** | AW6 judgement, below. |
| 7 | Linear reconcile: persistent stuck | `sum:aeci.linear.reconcile.persistent_failure > 0` over `last_1h` | **PostHog alert** — kept separate | AW6 judgement, below. |
| 8 | Retention prune runaway | `sum:aeci.retention.rows_deleted by {table} > 5000` over `last_1d` | **PostHog alert** — kept separate, threshold unchanged | AW6 judgement, below. |
| 9 | Algolia orphan sweep capped | `max:aeci.algolia.orphans_skipped_cap by {index} > 0` over `last_1d` | **PostHog alert** — kept separate | AW6 judgement, below. |
| 10 | Detail render slow (p95 > 2.5 s MISS) | Original Datadog line: `p95:aeci.page.render.duration_ms{route_class:detail,cache_status:miss} > 1500` over `last_10m`. Raised to 2500 ms after the 1500-ms bucket became the typical reading — see below. | **PostHog alert** — histogram p95 reconstructed | AW6 judgement, below. **Verified 2026-09-10** — manual step 2. |
| 11 | Auth sign-in error rate | `failed/total * 100 > 30` over `last_15m` | **PostHog alert (hourly)**, threshold 30% unchanged, **≥5-attempt floor added** | AW6 judgement, below. |
| 12 | Toxicity scoring outage | `failed/total * 100 > 50` over `last_15m` | **PostHog alert (hourly)**, threshold 50% unchanged, **≥5-call floor added** | AW6 judgement, below. |
| 13 | page_views write errors | `failed/total * 100 > 10` over `last_10m` | **PostHog alert (hourly)**, threshold 10% unchanged, **≥20-write floor added** | AW6 judgement, below. |
| 14 | Linear pipeline failure | `failed/(non-skipped) * 100 > 50` over `last_1h` | **PostHog alert (hourly)**, window + threshold unchanged, **≥3-attempt floor added** | AW6 judgement, below. |
| 15 | Linear webhook HMAC failures | `sum:aeci.webhooks.linear.hmac_failure > 3` over `last_1h` | **PostHog alert (hourly)**, unchanged | AW6 judgement, below. |
| 16 | WAF rate-limit spike | `sum:aeci.waf.ratelimit.blocked > 500` over `last_15m` | **PostHog alert (hourly)**, **threshold rescaled 500/15m → 2,000/1h** | AW6 judgement, below. |
| 17 | Retention prune skipped (non-paging) | `sum:aeci.retention.prune{outcome:skipped} > 0` over `last_1d` | **Digest** — dashboard "Scheduled jobs and data cleanup" → *Old-data cleanup — what was deleted, and what was not* | Fixed by spec §5. The daily data-quality digest already carries it. |
| 18 | Data quality WARN severity (non-paging) | `max:aeci.data_quality.check{severity:warn} by {check} > 0` over `last_1d` | **Digest** — dashboard "Scheduled jobs and data cleanup" → *Nightly data-quality checks* | Fixed by spec §5. The daily data-quality digest already carries it. |
| 19 | Algolia sync not running *(no-data)* | `sum:aeci.algolia.sync{outcome:ok,trigger:cron} < 1` over `last_2d`; `notify_no_data` @ 2880 min | **Liveness sweep** — `algolia-sync`, window **tightened 48 h → 26 h** | Fixed by spec §5. |
| 20 | Home stats not running *(no-data)* | `sum:aeci.stats.compute{trigger:cron} < 1` over `last_2d`; no-data @ 1560 min | **Liveness sweep** — `home-stats`, 26 h | Fixed by spec §5. |
| 21 | Data quality not running *(no-data)* | `sum:aeci.data_quality.job{trigger:cron} < 1` over `last_2d`; no-data @ 1560 min | **Liveness sweep** — `data-quality`, 26 h | Fixed by spec §5. |
| 22 | Reconcile sweep not running *(no-data)* | `min:aeci.linear.reconcile.stuck < 0` over `last_1h`; no-data @ 60 min | **Liveness sweep** — `request-reconcile`, window **relaxed 60 → 90 min** | Fixed by spec §5. The extra 30 min is margin for the *sweep's* lateness, not the job's. |
| 23 | WAF poll not running *(no-data)* | `sum:aeci.waf.poll{outcome:ok,trigger:cron} < 1` over `last_3h`; no-data @ 180 min | **Liveness sweep** — `waf-poll`, 180 min unchanged | Fixed by spec §5. |
| 24 | Retention prune not running *(no-data)* | `sum:aeci.retention.prune{trigger:cron} < 1` over `last_2d`; no-data @ 1560 min | **Liveness sweep** — `retention-prune`, 26 h | Fixed by spec §5. |
| 25 | Algolia index drift *(dual)* | value: `abs(max:aeci.algolia.index_drift) by {index} > 0` over `last_1d` · liveness: no-data @ 2880 min | **Dashboard (value)** — "Search" → *Is Algolia out of step with our database?* · **Liveness sweep** (`algolia-drift`, 26 h) | Fixed by spec §5. Report-only value half; drift is repaired by the next 08:00 sync or the orphan sweep. |
| 26 | Moderation queue backlog *(dual)* | backlog: `max:aeci.moderation.queue_oldest_age_hours > 48` over `last_1d` · liveness: no-data @ 1560 min | **Dashboard (backlog)** — "Sign-ins, reviews and moderation" → *Moderation queue — how deep, and how long the oldest has waited* · **Liveness sweep** (`moderation-snapshot`, 26 h) | Fixed by spec §5. |

**Totals:** 13 PostHog alerts covering 16 monitors · 8 → liveness sweep · 2 → digest ·
2 dual monitors split across both. 26 accounted for, none dropped.

**A fourteenth alert exists and is not in the table above, deliberately.** AECI-826's
`indexnow-failure-rate` has **no Datadog predecessor** — `aeci.indexnow.submit` shipped in
AECI-236 and was never alerted on by either plane. That gap is why production sat at a
100% HTTP 429 failure rate for at least three days with nothing noticing. The table is a
disposition record for the 26 *retired* monitors; a net-new alert belongs beside it, not
inside it, or the "26 accounted for" arithmetic stops meaning anything.

It is also **checked daily** rather than at the hourly default
(`calculationInterval: "daily"`, since 2026-09-24). Its window is already 24 h, so an
hourly check re-read the same day and emailed on every firing check. A refusal episode
lasts days and loses nothing while it runs, so one email a day is the right volume.
`data-quality-error` (row 5) moved to daily on 2026-10-29 for the same reason. Its source
is the once-a-day 04:00 UTC run, and one finding sent 24 emails. `pageviews-archive-failed`
(AECI-1228) is daily from the start: it reads the once-a-night archive step over 24 h.

**Three more net-new alerts read `aeci.email.send` (AECI-1206).** No plane ever alerted on
email. Like `indexnow-failure-rate` they sit beside the table, not inside it.

| Alert | Source insight | Threshold | Cadence |
|---|---|---|---|
| `email-failure-rate` | `alert-email-failure-rate` | (failed + unknown) / (sent + failed + unknown) > 20% over 24 h, reported only once 2 or more failed or unknown | daily |
| `email-volume-spike` | `alert-email-volume-spike` | sent + failed + unknown > 50 in 24 h | daily |
| `email-suppressed-in-production` | `alert-email-suppressed` | any `outcome:suppressed` in 1 h | hourly |
| `email-bounce-rate` | `alert-email-bounce-rate` | bounced / sent > 5% over 7 days, `outcome:recorded`, reported only once 2 or more bounced | daily |
| `email-complaint-rate` | `alert-email-complaint-rate` | complained / sent > 0.1% over 7 days, `outcome:recorded`, reported only once 1 or more complained | daily |

The two delivery alerts (AECI-1222) read `aeci.email.delivery`, not `aeci.email.send`. Their thresholds are initial, set before any delivery data existed. Re-tune them from the first 14 days of production data.

Basis: production 354071, 30 days to 2026-10-01, read-only. 6 sends, 0 failed, daily p50 0,
p95 2, max 2, hourly max 1. The two operator digests were untagged until AECI-1199, and
their own metrics show about one send each a day, so an expected day after this epic is 2
to 4. The failure floor is on failures, not attempts, because an attempts floor that means
anything would never be met at this volume. `skipped` and `duplicate` count toward none of
the three. The board tile `email-sends-by-template` sits on "Scheduled jobs and data
cleanup", because most mail after this epic is cron-sent and that board already carries
the IndexNow delivery tile.

---

## The "AW6 judges" rows — decisions and reasoning

Spec §5 left rows 2–16 to this workstream. Here is what was decided and why.

### One combined alert for the daily-cron failures (rows 2, 3, 4, 6)

> **Superseded by AECI-1587.** A failed job now emails the operator from the Worker, with the
> reason. The alert below is narrowed to a backstop: `AECi — Cron failure email not sent, or post-write sync failed`.
> `docs/OBSERVABILITY.md` §Alerts has the rule. This section records why the combined alert existed.

Four separate Datadog monitors — Algolia sync failed, home stats compute failed, data
quality job failed, retention prune failed — become **one** alert,
`AECi — Cron job failed (any daily/hourly job)`.

Combining is normally a loss: you learn *something* broke but not *what*. Here it is not,
because PostHog's `HogQLAlertConfig` has a `label_column`, and the query returns the
failing metric names in it. The breach email says *which* jobs failed. So the combined
alert carries strictly the same information as four separate ones, in one notification,
with one place to tune.

Two deliberate widenings ride along:

1. **Nine more crons gain failure coverage.** Datadog watched four; the alert watches thirteen
   metrics (metrics-snapshot, asn-registry, analytics-digest, attestation-notify,
   entitlement-expiry, indexnow-drain, claim-stale-check, waf-poll and the per-key half of
   home-stats were previously unwatched — several shipped after the Datadog monitors were
   written, and `indexnow-drain` and `claim-stale-check` did not exist until AECI-826 and
   AECI-862). AECI-1205 added `protest-reply-reminder` and AECI-1210 added
   `vendor-snapshot`, AECI-1236 added `gsc-inspect`, AECI-1368 added `claim-owner-fallback`,
   and AECI-1435 added `request-confirmation-expiry`, so the query now sums eighteen metrics. AECI-1345 adds `traffic-classify`, making nineteen. AECI-1503 adds `stripe-reconcile`, making twenty. AECI-1305 adds `vendor-claim-nudge`, making twenty-one. AECI-1618 adds `brand-asset-removal`, making twenty-two. AECI-1636 adds `acceptance-evidence-removal`, making twenty-three. AECI-1621 adds `plan-snapshot`, making twenty-four. AECI-1680 adds `acceptance-chain`, making twenty-five. AECI-1638 adds `legal-retention-prune`, making twenty-six. AECI-820 adds `search-ingest`, making twenty-seven. AECI-1870 adds `legal-first-effective-notice`, making twenty-eight. AECI-936 adds `search-console-pages`, making twenty-nine. AECI-937 adds `search-console-urls`, making thirty.
   A routine Google quota stop on `gsc-inspect` (a 429, or a 403 with a quota reason) is
   `outcome:quota`, not `failed`. A refused key or a broken chain pages. So does a quota stop with
   no page answered for, or two runs in a row (AECI-937). Their liveness rows are in the
   sweep with an `activeFrom` grace (see "New crons: activeFrom" below).
   Three of the thirty-five cron jobs are absent from that query on purpose:
   `moderation-snapshot`, `algolia-drift` and `request-reconcile` heartbeat on a GAUGE with no
   `outcome` tag, so there is nothing to sum. A fourth, `sitemap-rebuild` (AECI-1505), is absent
   because it has not been added: its `aeci.sitemap.rebuild.run` carries `outcome:failed`, but no
   alert sums it, so a failed rebuild shows on `/admin/system` and the liveness sweep only catches
   a silent one. `indexnow-drain` was missing until AECI-864 —
   AECI-826 wired its liveness heartbeat but not its failure half. Only its local faults
   match: a batch IndexNow rejects was `outcome:refused`, not `failed`, because a throttled
   tick is routine and this alert pages above zero. Refusals belong to
   `indexnow-failure-rate`. Since AECI-1476 the cron sends nothing (a GitHub Actions runner
   does), so it never reports `refused` at all; `failed` still means an unparseable
   `PUBLIC_SITE_URL`. Its `outcome:skipped` (no `INDEXNOW_KEY` / `PUBLIC_SITE_URL`) is
   the correct pre-launch and local posture and does not match either, so those runs stay
   quiet. The runner's heartbeat, `aeci.indexnow.batch`, carries no `failed` outcome and is
   not in this query: a red runner shows in the Actions run and, if it stops calling, in the
   liveness sweep.
   `traffic-classify` (AECI-1345) is in it: `aeci.traffic_classify.run` carries
   `outcome:ok|failed`, so a failed run pages here and an absent one trips the sweep.
2. **The `trigger:cron` predicate is dropped.** `aeci.algolia.sync` and
   `aeci.stats.compute` also fire on `trigger:promote`, and a promote-path failure is a
   real failure. Datadog's Algolia monitor was already trigger-agnostic; its stats monitor
   was not, and that asymmetry was a gap rather than a decision.

Breakdown when it fires: dashboard "Scheduled jobs and data cleanup" →
*Scheduled jobs that failed, last 7 days*.

### Five monitors stay separate, on merit

| Monitor | Why not folded in |
|---|---|
| Data quality ERROR-severity (5) | The job **succeeded**; the DATA is wrong. Different runbook (triage the finding, not restart the job). Also improved: the query uses `max(abs(value))`, so a check that **threw** (sentinel `-1`) now fires. Datadog's `max(...) > 0` could not see a thrown check — a real hole, closed here. |
| Retention prune runaway (8) | A **successful** run with the wrong effect. Its runbook is "find out what was deleted before it ages out", which shares nothing with "the job failed". Threshold unchanged at 5,000 rows/table/day. |
| Linear reconcile persistent stuck (7) | The sweep is healthy; a **user-visible vendor request** is stuck. Hourly, not daily. The operator action is to open that request. |
| Algolia orphan sweep capped (9) | Also a success-with-a-caveat — the healer refused a large purge. Folding a caveat into "job failed" would make that alert's meaning mushy, which is the failure mode that gets alerts ignored. |
| Linear webhook HMAC failures (15) | Security signal, not a job signal. Unchanged in every respect except evaluation cadence. |

### Detail render p95 (row 10) — ported as a real alert, with a caveat

Spec §5 left this as "alert or dashboard — AW6 judges vs Metrics-alpha insight support".
It is an **alert**, because the arithmetic turned out to be expressible.

PostHog stores our distributions as OTLP explicit-bucket histograms and exposes
`histogram_bounds` / `histogram_counts` as HogQL arrays. `sumForEach()` sums the count
arrays element-wise across data points, `arrayCumSum` + `indexOf` finds the bucket the
95th observation falls in, and the alert evaluates that bucket's **upper bound**. That is
a conservative over-estimate by at most one bucket width — the right direction for an
alert — and it never needs the Metrics-alpha insight builder.

Two guards that are not optional:

- `arrayPushBack(bounds, 999999.0)` gives the `+Inf` overflow bucket an edge.
  `histogram_counts` has `bounds.length + 1` entries; without the sentinel, a p95 above
  10 s indexes past the end of `bounds`, ClickHouse returns the `0` default, and **the
  worst case would silently fail to fire**.
- A 40-observation floor (AECI-1137, raised from 20 on 2026-09-28). Under WC-8 a cache
  HIT skips the Worker entirely, so this series is MISS-only and can be very sparse; a p95
  built from three samples is noise. At 20, the 95th percentile was the 19th observation,
  so two slow renders could set the bucket. At 40 it is the 38th. Below 40 the query reads 0.

**Verified against live production data on 2026-09-10** (manual step 2, below). Three
things the live data settled, which the pre-verification text got wrong or left open:

- **The arithmetic is right.** A by-hand cumulative sum over the raw `histogram_counts`
  for every hour of 2026-09-09 lands in the same bucket the query reports.
- **PostHog's absolute upper bound is strict.** The query reports a bucket *edge*, so a
  reading of exactly `2500` means the 95th observation fell in the 1500–2500 bucket, and
  that does **not** fire. A firing therefore means the true p95 is above 2,500 ms, which
  is a stricter line than Datadog's 1,500 ms carried.
- **The line was 1500 until it was raised to 2500.** At 1500, the alert sat on its line.
  Production ran uncached when this was first measured, every detail render was a MISS, and
  the 95th observation landed in the 1000–1500 bucket about a third of all hours —
  which reads `1500` and does not fire. In the 7 days after the cache flip, the reading
  crossed `1500` in 35 of 168 hours. The 1500 bucket became the typical reading, so the
  alert only moved when a slow hour pushed it to the next band (2500). Raising the line to
  `2500` fires on true latency above 2.5 s, not on the normal bucket. The remaining latency
  in that range is the cold isolate, tracked as **AECI-1575**.

For everyday reading, prefer the Traffic board tile *Page speed spread — how many were
fast, how many were slow*: it is a straight read of the bucket counts with no
reconstruction at all, so it cannot be wrong.

### Ratio alerts (rows 11–14) — hourly, with denominator floors

All four keep their Datadog thresholds exactly. Two things change:

- **Cadence and window move to 1 hour.** Hourly is the PostHog floor (spec D3;
  `every_15_minutes` needs the Boost add-on). Row 14 already used a 1 h window, so only
  its evaluation cadence moved.
- **A minimum-denominator floor is added** to each (5 / 5 / 20 / 3). This is new and
  deliberate: at AECi's current volume, one failed sign-in out of two is 50% and would
  have paged. Datadog's shorter windows had the same exposure and simply got lucky. The
  floor is implemented as `if(total >= N, ratio, 0.0)`, so a quiet hour reads 0.

### WAF spike (row 16) — the one threshold that had to move

Datadog fired on **>500 blocked events in 15 minutes**. The equivalent hourly rate is
`500 x 4 = 2,000`, and that is the new threshold.

The underlying data did not change and neither did the sensitivity: the source is an
**hourly** cron (`WAF_CRON = 0 * * * *`) that reads the *previous clock hour* from
Cloudflare's GraphQL Analytics API in one shot. A 15-minute Datadog window over an
hourly-emitted series was always coarser than it looked — it just saw the whole hour's
count land inside one 15-minute bucket.

---

## Naming and descriptions

The boards were ported straight out of Datadog, and the port carried its own paperwork
onto the screen: every tile was called `AECi — <board> — <metric phrasing>` and described
itself as *"Datadog parity: 'Top routes by request count (SSR route_class)'"*. That is a
migration record, and it reads like one. Someone opening a board at 2 a.m. wants to know
what the number means, not which Datadog widget it descends from.

So `insights.json` now carries **four** text fields, two of which reach PostHog:

| Field | Pushed? | Written for |
|---|---|---|
| `key` | as a **tag** (`aeci-key:<key>`) | The applier. The stable identity — see below. Never change one. |
| `name` | yes | The reader. Plain English, no issue ids, no spec refs, no metric names. Short enough to survive a dashboard tile. |
| `description` | yes | The reader. One to three sentences: what the tile shows, plus any caveat that changes how you read the number. **Hard cap 400 characters** — PostHog rejects a longer one with a `400 max_length` and the whole PATCH (name included) is lost. `apply.sh` refuses to start if any is over. |
| `notes` | **no** | The engineer editing the query. Datadog lineage, accepted narrowings, why a query is shaped the way it is. This is the old `description` text, kept verbatim — nothing was lost in the rewrite, it moved. |
| `previousNames` | **no** (but read by `apply.sh`) | The applier's fallback, for objects that pre-date the key tag. |

Three rules hold the line:

1. **A caveat that changes the reading stays in `description`; provenance goes to `notes`.**
   "This counts only pages the server actually rendered, so it is not a visitor count"
   changes what the number means and belongs on screen. "Ported from
   `dashboard.json` widget 3" does not.
2. **Thresholds stay, in words.** An alert's threshold *is* its meaning, so
   `description` says "more than one request in a hundred" rather than dropping it or
   writing `> 1%`. Issue numbers and metric names are what got removed, not the substance.
3. **`key` is the identity, and it is permanent.** PostHog exposes no external id field,
   so the original applier matched on the exact `name` — which meant a rename did not
   rename anything, it forked the object and left the original on the board with no error.
   Names are written for a reader and *will* be rewritten, so they cannot be the identity.
   Each dashboard and insight now carries a `key`, pushed as the tag `aeci-key:<key>`, and
   `apply.sh` resolves in this order:

   1. the `aeci-key:<key>` tag — authoritative, survives any rename
   2. the current `name` — for a live object that pre-dates the tag
   3. `previousNames`, in order — same, for one already renamed upstream

   Steps 2 and 3 stop mattering once a project has been applied, but they must stay: they
   are what a fresh project, or a project applied before the tag existed, falls back to.
   That fallback is not hypothetical — production carried
   `…Cron job failed (any of the twelve…)` against this file's `…thirteen…`, so a
   name-only lookup would have duplicated that insight. It is in `previousNames` for
   exactly that reason. **`previousNames` is append-only** and `key` never changes;
   changing a key orphans the live object as surely as renaming used to.

Alerts point at their source insight by `insightKey`, never by name, for the same reason.

**Alerts are found by their insight (AECI-1456).** PostHog alerts have no tags, so an
alert cannot carry `aeci-key:`. Its identity is the committed `key`, carried by the
insight it reads. `apply.sh` resolves the `insightKey` by tag, then matches in this order:

1. the live alert on that insight
2. the live alert named as committed, only when no live alert reads that insight
3. `previousNames` in `alerts.json`, in order, same condition

So **one alert per insight** is the rule. Preflight stops with exit 2, dry-run included,
on a duplicate `key`, a duplicate `insightKey`, or an `insightKey` missing from
`insights.json`. A rename now updates the live alert in place. Apply and `--verify` report
three cases as failures and never delete anything:

- **DUPLICATE.** A second live alert reads the same insight. The one named as committed
  is kept, else the oldest. Delete the other by hand.
- **ORPHAN.** A live alert named `AECi —` matches no entry. Delete it by hand, or add it.
  A leftover copy under an entry's old name is an orphan too. The one exception is an
  alert named for an entry whose insight did not resolve, which that entry already reports.
- **MISLINKED.** An alert was found by name but reads another insight. Point it at the
  committed insight in the UI, or delete it and re-run.

A dry-run makes no API calls, so it cannot report these.

The applier reconciles **name, description and tags as well as the query**. It used to
compare only `.query.source.query`, which meant an edited description printed `skip` and
changed nothing live — the exact silent divergence the drift check exists to prevent, in
the fields an operator actually reads.

It also reconciles **`filters`** (AECI-858), the optional `query.source.filters` object.
Only the four `events` tiles carry it: the two `search_performed` tiles
(`search-browser-latency`, `search-browser-error-rate`) and the two
`autocomplete_searched` tiles (`autocomplete-browser-latency`,
`autocomplete-browser-error-rate`, AECI-717), with `filterTestAccounts: true` and a `dateRange` matching the
query's own `WHERE` window. That is what applies the project's "Filter out internal and
test users" setting to a SQL insight, and it works only when the query also contains
`{filters}`. Three guards keep it from failing silently:

- **Preflight.** An insight that has one half without the other (flag without
  placeholder, or placeholder without flag) stops the run with exit 2, dry-run included.
- **`--verify`.** A committed `filterTestAccounts: true` that is off on the live insight
  gets its own `DRIFT: filterTestAccounts is OFF` line, ahead of any other drift reason.
- **Apply.** The whole `filters` object is compared, so a UI edit to it is overwritten.

The 44 `posthog.metrics` insights carry no `filters` and are sent without one. Server
metrics have no person, so the filter would mean nothing there.

---

## Native insights (`queryNode`, AECI-1054)

Every board insight but two is a HogQL tile: `query` is a string, and `apply.sh` wraps it
in `DataVisualizationNode` + `HogQLQuery`. The two on `AECi — Activation` are native
instead. `queryNode` holds a full `InsightVizNode` (a `FunnelsQuery` and a `TrendsQuery`),
and the applier pushes it as committed. A funnel belongs in the typed funnel, not in SQL
(`docs/ANALYTICS.md` §6).

The rules, all enforced before any API call, so `--dry-run` fails too:

1. **Exactly one of `query` or `queryNode`.**
2. **`queryNode.kind` is `InsightVizNode`.**
3. **`queryNode.source.filterTestAccounts` is `true`.** A native insight here reads
   person-linked events, so the internal-user filter is never optional. The HogQL
   `filters` field means nothing beside a `queryNode` and is refused.
4. **No alert reads a native insight.** The alert loop and alert configs assume HogQL
   columns.

**Drift is checked on committed leaves, not on the whole object.** PostHog fills its own
defaults into a stored query (`version`, `explicitDate`, `showLegend` and others). So a
whole-object compare would report drift on every run. Instead, every scalar the committed
node sets must hold the same value live, and every committed array must have the same
length live. That is why the nodes commit `properties: []` and `exclusions: []`: a filter
or exclusion added in the UI changes the length and reads as drift. `--verify` names the
`filterTestAccounts` flag first when it is the field that changed.

`apps/api/src/lib/posthog-alerts-config.spec.ts` repeats rules 1 to 4 in the unit lane.

## Migration hazards — read before editing a query

Three things differ from Datadog in ways that fail **silently** (a query returns 0 rows
and looks exactly like a healthy system).

1. **Datadog lowercased tag values on ingest. PostHog does not.**
   `cache_status` is emitted as the literal `MISS` (`apps/web/src/server-runtime.ts:989`).
   A predicate copied from a Datadog query as `cache_status:miss` matches nothing.
   Every query here wraps such comparisons in `lower()`. `status_class` is already
   lowercase in source (`${Math.floor(status / 100)}xx`) but is wrapped too, because the
   cost is nil and the failure is invisible.

2. **There is no `env:` filter, on purpose.** Datadog scoped every query with
   `env:production`; here the **project is the tier boundary** (spec D4/§3.6). Adding
   `resource_attributes.env = 'production'` would be belt-and-braces with a real downside:
   if the transport ever tags `env` differently, every alert reads 0 forever and nothing
   fails. If a tier is ever mis-routed again (as demo was, pre-AECI-640), fix the routing,
   not the queries.

3. **There is no `aggregation_temporality` filter, on purpose.** Our counters and
   histograms are DELTA by construction (spec §2 pins `aggregationTemporality: 1`) and
   gauges carry none at all (§8.1). `sum(value)` is correct without the predicate, and a
   predicate whose literal casing is wrong would silently zero every counter alert. Add
   it only if a cumulative source is ever introduced.

Two more, less dangerous but easy to trip over:

4. **HogQL table namespacing is asymmetric.** `logs` is at the ROOT; metrics and spans
   need the prefix (`posthog.metrics`, `posthog.trace_spans`). A bare `FROM metrics`
   errors with "Unknown table".

5. **Value semantics vary per metric.** Most counters submit `1`, but
   `aeci.algolia.sync.records`, `aeci.waf.ratelimit.blocked`,
   `aeci.linear.reconcile.attempt` and `aeci.linear.reconcile.persistent_failure` submit
   the **row/event count** as the value. They are summed, not counted.
   `docs/OBSERVABILITY.md` flags each one.

6. **PostHog changed the `posthog.metrics` table shape under us (AECI-1115).** The
   per-point labels moved to `posthog.metric_series`, keyed by `series_fingerprint`.
   The `attributes` column is gone from `posthog.metrics`, so `m.attributes.outcome`
   fails with `Field not found: attributes`. This one failed loudly, not silently: 12 of
   the 14 production alerts showed `Errored`. The last alert email before the break was
   2026-09-11, so it may date from then. We do not know the exact date. Every committed
   query now joins a collapsed copy of the series table and reads labels as a map:

   ```sql
   FROM posthog.metrics AS m
   LEFT JOIN (
       SELECT series_fingerprint, any(attributes) AS labels
       FROM posthog.metric_series
       WHERE metric_name = 'aeci.auth.signin'
       GROUP BY series_fingerprint
   ) AS s ON m.series_fingerprint = s.series_fingerprint
   ...
     AND s.labels['outcome'] = 'failed'
   ```

   The `GROUP BY` matters. The series table held 3,809 rows for 2,753 fingerprints on
   2026-09-24, and a raw join would count those points twice. Each fingerprint carries
   exactly one label set, so `any(attributes)` is exact. The `metric_name` filter inside
   the subquery repeats the outer one to keep the join small. Do not trust the new
   `has_labels` column on `posthog.metrics`. It read false for `aeci.algolia.sync` points
   whose series carry `outcome`, `trigger` and `entity`. `apply.sh` refuses to start if a
   query still reads `m.attributes.<key>`.

---

## What is verified and what is not

Verified live against project **354071** (production, read-only) and **525793**
(non-production) on 2026-08-24:

- ✅ All 43 HogQL queries compile and execute. Each was run individually.
- ✅ All 13 alert-source queries return **exactly one row** on an empty table
  (`0` / `''`), which is the shape that makes a threshold alert safe.
- ✅ The `dashboard-create` → `insight-create` (DataVisualizationNode + HogQLQuery) →
  `alert-create` (HogQLAlertConfig, `evaluation: last_row`, `label_column`,
  `calculation_interval: hourly`) chain works end to end. Probed and then deleted.
- ✅ A saved insight computes when read back (not just as an ad-hoc query).
- ✅ 7 dashboards + 43 insights created live in **525793**.
- ✅ `apply.sh --dry-run` runs end to end (14 dashboards, 86 insights, 13 alerts planned),
  `bash -n` and `shellcheck` clean, no bash-4-only constructs.
- ✅ The liveness sweep's failure path is **drilled** — see below.

**Not verified at the time of writing (AECI-647), when `posthog.metrics` was empty on
both projects.** Production has carried live metrics since the 2026-09-07 promote, so
items settled since then are marked ✅ with their date:

- ❌ Every query returns zero rows *as of AECI-647*. Correct *shape* was proven; correct
  *numbers* were not. Only the histogram p95 below has been re-checked against live data;
  the other 42 queries have not.
- ✅ The histogram p95 reconstruction — verified 2026-09-10 against live production buckets (manual step 2).
- ❌ `search_performed` in production currently carries only
  `query` / `results_count` / `filters_applied`. The §3.9 properties
  (`status`, `duration_ms`, `results_bucket`) are on the `searchPerformed()` signature in
  source but not yet in the production taxonomy — PostHog's taxonomy warning on those
  columns is the expected pre-AW2 state, not a bug in the query.
- ✅ The AECI-782 / AECI-826 rename is applied to production (354071). `apply.sh` ran there on
  2026-10-22 (AECI-1439).

---

## New crons: activeFrom

The sweep reads the production project. A cron that has never run in production has no
heartbeat there, so its row would report `MISSING` from merge until the first production run.
That is a false alarm, not a dead cron.

**The rule (AECI-1221).** Ship a new cron's `liveness.crons` entry in the same PR as the cron,
and give it an `activeFrom`:

- Format: a UTC instant, `YYYY-MM-DDTHH:MM:SSZ`. That is the only form jq `fromdateiso8601`
  parses. `apps/api/src/lib/cron-schedules.spec.ts` checks it, and the sweep exits 2
  ("unchecked") on a value it cannot parse.
- Value: the planned production promote, plus one cron interval, plus a few hours of margin.
  A new trigger can miss its first tick while it propagates, so allow for that too.
- Before `activeFrom`, a missing heartbeat prints `PENDING` with a `::notice` and does not fail
  the sweep. A heartbeat that exists is judged `ok` or `STALE` as usual.
- After `activeFrom`, the entry is ordinary. If the promote slipped and the cron still has no
  heartbeat, the sweep fails `MISSING`. Either promote, or move the date and say why in the
  commit.
- Once the first production heartbeat is in, delete `activeFrom` from the entry.
- **The grace also hides a first run that fails.** It cannot tell "not promoted yet" from
  "promoted and broken". So the date must follow the promote that ships the code **and** every
  secret the job needs. A placeholder date is a guess, so check it against the real promote on
  the day that promote runs. AECI-1568 is the example: `indexnow-send` 401ed on every run from
  2026-10-28 to 2026-11-02 because its secret never reached the Worker. Its placeholder
  `activeFrom` of 2026-11-03 covered all six red days, and the sweep printed `PENDING`.

`cron-schedules.spec.ts` fails if a cron in `CRON_JOBS` has no entry. There is no side list:
the old `liveness.pendingFirstHeartbeat` list is gone.

These entries carry an `activeFrom` today: `gsc-inspect` (AECI-1236), set to
`2026-10-12T18:00:00Z`. Delete it once `aeci.gsc_inspect.run` appears in production.
`claim-owner-fallback` (AECI-1368) carries `2026-11-01T15:00:00Z`, a placeholder past the
expected production promote of epic AECI-1333. Move it to the real promote plus a day, and
delete it once `aeci.claim.owner_fallback.job` appears in production.
`traffic-classify` (AECI-1345) carries `2026-11-01T01:00:00Z`, also a placeholder past the expected
production promote. Move it to the real promote plus a day, and delete it once
`aeci.traffic_classify.run` appears in production.
`brand-asset-removal` (AECI-1618) carries `2026-11-20T17:00:00Z`, a placeholder past the expected
production promote. Move it to the real promote plus a day, and delete it once
`aeci.brand_assets.removal.run` appears in production.
`acceptance-evidence-removal` (AECI-1636) carries `2026-11-24T18:00:00Z`, a placeholder past the
expected production promote. Move it to the real promote plus a day, and delete it once
`aeci.agreement.evidence_removal.run` appears in production.
`legal-retention-prune` (AECI-1638) carries `2026-11-25T04:00:00Z`, a placeholder past the
expected production promote. Move it to the real promote plus a day, and delete it once
`aeci.legal_retention.prune` appears in production.
`legal-first-effective-notice` (AECI-1870) carries `2026-12-03T13:00:00Z`, a placeholder past the
expected production promote. Move it to the real promote plus a day, and delete it once
`aeci.legal_first_effective.run` appears in production.
`search-console-pages` (AECI-936) carries `2026-12-28T00:00:00Z`, a placeholder past the expected
production promote of the `batch/insights-operator-first` branch. Move it to the first Sunday run
after the real promote plus a day, and delete it once `aeci.search_console_pages.run` appears in
production.
`search-console-urls` (AECI-937) carries `2027-01-04T00:00:00Z`, a placeholder past the expected
production promote of the `batch/insights-feed` branch. Move it to the first Sunday run after the
real promote plus a day, and delete it once `aeci.search_console_urls.run` appears in production.
`stripe-reconcile` (AECI-1503) carries `2026-11-15T02:00:00Z`, a placeholder past the expected
production promote of epic AECI-1339. Move it to the real promote plus a day, and delete it once
`aeci.stripe.reconcile.run` appears in production.
`sitemap-rebuild` (AECI-1505) carries `2026-11-05T00:00:00Z`. Delete it once
`aeci.sitemap.rebuild.run` appears in production.
`vendor-claim-nudge` (AECI-1305) carries `2026-11-10T16:00:00Z`. Delete it once
`aeci.vendor_claim_nudge.job` appears in production.

Removed entries, each once its heartbeat had appeared in production:

| Cron | Heartbeat | First seen in production | Removed by |
|---|---|---|---|
| `protest-reply-reminder` (AECI-1205) | `aeci.contest.protest_reminder.job` | 2026-10-04, 12:00 UTC run | AECI-1232, 2026-10-05 |
| `vendor-snapshot` (AECI-1210) | `aeci.vendor_snapshot.run` | 2026-10-05, 00:30 UTC run | AECI-1232, 2026-10-05 |
| `request-confirmation-expiry` (AECI-1435) | `aeci.request_confirmation.expiry.job` | 2026-10-21, 14:30 UTC run | AECI-1439, 2026-10-22 |
| `indexnow-send` (AECI-1476, a GitHub Actions workflow) | `aeci.indexnow.batch` | 2026-11-02, 05:16 UTC hand dispatch | AECI-1568, 2026-11-06 |

## Scoping a heartbeat to one trigger

An entry may carry an optional `trigger`, for example `"trigger": "cron"`. The sweep then counts
only that metric's points whose series has that `trigger` label. Use it when the same heartbeat
also fires on operator runs, so a manual run cannot hide a missed scheduled one. The sweep joins
`posthog.metric_series` for those entries only, the same join the cron-failure insight uses. An
entry without `trigger` counts every point, as before.

One entry carries it today: `traffic-classify` (AECI-1444), because its backfill emits
`aeci.traffic_classify.run{trigger:manual}`. `cron-schedules.spec.ts` checks the value is a bare
word, and `scripts/posthog-liveness-sweep.test.mjs` checks the query it builds.

## The liveness sweep drill

`docs/POSTHOG_MIGRATION_SPEC.md` §6 item 8 requires proving the failure path fires. A real
cron cannot be killed to order, so the drill runs the sweep's real code — real `curl`,
real `jq`, real staleness comparison, real exit codes and GitHub annotations — against a
local stub that speaks the verbatim PostHog query-API envelope
(`{"results": [[metric, last_seen, age_minutes], ...], "columns": [...]}`).

Run on 2026-08-24 via `PH_APP_HOST=http://127.0.0.1:<port>`:

| Scenario | Stub behaviour | Result |
|---|---|---|
| `all-fresh` | all thirteen heartbeats, age 12 min | table of 13 `ok` rows, `all 13 cron heartbeats fresh`, **exit 0** |
| `one-dead` | `aeci.algolia.sync` **absent from the result set** | that row prints `MISSING`, `::error title=Cron heartbeat MISSING: algolia-sync::No 'aeci.algolia.sync' data point in the last 360 h…`, **exit 1** |
| `one-stale` | `aeci.waf.poll` present, age 400 min (max 180) | that row prints `STALE`, `::error title=Cron heartbeat STALE: waf-poll::'aeci.waf.poll' last reported 400 minutes ago; the '0 * * * *' schedule allows 180.`, **exit 1** |
| `http-500` | PostHog returns 500 | `Cron liveness is UNCHECKED for this run — treat it as unknown, not as healthy`, **exit 2** |
| no key | `POSTHOG_CLI_API_KEY` unset | `Cron liveness is UNCHECKED until then — this is not a pass`, **exit 2** |

The `activeFrom` grace (AECI-1221) is drilled on every CI run, not once.
`scripts/posthog-liveness-sweep.test.mjs` runs the real script against the same kind of stub,
under root `pnpm test:scripts`:

| Case | Result |
|---|---|
| heartbeat missing, `activeFrom` in the future | row prints `PENDING`, `::notice`, **exit 0** |
| heartbeat missing, `activeFrom` passed | `MISSING`, **exit 1** |
| heartbeat stale, `activeFrom` in the future | `STALE`, **exit 1**. The grace covers only a missing heartbeat |
| `activeFrom` not `YYYY-MM-DDTHH:MM:SSZ` | `UNCHECKED`, **exit 2** |

The stub also echoed back what the script sent, confirming
`POST /api/projects/354071/query/`, `Authorization: Bearer phx_…`, and the thirteen-metric
SQL. That same SQL, verbatim, was separately executed against the **live production**
project and returned the expected empty result set.

Exit 1 and exit 2 are deliberately distinct: **"the sweep could not run" is not "the crons
are fine".** Both are red; the annotations say which.

---

## Numbered manual steps

Nothing below is missing silently — each is a TODO with its recreate recipe.

1. **Dashboard tile layout.** `apply.sh` does not manage tile positions. Insights land on
   their board in creation order; drag them where you want them. Layout carries no
   contract and pinning it in JSON would make every cosmetic tweak a repo change.

2. **Spot-check the histogram p95. DONE 2026-09-10.** The Datadog comparison this step
   was written for never happened (AECI-651 deleted that plane first), so it was checked
   the other way: against the raw bucket counts on production. Method, repeatable at any
   time — run the alert query's `agg` CTE grouped by `toStartOfHour(m.timestamp)` over
   24 h, cumulative-sum each hour's `counts` by hand, and confirm the bucket holding the
   first value `>= 0.95 * n` is the one the insight reports. Every hour of 2026-09-09
   matched; `histogram_bounds` was uniform (`uniq() = 1`) across all points. See
   "Detail render p95 (row 10)" above for what the live numbers showed.

3. **Run `apply.sh` against production.** Requires the `phx_` key (operator checklist
   below). `./observability/posthog/apply.sh --dry-run` first, then without the flag, then
   paste the dashboard URLs into `docs/OBSERVABILITY.md` (spec §7). Both projects were
   applied in 2026-08 and the applier is idempotent, so this run **renames and
   re-describes in place** rather than creating anything.

4. **Consider log alerts if hourly proves too slow.** PostHog's *other* alert type
   (`POST /api/projects/:id/logs/alerts/`) supports **5/10/15/30/60-minute** windows —
   tighter than the hourly insight-alert floor, and without the Boost add-on. Not used
   here because our failure signals are metrics, and the equivalent log lines are not
   emitted on every path. If the Worker error-rate alert's 5 min → 1 h regression bites,
   this is the upgrade path. Max 20 log alerts per project.
   Shape: `{"name", "filters": {"severityLevels": ["error"], "serviceNames": ["aeci-api"]},
   "threshold_count", "window_minutes", "cooldown_minutes"}`.

5. **Alert email goes to PostHog organization members only.** `project-config.json` →
   `alertSubscribers` names each recipient. An entry with `posthogUserId` is used as-is.
   An entry with only `email` is resolved to a user id at run time, over
   `GET /api/organizations/@current/members/`, which needs the `organization_member:read`
   scope. An email with no matching member fails the alerts step loudly, because an alert
   with no subscribers emails nobody. A shared mailbox such as `support@` would need its
   own PostHog seat, which is a paid team plan, so the recipient stays
   `chrisw@thewbsproject.com` (declined 2026-09-25). Existing alerts have their
   name, subscribers, cadence, on/off state, condition, threshold and query config
   PATCHed. `--verify` reports any of them that differs from `alerts.json` as DRIFT
   (AECI-1667). The threshold configuration is compared exactly, with unset (null) keys
   ignored, so a bound added in the UI counts as drift. The condition and query config are
   compared on the committed keys only, so defaults PostHog adds do not count.

6. **Non-email alert delivery is not wired.** `subscribed_users` (email) is the only
   channel `apply.sh` configures. Slack/Discord/webhook delivery is a separate
   `cdp-functions` object. Deliberately skipped: AECi has no Slack (AGENTS.md), and email
   to the operator is the established channel. If that changes: look up the channel with
   `integrations-channels-retrieve`, then create a cdp-function filtered on the alert id.

7. **Consider `aeci.ssr.render` for the error-rate numerator.** The alert keeps Datadog's
   source (`aeci.page.render.duration_ms`), which is only emitted on the cacheable-render
   branch. `aeci.ssr.render` is a counter emitted on **every** branch the SSR Worker runs
   and would give strictly better coverage. Not changed here because a port should not
   quietly change what a number means; revisit once the dual-run confirms parity.

8. **Land the rename on both projects.** Every dashboard and insight was renamed and
   re-described in this file; 525793 and 354071 both still carry the old text.
   `./observability/posthog/apply.sh` renames all 50 objects **in place** — same ids, same
   tiles, same layout, same alert attachments — and stamps each with its `aeci-key:` tag,
   after which identity no longer depends on the title at all.

   Drilled against a stub seeded with **production's real state** (old names, no key tags,
   including the drifted `…any of the twelve…`): 7 + 43 in-place PATCHes, **zero**
   object-creating POSTs, the drifted insight matched by name and renamed rather than
   duplicated, and a second run reporting 50 clean `skip` lines. Run `--verify` first if
   you want the list as a drift report before anything is written.

---

## Operator checklist (User Input required)

None of these block the code. Each gates a capability. Rows marked ✅ are done; the rest
are outstanding (originally verified 2026-08-24, re-checked 2026-09-04; spec §8.7).

- [x] **Personal `phx_` API key → `POSTHOG_CLI_API_KEY`.** ✅ Created 2026-08-26 and set as
  a GitHub repo secret 2026-09-04, so the liveness sweep, deploy annotations and source-map
  upload are live. Also needed in the operator keychain for `apply.sh` (as
  `POSTHOG_PERSONAL_API_KEY` or `POSTHOG_CLI_API_KEY` — it cannot read the GitHub secret).
  **One key needs the union of scopes** (spec §7 + §8.3):
  insight write · dashboard write · alert write · project read · **query read** ·
  error tracking write · organization read.
  Create at <https://us.posthog.com/settings/user-api-keys>.
  *If it is ever rotated away, the liveness sweep exits 2 on every run — "unchecked", not a pass.*

- [ ] **Repo variables `POSTHOG_PROJECT_ID_PROD=354071` / `POSTHOG_PROJECT_ID_NONPROD=525793`.**
  Not set (confirmed via `gh variable list`). The workflows fall back to the literals, so
  this is a repoint convenience rather than a blocker.

- [x] **Error tracking (exception autocapture) enabled on both projects.** ✅ Enabled on
  both, 2026-08-26. It is a product toggle, not an API object — the personal-API-key scope set does
  not include `product_enablement:write`, so this is dashboard-only:
  <https://us.posthog.com/project/354071/settings/error-tracking> and the same for 525793.
  Was: disabled on both — with the toggle off, browser and Worker exception capture had
  nowhere to land.

- [x] **Internal-user exclusion configured on 354071.** Done. Project settings →
  Product analytics → "Filter out internal and test users" holds the rule person property
  `is_internal` is not set (AECI-858). The web app sets `is_internal` on admin-role sign-in
  (AECI-1053), so no email is added. Anonymous browsing before sign-in is not excluded.

- [x] **Run `apply.sh` against production.** ✅ Done 2026-08-26 — dashboards
  `2033129`–`2033136`, insights `11342302`–`11342372`, verified live 2026-09-04. This row
  and `docs/OBSERVABILITY.md` both claimed for over a week that it was still outstanding.

- [ ] **Re-run `apply.sh` against BOTH projects** to land the renamed, re-described
  dashboards and insights and stamp the `aeci-key:` tags (manual step 8). Renames happen
  in place — no duplicates, no lost tiles. Until it runs, both projects show the old
  Datadog-derived titles and the tables above describe the committed names, not the live
  ones.

- [x] **Bring `AECi — Activation` (prod `2025826`) under `insights.json`.** Done by
  AECI-1054: the board and its two insights are adopted by name, tagged, and filter
  internal users. See "Native insights".

- [ ] **Delete the `POSTHOG_KEY_STAGING` / `POSTHOG_KEY_PRODUCTION` GitHub secrets.**
  Now unused (spec §8.7).

- [ ] **At AECI-651 only:** delete the 26 live Datadog monitors and 5 dashboards in the
  Datadog UI. `apply.sh` cannot and must not touch Datadog.

---

## Live objects — BOTH projects are applied

Non-production 525793 was created 2026-08-24; **production 354071 was applied 2026-08-26**
and carries the same 7 dashboards (ids `2033129`–`2033136`) and 43 insights (ids
`11342302`–`11342372`), verified 2026-09-04.

> **Applied 2026-11-10 (AECI-1054):** `apply.sh` ran against both projects, then `--verify`
> was clean on both: all 8 dashboards, 61 insights and 25 alerts match this file. So every
> "committed and not applied" note below is now applied. Production adopted board `2025826`
> and insights `11280900` / `11280901` in place, and they now filter internal users. The
> AECI-717 autocomplete tiles are `13892525` / `13892527` on production and `13892357` /
> `13892362` on non-production.
>
> **Update 2026-11-02 (AECI-1581):** production now carries a `TURNSTILE_SITE_KEY`, so the silence
> described in the 2026-10-28 note below no longer holds there. `pageviews-turnstile-unknown` can fire
> on production once it is applied. It is still committed and not applied. A visitor in an excluded
> region emits only `verdict:absent`, which the ratio excludes.
>
> **Update 2026-11-10 (AECI-1054):** the committed set is now 8 dashboards, 61 insights and 25
> alerts. The new board `AECi — Activation` carries the two native insights `activation-funnel`
> and `contribution-over-time` (see "Native insights"). Production adopted the hand-made board
> `2025826` and insights `11280900` / `11280901` by name.
>
> **Update 2026-11-10 (AECI-717):** the committed set was then 59 insights and 25 alerts. The two
> new board insights `autocomplete-browser-latency` and `autocomplete-browser-error-rate` read
> `autocomplete_searched` and are committed and NOT applied. No alert reads them.
>
> **Update 2026-11-03:** the committed set was then 57 insights and 25 alerts. The new
> `api-requests-stalled` alert and its source insight `alert-api-requests-stalled` are committed and
> not applied. It has no Datadog predecessor. It fires on 5 or more `aeci.api.request.slow` in 1 h.
> The threshold is initial, set from Workers Logs: 0 to 8 API requests a day ran over 10 s, and the
> 2026-11-03 stall had five. Apply it only after the metric ships.
>
> **Update 2026-10-29 (AECI-1228):** the committed set was then 56 insights and 24 alerts. The new
> `pageviews-archive-failed` alert and its source insight `alert-pageviews-archive-failed` are
> committed and not applied. It has no Datadog predecessor. It watches `aeci.pageviews.archive` and
> fires on any `failed` or `archive_unbound` in 24 h. It is checked daily, because the archive runs
> once a night inside the 03:00 retention job.
>
> **Update 2026-10-28 (AECI-1457):** the committed set is now 55 insights and 23 alerts. The new
> `pageviews-turnstile-unknown` alert and its source insight `alert-pageviews-turnstile-unknown`
> are committed and not applied. It has no Datadog predecessor. It watches `aeci.pageviews.turnstile`
> and fires when `unknown` is over 20% of verdicts in an hour, with a floor of 20 verdicts. A
> tier with no `TURNSTILE_SITE_KEY` (production until AECI-1458) emits only `verdict:absent`, which
> the ratio excludes, so the alert is silent there.
>
> **Update 2026-10-26 (AECI-1456):** alerts are no longer matched by name. `apply.sh` finds each
> alert by the insight it reads, so a rename updates the live alert in place. A second alert on one
> insight, or a live `AECi —` alert that matches no entry, is reported and never deleted. See rule 3
> in "Naming and descriptions". Not yet run against production.
>
> **Update 2026-10-23 (AECI-531):** the committed set is now 54 insights and 22 alerts. The new
> `erasure-auth-delete-orphaned` alert and its source insight `alert-erasure-auth-delete-orphaned`
> watch `aeci.account.erasure.auth_delete` and reach PostHog on the next `apply.sh` run. Production
> carries 21 until then.
>
> **Update 2026-10-22 (AECI-1439):** `apply.sh` ran against production. All 21 committed alerts
> are live and none is `Errored`. The three cron insights carry the AECI-1435 metric. An orphan
> alert, "AECi — Search-engine pings refused (> 90% in 24 h)", was deleted by hand the same day. It
> was the pre-AECI-1136 name of `indexnow-failure-rate`. Alerts were then matched by name, so that
> rename had created a second alert. The older notes below are history.
>
> **Update 2026-10-16 (AECI-1384):** the committed set is now 53 insights and 21 alerts. The new
> `pageviews-raw-unsent` alert and its source insight `alert-pageviews-raw-unsent` are committed and not applied.
> It has no Datadog predecessor and watches `aeci.pageviews.raw` for any `failed` or `skipped` in an hour.
>
> **Update 2026-10-02 (AECI-1222):** the committed set was then 52 insights and 20 alerts. The two
> new ones, `email-bounce-rate` and `email-complaint-rate`, are committed and not applied.
>
> **Update 2026-10-01 (AECI-1206):** the committed set was then 50 insights and 18 alerts.
> The email board tile, three email alert sources and three email alerts reach PostHog on
> the next `apply.sh` run.
>
> **Update 2026-09-24 (AECI-1099):** the committed set is now 46 insights and 15 alerts.
> Production carries 14 alerts, checked read-only that day, so the paragraph below is
> out of date on the alert count. The new `profile-ensure-failed` alert and its source
> insight reach PostHog on the next `apply.sh` run. 12 of the 14 live alerts are
> `Errored`, because `posthog.metrics` lost its `attributes` column (AECI-1115).
> AECI-1115 rewrote the 36 affected queries to join `posthog.metric_series` ("Migration
> hazards" item 6). The live alerts stay `Errored` until `apply.sh` runs on production.
>
> **The committed set is now 45 insights and 14 alerts; live is still 43 and 13
> (AECI-826, 2026-09-09).** The two new insights (`indexnow-submissions`,
> `alert-indexnow-failure-rate`) and the `indexnow-failure-rate` alert reach PostHog only
> when `apply.sh` is re-run — the applier is not wired into CI, by design. **The alert is
> the one that matters**: until it is applied, the IndexNow channel has no alarm, which is
> the exact condition AECI-826 was filed over. Numbers and id ranges below describe LIVE
> state and are deliberately left at their measured values rather than edited to match the
> file; re-run `apply.sh` and update them together. Earlier revisions of this file and of
`docs/OBSERVABILITY.md` said production was still empty pending "manual step 3"; that was
stale, and it mattered — it is the difference between a first apply and a rename of live
objects.

Production also carries **`AECi — Activation`** (id `2025826`, created by hand on
2026-08-24 for AECI-649). AECI-1054 brought it under `insights.json` as `key: activation`,
so the applier now owns it like every other board. Its two insights, `11280900` (the
funnel) and `11280901` (contribution), were adopted in place by name.

> **The names below are the committed ones, not yet the live ones.** Every dashboard and
> insight was renamed in this file (see "Naming and descriptions"); both projects still
> carry the old names until someone re-runs `apply.sh`, which renames all 50 objects in
> place — manual step 8. Ids do not change, so these URLs stay correct.

| Dashboard | non-prod id (525793) | URL |
|---|---|---|
| AECi — Traffic, speed and errors | 2025785 | <https://us.posthog.com/project/525793/dashboard/2025785> |
| AECi — Search | 2025786 | <https://us.posthog.com/project/525793/dashboard/2025786> |
| AECi — Home page numbers and page-view logging | 2025787 | <https://us.posthog.com/project/525793/dashboard/2025787> |
| AECi — Sign-ins, reviews and moderation | 2025788 | <https://us.posthog.com/project/525793/dashboard/2025788> |
| AECi — Vendor requests and their Linear issues | 2025789 | <https://us.posthog.com/project/525793/dashboard/2025789> |
| AECi — Scheduled jobs and data cleanup | 2025790 | <https://us.posthog.com/project/525793/dashboard/2025790> |
| AECi — What the alerts are watching | 2025791 | <https://us.posthog.com/project/525793/dashboard/2025791> |
| AECi — Activation | 2328412 | <https://us.posthog.com/project/525793/dashboard/2328412> |

Production's Activation board is `2025826`: <https://us.posthog.com/project/354071/dashboard/2025826>.
Its insights are `11280900` (funnel) and `11280901` (contribution). On non-production they are
`13891508` and `13891509`.

43 insights, ids `11280545`–`11280671`. No alerts exist in 525793 by design.

## Preflight: required vs optional scopes

`preflight()` probes six endpoints and classifies each as **required** or
**optional**. Only required misses block a project.

| Probe | Class | Why |
|---|---|---|
| project read | required | every lookup needs it |
| dashboard read+write | required | this applier creates dashboards |
| insight read+write | required | this applier creates insights |
| alert read+write | optional | alerts are prod-only; a miss surfaces as a per-object failure in the summary rather than skipping the whole project |
| annotation write | **optional** | **nothing here writes annotations.** Deploy markers do, from `scripts/ci/posthog-deploy-marker.sh`, using the same key. Probed so a missing scope is reported once, here, instead of being found later by CI |
| log-alert read+write | **optional** | the §5 tighter-cadence re-home path, deliberately unused (recipe 4) |

The first version collected every miss into one list and failed on any of them,
which made the classification decorative and skipped **both** projects over two
scopes the applier never calls. If you add a probe, set its class deliberately.
