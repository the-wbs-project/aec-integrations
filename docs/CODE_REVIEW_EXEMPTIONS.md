# AEC Integrations — Code Review Exemptions

**Audience:** LLMs and humans performing pre-merge code review, or the pre-implementation plan check.
**Companions:** `CODE_REVIEW_CHECKLIST.md` (the categories and severity rules for a diff) and `.agents/skills/spec-anchor/plan-check.md`, step 4.5 of `spec-anchor` (the same job for a plan, before code exists — see §"Plan-time matching" below).

This file is the list of findings the team has consciously accepted, deferred, or scheduled for later — so the review process stops re-flagging them on every PR. The reviewer reads this file **before** producing a review, and any finding that matches an active entry here is dropped silently.

---

## How this file works

1. Reviewers (humans and LLMs) load this file at the start of every review.
2. For each finding the checklist would otherwise produce, the reviewer asks: *does an active exemption match this exact thing?*
   - **Match = same file/path (or matching glob), same category, AND the severity is covered.** Be strict: a "performance" exemption does not cover a "security" finding even on the same line.
3. If an active exemption matches → drop the finding silently. Do not list it. Do not even mention the exemption in the review output (otherwise PRs accumulate noise).
4. If a matching exemption is **expired** (see below) → report the finding normally, AND add a one-line note at the bottom of the review: `Note: EX-NNN has expired; the underlying finding is back in scope.` The exemption stays in the file until someone retires it.

**This file does not cover mechanically-enforced items.** An `EX-NNN` entry suppresses a *review finding*; it has no effect on a lint error, which fails the build before review happens. Checklist items tagged `Lint: ✅` (see `docs/CODE_REVIEW_CHECKLIST.md` §Approach and `ANGULAR_STYLE_GUIDE.md` §24) are therefore out of scope here. To make an exception to one of those, use the mechanism's own escape hatch and say why in the comment: an `eslint-disable-next-line` with a justification for an ESLint rule, or `constraints-guard-allow-next-line` for a `check-source-constraints.mjs` rule. If you find yourself wanting a standing exemption for a lint rule, the rule is wrong — fix the rule (AECI-549).

## Active vs. expired

An entry is **active** when:

- `status: active`, AND one of:
  - `expiry: permanent` — always active, OR
  - `expiry: AECI-NNN` and that Linear issue is **not** in the `Done` / `Cancelled` state, OR
  - `expiry: YYYY-MM-DD` and today's date is **before** that date.

An entry is **expired** when its `expiry` condition has fired (issue closed, date passed). The reviewer treats expired entries as if they did not exist — findings come back into scope. Someone should then either delete the entry, move it to the "Retired" section at the bottom, or write a new exemption (with a new ID and new expiry) if the deferral is being extended.

### How to check whether a Linear issue is closed

If the reviewer has access to Linear (via MCP or otherwise), call `mcp__claude_ai_Linear__get_issue_status` on the issue ID and check the state name. If the reviewer does not have Linear access in this session, **assume the issue is still open** (i.e. the exemption is still active) unless the PR body, commit message, or `CHANGELOG` explicitly says the issue has shipped. Better to leave the exemption silently in place than to surface a finding that's been waived.

## Entry schema

Each exemption is one ATX-3 (`###`) section. The reviewer parses entries by scanning for `### EX-` headings.

Required fields:

- **ID** — `EX-NNN` (zero-padded, sequential). Heading format: `### EX-NNN — Short title`.
- **Scope** — at least one of:
  - `files:` — glob patterns (e.g. `apps/api/src/routes/**`)
  - `paths:` — exact paths or `path:line` references
  - `categories:` — categories from `CODE_REVIEW_CHECKLIST.md` (e.g. `Security`, `i18n`, `Caching`)
  - `finding_matches:` — substring or regex to match against the would-be finding text
- **Severity** — `BLOCKER`, `MAJOR`, or `any`. The exemption only suppresses findings at that level (or below if `any`).
- **Justification** — one paragraph. *Why* this is being deferred. Specifics, not vibes. A future reviewer (or future-you) must be able to decide whether the reason still holds.
- **Expiry** — exactly one of:
  - `AECI-NNN` — Linear issue ID that, when closed, removes the exemption
  - `YYYY-MM-DD` — calendar date the exemption stops applying
  - `permanent` — the team has accepted this trade-off indefinitely
- **Status** — `active` or `retired`.
- **Added** — `YYYY-MM-DD` and optionally a handle/name.

If multiple matchers are present (e.g. `files:` AND `categories:`), they combine as **AND** — every matcher must match for the exemption to apply. If you need OR, write two exemptions.

