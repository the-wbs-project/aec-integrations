# 0031 — Google re-crawl is a human-drained ranked worklist, not an automated push

**Status:** Accepted (amended 2026-10-02 — the vendor arm is plan-gated; amended 2026-10-05 — Done records whether indexing was requested; see the Amendments)
**Date:** 2026-09-14
**Issue:** AECI-943 (epic), AECI-945, AECI-946
**Supersedes:** nothing. Sits beside ADR 0025, which answers a different question about a different engine.

## Context

Bing and Yandex are fed automatically. A write appends the public URLs it affected to
`indexnow_queue`, and a cron submits the buffer in one request (ADR 0025; every 20 minutes when
this record was written, daily at 00:05 UTC since AECI-1136). That channel
is a solved problem in shape, whatever its current health.

**Google has no equivalent and cannot be given one.** Its Indexing API is documented for
`JobPosting` and `BroadcastEvent` only. AECI-263 shipped a ping against it anyway, and every
submission we made was discarded on arrival; AECI-747 deleted the transport once Google's own
documentation confirmed why. Nothing replaced it, because nothing can.

What survived was a manual step: the operator opens Search Console, runs **URL Inspection →
Request Indexing** on the pages a promote just changed, and repeats until Google stops
accepting requests. AECI-799 recorded that this step existed, having found that nothing in
`docs/` said so. It described the step as "undelegated, unmonitored and invisible".

Three facts make the manual step harder than it sounds.

1. **The quota is real, per-property, daily, and unpublished.** A light week uses a handful of
   requests. A heavy curation session hits the cap outright. Google changes the number without
   notice, so there is nothing to plan against.
2. **The operator worked from memory.** Which URLs a promote touched is derivable from the
   promote response and was derived nowhere. A session interrupted halfway left no record of
   where it stopped.
3. **Vendors are about to write.** Stage 2 shipped the vendor portal **dark** — merged and
   live, with no seats granted — so today every public-page change still comes from a promote.
   That ends at the first seat grant, which is Stage 2.1's exit condition. A seated vendor can
   change a product page that no promote will touch again for weeks, so the set of pages
   needing attention stops being "what I just promoted". Building the worklist before the
   grant rather than after is the cheap order: the alternative is discovering the gap with
   real vendors already editing.

So the question this record answers is not *how do we push to Google*. It is: **given that a
person is the only transport, what should the machine do?**

## Decision

**Queue the work, rank it, and let a person drain it. Build no automation for the last step
and no cron for the queue.**

### 1. A second table, not a column on `indexnow_queue`

`gsc_recrawl_queue` (`DATABASE_SCHEMA.md` §9.8, migration `0036_youthful_vengeance.sql`) is a
sibling table, and two structural facts forced that rather than a `status` column.

**That drain deletes by cursor.** `deleteSubmittedThrough` removes rows with
`where id <= :maxId`, one bound parameter, chosen because D1 caps a query at 100 of them.
Retaining rows for a second, slower consumer breaks the cursor, or forces the drain to learn a
status column it has no reason to know about.

**The two consumers want opposite things.** IndexNow is free, batched and unranked, so it takes
everything indiscriminately. Request Indexing is quota-capped, so this list has to be
*ordered*, and a row may sit on it for weeks. Those are different lifecycles, and one row
cannot carry both.

> **Note 2026-09-28 (AECI-1136).** Two things above have moved, and the decision stands. The
> IndexNow drain no longer deletes by an `id <= :maxId` cursor: it reads in tier order and
> deletes by exact id list. And IndexNow is no longer unranked: `indexnow_queue` gained a
> `priority` column that borrows this record's tier map (`GSC_RECRAWL_PRIORITY`, through
> `indexNowEntriesByTier`), so its daily send goes tier 1 first. The tables stay separate
> because the second reason still holds: one queue is drained by a cron and emptied daily, the
> other by a person and may hold a row for weeks. Only the map and its pure helpers are shared.

