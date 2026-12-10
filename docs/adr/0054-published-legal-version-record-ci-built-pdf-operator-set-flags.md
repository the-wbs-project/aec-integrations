# ADR 0054: A published legal version is a D1 record, its PDF is built in CI and fixed by hash, and its flags are the operator's

- Status: Accepted. Built as AECI-1688 (step 2 of the change-notice rebuild). Extended by AECI-1620 (step 3, decision 7: the notice).
- Date: 2026-11-12
- Issue: AECI-1688, AECI-1620. Counsel's Q3 answer of 2026-11-05 (what a change notice must carry). Built on AECI-1610 (upcoming versions and their pages).
- Relates to: ADR 0016 (`db.batch`), ADR 0022 (audit in the same batch), ADR 0026 (rate limits on writes); `STAGE_1_SPEC.md` §27.3 to §27.5, `ADMIN_PANEL_SPEC.md` §5.22, `DATABASE_SCHEMA.md` §8.6i, `API_CONTRACTS.md` §6.10 "Legal versions", the legal `README.md`

## Context

Counsel's Q3 answer says a change notice counts only if it names the version and its effective
date, summarises every material change, links a fixed copy of that version and attaches a copy
the customer can save. The Vendor Terms and the Managed Plan Agreement promise that. Three later
issues need one place that says a version was announced: the notice email (AECI-1620), the
acceptance screen (AECI-1677) and reader accounts (AECI-1637).

Before this change nothing recorded an announcement. The manifest (`LEGAL_UPCOMING`, AECI-1610)
says a version's text is published ahead of its date, but not that anyone decided what it means
for customers, or what file they would be sent.

## Decision

1. **A published version is a row in `legal_versions`, written once.** `POST
   /api/admin/legal-versions` from `/admin/legal` inserts it with its `legal_version.published`
   audit row in one `db.batch`. The unique `(document, version)` index makes a second publish, or
   the loser of a race, a `409`. Nothing edits or deletes a row. The version and its day are read
   from `LEGAL_AGREEMENT_UPCOMING_VERSIONS`, never typed.
2. **The PDF is built in CI and fixed by its hash.** `legal-pdf.yml` (dispatch only, from `main`
   only, behind the tier's GitHub environment) prints the version file with Playwright, with page
   JavaScript off, refuses a blank
   `effective_date`, and uploads to `UPLOADS` at `legal/<slug>/v<version>.pdf`. It refuses to
   overwrite an object that exists. The publish checks the object (present, `%PDF-`, at most
   5 MB, size checked on `head` first) and records the sha256 and size of the exact bytes it read.
   Any later reader must re-hash and compare, so a changed file is caught rather than sent. The key is
   built from code constants after the upcoming check, never from the request.
3. **The two flags are the operator's call, asked with no default.** `material` (the change is
   summarised and noticed) and `requires_acceptance` (an owner seat must accept before it applies:
   for the Vendor Terms a change to liability, indemnity, disputes or the content license; for the
   Managed Plan Agreement a material change monthly customers click to accept). Acceptance implies
   material. The page asks both as Yes/No radio groups with nothing chosen, and the confirmation
   says what each answer causes.
4. **The effective moment is 12:00 UTC on the manifest's day.** One shared helper,
   `legalEffectiveAtMs`, sets `effective_at` and measures the 30-day window. Midnight UTC is the
   evening before in the Americas, which would start a version early there and shorten the notice.
   Since the 2026-12-10 amendment the window applies to a later version only.
5. **Publishing is switched per tier.** `LEGAL_PUBLISH_ENABLED` is `"true"` on local and staging,
   `"false"` on demo and production, so a publish cannot stand in for the legal README's list of
   issues that must ship before any effective date. Demo and production stay off until that
   list has shipped. The release that sets the first effective date turns them on: once an
   effective moment passes, the acceptance screen (AECI-1677, ADR 0055) blocks vendor writes
   until an owner accepts.