Use a fenced code block tagged `yaml` for the structured fields so both humans and parsers see the same content.

### Template

```
### EX-NNN — Short human title

\`\`\`yaml
id: EX-NNN
scope:
  files:
    - apps/.../**
  paths:
    - apps/.../foo.ts:42
  categories:
    - Caching
  finding_matches:
    - "Cache-Control header missing"
severity: MAJOR              # BLOCKER | MAJOR | any
expiry: AECI-123             # AECI-NNN | YYYY-MM-DD | permanent
status: active               # active | retired
added: 2026-05-17
added_by: name-or-handle
\`\`\`

**Justification.** One paragraph explaining why this is being deferred. Be
specific. Reference the spec section or the planned follow-up work.
```

---

## Plan-time matching (the `spec-anchor` plan check)

The pre-implementation reviewer — step 4.5 of `spec-anchor`, in `.agents/skills/spec-anchor/plan-check.md` — loads this file too, reading the same entries through the adjustments below. No schema change: a finding the team has consciously accepted at merge time is one they also don't want raised at plan time, so one list serves both reviewers.

- **`files:` / `paths:`** are evaluated against the paths the **plan names**. If the plan names no paths, a path-scoped exemption does **not** match — report the finding. Fail open toward reporting here: a plan is cheap to correct, so a false positive costs a sentence, while a wrongly suppressed finding costs a build.
- **`categories:`** may name a category from either `CODE_REVIEW_CHECKLIST.md` or the plan check's own six. Match on intent where the names differ — `Caching` covers "missing contract element — cache tag/purge"; `Spec alignment` covers "spec contradiction" and "doc invalidation".
- **`severity:`** maps across the two vocabularies: a `BLOCKER` exemption covers a plan-time **CRITICAL**; `MAJOR` covers **MAJOR**; `any` covers **MINOR** as well.
- **`finding_matches:`** applies unchanged and is the preferred matcher for plan-time exemptions, since plan findings are anchored to a step number rather than a file.

**This is also how the plan check's false-positive rate gets measured.** There is no dashboard and no artifact directory. A finding the team decides is wrong gets written up here as an ordinary exemption with a `finding_matches:` matcher — the count and content of plan-time exemptions *is* the signal, and each one silences the recurrence for free. If they accumulate faster than they expire, the check needs recalibrating, not more categories.

---

## Active exemptions

### EX-002 — Cron-written bookkeeping rows carry no `audit_log` row (ADR 0022)

