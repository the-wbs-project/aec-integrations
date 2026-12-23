# ADR 0021: Promote ingest runs in a Cloudflare Workflow, keyed by a caller-supplied job ID

**Status:** Accepted (amended 2026-08-13 — the residual at-least-once window is now closed by a D1 job ledger; amended 2026-08-27 — the hook dispatch is now bounded and watchdogged; amended 2026-08-31 — a second job kind rides the same binding, and atomicity stops at the page boundary; amended 2026-12-23, in effect when the Postgres flip merges, for one Postgres transaction per commit; see the Amendment sections below)
**Date:** 2026-08-12
**Context owner:** chrisw@thewbsproject.com
**Relates to:** AECI-563 (this change), AECI-571 / AECI-666 (the amendments), AECI-561 (epic), AECI-567 / AECI-570 (the review-app half, other repo); narrows ADR 0013's cron→queue posture for a *request*-triggered job; ADR 0016 (D1 has no interactive transactions)

> **Dated note (AECI-797, 2026-09-13).** The Airtable references in this record are correct for their date. The review app moved off Airtable onto its own Cloudflare D1 on **2026-08-25**, so "Airtable" below means "the curation store as it was then". Superseded as to the *store* by [ADR 0029](0029-curation-store-is-the-review-apps-own-d1.md); the decision itself is unchanged.

> The AECI-562 ruling this record cites — **no curation-tool key in the public schema** — is **unaffected** by that migration and still holds. It is also why the ID mapping the review app persists remains the only link between the two systems.