6. **The publish alone sends nothing.** AECI-1688 added no email, queue message or purge.
   AECI-1620 added the notice, decision 7.
7. **The change notice (AECI-1620, 2026-11-12).**
   - **A queue, one message per company.** After a material publish commits, inside `waitUntil`,
     the route reads the audience and `sendBatch`es one `{ legalVersionId, vendorId }` message per
     company onto `aeci-legal-notice-{env}`, in chunks of 100. The same Worker consumes it. A
     non-material version enqueues nothing. Vendor Terms: every company with an unbanned seat,
     to every seat and the billing email. Managed plan: every company with a live subscription of
     any source, to the owner seats and the billing email. A grant or complimentary company gets
     it as information (ruled by Chris).
   - **The outcome is on the row.** The fan-out's result lands in `notice_enqueued_at` (set only
     when every company was queued) and `notice_vendor_count` (how many were), with a
     `legal_version.notice_queued` audit row in one batch. A failed audience read or queue send
     leaves `notice_enqueued_at` NULL with the partial count, so `/admin/legal` says the send did
     not finish.
   - **The dedupe key holds the company id.** Each address is reserved in `notification_sends`
     as `legal-terms-change:{document}:{version}:{vendorId}:{recipientHash}`. An address that is
     the billing email of two companies gets one notice per company, because each is that
     company's notice. A `failed` send releases its key and the message retries, so the retry
     reaches only the failed addresses.
   - **The hash is checked at send time.** The consumer reads the PDF once per message and
     compares its sha256 with `pdf_sha256`. A mismatch, a missing file or a missing site URL sends
     nothing and retries: an email without the fixed copy or the link would not be the notice the
     agreements promise.
   - **Never a partial company.** Seat addresses come from `fetchAuthUserEmailsResult`. An
     unavailable lookup retries the message instead of acking it with seats missing.
   - **Never after the effective moment.** The email says the current version applies until
     the date, so a message that arrives at or after `effective_at` sends nothing, is acked
     with an error log, and clears `notice_enqueued_at` with a system
     `legal_version.notice_expired` audit row, so the page shows the notice as not completed.
   - **A delivery row per company, not a counter** (review of 2026-11-12). Five consumer paths
     end before any send and so leave no `notification_sends` row, and the queue drops a
     message after its last retry, so counting ledger rows could not show who was missed.
     `legal_notice_deliveries` holds one row per version and company: `queued`, then
     `delivered`, `no_recipients`, `dropped` (with the reason) or `expired`. `/admin/legal` counts
     them and lists every company not reached by name and reason. It is log-class under ADR
     0022's 2026-11-12 amendment. `notice_vendor_count` stays, as the last fan-out's queued
     count. Second review: the upsert is sized from its measured parameter count (12 rows, 89
     of D1's 100); a fan-out whose rows could not be written reports itself incomplete; only
     the consumer's `delivered` write may replace `delivered`; a late company with no row is
     still recorded `expired`; from the effective moment every `queued` row reads as not
     reached, and before it one untouched for two hours is listed as stale; a `delivered` row
     carries `outcome_unknown` or `held_by_tier` and the page lists those companies as "to
     check".
   - **Address counts by latest outcome.** The page counts each address once, by its latest
     ledger row for the version, so a failure that a retry fixed stops counting as failing.
   - **Re-send.** `POST /api/admin/legal-versions/:id/notice` re-reads the audience and
     re-enqueues every company not yet `delivered`, then writes the outcome with a
     `legal_version.notice_resent` audit row in one batch. The keys make it safe. It is the
     recovery for a failed queue and for a message the queue dropped after three retries (no
     dead-letter queue, like every other queue here). It refuses a non-material version and one
     already in effect, and its outcome UPDATE (like the publish's) is guarded on
     `effective_at > now`, so a fan-out that ends after the moment cannot overwrite the expiry.
   - **A company on both monthly and other subscriptions** gets the monthly acceptance ask and
     one more sentence: the version applies to its other subscriptions from the next renewal or
     purchase.
   - **The copy restates the agreements and goes no further.** The Managed plan acceptance ask to
     monthly card customers says nothing about what happens without an acceptance, because that
     sentence of the agreement is being rewritten by the legal stream.

7. **A wrong PDF is fixed before publish, never after.** The run keeps the PDF as an artifact and
   names the commit, slug, version and env in its summary. The operator opens it and checks that
   the commit's upcoming file is the text the tier serves. A wrong file found before publish is
   deleted from the tier's bucket (`wrangler r2 object delete`) and the workflow re-run, because the
   workflow never overwrites. After publish the stored file is never replaced: its hash is on the
   row. A wrong published text is a new version. The commands are in the legal README.

## Alternatives rejected

- **A frontmatter flag for "published".** It would have to be edited out of the text on bump day,
  and the text must stay as published. The manifest marks a version upcoming; the row marks it
  announced.
- **Render the PDF in the Worker.** No PDF library fits the Worker's limits, and Browser
  Rendering would add a billed binding for a job that runs a few times a year.
- **One "material" checkbox, ticked by default.** An unthinking click would have recorded a
  material change. Two questions with no default force a decision on each.
- **Midnight UTC.** See decision 4.
- **Send the notice inline from the publish request** (AECI-1620). A company can hold many
  seats, each send can carry a 5 MB PDF, and a request has a connection and time budget. The
  queue spreads the work and gives retries.
- **One notice per address across companies** (the first build's key, without the company id).
  The second company's notice would never be sent, so that company would have no notice of its
  own terms.
- **Ack a message when the seat lookup is degraded** (the first build). The missing seats would
  never be told.
- **A CHECK on `document` or `expedited_reason`.** A CHECK change on D1 is a table recreate. Zod
  owns the vocabulary, the house rule for enum-like text.

## Consequences

- A version cannot be published until its file, manifest entries, deploy and PDF all exist, in
  that order (legal README "Publishing an upcoming agreement version").
- A mistaken publish cannot be undone from the page. Fixing one needs a new version, or a
  hand-run D1 statement with its own audit row.
- The PDF in R2 must never be replaced after publish. The workflow refuses, and a manual
  `wrangler r2 object put` would be caught only by a reader that re-hashes, which every reader
  of the PDF must do.
- **Extended by AECI-1689 (2026-11-12).** The row is also what lets an agreement's upcoming
  version become current at its effective moment with no deploy: the legal pages, new claims,
  checkouts and grants all switch to it then, and never without it
  (`packages/shared/src/api/legal-in-force.ts`). The pages have no database, so they learn it
  from `GET /api/legal/published`, which lists a row only once its moment has come. A publish
  still purges nothing, because every `/legal/*` TTL ends at the moment and a publish after the
  moment is refused (`docs/CACHE_STRATEGY.md` §4). The bump-day change becomes cleanup with no
  deadline. `LEGAL_PUBLISH_ENABLED` therefore also gates each agreement's first switch.
- **A published date is fixed (AECI-1689 review).** A row switches only when its moment is the
  upcoming entry's. If a commit moves the entry's `effectiveOn` after the publish, the row is in
  force nowhere: the page, the stamps and the acceptance screen all ignore it
  (`legalPublishedRowMismatched`), so the site never splits. No spec can see D1, so the guard is
  the rule in the legal README (a wrong date is a new version), the `/admin/legal` card alert and
  the `legal_agreement_date_moved` digest check.

## Amendment 2026-11-19 — the two policies publish too (AECI-1969, counsel Q68, ruling 54)

The Vendor Terms make the Listing Accuracy Policy and the Review Guidelines "part of these
terms" and promise the 30-day email before "we change these terms". Counsel's Q68 answer: a
policy change is a change to what a vendor agreed to, the site band is not that email, and a
vendor stays on the version it accepted until the change process is followed. Chris ruled to
send the email rather than narrow the clause.

1. **The policies are publishable documents on this record.** `listing_accuracy` and
   `review_guidelines` join `LEGAL_PUBLISHABLE_DOCUMENTS`. A publish is the Vendor Terms path:
   the same checks, window and expedite, and the company fan-out to the Vendor Terms audience
   (`legal-terms-change`, closing `vendor-policy`). No second path was built.
2. **Every policy version is material, and none needs acceptance.** The Vendor Terms promise the
   email for every change, and no screen asks a vendor to accept a policy. The API refuses
   either other answer, and the card asks neither question.
3. **A policy switches only once published** (`legalPolicyVersionInForce` now reads the rows, as
   the agreement rule does). It had switched on its date alone (AECI-1689).
4. **Which version a company is on.** The newest of the version its latest Vendor Terms
   acceptance recorded and each in-force published version whose notice reached it
   (`legal_notice_deliveries` `delivered`). A company the email did not reach stays on its
   earlier version. Nothing new is stored: `companyPolicyVersion` reads the two records, and the
   admin Billing tab shows the answer.

## Amendment 2026-11-20 — every agreement version is material (AECI-1977, ruling 62)

Decision 2's "material" answer no longer applies to the Vendor Terms or the Managed Plan
Agreement. The Vendor Terms promise the email "when we change these terms", and the Managed Plan
Agreement promises it to monthly subscriptions "before a new version binds". Neither names a
material threshold, and the Vendor Terms' law-or-error exception changes only the timing. So the
publish refuses `material: false` for both, the two cards ask only whether the version needs
acceptance, and every version emails. Annual subscriptions were already told by the 45-day
renewal notice. Only the Terms of Service and the Privacy Policy, which promise the email for a
material change only, keep the question. The rule is `legalDocumentAlwaysMaterial`.


## Amendment 2026-12-08 — every Managed Plan Agreement version needs acceptance (AECI-2431, ruling 91)

Decision 3's "needs acceptance" answer no longer applies to the Managed Plan Agreement. Its
"Changes to this agreement" section asks monthly customers to accept the new version in the
portal before their next charge for a material change, and since the 2026-11-20 amendment every
version of it is material. An operator who answered No published a version that bound monthly
subscriptions at the next charge with no click, which the text does not allow. Chris ruled on
2026-12-07 to keep the text and change the build. So the publish refuses
`requires_acceptance: false` for it, and its card asks no question at all. The Vendor Terms keep
the operator's choice, because only a rights-reducing change needs acceptance (ruling 25). The
rule is `legalDocumentAlwaysRequiresAcceptance`. `lib/terms-binding.ts` is unchanged: it already
holds a monthly subscription on its version until a click covers a flagged version.

## Amendment 2026-12-10 — a document's first version needs only a future date (AECI-2478, ruling 97)

Decision 4's 30-day window no longer applies to a document's first in-force version. Counsel's
Q60 answer says text in a first version is not a change, so the change clause's 30 days are not
owed. Q42 says a vendor who accepted a draft is bound by the acceptance screen, not by an email.
Chris ruled on 2026-12-10 without a new counsel question. So the publish needs only a future
moment for a first version. Every later version keeps the 30 days and the law-or-error expedite.
"First" is decided from data, never from an operator's answer (`legalPublishIsFirstVersion`). No
row of the document may name another version, whatever its moment, and no committed version of
it may have an effective day. A row is never withdrawn, so once any version is published, every
later one needs 30 days, even before the first takes effect. That side can only ask for more
notice. A first version is never expedited. When its window is short, the row records
`short_window_reason = 'first_version'` in its own nullable column (migration 0154), not in
`expedited_reason`, so no notice calls it expedited. The change notice still goes (the
2026-11-20 amendment), and `GET /api/admin/legal-versions` returns `first_version` per entry.