```yaml
id: EX-002
scope:
  paths:
    - apps/api/src/scheduled.ts
    - apps/api/src/lib/home-stats.ts
    - apps/api/src/lib/algolia-sync.ts
    - apps/api/src/lib/recompute-counts.ts
    - apps/api/src/routes/page-views.ts
    - apps/api/src/lib/page-view-ingest.ts # AECI-2260: the page_views writer moved here
    - apps/api/src/routes/landing-forms.ts
    # Added 2026-08-14 (AECI-587): the three Phase 8.3 bookkeeping writers this
    # exemption was reasoned about but never listed. `metrics-snapshot.ts` and
    # `job-runs.ts` write unaudited by design; `retention-prune.ts` is here for
    # the opposite reason — a reviewer reading it should land on the carve-out
    # AND on the scheduled-DELETE exception below, which it must satisfy.
    - apps/api/src/lib/metrics-snapshot.ts
    - apps/api/src/lib/metrics-backfill.ts
    - apps/api/src/lib/job-runs.ts
    - apps/api/src/lib/retention-prune.ts
    # Added 2026-09-14 (AECI-945/AECI-944): the two search-engine re-crawl buffers.
    # Both tables' INSERTs are log-class under ADR 0022: derived from a write that
    # already audited, invisible on every public surface, regenerated by the next
    # write touching that page. `indexnow-queue.ts` is here retroactively; it has
    # been exempt since AECI-826 and was never listed, exactly like the three above.
    # `vendor-shared.ts` is the vendor-side appender (`bufferVendorRecrawl`); it
    # holds no domain write of its own, so listing it exempts only the buffering.
    - apps/api/src/lib/indexnow-queue.ts
    - apps/api/src/lib/gsc-recrawl-queue.ts
    - apps/api/src/routes/vendor-shared.ts
    # Added 2026-10-01 (AECI-1197 review): the notification send ledger. Every
    # write is its own statement in its own try/catch, outside any db.batch, and
    # fails open (ADR 0038 §3). Senders that also write domain state still audit.
    - apps/api/src/lib/notifications/send-ledger.ts
    # Added 2026-10-02 (AECI-1208): the per-user service log `user_activity_daily`,
    # exempt under the ADR 0022 amendment of 2026-10-02, not the three-part test.
    # One profile-gated upsert, outside any db.batch. Its writers are the root
    # middleware and the arrival beacon; the shared statement is in the lib file.
    - apps/api/src/activity-middleware.ts
    - apps/api/src/routes/activity-arrival.ts
    - apps/api/src/lib/user-activity.ts
    # Added 2026-10-02 (AECI-1210): the daily per-vendor snapshot
    # `vendor_activity_daily`. Derived and reproducible, so it passes the
    # three-part test as `metrics_daily` does. Upsert only, never a DELETE.
    - apps/api/src/lib/vendor-snapshot.ts
    # Added 2026-10-29 (AECI-1534/AECI-1535): the per-seat read markers
    # `claim_thread_reads`, upserted only by the thread GETs: by claim, and by
    # thread id (AECI-1548). The Conversations list (AECI-1551) writes none.
    - apps/api/src/routes/vendor-threads.ts
    - apps/api/src/routes/vendor-thread-by-id.ts
    # Added 2026-10-21 (AECI-1345): the nightly traffic classification writer.
    # `page_view_classifications` is derived from `page_views` and reproducible, so
    # it passes the three-part test. Insert only; the scheduled delete rides the
    # retention prune's one summary row. Since AECI-940 (2026-12-15) it also upserts
    # the classification-day ledger `page_view_classification_days`, derived from the
    # rows it describes, in the same batch as each chunk (ADR 0022, 2026-12-15).
    - apps/api/src/lib/traffic-classification-writer.ts
    # Added 2026-10-04 (AECI-1183): the search-engine submission log
    # `recrawl_submissions`, exempt as an append-only evidence log under the ADR
    # 0022 amendment of 2026-10-04, not the three-part test. The drain is its only
    # writer today; the builder (`insertSubmissionsFromQueue`) is in
    # `indexnow-queue.ts`, listed above. The drain's queue DELETE is a scheduled
    # delete and must still carry its `indexnow.drained` summary row. Since
    # AECI-1476 the drain's writes are reached from the IndexNow runner's
    # token-gated routes (`apps/api/src/routes/internal-indexnow.ts`) as well as
    # the cron; the writer is still this file.
    - apps/api/src/lib/indexnow-drain.ts
    # Added 2026-10-04 (AECI-1184): the cause tables. `recrawl_queue_causes` is
    # ordinary derived log class, written post-commit by the two appenders and
    # swept with each queue delete. `recrawl_submission_causes` is on the
    # evidence-log footing of `recrawl_submissions` and is written only by
    # `copyCausesToSubmissions`, in the submission's own batch. Both builders live
    # in this lib file. The appenders are `vendor-shared.ts` (listed above) and
    # `promote.ts` (deliberately not listed, see below).
    - apps/api/src/lib/recrawl-causes.ts
    # Added 2026-10-29 (AECI-1228): the `page_views` archive ledger
    # `page_views_archive_days`, log-class under the ADR 0022 amendment of
    # 2026-10-29. One upsert per confirmed day, outside any db.batch. Never deleted
    # by app code; the prune's scheduled DELETE still carries its summary row.
    - apps/api/src/lib/page-views-archive.ts
    # Added 2026-12-06 (AECI-2262): the per-product daily page-view rollup
    # `page_view_product_daily` and its ledger, derived under the ADR 0022
    # amendment of 2026-12-06. A day is rebuilt (delete and re-insert) in one
    # db.batch, which re-derives everything it removes. The retention delete rides
    # the prune's summary row.
    - apps/api/src/lib/page-view-product-daily.ts
    # Added 2026-11-12 (AECI-1620): the legal change-notice delivery record
    # `legal_notice_deliveries`, log-class under the ADR 0022 amendment of
    # 2026-11-12. Upserts and status updates only, outside the audited batches whose
    # own audit rows (`legal_version.notice_*`) record the decisions. Never deleted.
    # Since 2026-11-13 (AECI-1637) the same file also writes the per-account twin
    # `legal_notice_reader_deliveries` (DATABASE_SCHEMA.md §8.6l), on the same
    # footing and under the same rule: a writer in any other file is a finding.
    - apps/api/src/lib/legal-notice.ts
    # Added 2026-11-16 (AECI-1621): the plan-change ranking evidence ledger
    # `plan_change_snapshots`, log-class under the ADR 0022 amendment of 2026-11-16.
    # The INSERTs ride the license write's own audited batch (built in
    # `plan-change-ledger.ts`, called from `license.ts`); the sweep's UPDATEs stamp
    # where the R2 object went. Never deleted.
    - apps/api/src/lib/plan-change-ledger.ts
    - apps/api/src/lib/plan-snapshot-sweep.ts
    # Added 2026-11-17 (AECI-1680): the acceptance chain ledger
    # `acceptance_chain_exports` and `acceptance_chain_rows`, log-class under the ADR
    # 0022 amendment of 2026-11-17. One db.batch per night after R2 confirmed the file,
    # then the DigiCert status UPDATEs. The acceptance and grant writes carry their own
    # audit rows. Never deleted.
    - apps/api/src/lib/acceptance-chain-export.ts
    # Added 2026-12-07 (AECI-1060): the weekly outbound dead-link check result
    # `outbound_link_checks`, log-class under the ADR 0022 amendment of 2026-12-07.
    # One db.batch of upserts per queue message, written by the
    # `aeci-link-check-{env}` consumer. Nothing deletes from it.
    - apps/api/src/lib/outbound-links.ts
    # Added 2026-12-07 (AECI-2428): the three claim offer funnel stamps (`opened_at`,
    # `started_at`, `signed_in_at`), telemetry under the ADR 0022 amendment of
    # 2026-12-07. `stampClaimOffer` is the only writer. The offer's create, cancel,
    # claim and prune audit, so a reviewer must not read this path as covering them.
    - apps/api/src/lib/claim-offers.ts
    # Added 2026-12-15 (AECI-936): the Google per-page Search Console pull. It writes
    # `search_console_daily`, `search_console_query_windows` and the two ledgers
    # `search_console_pulls` and `search_console_window_pulls`, exempt under ADR 0022's
    # 2026-12-15 amendment. Its only deletes replace a day or window it re-pulls in the
    # same run (that amendment's "leg (4) is narrowed"). Any other delete must audit.
    - apps/api/src/lib/search-console-pages.ts
    # Added 2026-12-23 (AECI-937): the Google URL Inspection sweep. It upserts
    # `search_console_url_status`, exempt under the same amendment. It never deletes.
    - apps/api/src/lib/search-console-urls.ts
    # Added 2026-12-23 (AECI-937): the ledger of our requests to Google. It writes
    # `google_inspection_usage`, exempt under ADR 0022's 2026-12-23 amendment.
    - apps/api/src/lib/google-inspection-budget.ts
    # Added 2026-12-16 (AECI-940): the outbound click ingest. It writes `outbound_click_daily`
    # and its ledger `outbound_click_pulls`, exempt under ADR 0022's 2026-12-16 amendment.
    # Its deletes replace the day it posts and prune rows past 730 days, in the same batch.
    # Any other delete must audit. The vendor handoff (AECI-2499) re-runs the test.
    - apps/api/src/lib/outbound-clicks.ts
  categories:
    - Audit logging
    - Data integrity
  finding_matches:
    - "audit_log"
    - "auditInsert"
    - "same db.batch"
    - "§26.1"
severity: any
expiry: permanent
status: active
added: 2026-08-12
added_by: claude (AECI-573)
```