> **Amendment 2026-08-13 (AECI-571):** everything below stands, with one exception — the
> "Residual at-least-once window" under Accepted costs is **no longer accepted**. The ingest
> now writes a `promote_jobs` ledger row keyed by the job id inside the promote's own
> `db.batch`, so an engine replay rolls back and returns the recorded IDs. The commit is
> exactly-once for engine death as well as client death. See the
> [Amendment](#amendment-2026-08-13--the-promote_jobs-ledger) section.

---

## Context

`POST /api/promote` ran the whole plan-then-batch ingest inline and returned the assigned IDs in its response body. That coupled the **durability of a committed write** to the **survival of an HTTP connection**, and the two came apart in production:

- The review app aborts the push at `PROMOTE_TIMEOUT_MS = 30_000`. AECi commits anyway.
- The atomic `db.batch` lands, so the product (plus its vendors and integrations) goes fully live on the public site.
- The response carrying the assigned IDs is lost, so the Airtable write-back never runs: `supabase_product_id` stays null and `promotion_status` never flips.

That is worse than a plain failure. AECi upserts **only** by caller-supplied `supabaseId` — there is no `external_id` column and, by decision, no curation-tool key in D1 — so **a lost response is unrecoverable via the API**, and re-promoting a stranded product mints duplicate public rows.

Three shapes were considered:

1. **A D1 idempotency key** (`airtable_record_id` + upsert-by-ref, AECI-562). **Rejected by the decision owner:** no curation-tool key belongs in the public schema. Also treats the symptom (duplicates) rather than the cause (the response is the only copy of the IDs).
2. **Keep it synchronous, just raise the timeouts.** Doesn't fix anything — it only moves the cliff. Any client death at any moment still strands the commit, and Workers have their own request limits.
3. **Make promotion an async job:** kick off, poll, collect. The commit stops depending on the caller entirely, and the IDs become *fetchable* rather than *delivered once*.

## Decision

**Promote is an async job protocol. `POST /api/promote` validates synchronously, starts a Cloudflare Workflow, and returns `202 { jobId }`; `GET /api/promote/jobs/:id` serves status plus the full ID map.**

- **New Workflow** `PromoteWorkflow` (`apps/api/src/workflows/promote-workflow.ts`), bound as `PROMOTE_WORKFLOW`, one per environment (`aeci-promote-{preview,staging,demo,production}`) so instance IDs never collide across tiers. The class is re-exported from `src/index.ts` — wrangler resolves a Workflow's `class_name` off the Worker's main module, so the `workflows` binding block alone is not enough.
- **The caller-supplied job ID *is* the Workflow instance ID** — the idempotency key. `create({ id })` throws on a duplicate, so a replayed kick-off attaches to the existing instance and returns the same `jobId`. There is no code path that starts two instances for one job ID, and therefore none that commits twice. The review app stamps `promote_job_id` on the Airtable row *before* pushing (AECI-567), which is what makes the key durable on its side.
- **The commit is one non-retried step.** `commit-promote` throws `NonRetryableError(message, code)` on any failure, so the engine never replays a half-planned create. The second argument becomes the error's `name` — the only field `instance.status().error` carries besides the message — which is how the structured `ApiErrorCode` (`SLUG_CONFLICT`, `INTERNAL_ERROR`) survives to the poll response.
- **The ingest keeps its shape.** The 1,550-line plan-then-batch body is unchanged; only its dependency on Hono's `Context` was narrowed to a four-member `PromoteRunCtx` (`env` / `waitUntil` / `request` / `bookmark`). All five post-commit seams are untouched.
- **Post-commit hooks stay fire-and-forget** (`ctx.waitUntil`: audit forwards, cache purge, Algolia, the IndexNow buffer, the Google re-crawl worklist, home-stats — this list read "IndexNow, Google Indexing" until AECI-945; both are D1 buffer writes now, and the Google transport was deleted by AECI-747), dispatched from `run()` *after* the step resolves rather than inside it — so a step replay cannot re-fire them (true for a step retry, not for an instance restart after commit; see the [2026-10-20 amendment](#amendment-2026-10-20--step-outputs-cross-the-boundary-as-json-strings-aeci-1422)), and the job reaches `complete` the moment the batch commits. The poller gets its IDs without waiting on Algolia or Cloudflare. **Fire-and-forget is not fire-and-ignore** — see the [2026-08-27 amendment](#amendment-2026-08-27--bounded-hook-dispatch-aeci-666) for the connection budget the dispatch must respect and the watchdog that keeps one wedged hook from killing the rest.
- **Oversize bundles stage in KV.** Workflow event params cap at 1 MiB; above 512 KiB the validated payload goes to `promote:payload:{jobId}` (24h) and the params carry `payloadRef: 'kv'`. The committed ID map is also mirrored to `promote:result:{jobId}` (90 days) so the IDs outlive the 30-day instance retention. Both key spaces live in `apps/api/src/lib/promote-jobs.ts`.
- **Job-level observability.** `aeci.api.promote.kickoff`, `aeci.api.promote.job`, `aeci.api.promote.job.duration_ms`, plus an explicit `aeci.api.promote.job_failed` error log from the Workflow. Necessary, not decorative: `aeci.api.query.duration_ms{endpoint:/api/promote}` now times only the kick-off, and a Workflow failure never passes through the router's `errorHandler`, so without the log `REVIEW_APP_PROMOTE_API.md` §6.3's "every rejected promote is logged" would quietly stop holding. *(That guarantee is vendor-independent and must survive the ADR 0024 Datadog → PostHog swap — it is item 7 of the migration's verification checklist.)*

**Hard cutover, no dual mode.** There is no opt-in flag and no synchronous fallback: `POST /api/promote` always returns `202`. Two shapes for one endpoint would have to be maintained, documented, and tested in both directions for the life of the transition, and the sync path is precisely the thing being removed. The cost is a coordinated release — see Consequences.

### Operating notes (moved from CLAUDE.md, 2026-09-23)

- The kick-off handler is `apps/api/src/routes/promote-kickoff.ts`. It validates, starts the `PROMOTE_WORKFLOW` Workflow and returns `202 { jobId }`.
- `runPromoteIngest` lives in `apps/api/src/routes/promote.ts` and runs inside one non-retried `step.do`.
- Do not reintroduce a synchronous promote handler.
- Do not make the ingest depend on a Hono `Context`. `PromoteRunCtx` exists so the ingest can run off-request.
- **Upsert-by-`supabaseId` falls back to insert** when the supplied id no longer resolves (AECI-568). The update branch must stay gated on the existence read, never on `Boolean(supabaseId)`. Gating on the boolean turns a dead pointer into a no-op `UPDATE` reported as `updated` with an empty slug.
- Each fallback is reported via the `aeci.api.promote.stale_id` metric. The read-only sweep that finds them is `scripts/ops/2026-09-stranded-row-audit/` (daily run and fail-closed rules: `docs/REVIEW_APP_PROMOTE_API.md` §5.1).

## Consequences

**Gained**

- Kill any client at any moment — and, since the AECI-571 amendment, the job engine too — and the commit still happens, exactly once, and the IDs stay fetchable by job ID for 90 days.
- A replayed push can no longer double-create, without a public-schema change.
- Kick-off returns in well under a second regardless of bundle size, so the heavy-bundle timeout class of failure is gone rather than widened.
- A slow ingest is now *visible* (job duration) instead of *fatal* (client timeout).

**Accepted costs**

- ~~**Release coordination.**~~ **Discharged 2026-08-13 — the ordering was respected.** At decision time the deployed review app expected a synchronous `200` with a body, so production could not be promoted until the review app's AECI-567 was deployed, or every prod promote would break. That was the deliberate price of the hard cutover. AECI-567 merged 2026-08-12 and prod moved to the async API afterwards. The rule outlives this instance: **any future change to the promote contract ships in the review app first, then `promote-to-prod`** (`docs/environments.md` → promote-Workflow checklist).
- **The error contract moved.** `SLUG_CONFLICT` and `INTERNAL_ERROR` are no longer HTTP statuses of the promote call; they arrive as `{ status: 'errored', error: { code } }` on the poll. Only `400` / `401` / `413` / `503` remain synchronous.
- ~~**Residual at-least-once window.**~~ **Closed by AECI-571 — see the [Amendment](#amendment-2026-08-13--the-promote_jobs-ledger).** Workflows guarantee a step runs *at least* once, so if the engine died between `db.batch` committing and the step result being persisted, the commit replayed and duplicated a *created* row. Client death — the failure this ADR exists to fix — was always covered; this narrower engine-crash window was originally **documented, not engineered around**, per the AECI-563 decision. It is now guarded by the `promote_jobs` primary key.
- **`ctx.waitUntil` inside a Workflow is not a documented guarantee.** Keeping the hooks fire-and-forget is what buys the zero-latency `complete`, but the platform does not promise `waitUntil` survives instance completion. **Verified against local `wrangler dev`:** after a promote, the `home.*` `stats_cache` rows carried the promote's exact `computed_at`, so the hooks ran to completion after `run()` returned. If it ever regresses, the fallback is a trailing best-effort `step.do('post-commit-hooks')` that awaits them, at the cost of ~1s of poll latency.
- **New infrastructure to provision:** four KV namespaces (`aeci-api-promote-*`). Workflows themselves need no provisioning step, but they **do require the Workers Paid plan** (already in use for Queues).
- **`x-d1-bookmark` no longer rides the promote response.** The ingest runs off-request, so there is no header to emit and `bookmarkMiddleware` never sees this path. The write's session bookmark now travels internally (`PromoteIngestResult.bookmark` → `rc.bookmark()`), which is all the post-commit re-reads ever needed it for.

## Alternatives not taken

- **A Cloudflare Queue** (the ADR 0013 pattern). Queues give durable execution but no addressable instance identity, no status/output surface, and no caller-supplied dedup key — every one of which this problem needs. We would have had to build the job ledger and the poll surface ourselves, in D1, which is the thing the decision owner ruled out.
- **A Durable Object per job.** Equivalent power, strictly more code: we would hand-roll retries, retention, and status. Workflows *is* that DO, maintained by the platform.
- **Returning `202` but keeping the commit on the request via `waitUntil`.** Fast response, no durability: a Worker eviction mid-`waitUntil` loses the commit with no record that a job ever existed. This is the failure mode we are removing, not a fix for it.

---

## Amendment (2026-08-13): the `promote_jobs` ledger

**Issue:** AECI-571. **Closes** the "Residual at-least-once window" accepted cost above.

### What changed

`runPromoteIngest` now takes the job id and writes a **`promote_jobs`** row — `job_id` TEXT
PRIMARY KEY, the committed result as JSON — as the **first statement of the same atomic
`db.batch`** as the promote's own writes. Two things follow:

1. A replayed batch trips the primary key, so D1 rolls the **entire** batch back. No
   duplicate product, no duplicate vendor, no duplicate audit rows, and — the part a
   deterministic-id scheme would not have given us — no disambiguated slug, because the
   second insert never lands.
2. The stored result lets the replay return an **identical** `PromoteIngestResult`: same
   ids, same slug. The job still reaches `complete`, and the post-commit hooks — which
   never fired for the attempt whose result was lost, since they are dispatched from
   `run()` *after* the step — fire exactly once, driven by the recorded result.

A cheap pre-read of the same primary key short-circuits the ordinary replay before the plan
phase runs. That is an optimization; the in-batch key is the guard, and it is what makes two
genuinely concurrent attempts safe.

An absorbed replay emits `aeci.api.promote.replay` and an
`aeci.api.promote.replay_detected` log — the first direct evidence that this window ever
fires. Before, the runbook could only ask an operator to notice a duplicated product and
infer it.

### Why the ledger rather than deterministic ids

The original text named two options. Deterministic UUIDv5 ids (derived from `jobId + kind +
ref`) were rejected on inspection:

- They fix **ids** but not **slugs**. `revit-2` is derived from a *read* of the existing
  slug set, not from an id, so a replay would still drift — and then collide on the
  deterministic PK, failing the job instead of duplicating it. Neither outcome is right.
- They turn all six create branches into create-or-update with an existence check, and
  still leave duplicate `audit_log` rows to solve separately.
- The replay would have to re-plan the whole bundle to answer, where the ledger reads the
  answer back.

One primary key replaces roughly eight subtle invariants, for the price of one additive
migration.

### Consequences of the amendment

- **Idempotency now outlives Workflow retention.** Previously, once an instance aged out
  (30 days) `create({ id })` stopped seeing a duplicate, so re-pushing that job id committed
  a second time — a real hole, and exactly what the AECI-570 reconcile sweep could hit with
  a stale marker. The ledger row closes it for as long as it lives. Corollary: **any future
  prune floor must be ≥ 90 days**, the KV result mirror's TTL, or the guard expires before
  the IDs it protects.
- **One new failure class: an `errored` job that DID write.** If a ledger row is present but
  unreadable (corrupt JSON, or a future envelope version), the ingest fails the job rather
  than re-planning — re-planning is the duplicate. This breaks the otherwise clean "an
  errored promote wrote nothing" invariant, so `docs/runbooks/alerts.md` carries the exception.
  Near-zero probability; we write the row ourselves and it is versioned.
- **The AECI-562 veto is untouched.** `job_id` is AECi's own job id, not an Airtable record
  id. The ruling was about curation-tool keys in the public schema; a workflow-job ledger is
  not one.
- **No pruner shipped.** ~10 KB a row at a handful of promotes a day. The `created_at` index
  is there so a later sweep is a one-line range delete; `docs/runbooks/alerts.md` carries the
  manual statement and the 90-day floor.
- **Not done, deliberately:** wiring `GET /api/promote/jobs/:id` to read the ledger as a
  third, never-expiring result source behind the instance and the KV mirror. Attractive and
  small, but it changes 404 semantics and belongs in its own issue.

### Operating notes (moved from CLAUDE.md, 2026-09-23)

The ledger guard has four rules that must not be broken:

- Never move the `promote_jobs` insert out of the promote's `db.batch`.
- Never add `ON CONFLICT DO NOTHING` to it.
- Never compute `wrote` after pushing it.
- Never let an unreadable ledger row fall through to a re-plan. An unreadable ledger means the promote already committed.

## Amendment 2026-08-27 — bounded hook dispatch (AECI-666)

**Status:** Accepted · **Issue:** AECI-666

The decision above stands. What it did not specify — and what production then broke on
— is *how many connections* the fire-and-forget tail is allowed to open at once.

**What happened.** `dispatchPromoteHooks` handed every transport to `waitUntil`
simultaneously, and the §26.5 audit forwards issued one request **per `audit_log`
row**. Several of
those transports also never read their success-path response body, so each held
its connection until garbage collection. A Worker invocation may hold only a
bounded number of open connections; past that the runtime cancels the stalled
responses to break the deadlock, and **a cancelled `fetch` returns a promise that
never settles** — neither resolve nor reject, so each transport's own `catch`
never fired.

Measured on production during a 63-promote backfill (2026-08-26 22:50–23:20 UTC):
745 `"A stalled HTTP response was canceled to prevent deadlock"` warnings, 1–77 per
invocation, and 5 invocations killed outright by the runtime hang detector
(`"your Worker's code had hung and would never generate a response"`, 11.4s wall on
0.32s CPU). All 63 commits landed and all 63 instances reported `complete` — the
ledger and the retry semantics were never at fault. What was lost was the post-commit
tail: Algolia upserts, cache purges, search-engine buffering, audit forwards. Silently.

**What changed.**

1. **Every transport releases its response body** on every path
   (`discardResponseBody`, `packages/shared/src/response-drain.ts`). This is the
   actual fix — an unread body is what holds the connection.
2. **The audit forwards are one request, not N** — `logBatchToPosthog`
   (`apps/api/src/posthog.ts`). OTLP's `logRecords` accepts an array; the
   per-entry loop was the only hook whose request count scaled with bundle size. The
   same treatment applies to the other two per-entry loops on this branch,
   `lib/attestation-notify.ts` and `routes/vendor-shared.ts`.
3. **Google Indexing publishes in bounded waves** rather than opening up to 100
   connections at once — it has no batch endpoint, so bounding concurrency
   (`mapWithConcurrency`, `packages/shared/src/concurrency.ts`) is the only lever.
   *(**This hook no longer exists.** AECI-747 deleted the transport on 2026-09-01, and
   AECI-945 replaced it with a D1 worklist a person drains, which makes no outbound
   request at all — ADR 0031. (A daily read-only inspection cron has pruned that worklist since
   AECI-1236. The request is still a person's.) The rule it demonstrates is unchanged and still binds the
   GoTrue lookups; `mapWithConcurrency` is still the lever where an upstream has no
   batch endpoint. Left in place because this is a record of what AECI-666 changed.)*
4. **The cache purge enqueues via one `queue.sendBatch()`**, not a concurrent
   `send()` per batch. A Queue producer call counts against the same budget as
   `fetch`. Latent when written — `CACHE_PURGE_QUEUE_MAX_TAGS` was 1000, so a promote's
   tag set was one batch — but the shape is the rule. *(AECI-2053, 2026-12-01: the cap
   is now 100, the per-call limit on `ctx.cache.purge()`, so a large promote sends
   several messages in this one call.)* See ADR 0020 §3.
5. **Each hook is dispatched behind a 20s watchdog** (`dispatchHook`). A hook that
   never settles is abandoned with a `console.warn` instead of wedging `waitUntil`
   until the runtime kills the invocation. Losing one hook is survivable; losing the
   invocation takes every *other* in-flight hook with it, which is what turned a
   transport bug into a silent outage. **20s, not 30s:** `waitUntil` is documented to
   extend execution for *up to* 30s after the response, so a 30s watchdog races the
   platform tearing the invocation down and the warning — the whole point of it —
   might never be emitted.

**The rule this establishes.** Any code that fans out `fetch` from a single
invocation must (a) release bodies it does not read, and (b) prefer one batched
request over N concurrent ones — falling back to
`mapWithConcurrency(items, WORKER_CONNECTION_LIMIT, fn)` only when the upstream
has no batch endpoint. Recorded as a non-negotiable constraint in `CLAUDE.md`.

**AECI-651 halved this cost again.** While ADR 0024's dual-run was live every log
line and every metric point was two connections; deleting the Datadog leg makes one
emission one connection. The budget is still a budget, and the batched senders stay
— they are why a fat bundle fits inside it at all.

**The same defect existed outside the promote path** and was fixed in the same
change: `lib/email.ts` (both Resend senders), `lib/toxicity.ts`,
`lib/algolia-orphan-purge.ts` (including a poll loop that could park 20 held
connections in one invocation), `lib/data-quality.ts`,
`apps/datatool/src/algolia-reindex.ts`, and `lib/supabase-admin.ts` — where
`fetchAuthUserEmails` and `fetchAuthAccountsByEmail` were bare `Promise.all`s of one
GoTrue GET per id, the latter bounded only by the admin page size of 100. Those were
the promote bug in miniature, on surfaces nobody had connected to it.

**Still open.** The promote path issues ~20 further telemetry requests per run from
individual `submitCount` / `logToPosthog` call sites — doubled again by the dual-run.
With bodies drained these queue harmlessly rather than deadlocking, but coalescing
them into a per-invocation buffer flushed once would cut the tail's request count by
an order of magnitude. Deferred — it changes the transport's contract for both
Workers and was not needed to close the incident.

### Operating notes (moved from CLAUDE.md, 2026-09-23)

- The budget is about 6 connections per Worker invocation waiting for response headers (`WORKER_CONNECTION_LIMIT`). `fetch`, KV, R2, the Cache API, Queues `send()` and outbound WebSockets all count against it. A `fetch` whose body is never consumed keeps holding one.
- A hung invocation takes every other in-flight task with it. That is how the promote post-commit hooks silently dropped Algolia upserts and cache purges on about 8% of production promotes.
- Since AECI-651 one `logToPosthog` call is one connection, not two.
- Rule (a): call `discardResponseBody(res)` from `@aeci/shared/response-drain` on every path that does not read the body. That includes error paths that only inspect `res.status`.
- Rule (b): never fan out an unbounded `Promise.all` of `fetch`. If the upstream takes a batch, send one request. The §26.5 audit forwards go through `logBatchToPosthog`, so N entries become one request. If the upstream genuinely has no batch endpoint (Google Indexing, the GoTrue per-id and per-email lookups), use `mapWithConcurrency(items, WORKER_CONNECTION_LIMIT, fn)` from `@aeci/shared/concurrency`.
- Rule (c): a Queue producer with more than one message uses `queue.sendBatch()`, not one `send()` per message.
- Batching beats bounding. Bounding beats nothing.
- Fire-and-forget `waitUntil` work in the promote path also goes through `dispatchHook` and its 20s watchdog.
- No lint rule enforces any of this. It is review-only (`docs/CODE_REVIEW_CHECKLIST.md` §Performance).

## Amendment 2026-08-31 — a second job kind, and where atomicity stops (AECI-714)

Everything above continues to hold **per job**. This records a second arm on the same
protocol and, more importantly, the one guarantee it deliberately does not extend.

**What was added.** `POST /api/promote/connector-catalog` sends one **page** of one connector
catalogue. It reuses this ADR wholesale — the same `PROMOTE_WORKFLOW` binding, the same
`PROMOTE_KV` staging and result mirror, the same single non-retried `commit-promote` step, the
same `promote_jobs` ledger-first batch, the same `GET /api/promote/jobs/:id` poll, the same
`NonRetryableError(message, code)` conversion. `PromoteWorkflowParams` became a discriminated
union whose `kind` is **absent** for the product arm, so instances created before this
amendment and still inside their 30-day retention window keep replaying as product promotes.
The one place "the same staging" is *not* the same is validation: the read-back parses against
the arm's own schema, selected off `kind`, because the spill runs before the arm branches and a
staged connector page put through `PromotePayloadSchema` dies on its `superRefine` as an opaque
`INTERNAL_ERROR` (AECI-733 — still unexercised as of the AECI-764 production sync, because
every catalogue sent so far fits in one sub-threshold page; a page carrying fetched `actions`
blobs is what trips the 512 KiB threshold).
**No `wrangler.jsonc` change was needed in any environment**, which is the whole reason for
one Workflow class rather than two.

**Where atomicity stops, and why that is a decision rather than a gap.** A catalogue is ~3,573
rows today and ~15k once Zapier lands. It cannot be one transaction — D1 has none to offer,
and one `promote_jobs` row protects one commit, not N. So a catalogue sync is a *sequence* of
independent jobs, and the cross-page property is **idempotence rather than atomicity**:

- every statement the connector planner emits is an upsert keyed on the review app's own
  record id, which is also the app-DB primary key (see `DATABASE_SCHEMA.md` §9a for why that
  key choice is forced rather than convenient);
- a page re-sent with nothing changed emits **zero** statements and writes **no** audit row;
- a half-finished catalogue sync is therefore always safe to re-run from page one, and a
  dangling reference between pages is reported in `skipped[]` and re-sendable rather than
  fatal.

The product arm's guarantee is unchanged and must stay unchanged: its writes are **not**
idempotent by construction — a create with no `supabaseId` mints a new row — which is exactly
why the ledger PK exists there and why the commit step must never be auto-retried.

**Post-commit hooks: two, not seven.** The connector arm dispatches only the §26.5 audit
forward and the skip report. No Algolia sync, no IndexNow buffer, no Google worklist row, no home-stats
refresh, and no cache purge — `STAGE_1_5_SPEC.md` §13.5 is categorical that reachable data
never counts anywhere, and no cacheable route depends on these rows until AECI-715/716. The
absence is asserted by a source guard in `routes/promote-connector.spec.ts` rather than by a
spy, because the thing worth preventing is a future refactor wiring this arm into
`dispatchPromoteHooks` wholesale.

### Operating notes (moved from CLAUDE.md, 2026-09-23)

- Never make the `kind` field of `PromoteWorkflowParams` required. It is absent for the product arm so that pre-AECI-714 instances still replay as product promotes.

**Amendment 2026-10-10 (AECI-1268):** The `aeci-promote-preview` Workflow is retired with the preview tier. Remote Workflows are `aeci-promote-{staging,demo,production}`. The top-level `apps/api/wrangler.jsonc` block keeps the old preview Workflow and KV names as local-only so `.wrangler/state` carries over.

## Amendment 2026-10-20 — step outputs cross the boundary as JSON strings (AECI-1422)

**Status:** Accepted · **Issue:** AECI-1422

The decision above stands. This records how a step's result must leave `step.do`, and it
corrects one sentence of the original decision.

**What happened.** During the 2026-10-17 and 2026-10-19 promote batches, the runtime hang
detector killed 39 of 303 `PromoteWorkflow` invocations ("your Worker's code had hung and
would never generate a response"). Every killed run committed, every instance reported
`complete`, and the post-commit tail had most likely finished first. Every killed run, and no
healthy run, also logged "An RPC stub was not disposed properly". There were no
stalled-response warnings, so this was not the AECI-666 connection budget.

**Why.** A structured object returned from `step.do()` reaches `run()` as an RPC result with a
system disposer. When it is not disposed, the runtime can hold the invocation open after
`run()` returns, and the hang detector then kills it. This is a runtime bug, tracked upstream
as [cloudflare/workerd#6925](https://github.com/cloudflare/workerd/issues/6925) (moved there
from workers-sdk#14959). The maintainers name returning a primitive as the working
workaround. A primitive carries no disposer.

**What changed.** Every `step.do` in `apps/api/src/workflows/promote-workflow.ts` goes through
`doJsonStep`. The callback returns `JSON.stringify(result)`, and `run()` parses it after the
step. That covers `load-staged-payload` and both arms' `commit-promote`. The encoding is not
new. The commit result is the shape the AECI-571 ledger already stores as JSON and replays.
`decodeStepOutput` also accepts an object, for an instance that persisted its step output
before this change and replays after the deploy.

**The rule this establishes.** A Workflow step in this repo returns a string or nothing, never
an object. That includes the fallback `step.do('post-commit-hooks')` named in Consequences
above. Written as an object-returning step, it would hit the same kill. The rule can be
retired when workerd#6925 is fixed.

**Correction to the Decision.** The Decision says the hooks are dispatched after the step
"so a step replay cannot re-fire them". That holds for a **step retry**, whose cached output
is returned without re-running the callback. It does not hold for an **instance restart**
after the commit. A restart re-runs `run()` from the top, gets the cached step output, and
dispatches the hooks again, because they sit outside any step. Every hook tolerates a second
run. The Algolia upsert, the purge and the home-stats refresh are idempotent. The IndexNow
buffer and the audit forward may record a duplicate, which costs a little noise and loses
nothing.

**How to confirm.** Run the next promote batch on the new build. Zero "code had hung" kills
and zero "RPC stub/result was not disposed" warnings on `PromoteWorkflow` confirm the fix. At
the observed rate of about 1 in 8, a clean 58-run batch is very unlikely to be chance.

## Amendment 2026-12-23: promote runs in one Postgres transaction (AECI-2638)

**Takes effect when the Postgres flip merges (ADR 0065).** Until then promote runs on D1 as written above.

- The ingest's commit is one `runBatch` call, which on Postgres is one SERIALIZABLE transaction. It retries the whole unit up to 3 times on SQLSTATE 40001 or 40P01.
- The `promote_jobs` ledger insert stays the first statement of that transaction. A replay trips the primary key, the transaction rolls back, and the recorded result is returned. There is still no `ON CONFLICT DO NOTHING`. `test/batch-statements.ts` pins both rules in the promote specs.
- `promote_jobs.result` is a `json` column, not `jsonb`, because the envelope is replayed byte for byte.
- The guards that abort a promote raise SQLSTATE `AE001` through `aeci_abort`. The caller reads the SQLSTATE, not error text.
- The D1 Sessions bookmark is gone from `PromoteRunCtx` (AECI-2620).
- "D1 has none to offer" in the 2026-08-31 amendment no longer holds. Postgres has interactive transactions. Atomicity still stops at the page boundary, because one `promote_jobs` row protects one commit. Each page is still its own job, and the cross-page property is still idempotence.