### 2. The list is RANKED, never filtered

`apps/api/src/lib/gsc-recrawl-priority.ts` maps every `reason` to a tier from 1 to 4. The
ranking is a diagonal over two axes: page type (product, vendor, pair) and change class (new
page, material edit, minor edit).

| Tier | What it is | `reason` |
|---|---|---|
| 1 | A new product page | `product.created` |
| 2 | A new vendor page, or a material change to a product page | `vendor.created`, `product.updated` |
| 3 | A new pair page, a newly published trade page, or a material change to a vendor page | `pair.created`, `trade.published`, `vendor.updated` |
| 4 | A change to an existing pair page, or any minor edit | `pair.updated`, `product.minor`, `vendor.minor` |

**Nothing is dropped, and this is the load-bearing half of the decision.** Living inside a cap
has two shapes: discard the low-value work, or rank it. A filter is **silently lossy**. The
operator never sees what a rule decided to discard, so a rule that turns out to be wrong is
undetectable, and the only evidence would be a page that quietly never got indexed. Ranking
keeps everything, spends the quota top-down, and leaves tier 4 unreached on a busy week. The
failure mode becomes "I did not get to it", which is on the screen, rather than "it never
existed".

**It is a map rather than a formula.** `pageTypeRank + changeClassRank` reproduces the table
exactly and was rejected. `trade.published` is already outside both axes, since a trade page is
neither product nor vendor nor pair, so the formula would have to be rewritten rather than
edited the first time a reason needed to sit somewhere it does not put it. A re-tune is
expected, and a map is what a re-tune touches. The map is exhaustive over the reason union at
the type level, so a new reason cannot ship untiered.

### 3. Nothing ages a row out

`indexnow_queue` drops rows past `INDEXNOW_QUEUE_MAX_AGE_DAYS` (7, and 9 since AECI-2437), because a missed ping is
recoverable: the sitemap covers the URL within days and dropping it decided nothing.

**Here an aged-out row is work silently discarded that nobody ever saw.** There is no staleness
sweep, there must not be one, and unbounded growth is the cheaper failure. The table's own
bound is the `url` unique index, which collapses a page edited fifty times into one row. The
only other disposal path in the module is `deleteGscRecrawlForeignHosts`, which drops rows whose
host no longer matches `PUBLIC_SITE_URL` after an environment re-point, because those URLs name a
property the operator cannot paste them into. It is a statement builder with no caller as
shipped, and it is not a sweep: it fires on a re-point, never on age.

### 4. Conflict raises priority and preserves `queued_at`

`on conflict (url) do update` taking `min(existing, incoming)`, because 1 is the most important
tier. A page that had a logo swap (tier 4) and is then renamed (tier 2) must **rise** to 2.
Under `do nothing` it would keep the logo swap's tier and stay buried at the bottom of a list
the operator never reaches, which is indistinguishable from never having queued it.

`queued_at` is deliberately absent from the update set. Ordering inside a tier is oldest-first,
so refreshing the timestamp would let a page someone keeps editing starve an older one forever.

### 5. Done deletes, and it audits per row

`DELETE /api/admin/reindex/:id` removes the row. A `requested_at` column would mean an
empty-looking screen could still hold rows, so the nav badge would have to distinguish
"pending" from "pending and not yet dismissed", and the operator would have to trust that
distinction at a glance. Deleting makes an empty list mean exactly one thing. Nothing is lost,
because a later edit to the same page inserts a fresh row.

The delete emits one `audit_log` row in the same `db.batch`, `action='reindex.cleared'`,
attributed to the admin rather than to `'system'`. **§26.1's scheduled-deletion exception does
not reach it.** That exception allows a cron one summary row per run. This is an operator
action with an actor, a request and a single subject, so the ordinary per-write invariant
applies unchanged. The discriminator is *scheduled*, not *queue*.

### 6. The Google list is not the IndexNow list

