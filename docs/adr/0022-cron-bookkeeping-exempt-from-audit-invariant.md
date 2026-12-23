# ADR 0022: The §26.1 audit invariant scopes to domain state; derived and log-class writes are exempt, scheduled deletes are not

**Status:** Accepted
**Date:** 2026-08-12
**Context owner:** chrisw@thewbsproject.com
**Relates to:** AECI-573 (this change, §13 D11 of `ADMIN_PANEL_SPEC.md`), AECI-572 (the epic whose `metrics_daily` / `job_runs` / retention crons forced the question), AECI-581 / AECI-583 / AECI-584 (the three sub-issues that depend on the answer); ADR 0016 (D1 has no interactive transactions, so `db.batch` is the atomic unit)

---

## Context

`STAGE_1_SPEC.md` §26.1 stated the audit invariant without qualification:

> **Coverage:** every write path in the API Worker calls `appendAuditLog(...)` as part of its transaction … This guarantees no state change happens without a corresponding audit entry.

`DATABASE_SCHEMA.md` §18 and `CLAUDE.md` restate it the same way ("every state-changing write"). The admin-panel epic proposes two cron-written bookkeeping tables — `metrics_daily` (a daily metric snapshot) and `job_runs` (cron liveness plus persisted data-quality results) — plus a retention cron that deletes from `page_views`. Read literally, §26.1 requires an `audit_log` row for every one of those inserts, forever, for records no person initiated.

**The invariant was already false when this question was asked.** `API_CONTRACTS.md` §6.9 documents `page_views` as exempt, with a qualifier that appears nowhere in §26.1 itself:

> **No audit log.** §26.1 scopes `appendAuditLog()` to *state-changing* **domain** writes; `page_views` is a read-analytics log, so no audit row is written.

§6.13 extends the same exemption to `mailing_list` and `feedback`, explicitly including the unsubscribe **soft-delete** — a user-initiated, destructive-ish write exempted on grounds of *entity class*, not actor. So the spec-of-record and the contract doc had already diverged, and the reconciling word — "domain" — lived only in the contract doc.

Three further facts constrained the answer:

1. **No cron in this codebase has ever audited.** Three of the eight write to D1: the 07:00 home-stats job and the Algolia sync watermark both upsert `stats_cache`, and the `*/15` reconciliation sweep updates `vendor_requests` and `workflow_instances`. None emits an audit row. `recomputeProductCounts` likewise mutates `products` itself — a first-class domain entity — without one, because the user-initiated write that triggered it already carried the audit row.
2. **Answering "yes" would break a specified property.** `stats_cache` is written per key, deliberately outside any batch, because `lib/home-stats.ts` requires that "partial failure of one key must not abort the others." `metrics_daily` mirrors that key convention by design. Forcing an audit row into the write means forcing it into a batch, which destroys that isolation.
3. **Nothing schema-side blocked "yes."** `actor_type` is CHECK-constrained to include `'system'`, `actor_id` is nullable by design ("null for system/anonymous"), and `POST /api/promote` uses `actorType: 'system'` throughout. The mechanical cost of auditing a cron write is one line — which is exactly why the rule needed writing down rather than leaving to reviewer taste. A cheap-to-satisfy rule that nobody satisfies is worse than an explicit exemption.

## Decision

**§26.1 scopes to *domain state*. Derived and log-class writes are exempt. Scheduled deletion is not.**

