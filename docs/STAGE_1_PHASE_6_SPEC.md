# Stage 1 — Phase 6 Spec (Requests & Moderation)

Sibling to `STAGE_1_PHASE_2_SPEC.md` / `STAGE_1_PHASE_5_SPEC.md`. Governs Phase 6 of the build order (`STAGE_1_SPEC.md` §16). Where this doc and §16/§12/§26.3 disagree, **this doc wins for Phase 6** (and those sections are reconciled to point here). Planned 2026-06-10; decomposed into AECI Phase 6.1–6.13.

---

## 1. Goal

The moderation-**orchestration** layer. Route incoming claim/correction requests into Linear, keep state in sync both ways, give admins a requests dashboard, surface domain-match + duplicate signals, and wire reviewer-ban management — plus a lean workflow-history audit so every moderation action is traceable in Supabase.

The forms that *create* requests already shipped (Phase 2 / AECI-128); Phase 6 builds everything that *happens after* a request lands.

---

## 2. Inputs from earlier phases — what exists (do NOT rebuild)

- **Request forms + write path** (AECI-128): `POST /api/requests/claim` and `/correction` insert `vendor_requests` rows with `status='open'`, `domain_match='pending'`, `linear_issue_id=null` — "for the Phase 6 pipeline to pick up."
- **Tables**: `vendor_requests`, `workflow_instances`, `workflow_transitions` all exist (baseline migration). `auditInsert()` (`apps/api/src/lib/audit.ts`) already supports `actorType: 'workflow'`. **Zero migrations in Phase 6.**
- **Phase 5 dependencies**: the user-session authz middleware (`requireAdmin`, AECI-196), the `/admin` route guard + shell (AECI-203), and the review-moderation queue driven off `review.status` (AECI-204). Phase 6 builds **on** the Phase 5 admin surface.
- **Contracts already specified**: `GET /api/admin/requests` (`API_CONTRACTS.md` §6.10), `POST /api/webhooks/linear` + `LinearWebhookSchema` (§6.11). The workflow tables + types are in `STAGE_1_SPEC.md` §26.2–26.4.
- **Nothing built yet**: no Linear client, no webhook, **no Slack anywhere**, no n8n wiring, no workflow-tracking code, no domain-match logic, no `/api/admin/*`, no request dedup.

---

## 3. Scope & decisions

### 3.1 In scope (Phase 6)

1. **Lean workflow tracking** — `workflow_instances` + `workflow_transitions` as an append-only history (§5).
2. **Linear integration** — issue creation on submit, the inbound webhook, site→Linear sync, a reconciliation sweep (§6).
3. **Vendor-request moderation signals** — domain-match (info only) + duplicate flags on submit (§7).
4. **Admin requests dashboard** — `GET /api/admin/requests` + resolve/reject actions + `/admin/requests` UI (§8).
5. **Reviewer ban management** — admin sets `banned_at`/`ban_reason`; "repeat offender" prompt (§9).
6. **Notifications** — Linear + email, no Slack (§10). **Observability + checkpoint** (§11).

### 3.2 Decisions locked with the PO (2026-06-10)

- **No Slack.** The moderation surface is the Linear **"Vendor Requests" project** (each request = an issue) plus Linear's **native email notifications** to the assignee, plus the admin pending badge. An **admin email** fires only on a Linear-pipeline *failure* (§6.2). No `#moderation` channel.
- **Lean workflow tracking, not a guarded FSM.** Moderation is driven off the existing `status` columns; `workflow_transitions` is an append-only history. This **relaxes `STAGE_1_SPEC.md` §26.3** ("documented state machine… invalid transitions throw") for Stage 1 — low request volume doesn't justify the machinery. The full guarded FSM can drop in later.
- **Linear issue creation on submit**, fire-and-forget via `ctx.waitUntil()`, with a reconciliation sweep + failure email as the backstop (§6).
- **domain-match is informational only.** Auto-*computed* and shown to the admin (+ the `domain-check-pending` label on mismatch), but it **never** auto-approves or auto-rejects. Admins resolve every request by hand. Corrections are **never** auto-applied — the admin edits source data in the review app and re-promotes (§7.3).

### 3.3 Out of scope (Stage 2+ / deferred)

Guarded FSM with enforced transitions; n8n; Slack; auto-approval; auto-applied corrections; vendor self-serve portal. **Deferred to Phase 7:** transactional email (the permanent home of the failure-alert email — landed in AECI-240 / Phase 7.5 on **Resend**, not Loops; see `docs/email.md`), WAF rate limits on the request endpoints, and the daily data-quality job (§23.1).