The Google deriver emits **entity detail pages only**. `affectedUrlsForPromote` also emits
`/products`, `/categories`, `/trades` and `/` on a term creation; this one emits none of them.

A hub page is the part of the site Google already re-crawls on its own. It is linked from every
page, it changes constantly, and it carries no content beyond its tiles. A Request Indexing slot
spent on `/products` is a slot not spent on a page Google has never seen. IndexNow can afford to
be indiscriminate. This cannot.

> **Note 2026-10-16 (AECI-1130).** "IndexNow can afford to be indiscriminate" stopped being true.
> Bing refused every daily request from 2026-10-13 with a 429, its "potential spam" code, and
> showed 5.1K URLs submitted against 84 crawled. IndexNow now sends a hub or facet page only
> when its list of entries changes, and defers a URL it had accepted in the last 7 days (ADR 0025,
> fifth amendment). The two lists are still different sets, and this list is unchanged. IndexNow
> still takes hubs when they gain or lose an entry. This list never takes them.

## Alternatives considered

**A drain cron that submits to the Indexing API.** Declined because the API does not accept our
content types. This is not a cost or complexity judgement. There is no endpoint to call.
**Re-open trigger:** Google documents `SoftwareApplication`, `Organization` or general web-page
URLs as accepted `urlNotifications:publish` types. If that ever happens, §2's ranked worklist
survives unchanged and becomes the thing that drives the drain, so this decision does not have
to be unwound first.

**Browser automation against Search Console.** Declined. It would be an unsupported,
unauthenticated-by-design scrape of another company's console, against an explicit quota,
using the operator's own credentials. The blast radius of getting it wrong is the property, not
the job.

**A staleness sweep, for symmetry with `indexnow_queue`.** Declined, and §3 is the reason. The
symmetry is superficial: the two tables differ in whether a dropped row is recoverable, and
that difference is the whole design.

**An alert on queue depth.** Declined, and recorded in `docs/runbooks/alerts.md` rather than left
unmentioned. A healthy queue is a non-empty queue, because every write appends and tier 4 may
never be reached. Depth cannot separate a busy catalogue from a neglected queue, so an alert on
it fires on ordinary days. **Re-open trigger:** the nav badge proves ignorable. The signal to
build then is the age of the oldest tier-1 or tier-2 row, not depth.

**Filtering low-value events out instead of ranking them.** Declined, and it is the alternative
this record most wants to argue against. It is cheaper, it produces a shorter list, and it is
wrong for one reason: the operator cannot audit a decision they never saw. §2 has the argument.

**Keeping the IndexNow table and adding a `priority` column.** Declined for the two structural
reasons in §1, not for tidiness. *(AECI-1136 later added a `priority` column to `indexnow_queue`
for its own daily ordering. That is not this alternative: the Google worklist is still its own
table. See the note under §1.)*

## Consequences

- **The last step is still manual and still undelegated.** Nothing in this record changes that,
  and nothing can while the API refuses our content types. What changed is that the step now
  runs off a list instead of out of memory, and that the omission is visible as a badge.
- **A new admin screen and a new badged queue.** `/admin/reindex` (`ADMIN_PANEL_SPEC.md`
  §5.11) is the fourth Operations queue. It is the first one that counts a table other than
  `reviews` or `vendor_requests`, which makes §5.0c's disjointness argument trivial for it.
- **Tier 4 may never be reached, permanently.** That is the accepted cost of ranking over
  filtering. A minor edit to an existing pair page can sit in the queue indefinitely, and the
  sitemap's `<lastmod>` remains its discovery path, which is what it would have been under a
  filter too.
- **Two queues now share one gate.** Both appenders check `INDEXNOW_KEY` **and**
  `PUBLIC_SITE_URL`, which looks wrong for a table with nothing to do with IndexNow. The API
  Worker has no `ALLOW_INDEXING` var, and `INDEXNOW_KEY` is provisioned only where
  `ALLOW_INDEXING="true"`, so it is the only available "this environment is public and
  indexable" signal inside this Worker. A second var expressing the same fact would mean five
  more wrangler blocks to keep in step and a new way for them to drift.