- **Domain state** is the catalog, users and profiles, reviews and moderation, claims and attestations, requests and workflows — anything a person changed, or that changes what a visitor sees. These continue to emit an `audit_log` row via `auditInsert()` in the **same** `db.batch([...])` as the mutation; failure to log still rolls the batch back.
- **The exemption test is three-part and conjunctive.** A write is exempt when it is *all three* of: (a) computed entirely from data already in the database, **or** an append-only event / lead-capture log; (b) invisible on every public surface; and (c) reproducible by re-running the job that wrote it. Exempt today: `page_views`, `mailing_list`, `feedback`, `stats_cache` (home-stats + Algolia watermark), the denormalized product counters, and — once they ship — `metrics_daily` and `job_runs`.
- **The test is entity class, not actor class.** A system or cron actor writing *domain* state still audits. `actorType: 'system'` exists for precisely that case and is already in production use.
- **Exception: any scheduled `DELETE` emits exactly one summary `audit_log` row per run**, in the same batch as the delete — `actor_type='system'`, `action='retention.pruned'`, `metadata={table, cutoff, rowsDeleted}`. One row per run, not per row deleted. *(Since AECI-1638, 2026-11-17, the legal retention prune deletes from `audit_log` itself. It follows this rule: one `retention.pruned` row per run, in its batch, never deleted itself. See the amendment of that date below.)*
- **Observability for exempt writes is `job_runs` plus the emitted metrics**, not the audit log. *(Vendor note, ADR 0024: those metrics forward to **Datadog** today and are migrating to **PostHog**, dual-run, Datadog deleted at AECI-651. The exemption itself is vendor-independent — this bullet's decision does not change with the transport.)* That is not a downgrade: `job_runs` (`ADMIN_PANEL_SPEC.md` §7.2) is a richer record for this class of write than an `audit_log` row would be, because it carries duration, outcome, and a per-job payload.

The carve-out is written into `STAGE_1_SPEC.md` §26.1 itself. A carve-out documented only in a downstream spec is a contradiction waiting to be found in review — which is exactly how the `page_views` exemption ended up stranded in `API_CONTRACTS.md`.

## Consequences

**Gained**

- The invariant becomes true again. Before this ADR, §26.1 as written was contradicted by `page_views`, `mailing_list`, `feedback`, `stats_cache`, the Algolia watermark, and `recompute-counts` — six live exemptions, one of them documented, five of them not.
- `audit_log` keeps its signal-to-noise. A daily snapshot writing ~20 metric rows plus 8 job rows would add ~10k audit rows a year describing nothing anyone did.
- `metrics_daily` can keep `stats_cache`'s per-key partial-failure isolation instead of being forced into a batch to carry an audit row.
- Reviewers get a decidable test. "Is this domain state?" is answerable at review time; "is this a state-changing write?" was answerable only as "yes, always," which is why the rule was being silently ignored.
- The one genuinely irreversible operation — scheduled deletion — gains an audit obligation it did not previously have, at bounded cost (one row per run).

**Accepted costs**

- **A three-part test is more judgment than a blanket rule.** Mitigated by naming the exempt tables explicitly in §26.1 rather than leaving the test to be applied from scratch each time; a new exemption is a spec edit, not a reviewer's call.
- **"Invisible on every public surface" can drift.** If a table currently exempt later feeds a public number, the exemption must be revisited. `stats_cache` is the live example — it is exempt but *does* back public home-page stats, and it qualifies only because it is fully recomputable from domain data that is itself audited. That is a fine distinction and the most likely place this ADR is misapplied.
- **The audit log stops being a complete changelog of the database.** It never was one, but the old wording implied it. Anyone reconstructing history from `audit_log` must now consult `job_runs` and the forwarded logs/metrics as well (PostHog since AECI-651 — ADR 0024) — which `ADMIN_PANEL_SPEC.md` §4 already establishes for other reasons (827 `integration.created` events against 496 live rows).

**Surfaced but not fixed here**

- The `*/15` reconciliation sweep mutates `vendor_requests` and `workflow_instances` with no audit row and no batch (`lib/linear.ts`). Under this ADR that is unambiguously **domain state** and therefore a genuine §26.1 violation — not bookkeeping, and more serious than anything the admin-panel epic introduces. Tracked as **AECI-591**; this ADR deliberately does not legitimize it. **Fixed 2026-10-26 by AECI-591**; see the amendment of that date below.
- ~~`data-quality.ts` check #2 (`ready_products_unpromoted`) is structurally unreachable — nothing in the repo writes `'ready'` to D1 — so it has been silently passing since it shipped. Unrelated to the audit invariant, but found in the same sweep. Tracked as **AECI-592**.~~ **Fixed 2026-09-13 by AECI-592**, which replaced it with `promotion_status_invariant` (severity `error`, `products` + `vendors`) and folded in `broken_integration_refs`, dead for the same reason. `STAGE_1_SPEC.md` §23.1 carries the amendment.

## Alternatives not taken

- **Audit everything, literally.** One line per cron, and `actorType: 'system'` already exists — but it forces `metrics_daily` into a batch (breaking the documented per-key isolation), makes the existing 07:00 job retroactively non-compliant, and buys an audit trail whose entries no one would ever read. It also would not have resolved the `page_views` contradiction, only widened it.
- **Leave §26.1 alone and document the exemption in `ADMIN_PANEL_SPEC.md`.** Cheapest edit, and precisely the mistake that produced this ADR: the `page_views` exemption has sat in `API_CONTRACTS.md` for months while three other docs assert the absolute form.
- **Exempt on actor ("system writes don't audit").** Simpler to state, and wrong: `POST /api/promote` is a system actor writing the entire public catalog, and it must audit. Actor is the wrong axis; entity class is the one the codebase was already using.
- **A separate `system_log` table for cron writes.** More machinery for the same outcome. `job_runs` already is that table, and it exists for independent reasons.

## Amendment 2026-08-31 — audit granularity for bulk external-fact ingest (AECI-714)

Nothing above is reversed. This adds a rule the original decision did not need, because at
the time no write path mirrored thousands of rows in a single commit.

**The rule.** A write path that mirrors externally-sourced rows in bulk satisfies §26.1 with
**one summary `audit_log` row per run, in the same batch**, rather than one row per mirrored
row. A run that changes nothing writes no row at all.

**Why it is not an exemption.** These rows fail this ADR's three-part test twice over — they
are ingested external facts rather than data computed from what is already in the database,
and the reachable lane they feed is public — so they audit. The question this amendment
answers is *at what granularity*, which the original decision never addressed because the
question had not arisen.

**Why per-row would be wrong rather than merely expensive.** The connector-catalogue sync
(AECI-714) mirrors ~3,573 rows today and ~15k once Zapier lands. Per-row auditing would
deposit tens of thousands of entries per sync into `audit_log` — a table §26.6 keeps
indefinitely and no cron prunes — and would push the same volume through the §26.5 forward.
It would also make the log *less* useful, not more: "3,573 rows were mirrored from the review
app" is the fact an operator or an auditor actually needs, and 3,573 near-identical rows state
it worse than one row carrying the counts.

**The bound, so this cannot be stretched.** It applies only where all three hold: the writer
is a **bulk mirror of an upstream system of record**, every statement is an **idempotent
upsert** (so the log is not the only record of what happened — the upstream is), and no
individual row carries a **decision** attributable to a person. A decision-bearing write on
the very same tables — flipping a catalogue's `managed_by`, which is AECI-720's — audits per
row like any other domain-state write. `retention-prune.ts` is the standing precedent for the
shape, including the part most easily dropped: **no change, no row.**

Recorded in `STAGE_1_SPEC.md` §26.1 alongside the exemption list, per this ADR's own rule that
a new carve-out is a spec edit rather than a reviewer's call.

The reviewer-facing signpost is `CODE_REVIEW_EXEMPTIONS.md` **EX-003** (added 2026-09-02, AECI-734),
which suppresses only the granularity finding on the two connector-sync files. It deliberately does
**not** suppress a missing audit row, a row written outside the batch, or the decision-bearing
`managed_by` flip above — those stay reportable. EX-002 covered those files until AECI-734 split them
out; its bare-audit-vocabulary matcher was hiding genuine findings.

## Amendment 2026-09-21 — deletion tombstones on every live delete path (AECI-687)

Nothing above is reversed. The original decision gave *scheduled* deletes a summary row
because "deletion is the one write whose fact cannot be recovered from the data afterwards".
That reasoning never depended on the delete being scheduled, and this amendment applies it
to the unscheduled ones.

**The rule.** Every live path that deletes catalog domain rows writes a `*.deleted`
tombstone in the same batch as the delete, per row, with the row's prior state in
`before_state`. Children that go with a parent (claims and attestations under an edge,
facet rows under a product) are counted on the parent's tombstone rather than tombstoned
themselves. The vocabulary and the writers are listed in `STAGE_1_SPEC.md` §26.1.

**Why per row here and per run for the crons.** A retention prune removes log-class rows
whose individual identity nobody will ask about. A retraction removes a named product or
edge that a reader saw on a public page, and "when did *this* one go, and why" is the
question the audit log exists to answer. The volumes differ too: a retraction touches
single digits of rows, not thousands.

**Raw SQL outside the Worker is not an excuse.** `lib/retract-product.ts` used to say that
writing no audit row was "inherent to Tier 0". It was not. `lib/retract-vendor.ts` and the
retraction consumer already wrote their rows as raw SQL in the same `wrangler d1 execute`
batch, and `retract-product.ts` now does too. What running outside the Worker costs is
the `auditInsert()` builder and its column defaults, so those writers supply `id` and
`created_at` themselves.

**Three delete paths are deliberately left without a `*.deleted` row**, each for a stated
reason in §26.1: promote's facet join-set replacement (a facet of `product.updated`, fired
on every promote), promote's cross-table move (its `*.updated` row with
`metadata.movedFrom` already marks the removal), and the connector-catalogue sync (the
bulk-mirror granularity amendment above).

**What this does not do.** It is not retroactive. The 2026-07-25 catalog reset, the 2026-08
orphan cleanup and the Polycam lane left no per-row record, so a past total such as "how
many integrations existed on 2026-07-01" stays unanswerable. The gap is closed going
forward and open backwards, and `ADMIN_PANEL_SPEC.md` §4 and §5.5 say so. AECI-1037 decided on
2026-09-22 that the admin panel's `basis=net` series gains no true-delta sibling yet
(`ADMIN_PANEL_SPEC.md` §5.5 (7)).

**A documented inconsistency.** The one-off 2026-09 Bluebeam vendor lane wrote
`vendor.retracted` where every other vendor removal writes `vendor.deleted`. It is recorded
in §26.1 rather than renamed, because rewriting an existing audit row would make the log
say something that did not happen when it was written.

## Amendment 2026-10-02 — the per-user service log (AECI-1208)

Nothing above is reversed. This adds a class of log the three-part test does not reach.

**The problem.** `user_activity_daily` (`DATABASE_SCHEMA.md` §9.11) keeps one row per
signed-in user per UTC day: first and last seen, the surfaces used, and how the user arrived.
It fails the original test on all three counts. It is updated in place during the day, so it is
not an append-only log. It cannot be reproduced by re-running a job. It is keyed by user, and
§26.1 lists "users and profiles" as domain state. Listing it as exempt without a rule would
leave §26.1 contradicting itself, and the next reviewer would flag every write.

**The class.** A **per-user service log** is a table that meets all four of these rules:

1. **It records use, never ownership or decisions.** A row says that a user used the service on
   a day, and how. It never records what the user owns, chose, changed, or was granted.
2. **It is never shown to the user or the public.** It is an operator surface only. Nothing in
   search, Algolia, ranking, home stats or a public listing reads it, and a source-scan test
   (`apps/api/src/lib/ranking-firewall.spec.ts`) enforces that.
3. **It is erased with the account.** The account-deletion batch deletes the user's rows, and
   every writer gates its write on the profile still existing, so a racing request cannot bring
   a row back (`AUTH_AND_RLS.md` §8).
4. **It is pruned on a fixed window.** `user_activity_daily` keeps 400 days
   (`ADMIN_PANEL_SPEC.md` §7.4). The prune's scheduled `DELETE` is not exempt: it writes the usual
   one summary row per run.