---

## 4. §12 reconciliation — n8n → Cloudflare Worker

`STAGE_1_SPEC.md` §12 ("Issue Tracking — Linear via n8n") is **superseded**. n8n is dropped (Phase 2 Spec §18.1: the form-submit-to-Linear handler is a Cloudflare Worker — fewer moving parts, versioned in-repo, observable in Datadog). **AECI-18** (the Phase-1 n8n setup, marked Done) is **abandoned for the form→Linear path** — n8n has no remaining Stage 1 use. The Worker handles Linear API auth, retries, and idempotency directly.

---

## 5. Lean workflow tracking

- **`workflow_instances`** — create one per `vendor_request` (`workflow_type` `vendor_claim` | `correction_request`) and per `review` (`review_moderation`). Store `current_state` (mirrors the entity's `status`) + `linear_issue_id` (vendor requests only — `review_moderation` has no Linear issue).
- **`workflow_transitions`** — append-only history (`from_state`, `to_state`, `actor_id`, `reason`, `metadata`), written on **every** status change and by the inbound Linear webhook (`actor_type: 'workflow'`).
- **`workflowTransitionInsert()`** batch builder, the sibling of `auditInsert()` in `apps/api/src/lib/audit.ts`. **No guarded state machine** — transitions are *recorded*, not *enforced* (Stage-1 relaxation of §26.3). Both rows forward to PostHog Logs after the batch commits (§26.5, ADR 0024).

---

## 6. Linear integration

### 6.1 Issue creation on submit

Extend the AECI-128 request handler: after the `vendor_requests` insert, create a Linear issue in the **"Vendor Requests" project** via the Linear GraphQL API — claim/correction template, body from the form fields, **`Source URL` as a Linear attachment** (renders as a clickable card), labels (`claim`|`correction`, plus `domain-check-pending` on a domain mismatch — §7.1), assignee **round-robin Chris/Bill**. Store the returned issue id on `vendor_requests.linear_issue_id` + the `workflow_instance`. Since AECI-591 that link-back is one `db.batch` carrying an `audit_log` row (`vendor_request.linear_linked`, `actor_type='system'`, `metadata.source` naming the submit handler or the §6.7 sweep). The row is guarded, so a writer that loses the compare-and-set writes none. **Idempotent** (never double-create for one request). Runs via `ctx.waitUntil()` so it never blocks the `201`. Secret: `LINEAR_API_KEY`.

> **AECI-860/861 amendment — what the issue carries, and when the email goes out.**
> §6.1's "body from the form fields" now includes three rows the form does not supply:
> **Environment** (the host of `PUBLIC_SITE_URL`), **Admin** (the `/admin/claims/:id` deep link, or
> `/admin/requests` for a correction, which has no detail route), and **Domain match** (the §7.1
> signal, which until now only ever chose a label and was never shown). All three come from
> `apps/api/src/lib/request-links.ts`, so the issue and the operator email cannot disagree about
> which deployment a request came from. The two URL rows are omitted, never faked, when
> `PUBLIC_SITE_URL` is unset.
>
> The Environment row is what makes a demo ticket recognisable as a demo ticket. That was the live
> blocker to rehearsing the claim flow off production, and the reason AECI-851 provisions
> `LINEAR_API_KEY` on production only: the board constants target the one real project, so a non-prod
> key files fixture claims as real issues.
>
> **The `claim-submitted-alert` email is now sequenced AFTER this call, not fired beside it.** Both
> used to be independent `ctx.waitUntil` calls, so the mail was composed while the issue was still
> being created and could not name it. It now chains off the returned `LinearIssueOutcome` and
> carries the permalink. Scope is `NOTIFIED_REQUEST_KINDS` (claims only, today).
>
> **AECI-1203, amended by the AECI-1197 review: at most one claim alert per request.** AECI-861
> had the §6.4 sweep re-send the mail when the sweep was what finally created the issue. Unkeyed,
> that mailed the support inbox twice for every rescued claim. AECI-1203 removed the re-send, which
> lost the only alert whenever the submit-time send failed. The review restored it under the
> submit's own send-ledger key, `claim-submitted-alert:{requestId}` (`docs/email.md`), and the same
> registry id. The ledger now decides:
>
> | Submit-time send | Sweep send after its retry creates the issue |
> |---|---|
> | `sent` | `duplicate`, no mail. Support finds the link in Linear and on `/admin/claims/:id` |
> | `unknown` (timeout or thrown call) | `duplicate`, no mail. The submit mail may be out |
> | `failed` (Resend refused it, key released) | Sent, with the issue link |
>
> The §6.4 stuck-request email covers a create that never succeeds.

> **AECI-1421 amendment: every decision closes the issue.** A claim's issue moves to Done or
> Canceled when the claim is decided on AECi, from any of its five paths (§6.5). The issue is the
> operator's to-do, so a decided claim must not leave one open.

### 6.2 Failure handling

If the Linear API call fails: the row stays `open` with `linear_issue_id=null`, an error is logged, the reconciliation sweep (§6.4) retries, and on **persistent** failure an **admin email** fires so the request is never silently lost. (Email mechanism: **Resend** — wired in AECI-240 / Phase 7.5, `docs/email.md`; fail-open, so the stuck-row visibility in `/admin/requests` + the pipeline-failure alert remain the guaranteed backstop — that alert is the Datadog monitor today and ports to a PostHog alert at **hourly** cadence under ADR 0024.)

### 6.3 `POST /api/webhooks/linear` (Linear → Site)

Per `API_CONTRACTS.md` §6.11. **HMAC-verify** the `Linear-Signature` header against the signing secret. On an issue state change, write a `workflow_transitions` row (`actor_type: 'workflow'`, metadata referencing the Linear action) and update `vendor_requests.status`. **Validate `LinearWebhookSchema` against a real captured payload** before depending on field names.

**As amended (AECI-1421, ruled 2026-11-09): the webhook never ends or reopens a claim.** For a claim it moves the status between `open` and `in_review` only. A claim that is already `resolved` or `rejected` is acked `terminal`. Done or Canceled on an undecided claim is acked `claim decided on site only`. Neither writes anything. Grant and Reject on `/admin/claims`, and the owner's Accept and Decline, are the only ways a claim ends, because only they write the seat, the invite and the claimant's email. Before this, any touch on a decided claim's open issue moved it back to `open`, and Done on an undecided claim resolved it with no seat, so Grant refused it for good. A correction keeps the full mapping, including a reopen. The ack reasons are in `API_CONTRACTS.md` §6.11.

### 6.4 Reconciliation sweep

A scheduled job (extend the existing scheduled Worker — the AECI-139 cron→queue→consumer, ADR 0013): find `open` requests with `linear_issue_id=null` older than ~N minutes → retry §6.1; alert (admin email) on persistent failures. This is the guaranteed backstop for §6.2.

> **AECI-854 amendment — the alert has two channels with two cadences.** "Alert on persistent
> failures" above is implemented as: the `aeci.linear.reconcile.persistent_failure` count plus a
> `level:error` log on **every** sweep (unthrottled — this is the guaranteed backstop the paragraph
> means), and the operator **email** only when a row crosses an age band (60 min, 6 h, then daily).
> Unthrottled the email sent 96 identical messages a day per stuck row, sharing a Resend account with
> the Supabase magic-link sender, so a long outage was a sign-in hazard. The email also now carries
> the **cause** — `createLinearIssueForRequest` returns a reason instead of `void`, so `no_api_key`,
> `graphql_error` and the rest reach the operator instead of "still failing after retries". That
> wording was additionally false for a row the sweep could not rebuild, which is skipped and never
> retried. Constants and the band predicate live in `apps/api/src/lib/reconciliation-sweep.ts`.
>
> **AECI-1203 amendment — one email per band, even on a replay.** The bands are stateless, so a
> queue retry or a double cron tick in one 15-minute window crossed the same band twice and sent
> twice. The email now carries the send-ledger key `stuck-request-alert:{requestId}:{bandIndex}`
> (one pair per row of the digest; `bandIndex` in `lib/alert-bands.ts`), and the ledger refuses
> the repeat. The sweep's only other email is the claim alert under the submit's key, which the
> ledger lets through only when the submit-time send failed (§6.1).

> **AECI-1008 amendment — the sweep also retries contest issues.** An AECi accept of an
> integration field contest files a `REVIEW - Apply contested field: …` issue (or, since AECI-1005,
> `REVIEW - Record integration owner: …` when the accept wrote an owner) once, in
> `ctx.waitUntil` (`createLinearIssueForContest`, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11b.6). The same
> 15-minute tick now runs a second pass, `runContestIssueReconciliation`, over contests that are
> `routed_to = 'aeci'` (or stranded owner-routed, AECI-1005), `accepted`, older than `RECONCILE_STUCK_MINUTES` since `decided_at`, and
> still have no `upstream_linear_issue_id`. It shares the retry threshold and the 50-row cap. It is
> deliberately smaller than the request pass: no operator email, because the deciding admin is
> looking at the row, and the signal is `aeci.linear.issue{kind:contest,outcome:failed}` plus
> `aeci.linear.reconcile.attempt{kind:contest}` and a `warn` log. It never reads or writes
> `vendor_requests` or `workflow_instances.linear_issue_id`, so the §6.3 webhook cannot resolve a
> contest issue to a request. Since AECI-591 the contest link-back is one batch with a guarded
> `integration.contest.linear_linked` audit row, as the request link-back is. A failure in the contest pass is logged and does not fail the job, so
> the queue never re-runs the request pass for it. The job's `job_runs` detail gains a `contests`
> field.

### 6.4a Claim-ticket staleness check (AECI-862)

The §6.4 sweep covers exactly one failure: an issue that was **never created**. (When its retry
does create one, it sends the claim alert under the submit's key, §6.1. That alert is not a
staleness signal, and this check does not send it.) Once the issue
exists the pipeline considers itself finished, so a ticket can sit in Backlog indefinitely with no
signal to anyone. A scheduled job closes that gap: every six hours (`25 */6 * * *`), read the
`claim` rows older than **24 hours** that already carry a `linear_issue_id`, ask Linear what state
those issues are in, and email `FOUNDER_ALERT_EMAIL` (since AECI-1220: `SUPPORT_EMAIL`, production only) one digest naming the ones still in a
`triage` / `backlog` / `unstarted` state. Implementation: `apps/api/src/lib/claim-stale-check.ts`.

Four decisions are load-bearing:

1. **It reads Linear, not `vendor_requests.status`.** The local status advances past `open` only if
   the §6.3 webhook is delivering, which needs `LINEAR_WEBHOOK_SIGNING_SECRET` on the Worker **and**
   a webhook registered in Linear — still the open operator action on AECI-851. If the webhook is
   dark, every row reads `open` forever and a D1-only check would warn about every ticket the
   operator had already picked up. Four batched GraphQL queries a day buy an answer that cannot be
   wrong in that direction.
2. **A failed read sends nothing.** An unreadable board is not evidence that anybody is ignoring
   anything, and neither is an issue Linear did not return. Both are reported, never warned on.
3. **The email is band-throttled, the metric and log are not** — 24 h, then daily, via
   `lib/alert-bands.ts` (the AECI-854 arithmetic, generalised). Unthrottled a single stale ticket
   would email four times a day forever. Since AECI-1203 the email also carries the key
   `stale-claim-ticket-alert:{requestId}:{bandIndex}`, so a double tick in one window sends once.
4. **Webhook drift is reported, never repaired.** Holding both answers makes this the only
   instrument that can see §6.3 failure at all (`aeci.linear.claim_stale.webhook_drift`). Writing
   `vendor_requests.status` from here would be a domain write needing its own `audit_log` row in the
   same batch (§26.1) and a decision about which side wins. That is its own issue.

   *As amended (AECI-1421):* only `started` is drift. Since §6.3 no longer ends a claim, an `open`
   claim behind a Done or Canceled ticket is expected, and it means nobody decided the claim. It is
   listed in the digest with a "Closed in Linear" row that says to Grant or Reject it on AECi.
   The check reads `in_review` claims too, because start then Done is the usual operator path and
   leaves the claim `in_review`. An `in_review` claim is listed only behind a Done or Canceled
   ticket. Behind any other state it is in sync, so it is neither listed nor counted as drift.

**As amended (AECI-1368, 2026-10-15): a claim with the company's owners is not stale.** A claim on a
company that already has an unbanned owner seat is routed to its owners at submit
(`vendor_requests.routed_to_owners_at`, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11a.10). They have 7 days to
decide it, so an un-started ticket in that window is expected. The eligibility read adds
`routed_to_owners_at IS NULL`. When the `claim_owner_fallback` cron hands the claim back to AECi it
clears that column, and from the next run the claim counts again, aged from `created_at` like any
other. It is then past 24 hours, so it enters the daily repeat band at once.

Minute 25 is not cosmetic: `scheduled.ts` switches on the raw `controller.cron` string, so two jobs
cannot share an expression, and minute 0 would have collided with the `*/15` sweep, the `*/20`
IndexNow drain (daily at `5 0` since AECI-1136) and the hourly WAF poll at once.

### 6.5 Site → Linear sync

When an admin resolves/rejects in `/admin/requests` (§8), push the change to the Linear issue (status transition + a comment) via GraphQL, and record a `workflow_transition`. Keeps Linear and the app DB (D1, ADR 0016) consistent regardless of where the admin acted (they may also resolve directly in Linear → the webhook §6.3 covers that direction). Wired into the resolve/reject handler's `SyncRequestToLinear` seam at the composition root (`apps/api/src/index.ts`) via `pushRequestResolutionToLinear` (AECI-220).

**As amended (AECI-1421): every claim decision pushes too.** Since AECI-1322 `/admin/requests` refuses claims, so until this change no claim decision reached Linear. The push now runs from all five claim decision paths:

| Path | `toStatus` | `actor_type` |
|---|---|---|
| Grant, `PATCH /api/admin/claims/:id` | `resolved` | `admin` |
| Reject, same route | `rejected` | `admin` |
| Owner Accept, `POST /api/vendor/seats/claims/:id/accept` | `resolved` | `vendor` |
| Owner Decline, `POST /api/vendor/seats/claims/:id/decline` | `rejected` | `vendor` |
| The Accept account guard's reject (AECI-1420) | `rejected` | `system` |

Each runs after its batch commits, through `dispatchRequestResolution` in `ctx.waitUntil`, and is best-effort. A refused transition, a lost decision race and the idempotent re-grant push nothing. The comment says who decided: AECi, the company's owner, or the system. An owner Accept adds that a seat invite went out. The sync's transition records `metadata.actor_type` from the input (it was `admin` for every push before). Claims decide only on AECi (§6.3), so for a claim this is the one direction of the sync.

---

## 7. Vendor-request moderation signals

### 7.1 domain-match (informational)

On submit, compute whether the `submitter_email` domain matches the target vendor's website domain → set `vendor_requests.domain_match` `yes`/`no` (was `pending`). Drives the `domain-check-pending` Linear label on a mismatch and the admin display. **No auto-approval** — purely a hint for the admin.

### 7.2 Duplicate detection on submit (§22.4 / §23.2)

Flag likely duplicates: an existing `open` request of the same `kind` for the same `(target_type, target_id)`, or the same `submitter_email` + target. **Informational flag** for the admin (and a Linear note) — never auto-rejects.

### 7.3 Corrections are never auto-applied

Per §22.5: a correction request routes to Linear + the admin dashboard; the admin reviews the suggested change and **edits the source data in the review app, then re-promotes** (`REVIEW_APP_PROMOTE_API.md`). Phase 6 only routes + tracks.

---

## 8. Admin requests dashboard

### 8.1 `GET /api/admin/requests` + actions

Per `API_CONTRACTS.md` §6.10. `requireAdmin` (Phase 5 / AECI-196). `ListVendorRequestsQuerySchema` (`kind?`, `status` `open|resolved|rejected`, paginated; `in_review` added by AECI-1948). Plus **resolve/reject actions** → set `status` + `resolved_by`/`resolved_at`, trigger the §6.5 site→Linear sync, write a `workflowTransitionInsert()` + `auditInsert()` in the same batch.

### 8.2 `/admin/requests` UI

Under the Phase 5 admin shell (AECI-203). Lists claims/corrections with: submitter, target (linked), **domain-match hint**, **duplicate flag**, Linear issue link, status, age; resolve/reject controls. i18n, both themes, axe-clean.

> **Superseded in part by AECI-922 (2026-09-14) — this screen is CORRECTIONS ONLY.**
> `ADMIN_PANEL_SPEC.md` §5.0c is the current contract. Claims moved to `/admin/claims`
> (Stage 2, AECI-521) and this screen stopped listing them when the nav gained a count
> per Operations queue: corrections and claims are two `kind`s of one `vendor_requests`
> table, so a Requests badge that included claims would double them in the Operations
> total. The screen now pins `kind: 'correction'`; the kind filter, the kind chip and
> the **domain-match hint** are gone (the hint compared a *claimant's* email domain to
> the vendor's, and a correction identifies nobody), the heading reads "Correction
> requests", and a successful resolve/reject decrements the nav badge. The API
> (`ListVendorRequestsQuerySchema`, §8.1) is unchanged and still accepts any `kind`.
> "Both themes" is also stale repo-wide — AECI-226 made the site light-only.
>
> **Superseded in part by AECI-1950 (2026-12-03).** Resolve and reject both open a confirm
> panel, a reject needs a reason, the tabs read Open · Accepted · Declined, and a decided
> row stays in the list. `ADMIN_PANEL_SPEC.md` §5.17a is the contract.

---

## 9. Reviewer ban management

Per §22.3. The admin UI gains an action to set `profiles.banned_at` + `ban_reason` (enforcement — rejecting a banned user's review submit — already lands in Phase 5 / AECI-197). **Repeat-offender prompt:** when a reviewer's **3rd** review is rejected, surface a "consider a ban" prompt to the admin (not automatic). Every ban writes an `auditInsert()` row + a `workflowTransitionInsert()` row in the same batch as the ban.

---

## 10. Notifications (no Slack)

- **Happy path:** a new claim/correction creates a Linear issue (§6.1) → **Linear's native email notifications** alert the assignee (Chris/Bill). New review submissions surface via the Phase 5 admin **pending badge** + queue. No custom email, no Slack.
- **Failure path:** an **admin email** on a persistent Linear-pipeline failure (§6.2), plus the pipeline-failure alert (Datadog today, PostHog hourly after — ADR 0024) and the stuck-row in `/admin/requests`.

---

## 11. Observability (Phase 6.12)

Parity with AECI-66 / AECI-141 / AECI-180 / AECI-206. Metrics (`aeci.*`): request→Linear creation success/failure, webhook receipts + HMAC failures, site→Linear sync errors, reconciliation backlog (stuck-row count), ban actions. Dashboard "Phase 6 — Requests/Moderation"; alerts on pipeline failure, stuck-row backlog, webhook HMAC failures; runbook entries.

---

## 12. Testing

- **Linear client**: issue creation (mocked GraphQL), idempotency, failure → retry + email path.
- **Webhook**: HMAC verify (valid/invalid signature → 401), payload → `workflow_transition` + status mapping.
- **domain-match + dedup**: compute correctness (match/mismatch; duplicate vs not).
- **Admin**: non-admin → 403/404; resolve/reject → status + transition + site→Linear sync.
- **RLS**: `vendor_requests`/`workflow_*` admin-only (extend the AECI-90 harness).
- **e2e**: submit request → Linear issue (mock) → inbound webhook → status sync → admin resolve.

---

## 13. Companion-doc reconciliations (land with Phase 6.1)

- **`STAGE_1_SPEC.md` §12** — n8n → Cloudflare Worker banner (§4 above).
- **§22.1** — Slack alert line → Linear + email (no Slack).
- **§26.3** — note the Stage-1 lean relaxation (recorded transitions, not a guarded FSM).
- **§16 Phase 6** — expand to the 6.1–6.13 breakdown.
- **`AGENTS.md`** — index the Phase 6 spec; correct the "Workflow automation: n8n" stack line.

---

## 14. Phase 7 handoff

Phase 6 leaves for Phase 7: **Resend** transactional email (the permanent home of the §6.2 failure-alert email + the §5.4 account-deletion email — landed in AECI-240 / Phase 7.5, `docs/email.md`; specced as "Loops", built on Resend), **WAF rate limits** on the public request endpoints, and the **daily data-quality job** (§23.1).

---

## 15. Issue breakdown (AECI Phase 6.1–6.13)

| # | Issue | Depends on |
|---|---|---|
| 6.1 | Write this spec + reconcile §12 / §22.1 / §26.3 / §16 / AGENTS.md | — |
| 6.2 | Lean workflow tracking — `workflowTransitionInsert()` + instances on request/review submit | 6.1 |
| 6.3 | Retrofit `review_moderation` transitions onto Phase-5 review submit + moderation | 6.2, (Phase 5 AECI-197/204) |
| 6.4 | Linear client + issue creation on submit (templates, labels, assignee, idempotent) + failure handling | 6.2 |
| 6.5 | `POST /api/webhooks/linear` (HMAC → `workflow_transitions` + status) | 6.2 |
| 6.6 | Site → Linear sync on admin resolve/reject | 6.4 |
| 6.7 | Reconciliation sweep (cron) for stuck requests + admin email | 6.4 |
| 6.8 | domain-match + duplicate flags on submit (informational) | 6.1 |
| 6.9 | `GET /api/admin/requests` + resolve/reject actions API | 6.1, (Phase 5 AECI-196) |
| 6.10 | `/admin/requests` dashboard UI | 6.9, (Phase 5 AECI-203) |
| 6.11 | Reviewer ban management (admin set `banned_at` + repeat-offender prompt) | (Phase 5 AECI-203/196) |
| 6.12 | Phase 6 observability | 6.4, 6.5 |
| 6.13 | Phase 6 completion checkpoint | all |