- **One new metric and no new alert.** `aeci.gsc_recrawl.queued{source:promote}`. Absence is
  ambiguous by construction, so the depth on `GET /api/admin/summary` is the reading that
  matters. `docs/OBSERVABILITY.md` has both.
- **ADR 0025 is untouched in substance.** Its buffer, its cron, its retry gate and its alert
  are unchanged. *(Until AECI-1136, which made its cron daily and borrowed this record's tier
  map. See ADR 0025's 2026-09-28 amendment.)* The one thing this work did to it is give `indexnow_queue` a second appender
  (AECI-944), which the `url` unique index already deduped across.

## Amendment — 2026-10-02 (AECI-1186): the vendor arm is plan-gated

Decision 4 of epic AECI-1182, ruled by Chris on 2026-10-02: the Google worklist is a
Managed-only benefit, like IndexNow. A vendor write whose session has no active entitlement
queues nothing into `gsc_recrawl_queue`. The ruling for IndexNow named only that engine. Chris
chose to gate both legs so a Free vendor gets no search-engine submission of either kind.

The promote arm and the admin retire stay ungated. The ranking, the screen and the
no-staleness rule above are unchanged. `STAGE_2_PAID_TIERS_SPEC.md` §13.1a records the ruling.

Since 2026-10-14 (AECI-1355) the gate is per product. A vendor write that names a product queues
only when that product holds a live subscription on the writing vendor's own billing account. The
company profile edit names no product and keeps the vendor-level check.
`STAGE_2_PAID_TIERS_SPEC.md` §3.3(d) has the mechanism.

## Amendment — 2026-10-05 (AECI-1185): Done records whether indexing was requested

Done now asks the operator what they did. The dialog offers "Requested indexing in Search
Console" and "Cleared without a request", and `DELETE /api/admin/reindex/:id` requires
`?outcome=requested|not_requested`. Both answers delete the row, so the worklist shape, the
badge and the "Done deletes" decision above are unchanged.

A `requested` clear writes one `recrawl_submissions` row (channel `gsc_manual`, outcome
`requested`, no HTTP status) and copies the URL's causes onto it, in the same `db.batch` as the
delete and the `reindex.cleared` audit row. That gives vendors and the admin a record of which
edits reached Google's manual lane (epic AECI-1182). A `not_requested` clear writes no log row.

The record is the operator's word. Nothing tells us whether Google accepted the request, and
Google does not publish one. So the row says "requested", never "indexed", and no surface may
read it as proof of indexing. The old "cannot show what has been requested" bullet in
`ADMIN_PANEL_SPEC.md` §5.11 is superseded: the history exists, and since AECI-1188 a read-only
"Submission history" section on `/admin/reindex` shows it (`GET /api/admin/reindex/submissions`).

## 2026-10-05 amendment (AECI-1236): inspection is automated, the request is not

**The decision stands for the request.** No Google API accepts our content types (AECI-747), so a
person still opens Search Console and clicks Request Indexing. What changed is the step before it.
The operator was working a list that held rows Google had already indexed, and had no way to tell
them from rows that still needed a request.

A daily cron now asks Google's URL Inspection API about each queued URL and closes the rows Google
has already caught up on. The API is read-only and has its own quota, so it is not the Indexing
API this record declined. The cron is the eighteenth, `gsc-inspect` at `0 13 * * *`, after Google's
Pacific-midnight quota reset. (`0 12 * * *` belongs to the protest reply reminder.) It reads the key from `GSC_SA_KEY_JSON` and does nothing without it.
`apps/api/src/lib/gsc-inspection.ts` and `gsc-inspect-job.ts` hold it.

**§2 still holds: the list is ranked, never filtered.** A close is not a filter. A filter is a rule
that decides in advance what the operator never sees. A close is evidence about one page. The row
leaves only when Google reports verdict `PASS` and a `lastCrawlTime` strictly after the row's
`last_changed_at`. Any other answer keeps the row. A page Google could not fetch is tagged
`page_fetch_failed` and never closed, because absence of a good answer is not a ruling (ADR 0030).

**§3 still holds: nothing ages a row out.** A close is not an age-out. Time never removes a row.
Google's own report that it has recrawled the page after the last change does.

**The operator can still audit what left.** Each batch writes one summary `audit_log` row,
`action='reindex.auto_cleared'`. Its `metadata.rows` lists every cleared row with its id, url,
priority, reason, `queued_at`, `last_changed_at` and Google's last crawl time. A batch that closes
nothing writes no row. Chris ruled on 2026-10-05 for one summary row per batch over one row per
cleared row.

**§4 gains a second timestamp.** On conflict the insert now also refreshes `last_changed_at` and
clears `inspected_at` and `inspect_reason`. It keeps `last_crawl_at` and `coverage_state`, which are still what Google last said. `queued_at` is still preserved, for the starvation
reason in §4. The close compares Google's crawl time against the latest change, not the first
queue time. A page edited after Google last crawled it must not close on an old crawl.
A re-edit also clears the old inspection, so the next run looks again.

**§5 is unchanged for the button and new for the cron.** Done still audits per row, attributed to
the admin. The scheduled close is the scheduled-deletion case from §26.1, so it writes a summary
row with `actor_type='system'`. The discriminator is still *scheduled*, not *queue*. The tag
`UPDATE`s that record `inspected_at`, `last_crawl_at`, `coverage_state` and `inspect_reason` are
derived, log-class writes under ADR 0022 and write no audit row.

**Consequences.**

- The consequence "the last step is still manual and still undelegated" stands for the request only.
- A run takes about an hour. It inspects up to 1,500 rows in chunks of 100, about 25 a minute.
  Rows inspected in the last three days are skipped. A Google `429` halts the run, and the next
  day continues. (Since AECI-937, 2026-12-23: so does a `403` with a quota reason. The 1,500 counts
  requests, not rows. A quota halt fails the run and emails when no page was answered for, or when two
  runs in a row end so, because Google words a blocked project the same way.) A row whose inspection failed is left untouched and skipped by the rest of that
  run, so a set of failing URLs cannot fill every chunk. The next day's run tries it again.
- The run is chained through a Queue, `aeci-gsc-inspect-{env}`, because one consumer invocation is
  capped at 15 minutes. Without the binding (local, preview) it loops inline.
- The key is recommended, not required. Without it the screen works as before, with no
  "Google says" column filled in.

## Amendment — 2026-11-04: the depth left the closed badges

Chris's request. The queue keeps its badge on its own nav entry, inside the Operations panel. It
no longer adds to the closed Operations trigger or the header account menu badge
(`ADMIN_PANEL_SPEC.md` §5.0c). A neglected queue is now less visible than this record assumed:
the operator has to open the panel to see the number. The alert decision and its re-open trigger
above are unchanged.

## References

- `docs/STAGE_1_SPEC.md` §20.2 (the contract), §20.5 (the write-event pipeline), §26.1 (why the
  DELETE audits per row)
- `docs/DATABASE_SCHEMA.md` §9.8 (the table), §9.6 (the sibling)
- `docs/ADMIN_PANEL_SPEC.md` §5.11 (the screen), §5.0c (the fourth badge)
- `docs/API_CONTRACTS.md` §6.10 (the two endpoints)
- `docs/DATABASE_SCHEMA.md` §9.6a, §9.6b (the submission log the `requested` clear writes)
- `docs/environments.md` → "Request indexing by hand (Google)" (the operator procedure)
- `docs/runbooks/alerts.md` → "There is no runbook for an unworked Google queue" (the declined alert); "gsc-inspect halted on quota or failed" (AECI-1236)
- ADR 0025 (the IndexNow buffer), ADR 0022 (why the INSERTs are audit-exempt)