A table in this class is exempt from the `audit_log` obligation. A table that fails any rule is
domain state and audits.

**Why the row is not user state.** "Users and profiles" are domain state because a person
changed them, or because they change what the person or a visitor sees. This row is neither. No
product behaviour reads it: no permission, no page, no ranking and no email depends on it.
Losing a row, or the whole table, changes nothing any user sees. It is a log about the user, in
the way `page_views` is a log about the site. An `audit_log` row about it would record that we
recorded a visit, which audits the log.

**What it does not do.** It does not reopen `ADMIN_PANEL_SPEC.md` §13 D7. `page_views` still holds
no user id and no session id. The activity log is a separate operator-only table, written by
the API on authenticated requests, and never joined to `page_views`.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.1 lists `user_activity_daily` beside the other
exempt tables and names this class. `CODE_REVIEW_EXEMPTIONS.md` EX-002 covers its two writers.
The privacy policy discloses the record, because it does not depend on cookie consent (AECI-1211).

## Amendment 2026-10-04 — the search-engine submission log (AECI-1183)

Nothing above is reversed. This adds a second class of log the three-part test does not reach.

**The problem.** `recrawl_submissions` (`DATABASE_SCHEMA.md` §9.6a) keeps one row per URL per
search-engine submission attempt: the URL, the channel, the outcome, the HTTP status and when.
The IndexNow drain writes it. IndexNow and the Google worklist are Managed-plan benefits, so we
must be able to show a vendor which of its pages we submitted. The table fails the original
test on two counts. It cannot be reproduced by re-running a job, because a past request cannot be
re-made. It is not invisible, because a vendor will read it (AECI-1187). Calling it log-class
without a rule would leave §26.1 contradicting itself.

Per-URL audit rows were the other answer, and Chris declined them on 2026-10-04. A full drain day
is 10,000 URLs, and `audit_log` was never pruned then (§26.6; it keeps rows four years since AECI-1638). Ten thousand audit rows a day would each
say only "we sent this URL", which the log row already says.

**The class.** An **append-only evidence log** is a table that meets all four of these rules:

1. **Rows are never updated.** A later attempt for the same URL is a new row. A retry after a
   refusal leaves both rows.
2. **Rows are never deleted.** `retention-prune` excludes the table by name, beside `audit_log`,
   and `retention-prune.spec.ts` asserts a real run leaves it untouched. The table has no foreign
   key, so no cascade can empty it.
3. **Only named writers write it.** For `recrawl_submissions` those are the IndexNow drain
   (`apps/api/src/lib/indexnow-drain.ts`) and, from AECI-1185, the admin reindex clear. A third
   writer needs a new amendment. *(Since AECI-1476 the drain's writes run inside the token-gated
   result route, `POST /api/internal/indexnow/batch/:batchId/result`, after a GitHub Actions
   runner made the IndexNow request. Same function, same writer; not a third.)*
4. **Every batch is tied to an audited row.** Each write carries a `batch_id`. The drain's
   `indexnow.drained` audit row names the same value as `metadata.batchId`, in the same
   `db.batch`. The admin clear does the same with its `reindex.cleared` row (AECI-1185, below).

A table in this class is exempt from the per-row `audit_log` obligation. A table that fails any
rule is domain state and audits.

**The one gap in rule 4, stated plainly.** A refused or failed drain run deletes nothing, so it
writes no audit row, as it never has. Its log rows are still written, because a refusal is
evidence too. That write is best-effort: a failed refusal-log batch warns
`aeci.indexnow.submission_log_failed` and leaves the attempt unlogged. That batch is named in the run's `job_runs.detail.batchId` instead. `job_runs` is
pruned after its window, so a refused batch's link outlives its `job_runs` row only in the log
itself. *(Since AECI-1476 the send runs on a GitHub Actions runner and the cron no longer sends.
The result route that records each send writes one `job_runs` row per non-replayed result, job
`indexnow-send`, whose `detail` carries the `batchId`, the status, the attempts, the counts and,
on a refusal, the reason. So a refused batch is still named in `job_runs`, as before. Ruling
2026-10-27.)* We accept that. The refused rows record a request that changed nothing, and adding an
audit row for a non-deletion would break the "no change, no row" rule of §26.1.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.1 lists `recrawl_submissions` beside the other
exempt tables and names this class. `CODE_REVIEW_EXEMPTIONS.md` EX-002 names the table and its
writer. ADR 0025's 2026-10-04 amendment covers the drain side.

**Extended the same day for the cause tables (AECI-1184).** Two more tables, one in each class.

- `recrawl_submission_causes` (`DATABASE_SCHEMA.md` §9.6b) is an append-only evidence log under
  the four rules above. It holds why each submission was made: the causing write's audit row, its
  vendor and product, or the promote job id. It is never updated and never deleted
  (`retention-prune` excludes it by name). Its only writer is `copyCausesToSubmissions`, called by
  the IndexNow drain and, from AECI-1185, the admin reindex clear. Rule 4 holds because every row
  is written in the same batch as the `recrawl_submissions` rows it points at, so it inherits
  their `batch_id` link through `submission_id`.