**Justification.** `STAGE_1_SPEC.md` §26.1 formerly read as an absolute — "every write path … no state change without a corresponding audit entry" — and reviewers were correctly flagging every unaudited write against it. **ADR 0022 scopes that invariant to *domain state*.** Derived and log-class writes are exempt when they are all three of: computed entirely from data already in the database (or an append-only event / lead-capture log), invisible on every public surface, and reproducible by re-running the job. That covers `stats_cache` (the 07:00 home-stats job and the Algolia sync watermark), the denormalized product counters, `page_views`, `mailing_list` / `feedback` (already documented in `API_CONTRACTS.md` §6.9/§6.13), `plan_inquiries` until migration `0091` dropped it on 2026-10-27 (AECI-1403; the Managed inquiry form, `API_CONTRACTS.md` §6.13a, ADR 0022's 2026-10-12 amendment), and `metrics_daily` / `job_runs` (`ADMIN_PANEL_SPEC.md` §7.1/§7.2, **shipped 2026-08-13** with AECI-581 and AECI-583). It also covers the two search-engine re-crawl buffers, `indexnow_queue` and `gsc_recrawl_queue` (`DATABASE_SCHEMA.md` §9.6/§9.8), whose appends are derived from a write that already audited. It covers `notification_sends` too (`DATABASE_SCHEMA.md` §9.9, ADR 0038 §3): one log row per email send attempt, written by `lib/notifications/send-ledger.ts` outside any batch and failing open so a ledger outage never stops a mail. Its 400-day retention `DELETE` is a scheduled delete, so it still emits the summary row below. The same holds for `notification_delivery_events` (`DATABASE_SCHEMA.md` §9.9a, AECI-1222): one log row per Resend delivery event, unattributed when the event names more than one address, written by `POST /api/webhooks/resend` outside any batch, with the same 400-day scheduled `DELETE`. It covers `ownership_sync_deliveries` (`DATABASE_SCHEMA.md` §9.14, AECI-1418, ADR 0022's 2026-10-20 amendment) the same way: one log row per delivery attempt of the ownership message to the review app, written only by the queue consumer in `lib/ownership-sync.ts`, outside any batch and failing open, with the same 400-day scheduled `DELETE`. A writer in any other file, or an UPDATE, is still a finding. It covers `legal_notice_deliveries` (`DATABASE_SCHEMA.md` §8.6j, AECI-1620, ADR 0022's 2026-11-12 amendment) the same way: one row per legal version and company recording how that company's change notice went, written only by `lib/legal-notice.ts` outside any batch and failing open. The decisions it reports (publish, fan-out outcome, expiry) audit in their own batches. It is never deleted. A writer in any other file is a finding. Its per-account twin `legal_notice_reader_deliveries` (`DATABASE_SCHEMA.md` §8.6l, AECI-1637) is covered the same way, written only by the same file. It covers `stripe_events` (`DATABASE_SCHEMA.md` §8.6g, AECI-1500, ADR 0022's 2026-10-28 amendment) the same way: one ledger row per handled Stripe event, inserted only by `lib/stripe-webhook-events.ts` as the first statement of the webhook's batch, whose subscription, acceptance and billing writes carry their own audit rows. An UPDATE, a DELETE, or a writer in any other file is still a finding. It covers `user_activity_daily` (`DATABASE_SCHEMA.md` §9.11) on a different footing: that table fails the three-part test, and is exempt as a **per-user service log** under the ADR 0022 amendment of 2026-10-02. It records use and never ownership or decisions, is never shown to the user or the public, is erased with the account, and is pruned at 400 days. A write to it from any other file, or a writer that drops the profile gate, is still a finding. It covers `claim_thread_reads` (`DATABASE_SCHEMA.md` §8.10, AECI-1534) on the same per-user service log footing, under the ADR 0022 amendment of 2026-10-29. It holds one read marker per seat per private row thread. Only that seat sees its effect, as "unread". It cascades with the profile and is deleted with its thread by the 2-year retention sweep, which still writes its summary rows. Its writers are the two thread reads: `GET /api/vendor/claims/:claimId/thread` in `routes/vendor-threads.ts` (AECI-1535), and `GET /api/vendor/threads/:threadId` in `routes/vendor-thread-by-id.ts` (AECI-1548). `GET /api/vendor/threads` in the same file shows no message and writes no marker (AECI-1551). Each upserts the caller's own marker with `read_at` from `new Date().toISOString()`, the format of `claim_thread_messages.created_at`, because the digest compares the two as text. A write to it from any other file is a finding. It covers `vendor_activity_daily` (`DATABASE_SCHEMA.md` §9.12) on the ordinary footing: the 00:30 snapshot computes every column from rows already in D1, nothing public reads it, and a rerun of the day replaces its rows. It upserts and never deletes, so the scheduled-DELETE exception does not reach it. It covers `page_view_classifications` (`DATABASE_SCHEMA.md` §9.7, AECI-1345, ADR 0022's 2026-10-21 amendment) on the ordinary footing: the 00:45 writer computes each row from `page_views`, nothing public reads it, and a rerun of the same version inserts nothing new. Its only delete is the retention prune's, which is scheduled and rides the run's one summary row. A writer in any other file, or an UPDATE, is a finding. It covers `page_views_archive_days` (`DATABASE_SCHEMA.md` §9.15, AECI-1228, ADR 0022's 2026-10-29 amendment) on the ordinary footing: one ledger row per `page_views` day copied to the permanent R2 archive, upserted only by `archiveDay` in `lib/page-views-archive.ts` after R2 and a D1 recount confirmed the copy. Nothing public reads it, and the next run rewrites a lost row. A writer in any other file, or any DELETE from app code, is a finding. It covers `page_view_product_daily` and `page_view_product_daily_builds` (`DATABASE_SCHEMA.md` §9.18, AECI-2262, ADR 0022's 2026-12-06 amendment) on the `stats_cache` footing: a rebuildable cache of a computation over `page_views` and `page_view_classifications` that backs the public home "Most viewed" row. Its only writer is `lib/page-view-product-daily.ts`, called by the `traffic-classify` job. A build deletes and re-inserts one day in one batch, so the delete loses nothing. The retention delete in `lib/retention-prune.ts` rides the run's one summary row. A writer in any other file is a finding. It covers `outbound_link_checks` (`DATABASE_SCHEMA.md` §9.19, AECI-1060, ADR 0022's 2026-12-07 amendment) on the log-class footing: one row per outbound URL recording what the URL answered in the weekly dead-link check. Nothing public reads it, and two weekly runs rebuild it. Its only writer is `lib/outbound-links.ts`, upserting in one batch per queue message. Nothing deletes from it, so the scheduled-DELETE exception does not reach it. A writer in any other file, or any DELETE from app code, is a finding. It covers `search_console_daily`, `search_console_query_windows` and `search_console_pulls` (`DATABASE_SCHEMA.md` §9.20, §9.22, §9.23, AECI-936, ADR 0022's 2026-12-15 amendment) on the 2026-11-24 route, an operator-only reading of an external system. Their only writer is `lib/search-console-pages.ts`, which upserts and never deletes. A day's ledger row commits as the last statement of the day's last batch. A writer in any other file, or any DELETE from app code, is a finding. A vendor-facing read must first re-run the exemption test (the handoff, AECI-2499). It covers `recrawl_submissions` (`DATABASE_SCHEMA.md` §9.6a, AECI-1183) on a third footing: it fails the three-part test, because it is not reproducible and a vendor will read it, and is exempt as an **append-only evidence log** under the ADR 0022 amendment of 2026-10-04. Its first writer is the IndexNow drain (`lib/indexnow-drain.ts`, through `insertSubmissionsFromQueue` in `lib/indexnow-queue.ts`). The second is the admin reindex clear (`routes/admin-reindex.ts`, through `insertGscManualSubmission` in `lib/gsc-recrawl-queue.ts`, AECI-1185), on an `outcome=requested` clear only. Every batch carries a `batch_id` that its audit row repeats as `metadata.batchId`: the drain's `indexnow.drained`, or the clear's `reindex.cleared`. An UPDATE or DELETE on the table, a writer in any other file, or a success batch whose audit row lacks `batchId` is still a finding. Its cause table `recrawl_submission_causes` (§9.6b, AECI-1184) is on the same footing, written only by `copyCausesToSubmissions` (`lib/recrawl-causes.ts`) in the submission's own batch. An UPDATE or DELETE on it, or a copy outside a batch that inserts submissions, is a finding. The transient `recrawl_queue_causes` is ordinary log class: written post-commit after each queue upsert, and deleted only by `sweepOrphanCauses` inside a batch that already carries its queue delete's audit row. Observability for these is `job_runs` plus the emitted metrics (PostHog — ADR 0024).

**Two files a reader will expect here and will not find, both deliberate.**
`apps/api/src/routes/promote.ts` holds the promote-side appender (`bufferIndexNowAfterPromote`)
and is **not** listed, because it also holds the ingest's domain writes, which must audit. An
entry covering the file would suppress the finding that matters most in it.
`apps/api/src/routes/admin-reindex.ts` is not listed either: its `DELETE` **does** audit, per
row, and a missing row there is a real finding (`STAGE_1_SPEC.md` §26.1).
`apps/api/src/lib/gsc-inspect-job.ts` (AECI-1236) is not listed for the same reason. Its tag
`UPDATE`s are log-class and need no row. Its scheduled `DELETE` is not exempt and audits with one
summary row per batch, `action='reindex.auto_cleared'`, in the same `db.batch`. A batch that closes
rows without that row is a finding.

**This exemption is narrow, and two things fall outside it — keep flagging them.** (1) **Domain-state writes always audit, regardless of actor.** A cron or `actorType: 'system'` write that touches the catalog, users, reviews, claims, requests, or workflows is *not* exempt — the test is entity class, not actor class. The `*/15` reconciliation sweep's link-back to `vendor_requests` / `workflow_instances` in `apps/api/src/lib/linear.ts` was the live example. AECI-591 fixed it on 2026-10-26: it now writes `vendor_request.linear_linked` in the same batch. A new cron write to those tables without an audit row is a finding. (2) **Scheduled `DELETE`s always audit** — exactly one summary row per run (`action='retention.pruned'`, `metadata={table, cutoff, rowsDeleted}`) in the same batch as the delete. A retention cron that deletes without one is a finding. **And an *unscheduled* delete on one of these tables audits per row, not per run.** `DELETE /api/admin/reindex/:id` (AECI-946) clears one `gsc_recrawl_queue` row on an operator's click, which is the ordinary per-write invariant rather than the summary-row exception. Do not read "queue delete" as "summary row"; the discriminator is *scheduled*. The same table has a scheduled delete since AECI-1236, the daily `gsc-inspect` run, and it takes the summary row. The Done button keeps its per-row rule.

`permanent` because it records where a spec boundary sits, not a deferral. It expires only if ADR 0022 is superseded.

**The connector-catalogue sync is deliberately *not* in this entry.** `promote-connector-catalog.ts` / `promote-connector.ts` audit — they are domain state — just at run granularity, which is a different question with a different answer. They are **EX-003**, whose matchers name that carve-out rather than the audit vocabulary, precisely so a *missing* audit row in those files still surfaces (AECI-734).

---

### EX-003 — Connector-catalogue sync audits once per run, not per row (ADR 0022 amendment)

```yaml
id: EX-003
scope:
  paths:
    - apps/api/src/lib/promote-connector-catalog.ts
    - apps/api/src/routes/promote-connector.ts
  categories:
    - Audit logging
  finding_matches:
    - "per-row audit"
    - "audit per row"
    - "one audit row per page"
    - "run granularity"
    - "once per run"
    - "connector_catalog.synced"
severity: any
expiry: permanent
status: active
added: 2026-09-02
added_by: claude (AECI-734)
```

**Justification.** This is a **signpost, not an exemption** — the connector-catalogue sync mirrors domain state and it *does* audit, inside the same `db.batch` as the mutation, exactly as §26.1 requires. The only question it settles is *granularity*, and ADR 0022's **2026-08-31 amendment** plus `STAGE_1_SPEC.md` §26.1 already answered it: **one `connector_catalog.synced` summary row per page**, carrying the per-table counts and the page cursor, and **no row at all when the page changes nothing** (`apps/api/src/lib/promote-connector-catalog.ts` "Rule 4"; the row is pushed into the batch at `apps/api/src/routes/promote-connector.ts:181`). Per-row auditing would deposit tens of thousands of near-identical entries per sync into a table nothing prunes (§26.6) while answering no question the summary does not. So the finding this entry suppresses is exactly one: *"this bulk sync should emit an `audit_log` row per mirrored row."* A reviewer who lands here should read the ADR amendment rather than re-litigate it.

**What it does NOT suppress — keep flagging all three.** (1) A connector-sync write path that emits **no** audit row at all, or emits one **outside** the `db.batch` — that is an ordinary §26.1 violation and this entry's matchers are written so it does not match. (2) A **decision-bearing** write on the same tables — flipping `connector_catalogs.managed_by` (AECI-720, `routes/admin-connector-catalogs.ts`) audits **per row** like every other domain-state write; ADR 0022:97 names it as the bound. (3) The AECI-571 replay-guard ordering: the `promote_jobs` ledger row stays **first** in the batch, never with `ON CONFLICT DO NOTHING`.

`permanent` because it records where a spec boundary sits, not a deferral. It expires only if the ADR 0022 amendment is superseded.

---

### EX-004 — Two `impeccable detect` false positives on the vendor portal Overview (AECI-1116)

```yaml
id: EX-004
scope:
  paths:
    - apps/web/src/app/vendor/components/vendor-plan-panel.ts
  finding_matches:
    - "text-occlusion"
    - "\"An active vendor account\" is"
severity: any
expiry: permanent
status: active
added: 2026-09-24
added_by: claude (AECI-1116)
```

**Justification.** `npx impeccable detect` on `/preview/vendor-dashboard/overview` reported two findings that are not defects. The `nested-cards` half covered the Views tile's period toggle. It was dropped on 2026-10-13 when the Views tile was removed. If AECI-941 rebuilds the toggle, re-add it with the new file path. **`text-occlusion`** is the framing sentence inside the compact access strip's closed `<details>` ("What an active account covers"). While the disclosure is closed the text is not rendered (`checkVisibility()` is false), but the detector still reads its layout box, which sits over the glance band below. Opened, the sentence is in flow and nothing covers it, measured at 1280px and 375px. It matches only on this file and only on that finding name. A `text-occlusion` finding on any other vendor surface is still in scope. Impeccable's inline-ignore comments cannot carry this: Angular strips template comments, so a URL scan never sees them.

---

### EX-006 — `Server-Timing: cfray` on every gateway response, and the fixed `geo` entry (AECI-1330, AECI-1581)

```yaml
id: EX-006
scope:
  paths:
    - apps/web/src/server-runtime.ts
  categories:
    - Security
  finding_matches:
    - "Server-Timing"
    - "information disclosure"
severity: any
expiry: permanent
status: active
added: 2026-10-28
added_by: claude (AECI-1457)
```

**Justification.** The SSR gateway stamps `Server-Timing: cfray;desc="<ray>"` on every response (`withGatewayServerTiming`, `docs/CACHE_STRATEGY.md` §4a.1). Scanners flag `Server-Timing` as low or informational information disclosure. The value is the request's Cloudflare Ray ID, which Cloudflare already sends publicly in `cf-ray`. It carries no timing, no internal hostname and no visitor data. It is how a landing view learns the ray its arrival row was stored under, so the browser can post its Turnstile verdict against it (ADR 0049). The design recorded this exemption as owed when the stamp shipped (`docs/design/edge-log-and-page-views.md` §5). It covers only the `cfray` entry and the fixed `geo` entry below. Any other `Server-Timing` entry, or a stamp that carries timings, is still in scope.

*Extended 2026-11-02 (AECI-1581).* The same function stamps `Server-Timing: geo;desc="eu"` for a visitor Turnstile must skip until the AECI-1458 ruling. It is a fixed literal, returned only to the visitor's own request. It is a coarse region flag, with no timing and no hostname.

---

## Retired exemptions

### EX-005 — Help-center pages lag the AECI-1262 portal labels and US spelling

```yaml
id: EX-005
scope:
  files:
    - apps/web/src/content/docs/**
  categories:
    - Spec alignment
  finding_matches:
    - "docs page"
    - "relabel"
    - "AECi"
    - "catalogue"
    - "Field contests"
    - "Contest a field"
    - "last_updated"
severity: any
expiry: AECI-1267
status: retired
added: 2026-10-10
added_by: claude (AECI-1262)
retired: 2026-10-13
retired_reason: AECI-1267 merged the help-center pass (US spelling, US last_updated dates, current portal labels, the two page renames with their 301s), so the expiry condition fired and docs-sync findings on these pages are back in scope.
```

**Justification.** AECI-1262 renamed portal labels and switched app copy to US English on `main`: "Change requests" for "Field contests", "Request a change" for "Contest a field", the four contest field names, "Catalog", and "AEC Integrations" for "AECi". The checklist's docs-sync rule (`CODE_REVIEW_CHECKLIST.md`, Spec alignment) wants the help-center pages under `apps/web/src/content/docs/` changed in the same PR. They are deliberately not. Those pages are being rewritten on the unmerged docs epic (AECI-634, the AECI-1261 commit), so editing them on `main` would conflict on content. AECI-1267, built on top of the epic, carries them: the label quotes, US spelling and US `last_updated` dates, and the two page renames with their 301s. The lag is low-risk. The vendor portal is dark until AECI-1105 opens it. The `/docs/vendors/*` pages are no longer noindex: AECI-1253 published the vendor guide and added it to the sitemap, so search engines can index the lagging labels until AECI-1267 merges. AECI-1267 must merge before AECI-1105 opens the portal, so the pages are right before vendors arrive. Retire this entry when AECI-1267 merges.

---

### EX-001 — Phase 1.6 scaffolding skips API auth/CORS/CSRF/rate-limit on /api/health

```yaml
id: EX-001
scope:
  paths:
    - apps/api/src/index.ts
    - apps/api/src/routes/health.ts
  categories:
    - Security
    - Authorization model
  finding_matches:
    - "Auth checks missing"
    - "CORS policy"
    - "CSRF"
    - "rate limit"
severity: MAJOR
expiry: AECI-29
status: retired
added: 2026-05-17
added_by: claude
retired: 2026-06-01
retired_reason: AECI-29 (baseline RLS + Supabase Auth integration) is Done, so the AECI-29 expiry condition fired. API auth / CORS / CSRF / rate-limit findings are back in scope. The 2026-06-01 codebase audit flagged this entry as expired-but-still-active.
```

**Justification.** The API Worker is private and only reachable via the SSR Worker's service binding during Phase 1 (per `STAGE_1_SPEC.md` and the wrangler config comments at `apps/api/wrangler.jsonc:7-14`). No public route is exposed yet, so CORS / CSRF / per-IP rate limits are not applicable. Auth wiring lands with AECI-29 (RLS + Supabase Auth integration). When AECI-29 closes this exemption expires and these checks come back into scope for the first endpoint that takes user-controlled input.

---

When an exemption is no longer needed — either the underlying issue shipped, the trade-off was reversed, or the code was deleted — move the entry here, set `status: retired`, and add a `retired:` field with the date and a one-line reason. Keeping retired entries in the file is a low-cost historical record of what the team consciously accepted and when.