- `recrawl_queue_causes` is ordinary derived log class under the original three-part test. It is
  derived from a write that already audited, it is never shown to anyone, and a lost row costs
  attribution rather than state. Its rows are deleted by an orphan sweep in the same batch as each
  queue delete. That sweep rides batches that already carry their own audit row (the drain's
  `indexnow.drained`, the clear's `reindex.cleared`), so it needs no row of its own.

One mechanism changed to make this possible. `auditInsert` now mints `audit_log.id` onto the
caller's entry before the batch runs, so a post-commit consumer can name the row without a read.

**The second writer landed on 2026-10-05 (AECI-1185).** The admin reindex clear now writes
`recrawl_submissions` and `recrawl_submission_causes`, as rule 3 named in advance. Only a clear
with `outcome=requested` writes, one `gsc_manual` row per clear. Its fresh `batch_id` is the
`metadata.batchId` of the `reindex.cleared` audit row in the same `db.batch`, so rule 4 holds with
no gap: an admin clear always deletes, so it always audits. A `not_requested` clear writes no log
row. No third writer was added.

**The vendor reader landed on 2026-10-05 (AECI-1187).** `GET /api/vendor/recrawl-submissions`
reads `recrawl_submissions` through this vendor's `recrawl_submission_causes` rows. It is a read,
so it writes nothing and changes none of the four rules. `recrawl_queue_causes` is still shown to
no one.

## Amendment 2026-10-12 — plan inquiries are lead capture (AECI-1279)

Nothing above is reversed, and no new class is added. `plan_inquiries` (`DATABASE_SCHEMA.md`
§2a) joins `feedback` and `mailing_list` on the original footing.

**The table.** One row per "Talk to us about Managed" inquiry, written by
`POST /api/plan-inquiries` (`apps/api/src/routes/plan-inquiries.ts`): the topic, the visitor's
email, company and free-text details, trusted geo and the referrer.

**Note 2026-10-19 (E8.1, AECI-1398).** The route, its handler and the form were removed. The
table has no writer. E8.6 drops it, and this amendment then has nothing left to govern.

**Note 2026-10-27 (E8.6, AECI-1403).** Migration `0091_smooth_falcon.sql` dropped the table.
This amendment governs nothing now and is kept as the record.

**Why it is exempt.** It passes the three-part test the way `feedback` does. (a) It is a
lead-capture log: one insert per submit, never updated, never deleted by the app. (b) It is
invisible on every public surface, and nothing in search, ranking or a listing reads it.
(c) It records no decision and changes nothing a visitor or vendor sees, so there is no
state to reproduce. An `audit_log` row would only say that someone filled in a form, which the
row already says.

**What would end the exemption.** If an operator workflow ever changes an inquiry (a status, an
owner, a link to a vendor or an entitlement), that write is a sales decision and is domain
state. It audits like any other, in the same `db.batch`.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.1 lists the table, `CODE_REVIEW_EXEMPTIONS.md`
EX-002 names its writer, and the consolidated list in the 2026-10-29 amendment below carries it (`CLAUDE.md` points there).

## Amendment 2026-10-20 — the ownership sync delivery ledger (AECI-1418)

Nothing above is reversed, and no new class is added. `ownership_sync_deliveries`
(`DATABASE_SCHEMA.md` §9.14) joins `notification_sends` and `notification_delivery_events` as a
delivery log of an outbound call.

**The table.** One row per delivery attempt of the ownership message to the review app
(`REVIEW_APP_PROMOTE_API.md` §4d), written by the queue consumer in
`apps/api/src/lib/ownership-sync.ts`: the vendor, the reason, the attempt, the outcome, the
receiver's status and the record's version.

**Why it is exempt.** The ownership change it reports (a claim approval, a seat provision, a
proposal decision, a return to AECi) already wrote its own `audit_log` row in its own batch.
This row records only whether an HTTP call to another system succeeded. It is invisible on every
public surface, never read by search or ranking, and a re-send (`ops:backfill-ownership-sync`)
reproduces the effect. An `audit_log` row per delivery would audit the transport, not a decision.

**Retention.** 400 days, the ledger rule, pruned by the 03:00 job. That scheduled `DELETE` is not
exempt and rides the job's one summary audit row, like the other pruned tables.

**What would end the exemption.** If any code ever reads this table to decide ownership, or an
operator action edits a row, that is domain state and audits in the same `db.batch`.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.1 lists the table, `CODE_REVIEW_EXEMPTIONS.md`
EX-002 names its writer, and the consolidated list in the 2026-10-29 amendment below carries it (`CLAUDE.md` points there).

## Amendment 2026-10-21 — the traffic classification record (AECI-1345)

Nothing above is reversed, and no new class is added. `page_view_classifications`
(`DATABASE_SCHEMA.md` §9.7) is derived and log-class and passes the three-part test.

**The table.** One row per page view per classifier version, written by the nightly
`traffic-classify` cron in `apps/api/src/lib/traffic-classification-writer.ts`. It stores the class,
the reason codes, the classifier version and the evidence window.

**Why it is exempt.** Every column is computed from `page_views` rows already in the database. No
public surface reads it. Re-running the classifier reproduces it. The writer inserts and never
updates, so there is no state change to audit.

**The scheduled delete is not exempt.** The retention prune deletes these rows with the `page_views`
chunk they belong to. It emits the run's one `retention.pruned` row, and the classifications appear
as their own entry in `metadata.tables`.

**What would end the exemption.** If any code reads this table to decide a person's access, a
vendor's standing or a ranking, it is no longer derived reporting. It would then audit in the same
`db.batch`.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.1 lists the table, `CODE_REVIEW_EXEMPTIONS.md`
EX-002 names its writer, and the consolidated list in the 2026-10-29 amendment below carries it (`CLAUDE.md` points there).

## Amendment 2026-10-26 — the Linear link-back audits (AECI-591)

Nothing above is reversed. This closes the violation the original decision surfaced.

**What changed.** Linking a request to its Linear issue is now one `db.batch` in
`drizzleLinearStore` (`apps/api/src/lib/linear.ts`). The batch holds the guarded
`vendor_requests` update, one `audit_log` row and the guarded `workflow_instances` update.
The row is `actor_type='system'`, `action='vendor_request.linear_linked'`,
`entity_type='vendor_request'`. `metadata.source` names the writer: `request-submit` for the
submit handler's `waitUntil`, or `linear-reconcile-sweep` for the `*/15` sweep. A batch failure
rolls back both updates and the row.

**The race loser writes nothing.** The audit row is an `INSERT … SELECT` (`auditInsertWhere`)
guarded on the request now holding this create's issue id. A second writer whose
compare-and-set matched no row therefore writes no audit row and aborts nothing.

**No `workflow_transitions` row.** Linking leaves `current_state` unchanged, and a transition
row records a state change (`STAGE_1_SPEC.md` §26.4). The audit row records the link.

**The contest link-back had the same gap.** `drizzleContestLinearStore` wrote
`integration_field_challenges.upstream_linear_issue_*` unaudited. It now batches the same way,
with `action='integration.contest.linear_linked'` and `metadata.source` of `contest-accept` or
`contest-reconcile-sweep`.

**Where it is recorded.** `STAGE_1_PHASE_6_SPEC.md` §6.1 and §6.7, `CODE_REVIEW_EXEMPTIONS.md`
EX-002, and the admin audit labels in `apps/web/src/app/admin/audit/audit-action-labels.ts`.

## Amendment 2026-10-28 — the Stripe webhook ledger (AECI-1500)

Nothing above is reversed, and no new class is added. `stripe_events` (`DATABASE_SCHEMA.md`
§8.6g) is a log of inbound events, like `notification_delivery_events`.

**The table.** One row per Stripe event the webhook handled, written by
`apps/api/src/lib/stripe-webhook-events.ts` as the first statement of the batch of
`POST /api/webhooks/stripe`: the event id, its type, when it was received, the outcome and the
Stripe subscription it named. The primary key is the replay guard, as `promote_jobs` is for promote.

**Why it is exempt.** The row records only that Stripe told us something. Every domain write the
event causes rides the same batch and carries its own `audit_log` row: the subscription grants, ends,
terms and flags (`lib/license.ts`), the Managed Plan Agreement acceptance, the customer link and the
billing email. An `audit_log` row per event would audit the transport, not a decision. It is
invisible on every public surface and nothing ranks on it.

**What would end the exemption.** If any code ever reads this table to decide a subscription, or an
operator action edits a row, that is domain state and audits in the same `db.batch`. A retention
prune, when one is added, is a scheduled `DELETE` and rides that job's summary row.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.1 lists the table, `CODE_REVIEW_EXEMPTIONS.md`
EX-002 names its writer, and the consolidated list in the 2026-10-29 amendment below carries it (`CLAUDE.md` points there).

## Amendment 2026-10-29 — the consolidated exemption list

`CLAUDE.md` no longer carries the full list of exempt writes; it points here. This section is the
one place the list lives. Add to it in the amendment that creates the exemption, and keep it
alphabetical. The test is unchanged: entity class, not actor class, and a scheduled `DELETE` is
never exempt.

Exempt (derived, log-class, ledger and service-log writes):

`acceptance_chain_exports` · `acceptance_chain_rows` · `asn_registry` · `claim_thread_reads` · `feedback` · `google_inspection_usage` · `job_runs` · `legal_notice_deliveries` · `legal_notice_reader_deliveries` · `mailing_list` · `metrics_daily` · `notification_delivery_events` ·
`notification_sends` · `outbound_click_daily` · `outbound_click_pulls` · `outbound_link_checks` · `ownership_sync_deliveries` · `page_view_classification_days` · `page_view_classifications` · `page_view_product_daily` · `page_view_product_daily_builds` · `page_views` · `page_views_archive_days` · `plan_change_snapshots` ·
`recrawl_queue_causes` · `recrawl_submission_causes` · `recrawl_submissions` · `search_console_daily` · `search_console_pulls` · `search_console_query_windows` · `search_console_url_status` · `search_console_window_pulls` · `stats_cache` ·
`stripe_events` · `user_activity_daily` · `vendor_activity_daily` · `vendor_logo_uploads` · the `recompute-counts` job's
count columns · the stored taxonomy term counts (`product_count`, `integration_count` on the four
`taxonomy_*` facet tables, AECI-2257) · the Algolia sync watermark · the `sitemap:*` KV keys.

Three columns of `claim_offers` are exempt too, though the table is not: `opened_at`, `started_at` and
`signed_in_at` (AECI-2428, 2026-12-07, amendment at the end of this record). They are listed in the
amendment, not above, because the rest of the table audits.

`vendor_activity_daily` (AECI-1211, the per-vendor roll-up beside `user_activity_daily`) and the
`sitemap:*` KV keys were listed in `CLAUDE.md` but had no amendment here; this entry records them.

`asn_registry` (AECI-624, `DATABASE_SCHEMA.md` §9.5) was added on 2026-12-01 (AECI-2065). It is
derived, log-class, cron-written bookkeeping, the same class as `metrics_daily` and `job_runs`. The
weekly refresh only upserts, so no scheduled `DELETE` touches it. Its run is recorded in `job_runs`.

`vendor_logo_uploads` (AECI-1912, `DATABASE_SCHEMA.md` §4.2a) was added on 2026-12-02. It is a
derived record of which stored logos a vendor seat saved. Each row is written in the same batch as
the audited `vendor.updated`, `product.updated` or `product.created` row it derives from, which
stays the record of the edit. Nothing deletes from it, so no scheduled `DELETE` touches it. The
`products.vendor_authored_hashes` column is derived the same way and is kept out of the audit diff,
as `updated_at` is.

## Amendment 2026-10-29 — the page_views archive ledger (AECI-1228)

Nothing above is reversed, and no new class is added. `page_views_archive_days`
(`DATABASE_SCHEMA.md` §9.15) is a log of copies of derived data, like `job_runs` is a log of
runs.

**The table.** One row per UTC day whose `page_views` rows the 03:00 retention job copied to the
permanent R2 archive (ADR 0050), written by `apps/api/src/lib/page-views-archive.ts` after R2
confirmed the objects and a recount matched. It holds the day, the row counts, the object key, its
size and its SHA-256.

**Why it is exempt.** The row records that a copy exists. It changes no domain state: `page_views`
and `page_view_classifications` are themselves log-class, and the copy leaves them as they were.
It is invisible on every public surface and nothing ranks on it. A lost row heals itself, because
the next run copies the day again.

**The prune still audits.** The ledger is a precondition the prune reads (`ADMIN_PANEL_SPEC.md`
§7.4 rule 5). The prune's scheduled `DELETE` is not exempt, and its one `retention.pruned` row is
unchanged. The ledger itself is never deleted.

**What would end the exemption.** If any code ever reads this table to decide a person's access, a
vendor's standing or a ranking, or an operator action edits a row through the app, that is domain
state and audits in the same `db.batch`. A hand delete to force a re-archive (`docs/runbooks/alerts.md`) is an
ops action, like any other `wrangler d1` repair.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.1 lists the table, `CODE_REVIEW_EXEMPTIONS.md`
EX-002 names its writer, and the consolidated list above carries it (`CLAUDE.md` points there).

## Amendment 2026-10-29 — thread read markers (AECI-1534)

Nothing above is reversed, and no new class is added. `claim_thread_reads` (`DATABASE_SCHEMA.md`
§8.10) joins the per-user service log class of the 2026-10-02 amendment, with one difference
stated below.

**The table.** One row per seat per private row thread (`STAGE_2_ATTESTATIONS_SPEC.md` §15.8):
the thread, the profile, and when that seat last opened the thread. It is written when a seat
opens a thread, and it tells the digest and the portal which threads hold messages the seat has
not seen. The writers are the two thread reads: `GET /api/vendor/claims/:claimId/thread` in
`routes/vendor-threads.ts` (AECI-1535) and `GET /api/vendor/threads/:threadId` in
`routes/vendor-thread-by-id.ts` (AECI-1548).

**How it meets the four rules.**

1. **It records use.** A row says that a seat opened a thread, and when. It never records what
   the seat or its company owns, said or decided. The messages and the thread are domain state
   and audit in their own batches (§15.7).
2. **It is never shown to the public.** Nothing in search, Algolia, ranking, home stats or a
   public listing reads it. `apps/api/src/lib/ranking-firewall.spec.ts` lists it. **This is the
   difference:** the seat itself sees its effect, as "unread" on a thread and as the digest's
   "{N} conversations have new messages" line. That effect is the seat's own view of its own
   reading, and losing a row only makes a thread read as unread again. No permission, no page
   content and no other person's view depends on it.
3. **It is erased with the account.** `claim_thread_reads.profile_id` is `ON DELETE CASCADE`, so
   the account-deletion batch's profile DELETE removes the seat's markers (`AUTH_AND_RLS.md` §8).
4. **It is pruned on a fixed window.** A marker goes with its thread, which the retention sweep
   deletes 2 years after the thread's newest message (§15.10). That sweep is a scheduled `DELETE`
   and is not exempt: each page writes one `thread.retention_deleted` summary row.

**Why it is exempt.** An `audit_log` row per thread open would record that a person looked at a
page, which audits the log. The speech the marker points at already audits.

**What would end the exemption.** If any code reads a marker to decide a permission, a close, or
anything another company sees, that is domain state and audits in the same `db.batch`.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.1 lists the table, `CODE_REVIEW_EXEMPTIONS.md`
EX-002's justification names it and its writer files (AECI-1535, AECI-1548), and the consolidated
list above carries it (`CLAUDE.md` points there).

## Amendment 2026-11-12 — the legal change-notice delivery record (AECI-1620)

Nothing above is reversed, and no new class is added. `legal_notice_deliveries`
(`DATABASE_SCHEMA.md` §8.6j) joins `notification_sends` and `ownership_sync_deliveries` as a
delivery log of an outbound send.

**The table.** One row per published legal version and company, written by
`apps/api/src/lib/legal-notice.ts`: `queued` by the fan-out just before the company's queue
message goes, then `delivered`, `no_recipients`, `dropped` (with a reason) or `expired` by the
queue consumer, with the attempt count.

**Why it is exempt.** The decisions behind it carry their own `audit_log` rows in their own
batches: the publish (`legal_version.published`), each fan-out's outcome
(`legal_version.notice_queued`, `legal_version.notice_resent`) and the expiry
(`legal_version.notice_expired`). This row records only how one company's send went. It is
invisible on every public surface and nothing ranks on it. The re-send reads it to skip
companies already `delivered`, which is a transport choice of the same kind as the
`notification_sends` dedupe key, not a domain decision: re-sending a delivered company would
only meet its held keys.

**Retention.** None. One row per company per version is the record that a legal notice was
sent, and the table stays small.

**What would end the exemption.** If any code reads this table to decide which terms bind a
company, or an operator action edits a row, that is domain state and audits in the same
`db.batch`.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.1 lists the table, `CODE_REVIEW_EXEMPTIONS.md`
EX-002 names its writer, and the consolidated list above carries it.

## Amendment 2026-11-13 — the reader legal change-notice delivery record (AECI-1637)

Nothing above is reversed, and no new class is added. `legal_notice_reader_deliveries`
(`DATABASE_SCHEMA.md` §8.6l) is the account twin of `legal_notice_deliveries`, and joins it in
the consolidated exemption list above.

**The table.** One row per published Terms of Service or Privacy Policy version and account
(`profiles.id`, no FK), written by `apps/api/src/lib/legal-notice.ts` only: `queued` by
`fanOutReaderLegalNotice` just before the account's chunk goes, then `delivered`,
`no_recipients`, `dropped` (with a reason) or `expired` by the queue consumer, with the attempt
count.

**Why it is exempt.** The same reasons as the company record. The publish
(`legal_version.published`), each fan-out outcome (`legal_version.notice_queued`,
`legal_version.notice_resent`) and the expiry (`legal_version.notice_expired`) carry their own
`audit_log` rows. This row records only how one account's send went. It is invisible on every
public surface and nothing ranks on it. The re-send reads it to skip accounts already
`delivered`, a transport choice and not a domain decision.

**Not exempt: `terms_acceptances`.** The sign-in acceptance (`DATABASE_SCHEMA.md` §8.6k) is
domain state. Its writers, both in `lib/reader-legal-acceptance.ts` (the sign-in line from
`POST /api/auth/profile/ensure`, and since 2026-11-19 the tick box from
`POST /api/auth/terms/accept`), insert the row and a `terms.accepted` audit row
in the same `db.batch`. The evidence sweep audits its own UPDATE
(`terms.evidence_removed`). The legal retention prune deletes the row six years after the
account ends (AECI-1718) and writes its `retention.pruned` row in the same batch, so the
scheduled DELETE is audited too.

**Retention.** None for the delivery record. The notice is the proof that a legal notice went.

**What would end the exemption.** If any code reads this table to decide which terms bind an
account, or an operator action edits a row, that is domain state and audits in the same
`db.batch`.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.1 lists the table, `CODE_REVIEW_EXEMPTIONS.md`
EX-002 names its writer, and the consolidated list above carries it.

## Amendment 2026-11-16 — the plan-change ranking evidence ledger (AECI-1621)

Nothing above is reversed, and no new class is added. `plan_change_snapshots`
(`DATABASE_SCHEMA.md` §9.16) is a ledger of evidence snapshots, like `page_views_archive_days` is a
ledger of archive copies. It joins the consolidated exemption list above.

**The table.** Two rows per product whose live license appeared or disappeared in a license write:
an `event` row due at once and a `followup` row due 30 days later. `assemble()` in
`apps/api/src/lib/license.ts` inserts them in the same `db.batch` as the license change, through
`apps/api/src/lib/plan-change-ledger.ts`. The 15-minute sweep in
`apps/api/src/lib/plan-snapshot-sweep.ts` writes each snapshot to R2 and stamps `r2_key`,
`written_at`, `attempts` and `last_error` (ADR 0056).

**Why it is exempt.** The license write already emits its `audit_log` row (`license.granted`,
`license.lapsed` and the rest) in the same batch, with the actor and the reason. This row only
schedules a copy of public catalog facts. It changes no domain state, it is invisible on every
public surface, and `ranking-firewall.spec.ts` forbids every ranking module from reading it. The
sweep's UPDATEs are bookkeeping on the same footing as `job_runs`.

**What would end the exemption.** If any code ever reads this table to decide a ranking, a
person's access or a vendor's standing, or an operator action edits a row through the app, that is
domain state and audits in the same `db.batch`. A delete would be a scheduled or operator `DELETE`
and is never exempt. There is no delete path: the R2 objects are under a 4-year bucket lock.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.1 lists the table, `CODE_REVIEW_EXEMPTIONS.md`
EX-002 names its writers, and the consolidated list above carries it.

## Amendment 2026-11-17: the acceptance chain ledger (AECI-1680)

Nothing above is reversed, and no new class is added. `acceptance_chain_exports` and
`acceptance_chain_rows` (`DATABASE_SCHEMA.md` §9.17) are a ledger of evidence files, like
`page_views_archive_days` is a ledger of archive copies. Both join the consolidated exemption list
above.

**The tables.** One `acceptance_chain_exports` row per nightly chain file the export wrote to R2,
and one `acceptance_chain_rows` row per acceptance or grant row, holding the last fingerprint
exported for it. The daily job in `apps/api/src/lib/acceptance-chain-export.ts` writes both in one
`db.batch` after R2 confirmed the file, then updates `tsa_status` and `tsa_key` after the DigiCert
request (ADR 0057).

**Why it is exempt.** They record what was copied to R2, not a decision. Every write to
`agreement_acceptances` and `license_grants` already carries its own `audit_log` row in its own
batch. These tables change no domain state and are invisible on every public surface. The verify
command reconstructs its evidence from R2 and reads only `MAX(seq)` from `acceptance_chain_exports`
as a minimum walk length. It never reads `acceptance_chain_rows`. Ledger damage can cause re-exports
or verification failures.

**What would end the exemption.** If any code ever reads these tables to decide which agreement
binds an account, a person's access or a vendor's standing, or an operator action edits a row
through the app, that is domain state and audits in the same `db.batch`. A delete would be a
scheduled or operator `DELETE` and is never exempt. There is no delete path.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.1 lists the tables, `CODE_REVIEW_EXEMPTIONS.md`
EX-002 names their writer, and the consolidated list above carries them.

## Amendment 2026-11-17: the legal retention prune deletes from `audit_log` (AECI-1638)

Nothing above is reversed, and no new class is added. The scheduled-deletion exception now covers a
second job. The legal retention prune (`apps/api/src/lib/legal-retention-prune.ts`, ADR 0058)
deletes `audit_log` rows older than four years, and `agreement_acceptances` and `license_grants`
rows past their retention. It writes one `retention.pruned` row per run in the same `db.batch` as
every delete, with `metadata.source = 'legal-retention-prune'` and the acceptance and grant ids in
`metadata.tables[].ids`.

**The audit table deleting its own rows.** The rule above still holds, because the run's own row is
written in the batch and the prune never deletes a `retention.pruned` row. The fact of each
deletion therefore survives the deletion. So do the `litigation_hold.*` rows that record why a
prune was paused. Since AECI-1914 the same batch also deletes the `vendor.deleted` row of a gone
vendor once the last acceptance or grant naming it is deleted, and counts it in the same row.

**`litigation_holds` is domain state.** It is a legal record an operator writes on `/admin/legal`,
so each place and release audits in its own batch. It is not on the exemption list.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.6 and `DATABASE_SCHEMA.md` §8.4 and §8.15.

## Amendment 2026-11-24: search engine figures in `metrics_daily` (AECI-820)

**This amendment adds a second exemption route.** Nothing above is reversed, and no table joins
the list, because `metrics_daily` is already on it. But the table's second writer does not pass the
three-part test, so the existing route does not cover it. It is exempt by the new route below.

**The writer.** The weekly search ingest (`apps/api/src/lib/search-ingest.ts`) reads Google Search
Console's Search Analytics and Sitemaps figures and upserts them into `metrics_daily` under the
`SEARCH_INGEST_METRIC_KEYS` (`ADMIN_PANEL_SPEC.md` §5.24.8). Bing's figures join under AECI-821.

**Why the original test fails.** Leg (a) asks for data computed from what is already in the
database. These are external facts, so leg (a) fails. The 2026-08-31 amendment does not apply
either: it covers a bulk mirror of an upstream record that feeds a public surface, and it audits.

**The new route: an operator-only reading of an external system.** A write is exempt by this route
when **all four** of these hold:

1. **It is not domain state.** It is not the catalog, a user, a review, a claim, a request or a
   workflow, and no person's action in the app produced it.
2. **It is invisible on every public surface.** Only an admin screen or an operator email reads it.
3. **The external system is the record.** The value is what an outside system reported, and the
   row adds no decision of ours. An audit row would record nothing that system does not.
4. **It is never deleted, and never written as a value the system did not report.** No `DELETE`
   path exists. A value absent from the system's answer writes no row, never a 0.

The ingest's rows pass all four. Leg (3) is why a re-pull may overwrite a `measured` row, as ADR
0027 allows where the source still holds the data.

**Reproducibility, which the original route also asks for, holds for most keys but not all.** The
daily and 28-day Search Analytics keys are reproducible: Google keeps 16 months, and re-running the
job writes the same rows. **The four `www_sitemap.*` keys are not.** They are readings of the
Sitemaps list taken at the run: URLs counted, errors, warnings, and days since Google last read
the file. A later run reads a later state and cannot rebuild an earlier one. They are exempt by the
new route anyway, because reproducibility is not one of its four legs. They are a sample of an
outside system's state, like a snapshot stock, and the run's `job_runs` row records the reading,
the raw dates and the outcome of every call. That row, not an audit row, is their record. Its
90-day retention is the accepted cost.

**What would end the exemption.** A public surface reading these keys, an operator editing a row
through the app, or a delete path would fail a leg. Any of those audits in the same `db.batch`.

**The Bing keys (AECI-821) pass the same four legs.** The Bing lane
(`apps/api/src/lib/search-ingest-bing.ts`) upserts the `search.bing.www.*` keys from Bing Webmaster
Tools. They are not domain state. Only the admin console and the operator email read them. Bing is
the record, and `in_index` is stored as Bing reported it. There is no delete path, and a day or a
field Bing did not return writes no row. Five of the seven keys are daily series. The lane writes
only a 14-day window, so a re-run within that window writes the same rows. A run missed by more
than about 11 days leaves the oldest days of the gap unwritten, even though Bing still holds six
months. **The two `sitemap_*` keys are
run-time readings, like the Google `www_sitemap` keys.** They record the feed list's URL count and
the days since Bing last crawled the sitemap, as of the run. A later run cannot rebuild them. The
run's `job_runs.detail.bing.sitemap` is their record, as for Google.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.1, `ADMIN_PANEL_SPEC.md` §5.24.10 rule 1 and
`DATABASE_SCHEMA.md` §9.3.

## Amendment 2026-12-06: the per-product daily page-view rollup (AECI-2262)

Nothing above is reversed, and no new class is added. `page_view_product_daily` and its ledger
`page_view_product_daily_builds` (`DATABASE_SCHEMA.md` §9.18) are derived and pass the three-part
test the way `stats_cache` does.

**The tables.** One rollup row per closed UTC day, attributed product and population cell, holding a
view count. One ledger row per built day. Both are written only by
`apps/api/src/lib/page-view-product-daily.ts`, which the `traffic-classify` job calls after it
classifies a day.

**Why it is exempt.** (a) Every row is computed from `page_views` and `page_view_classifications`,
already in D1. (b) Like `stats_cache`, it backs a public number: the home "Most viewed" row reads it
through `home-stats.ts`. It qualifies for the reason `stats_cache` does. It is a cache of a
computation over data that is itself exempt log-class data, and it adds no decision of its own.
(c) Re-running the build reproduces it exactly. `page-view-product-daily.spec.ts` proves the rollup
read equals the raw read on the same data.

**The rebuild's delete is not a retention delete.** A build deletes one day's rows and inserts them
again from `page_views` in the same `db.batch`. Nothing it removes is lost, because the same batch
re-derives it. So it writes no `retention.pruned` row. The **retention** delete is different: the
03:00 prune removes rollup days before `page_views`' cutoff day, and that rides the run's one
`retention.pruned` row like every other pruned table. The ledger is never deleted.

**What would end the exemption.** If any code reads the rollup to decide a person's access, a
vendor's standing or a paid placement, it is no longer a cache of reporting. The same holds if an
operator edits a row through the app. Either would audit in the same `db.batch`.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.1 lists the tables, `CODE_REVIEW_EXEMPTIONS.md`
EX-002 names the writer, and the consolidated list in the 2026-10-29 amendment carries them.

## Amendment 2026-12-07: the weekly outbound link check results (AECI-1060)

Nothing above is reversed, and no new class is added. `outbound_link_checks`
(`DATABASE_SCHEMA.md` §9.19) is log-class and passes the three-part test.

**The table.** One row per distinct outbound URL, with the latest outcome, the HTTP status, a dead
streak and the run id. The `aeci-link-check-{env}` consumer upserts it, in
`apps/api/src/lib/outbound-links.ts`. The weekly `link-check` cron queues the URLs and writes none of it.

**Why it is exempt.** (a) It is an append-style probe log of external HTTP results. The row records
what a vendor's website answered on a given Tuesday. It holds no catalog fact and no decision.
(b) It is invisible on every public surface. Only the data-quality digest and `/admin/system` read it.
The check is report only. It hides no link, edits no row and changes no ranking, so no reader sees
any effect of it. (c) It is reproducible. Two weekly runs rebuild it, and the dead streak needs only
two. A lost row costs one week of a streak, not a fact.

**There is no scheduled `DELETE`.** The writer upserts and nothing deletes from the table, so the
exception for scheduled deletions does not apply. There is no retention window and no
`retention.pruned` row. A URL that leaves every public page keeps its row, and the checks join it back
to the public pages, so it stops being reported.

**What would end the exemption.** A later version that hides or edits a link from the result (the
route-to-vendor and auto-hide steps, out of scope here) acts on domain state. That version audits the
hide or the edit in the same `db.batch` as the change. A public surface that reads this table, or a
scheduled `DELETE` on it, would also fail a leg. Production only, ruled 2026-12-07: other tiers
record a `skipped` run and write nothing.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.1 lists the table, `CODE_REVIEW_EXEMPTIONS.md` EX-002
names the writer, and the consolidated list in the 2026-10-29 amendment carries it.

## Amendment 2026-12-07: the claim offer funnel stamps (AECI-2428)

Nothing above is reversed. One new exemption, and it covers three columns, not a table.
`claim_offers` (`DATABASE_SCHEMA.md` §8.1d, ADR 0062) is domain state. Its create, its cancel and its
claim each write an `audit_log` row in the same `db.batch`, and the daily prune writes one summary row.

**The exempt writes.** `claim_offers.opened_at`, `started_at` and `signed_in_at`. Each is set once by
a guarded `UPDATE` in `stampClaimOffer` (`apps/api/src/lib/claim-offers.ts`), from
`POST /api/claim-offers/peek` and `/start`.

**Why they are exempt.** (a) They are append-style telemetry of how far an invitation got. They hold
no decision. (b) They are invisible on every public surface, because a public answer never carries
them. Only the admin list reads them. (c) They are reproducible in effect, because a lost stamp costs
one funnel count and changes no claim, seat or offer state. The state the stamps feed is derived and
never stored.

**Why the rest audits.** Making, cancelling and using an offer changes what an address may do. Those writes are `claim_offer.created`, `.cancelled` and `.claimed`.

**What would end the exemption.** Any code that reads a stamp to decide who may claim. The offer's
live test reads `expires_at`, `cancelled_at` and `claimed_at` only.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.1 and `CODE_REVIEW_EXEMPTIONS.md` EX-002 name the
writer. `claim_offers` is not on the consolidated list above, because the table audits.

## Amendment 2026-12-15: the classification-day ledger (AECI-940)

Nothing above is reversed, and no new class is added. `page_view_classification_days`
(`DATABASE_SCHEMA.md` §9.7a) is derived bookkeeping and passes the three-part test the way
`page_view_product_daily_builds` does.

**The table.** One row per UTC day and classifier version that has `page_view_classifications`
rows, holding the latest `evaluated_at` among them. The traffic classification writer
(`apps/api/src/lib/traffic-classification-writer.ts`) upserts it in the same `db.batch` as each
chunk of classification rows. A one-time ops backfill fills older days.

**Why it is exempt.** (a) Every row is computed from `page_view_classifications`, already in D1, and
the writer re-derives it from the stored rows, never from its own clock. (b) No public surface reads
it. `latestVersionPerDay` reads it for the admin overview and the digests, and the operator
Performance tab will read it through the same function. (c) It is reproducible: deleting every row puts each day back on the reader's scan fallback, and
the backfill rebuilds it.

**The scheduled `DELETE` is not exempt.** The 03:00 prune deletes a ledger row in the same batch as
the last classification row of its day and version. It rides that run's one `retention.pruned` row,
as its own entry in `metadata.tables`.

**What would end the exemption.** A public surface reading it, or an operator action editing a row.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.1 lists the table, `CODE_REVIEW_EXEMPTIONS.md` EX-002
names the writer, and the consolidated list in the 2026-10-29 amendment carries it.

## Amendment 2026-12-15: the search-console per-URL tables (AECI-936)

Nothing above is reversed, and no new class is added. Four tables join the consolidated list:
`search_console_daily`, `search_console_url_status`, `search_console_query_windows` and
`search_console_pulls` (`DATABASE_SCHEMA.md` §9.20 to §9.23, migration `0161`).

**The tables.** What Google Search Console and Bing Webmaster Tools report per URL: daily
impressions, clicks, CTR and position; the latest index state; the per-window query aggregate; and a
ledger of which days were pulled. No production code writes them yet. The Google per-page pull
(AECI-936b) and the Bing lane (AECI-938) are the planned writers.

**Why they are exempt.** The three data tables pass the four legs of the 2026-11-24 route, an
operator-only reading of an external system. (1) They are not domain state. (2) Only the operator
reads them while no vendor surface does (see below). (3) The engine is the record. The entity
columns are our only addition, and they are derived from the URL and the slug tables, so the
resolver can rebuild them. (4) Nothing deletes from them. A URL or day the engine did not return
writes no row. The pull ledger is run bookkeeping like `job_runs`. Its `rows = 0` records that a
pull returned nothing, which is a fact about our run, not a value written for the engine.

**What would end the exemption.** Leg (2) reads "only an admin screen or an operator email". The
vendor Performance page (AECI-2499, the handoff) would read these tables. That is not public, but it
is not operator-only either, so the handoff re-runs this test before it ships. An operator edit
through the app, or a delete path, also fails a leg and audits in the same `db.batch`.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.1 lists the tables. `CODE_REVIEW_EXEMPTIONS.md`
EX-002 names the writer when AECI-936b builds one. The consolidated list in the 2026-10-29
amendment carries them.

**As built (AECI-936 PR 2).** The Google writer is `apps/api/src/lib/search-console-pages.ts`. It
writes `search_console_daily`, `search_console_query_windows`, `search_console_pulls` and
`search_console_window_pulls`. EX-002 lists it. Two things changed in review, recorded below.

**A fifth table, the window ledger.** `search_console_window_pulls` (`DATABASE_SCHEMA.md` §9.24,
migration `0162`) is to `search_console_query_windows` what `search_console_pulls` is to
`search_console_daily`: one row per window whose pull completed. It is run bookkeeping like
`search_console_pulls` and joins the consolidated list on the same reasoning.

**A re-pull replaces, so leg (4) is narrowed.** Leg (4) above said nothing deletes from these
tables. The writer now deletes a day's or a window's rows, and its ledger row, in the first batch of
the pull that writes them again. Without it, a URL Google stopped reporting for a day would keep its
old row, and a day re-pulled after Google moved impressions between two forms of a URL would count
them twice. This is the `page_view_product_daily` rebuild's delete, not a retention delete, so it
writes no `retention.pruned` row. Two differences from that rebuild, and why they do not end the
exemption. (a) The delete and the re-insert can span batches. A crash between them leaves the day
with no ledger row, which every reader treats as unavailable, and the next run pulls it again. (b) The
source is the engine, not D1. The writer only re-pulls a day or window inside Google's history
(`SCP_GOOGLE_HISTORY_DAYS`), so whatever a crash removes, the engine still holds and the next run
restores. No path deletes a row that cannot be pulled back. A delete outside a re-pull, or a re-pull
of a day past Google's history, would fail leg (4) and must audit.

**Chris's ruling, 2026-12-16: delete-and-replace is accepted, on two conditions.** He accepted the
narrowed leg (4) above. The conditions are what make it acceptable. AECI-936 built both.

1. **A strong ability to fix and re-run.** `ops:search-console-repull` re-pulls a day range, one
   or more query windows, or everything since the floor. It sends one message, and the consumer
   runs it through the cron's own code as `phase: 'repull'`. So a re-run has the same replace
   semantics, ledger order, budgets and Queue chain as the Sunday run. It writes
   `source = 'repull'`. `GET /api/admin/seo/search-console-pulls` lists every day and window since
   the floor with its ledger state, and each hole with the command that pulls it. A hole a crash
   left between the delete and the ledger row is visible there and fixed with one command. The
   operator steps are `docs/runbooks/alerts.md` "Re-pull Search Console days or windows". The
   script is the repo's existing re-run pattern (`ops:backfill-traffic-classifications`). An admin
   button waits on `ADMIN_PANEL_SPEC.md` §13 D8, because starting a job is a state-changing write.
2. **A failure is a major problem, never silent.** Any run short of clean records `job_runs`
   `failed`, so the `cron-job-failed-alert` email goes out the same day. Its reason names the days
   and windows not written and the re-pull command. Three `error` data-quality checks, the highest
   severity for data jobs, page through the `data-quality-error` alert: `search_console_pull_missed`,
   `search_console_stale` and `search_console_gaps`. One more guard narrows the delete: an empty
   answer for a final day or window that holds rows keeps the old rows and reports `emptied`.

The ruling changes no leg of the exemption. A re-pull deletes only what the engine still holds, as
above. The re-run script and the gap read write nothing of their own.

**As built (AECI-937, 2026-12-23).** The Google writer of `search_console_url_status` is
`apps/api/src/lib/search-console-urls.ts`, and EX-002 lists it. The write class does not change. It
upserts one row per page Google answered and never deletes, so it does not use the narrowed leg (4).
Its readers are an admin endpoint and a function no route calls yet, so leg (2) holds.

## Amendment 2026-12-16: the outbound click totals (AECI-940)

Nothing above is reversed, and no new class is added. Two tables join the consolidated list:
`outbound_click_daily` and its day ledger `outbound_click_pulls` (`DATABASE_SCHEMA.md` §9.25 and §9.26,
migration `0163`).

**The tables.** Daily totals of the consented PostHog event `external_link_clicked`, by source page,
link owner, link origin and link purpose, and a ledger of which UTC days are stored. A GitHub Actions
job asks PostHog and posts a day to `POST /api/internal/outbound-clicks/day` (`API_CONTRACTS.md`
§6.12b). The writer is `apps/api/src/lib/outbound-clicks.ts`.

**Why they are exempt.** They pass the four legs of the 2026-11-24 route, an operator-only reading of
an external system. (1) They are not domain state. (2) Only the admin Insights tab reads them. (3)
PostHog is the record. The export can rebuild any day, and the entity columns are derived from ids
the event carries. (4) A post replaces its own day, as the search-console pulls do. The ledger is run
bookkeeping like `job_runs`: its `rows = 0` is a fact about our run.

**The prune.** Rows older than 730 days go in the first batch of each ingest write, ledger first. It
is a retention delete, and the 2026-08-12 rule says a scheduled delete is never exempt. This one is
not a cron, and it writes no `retention.pruned` row. That is a deliberate default, not a ruling. The
rows are a copy of an external reading, the day replace already deletes in the same place, and a
total must not outlive the events it counts. If Chris wants the prune on the 03:00 retention job, it
moves there with its row.

**What would end the exemption.** Leg (2). The vendor Performance page (AECI-2499, the handoff) would
read these tables. That is not public, but it is not operator-only either, so the handoff re-runs this
test before it ships. An operator edit through the app, or a delete outside a re-post and the prune,
fails a leg and audits in the same `db.batch`.

**Where it is recorded.** `STAGE_1_SPEC.md` §26.1 lists the tables. `CODE_REVIEW_EXEMPTIONS.md` EX-002
names the writer. The consolidated list in the 2026-10-29 amendment carries them.

## Amendment 2026-12-23: the Google inspection ledger (AECI-937)

Nothing above is reversed, and no new class is added. One table joins the consolidated list:
`google_inspection_usage` (`DATABASE_SCHEMA.md` §9.27, migration `0164`).

It counts our own requests to Google's URL Inspection API, by hour and by job. It is run bookkeeping,
like `job_runs`: no user or operator writes it, it says nothing about the catalog, and only the two jobs,
an admin read and an operator script read it. The same migration adds `last_failed_at` to
`search_console_url_status`, which is exempt already. Nothing deletes from either.
`CODE_REVIEW_EXEMPTIONS.md` EX-002 lists the writer, `lib/google-inspection-budget.ts`.
