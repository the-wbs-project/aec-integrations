# Catalog runbooks

Procedures for the catalog and the review app upstream of it: promote jobs, the strand audit, retractions,
the ownership mirror, removal requests and slug renames. The governing docs are
`docs/REVIEW_APP_PROMOTE_API.md`, ADR 0021, ADR 0030 and ADR 0044. Alert runbooks for everything else are
in [`alerts.md`](./alerts.md). Keep the heading anchors stable: other docs and code cite them by name.

## Promote job errored or stuck

**Signal:** `aeci.api.promote.job{outcome:errored}` (with a `code` tag), the
`aeci.api.promote.job_failed` error log, or `aeci.api.promote.job.duration_ms` running long.
There is **no alert on this on either plane** — promote volume is a handful per day, so the trigger
is usually a curator reporting "the promote never finished". It is not among the 26 dispositioned
monitors and it is not in `observability/posthog/alerts.json`, so the cutover changes nothing here.
(AECI-563 / ADR 0021.)

**What it means:** since AECI-563 `POST /api/promote` only *starts* the ingest. The commit runs
in the `PROMOTE_WORKFLOW` Cloudflare Workflow, one instance per promote, whose **instance id is
the review-app-supplied `promote_job_id`**. A failure never surfaces as an HTTP status to the
caller — it lands as `{ status: 'errored', error: { code } }` on `GET /api/promote/jobs/:id` and
as the log above. An `errored` job **wrote nothing**: the ingest is one atomic `runBatch` transaction, so
there is no partial state to clean up.

**First checks**

1. **Get the job id.** From the curator (the review app's product row `promote_job_id`), or from the
   `job_id` attribute on the `aeci.api.promote.job_failed` log
   (`service:aeci-api source:review-app-promote`).
2. **Read the job.** Either the API (`GET /api/promote/jobs/{jobId}` with the
   `REVIEW_APP_TOKEN` bearer) or the Cloudflare dashboard → **Workers & Pages → Workflows →
   `aeci-promote-<env>`** → the instance. The dashboard shows the per-step history, which the
   API does not.
3. **Which code?**
   - `SLUG_CONFLICT` — two first-time promotes raced for the same slug. Benign and
     caller-resolvable: re-push with a **new** job id and slug disambiguation (`-2`, `-3`) will
     settle it.
   - `VALIDATION_FAILED` — a product name that can't be turned into a slug (reserved or empty
     after normalization). Needs the name fixed in the review app.
   - `INTERNAL_ERROR` — a real fault. Read the log's `reason` (database errors put the SQLSTATE and detail in the
     `cause` chain) and the step history.
4. **Stuck rather than failed?** A job sitting in `running` far longer than
   `aeci.api.promote.job.duration_ms`'s normal range is usually a slow plan phase on a
   heavily-integrated product (many sequential database reads) — not a hang. The commit step has a
   10-minute timeout, after which the instance errors. A job stuck in `queued` means the
   account is at its concurrent-instance ceiling, which our volume will not reach.
5. **Was it even started?** A poll returning `404` means AECi has no record of the id: either
   the kick-off never succeeded (check for a 4xx/5xx `source:review-app-promote` log with that
   window's `trace_id`) or the job is past its retention (30 days for the instance, 90 for the
   KV result mirror).

**Repair**

- **Normal path — let the review app re-push.** A new job id, same bundle. Because an `errored`
  job wrote nothing, this is safe and is the expected remedy for every code above.
  **One exception (AECI-571):** an `errored` job whose reason reads *"has already committed, but
  its stored result is unreadable"* **did** write. Its rows are live. Do **not** re-push — recover
  the ID map from the KV mirror (`promote:result:{jobId}`) or straight from the database
  (`SELECT result FROM promote_jobs WHERE job_id = '…'`) and hand it to the write-back. This is
  the only `errored` promote that ever committed, and it means the ledger row itself is corrupt;
  escalate it.
- **The IDs committed but the review app never collected them** (the exact class of damage this
  design exists to prevent): poll the job id; a `complete` job still serves its full ID map, so
  the write-back can be re-run. This is what the review-app reconcile sweep (AECI-570) automates.
- **`restart()` no longer risks a duplicate (AECI-571), but is still not a retry.** If the commit
  already succeeded, a restart replays it, trips the `promote_jobs` primary key, rolls back, and
  returns the recorded ID map — which makes it the fastest way to recover an instance that is
  wedged *after* a silently-successful commit. It is still **not** the remedy for a genuinely
  failed commit: the step is deliberately non-retried (`NonRetryableError`), and a failure that
  reproduces will simply fail again. Re-push with a new job id for that.
- **`terminate()`** an instance only to clear a genuinely wedged job, and note that the id is then
  permanently consumed for its retention window — the review app must use a new one.

**Escalation:** repeated `INTERNAL_ERROR`s across different products point at the ingest itself
(`apps/api/src/routes/promote.ts`) or at the database — capture the job id, the `reason`, and the step
history. Repeated `SLUG_CONFLICT`s with no concurrency suggest a slug-generation regression, not
a race.

**Duplicate safety (AECI-571).** Workflows guarantee a step runs *at least* once, so an engine
crash between the `runBatch` transaction committing and the step result being persisted replays the commit.
That used to be able to duplicate a **created** row; it can't any more. The ingest writes a
`promote_jobs` row keyed by the job id as the first statement of the promote's own transaction, so a
replayed transaction trips the primary key, Postgres rolls the whole transaction back, and the recorded ID map is
returned instead — same ids, same slug.

- `sum:aeci.api.promote.replay` is non-zero **exactly when the window fired and was absorbed**.
  This is informational, not actionable: the promote is correct. Capture the `job_id` from the
  `aeci.api.promote.replay_detected` log if you want the step history, and note the `via` tag
  (`pre-read` = the ordinary replay, `batch-conflict` = a replay that raced the original batch).
- A duplicated product whose promote job reported `complete` exactly once is now a **bug**, not
  the known gap. Capture the job id and the instance's step history and escalate.

**Pruning the ledger.** `promote_jobs` grows by a handful of ~10 KB rows a day and has no
automatic prune (deliberately — see `DATABASE_SCHEMA.md` §8.5). If it ever needs one:

```sql
DELETE FROM promote_jobs WHERE created_at < datetime('now', '-180 days');
```

**The floor is 90 days, hard.** Below that the guard expires before the `promote:result:{jobId}`
KV mirror it backstops, leaving a window where a poll still serves IDs while a re-push of that
job id would duplicate them.

---

## Promote strand audit is red

> **Rewritten 2026-09-08 (AECI-796). Read this before triaging an old run.** Between
> 2026-08-13 and 2026-09-06 this workflow read Airtable and **skipped green** when
> `AIRTABLE_TOKEN` was absent. That secret was never provisioned, so all 25 scheduled runs
> reported success having audited nothing — and the secret was not the fix either, because
> the review app had moved off Airtable onto its own D1, leaving the transport pointed at a
> decommissioned system. The job now runs `scripts/ops/2026-09-stranded-row-audit/` over
> `AECI_MCP_TOKEN`, with **no skip branch**, and its buckets are the six below rather than
> the five Airtable-shaped ones it used to report. A green run before 2026-09-08 is evidence
> of nothing.

**Signal:** the daily `promote-strand-audit` GitHub Action (09:00 UTC, `.github/workflows/promote-strand-audit.yml`)
exits non-zero. There is no monitor on either plane — the workflow's own red **is** the alert, the
same pattern the AECI-647 cron liveness sweep uses for absence detection, and for the same
reason: the check has to live outside the system it is checking. (AECI-568 / AECI-593 / AECI-796.)

**Which red is this? Check the exit code first — they are different problems.**

| Exit | Meaning | What to do |
|---|---|---|
| `1` | Stranded rows found. Production holds a row no upstream record claims. | Triage below. |
| `2` | The audit **could not run**: a missing credential, an incomplete sweep, or a crash. | The catalog is **unverified, not clean**. Fix the run, then re-dispatch. Do not close this as a pass. |

An exit 2 on a missing `AECI_MCP_TOKEN` means the repo secret is absent — add it under
Settings → Secrets and variables → Actions. An exit 2 with buckets printed means the sweep
could not read part of upstream (`unresolvedUpstream` non-empty) or its product classes did
not reconcile; the bucket list is untrustworthy in both directions, so re-run rather than
triaging it.

**What it means:** the production app database and the review app's curation catalog disagree about which rows
exist. The only link between them is the `supabase_*_id` column the review app holds — the app database stores no
curation-tool key (AECI-562 was rejected deliberately) — so one broken pointer makes a live row
permanently unreachable. Which bucket fired tells you what broke:

| Bucket | Meaning |
|---|---|
| `integrationSourceGone` | An `integrations` edge no upstream record claims. **The common one.** |
| `evidencedPairSourceGone` | A `connector_evidenced_pairs` edge no upstream record claims. **New 2026-09-14 (AECI-897)** — this table was counted but never classified, which is why the job read green on 2026-09-10 and 2026-09-11 with 215 retracted pairs live. **Its repair is not the same as the others, and it has two routes — see below.** Its first two findings were both real and were retracted the same day (AECI-916). |
| `integrationEndpointStranded` | An edge whose endpoint, connector or builder is itself stranded. Falls out with that row. Spans **both** anchor tables; read the entry's `table` field. |
| `productDeletedUpstream` | An app product no upstream record claims at all. |
| `productRejectedUpstream` | An app product whose upstream record is `rejected` — promoted once, then rejected, never retracted here. |
| `vendorSourceGone` | An app vendor whose upstream record is gone. |
| `vendorNoLiveProducts` | An app vendor whose products have all moved to another vendor. Usually a re-parenting that left the old row behind. |

`orphanChildren` is reported alongside them as cascade weight (claims and attestations that
would go with the rows), not as a bucket — it does not affect the exit code. It reads **both**
`claims.integration_id` and `claims.connector_evidenced_pair_id` since AECI-897; before that it
reported zero cascade for every pair finding, understating the cost of a retraction by exactly
the rows that make one dangerous.

Every edge finding also carries `table` and, where one exists, `twin` — the row on the *other*
anchor table covering the same product pair. A twin is **not** by itself a defect: under the
Addendum C model a pair can legitimately carry both a delivered edge and a connector-delivered
one, and two production pairs do. Only "both tables, one unreferenced upstream" is the strand
shape, which is the AECI-888 signature.

> **`evidencedPairSourceGone` has a repair tool since 2026-09-14 (AECI-916), and which route
> you take is a question about the UPSTREAM record. Do not hand-DELETE either way.** The
> integration prune (`ops:prune-integrations`, which replaced the datatool prune) cannot touch `connector_evidenced_pairs`. `ops:retract-product` deletes (and
> tombstones) them only as a side effect of retracting an endpoint or connector product, and
> only under `--delete-evidenced-pairs`, which `--force` does not imply (AECI-687, AECI-904), and never for a vendor-held pair, flag or not (AECI-1088), except the pairs a connector's own vendor holds under `--withdraw-connector` (AECI-2047, "Withdrawing a connector" below). The plan re-checks that at write time and aborts before any write if a pair was claimed after the dry run. The CLI then says a vendor-held row entered scope and nothing was written, and exits `1`. It does not mean a credentials problem. So it is not a tool for one stranded pair. The retraction consumer is,
> and it takes two cohorts:
>
> - **Route A, the upstream record still exists — prefer this.** Confirm the ruling, have the
>   curator delete the record so the journal carries it, then run the consumer normally. It
>   preserves the curator's own words, which beats an operator's reconstruction.
> - **Route B, no upstream record and no journal entry.** Write a committed ruling file and run
>   `consume.mjs --env production --allow-production --ruling <file>`. Same guards, same `audit_log` row per id,
>   same count repair, same rollback; `confirm_retractions` is never called and the run refuses
>   if the journal is non-empty.
>
> **This runbook used to prescribe route A only, and that was a real defect, not a stale
> sentence.** A journal entry is written only when the deleted upstream record carried a
> `supabase_integration_id` — and a strand is by definition a row nothing upstream points at.
> So for the rows this bucket finds most often, "have the curator delete the record" reaches a
> record that is already gone or was never linked, and journals nothing. AECI-916 is the worked
> case: the route closed under the issue while it was open, three days after it was written
> down. Raw SQL is still wrong in both routes — it skips the `audit_log` row and the
> `integration_count` reconcile, which is what made the 2026-09-07 cleanup a one-off nobody can
> replay, and under route B that audit row is the *only* surviving account of the deletion.
>
> **The bar has not moved.** A finding here is still a curation judgement; the escalation path
> below still applies. What changed is that executing a ruling no longer requires raw SQL.
> Format, refusals and the worked example: `scripts/ops/2026-09-retraction-consumer/README.md`
> §"Operator-ruling mode".

**First checks**

1. **Re-run locally for the full per-bucket dump** (the CI log prints the table and the ids; the
   report file and id list go to `RUNNER_TEMP` and are not uploaded):
   ```bash
   AECI_MCP_TOKEN=<token> AECI_PG_URL_PRODUCTION_READONLY=<url> \
     node scripts/ops/2026-09-stranded-row-audit/audit.mjs --env production --refresh-cache
   ```
2. **`integrationSourceGone`: was this an editorial retraction, or duplicate residue?** Read the affected
   product's upstream `research_notes` and `tool_integration_check_notes` *before* anything
   else, and read the notes on any **surviving sibling row** too — a merge ruling is recorded
   on the survivor, not on the row that went away. All three shapes below flip the repair from
   "adopt" to "delete", and there are now three worked examples, executed end to end (plan →
   rollback → audit row → delete → count repair → Algolia → re-audit):
   - `scripts/ops/2026-09-polycam-retraction/README.md` — **editorial retraction**. The row
     was the only copy; the guards tripped and were correctly overridden.
   - `scripts/ops/2026-09-procore-followup-retraction/README.md` — **duplicate residue** from
     an upstream merge. The guards *also* tripped, and this time they were wrong to:
     `orphansWithoutATwin` is orientation-blind, so it could not see the surviving reverse
     twin. Use it as the reminder that the guard sheet cannot classify a stray on its own.
   - `scripts/ops/2026-09-dynamics-monday-retraction/README.md` — **no ruling on either side.**
     This is the case the other two do not cover, and the one the "Escalation" note below is
     written for. Read it before concluding that a missing note means you must stop
     indefinitely: escalating produced a ruling, the ruling was recorded on the issue and in
     the `audit_log` row as `no_upstream_ruling: true`, and the delete then proceeded. A
     plausible cause was visible in the row's own data and was deliberately **not** asserted,
     because consistency is not causation.
3. **`productRejectedUpstream` is not automatically a delete.** A rejected upstream record
   means the curator ruled against the product *after* it was promoted, so the app-database row is
   almost certainly residue — but read the ruling, because rejection and retraction are
   recorded differently and only `find_product` with `include_rejected` can see the record
   at all.

> **The retired `pendingJobMarkers` bucket.** The Airtable-era audit also reported uncollected
> `promote_job_id` markers, which doubled as the liveness check for the AECI-570 hourly
> reconcile sweep. The current audit does not compute it. If you are chasing a stuck job, go
> to "Promote job errored or stuck" above; never clear the marker by hand, it is the recovery
> handle and a `complete` job still serves its full ID map.

**Repair**

The audit itself has no `--apply` and never writes. Each bucket's repair:

| Bucket | Repair |
|---|---|
| `integrationSourceGone` | Find the ruling first (First checks 2). **Adopt** if the edge is real: recreate the upstream record carrying the existing uuid, then re-promote. The push goes out with that `supabaseId`, so it must come back `updated`, not `created`. **Delete** if it is residue or a retraction: `pnpm --filter @aeci/api ops:prune-integrations` (`apps/api/scripts/README.md`) |
| `evidencedPairSourceGone` | The retraction consumer, route A or B above. Never the integration prune (`ops:prune-integrations`), which cannot touch `connector_evidenced_pairs` |
| `integrationEndpointStranded` | Nothing of its own. Repair the stranded endpoint, connector or builder row, and the edge falls out with it |
| `productDeletedUpstream` | Adopt as for an edge (recreate the upstream record with the existing uuid, re-promote, expect `updated`), or retract with `ops:retract-product` ("Retracting a product or vendor by hand" below) |
| `productRejectedUpstream` | Read the ruling (First checks 3). Usually `ops:retract-product` |
| `vendorSourceGone`, `vendorNoLiveProducts` | `ops:retract-vendor` once the vendor owns no product. It refuses a vendor that still has one, so move or retract the products first |
| `pendingRetractions` | The next section |

Two things apply to every delete:

- **A stranded row is a curation judgement, not a mechanical delete.**
  **A tripped guard is not evidence in either direction.** `orphansWithoutATwin` matches on
  `(source_product_id, target_product_id, mechanism_name)` and is orientation-blind, so it reports
  "no twin" on a reverse-orientation duplicate that plainly has one; `claimsUniqueToOrphans`
  inherits that plus an exact `direction` match. AECI-794 is the worked case — both guards tripped
  on a row that really was redundant residue. Go to the claim data and the upstream ruling
  (`docs/REVIEW_APP_PROMOTE_API.md` §5.1). With a ruling, acknowledge exactly the guards the dry
  run reported (`--acknowledge`) plus a `--reason`; `--apply` writes the rollback file first
  (`--rollback-file`, `apps/api/scripts/README.md`).
- **A prune does not recompute `stats_cache`.** After deleting integrations the home-page totals
  read high until the next promote of any product triggers the debounced home-stats refresh
  (about a minute later, AECI-1509) or the 07:00 UTC cron runs. Harmless and self-healing; only
  chase it if no promote is expected soon.

Re-run the audit after any repair. A green run is the proof.

The 2026-08 Airtable-era lane, `scripts/ops/2026-08-promote-strand-audit/README.md`, is history
only. Its bucket names are the old five, and its script was deleted on 2026-09-08.

**Root cause, and why this job exists:** promote can create and update but **never retracts**
(`docs/REVIEW_APP_PROMOTE_API.md` §5.1) — it deletes only rows a payload names by id, never rows
a payload merely omits. A curator deleting an upstream record therefore always
strands the app-database row, and destroys the only pointer that could have found it. Nothing in the promote
path can guard that, so this scheduled audit is the backstop. The other half shipped in
**AECI-882** — the review app's `list_retractions` feed, which says *why* a record went away — and
it runs as this job's seventh bucket rather than as a separate job. A feed only journals forward,
so this stock check stays; see the next section for what a non-zero `pendingRetractions` means.

**Escalation:** a stranded row with no recorded ruling and no obvious curator action is a real unknown
— do **not** delete to make the audit green. Capture the ids and the affected pair pages, and
raise it with whoever owns the catalog.

**Escalating is a step, not a dead end.** AECI-795 is the worked example (`scripts/ops/2026-09-dynamics-monday-retraction/`).
The catalog owner answered "no upstream record and no defence; if the edge is real it should be
re-materialised deliberately with current evidence, not adopted from a stranded row", and that
answer *is* the ruling. Three things make it safe to act on:

- **Record the absence, not a guess.** The `audit_log` row carries `no_upstream_ruling: true`
  and names the escalation as the ruling source, so a future auditor sees that nothing was
  found rather than assuming nobody looked.
- **Do not promote a hypothesis to a cause.** That row's own data pointed hard at one
  explanation and it was still filed as `suspected_cause.asserted: false`, because nothing
  recorded why the row actually went.
- **Adoption is the riskier exit when there is no note.** Creating an upstream record to justify
  a live row whose only evidence is that it exists gets the direction backwards.


---

## `pendingRetractions` is non-zero

**Signal:** the daily `promote-strand-audit` is red and the `pendingRetractions` bucket is the
non-zero one. Every other bucket may be clean; this is a different class of finding.

**What it means:** a curator deleted a record upstream, and the public row it produced is still
live here. Promote cannot remove it (§5.1), so the only way it goes is the consumer.

**This bucket is the exception to "never delete a row to make this job green".** That rule exists
because a stranded row might be correct and you cannot tell without a ruling. Here the ruling
**already exists** — it is on the journal entry, in the curator's own words, and the run prints
it. You are executing a decision, not making one.

**Triage:**

1. Read the entry's `reason` in the audit output. If it does not justify a delete, stop and raise
   it — a retraction with an unconvincing reason is an upstream problem, not an app-database one.
1a. Check the entry's `entity`. The consumer handles **`integration` only** and parks everything
   else, so a `product` entry will never clear through it — that one goes through
   `pnpm --filter @aeci/api ops:retract-product`, and its journal entry stays pending (and the
   bucket stays non-zero) until someone confirms it separately. `vendor` never appears: AECI-685
   refuses the upstream delete while a supabase id is attached.
   If the dry run lists a **live subscription** on the product, it refuses without `--force`
   (AECI-1350). Retracting the product frees a Managed slot the vendor pays for. Tell the vendor,
   or move the subscription to another product, before you re-run with `--force`. With `--force` every
   subscription on the product is unassigned and keeps its billing account. Each one gets a
   `license.unassigned` audit row in the same batch. An ended subscription never blocks.
2. Dry-run the consumer. It resolves each `supabaseId` against **both** delivered-tier tables and
   prints the plan, the cascade, the affected products and the rollback path. It connects to the
   Postgres app database as the `readonly` role, so set `AECI_PG_URL_PRODUCTION_READONLY` and
   `AECI_MCP_TOKEN` in the shell first (AECI-2636, DRAFT for AECI-2594). A production dry run
   needs `--allow-production` too.
   ```
   node scripts/ops/2026-09-retraction-consumer/consume.mjs --env production --allow-production
   ```
3. If the plan looks right, execute it with the count the dry run reported:
   ```
   node scripts/ops/2026-09-retraction-consumer/consume.mjs --env production --apply --allow-production --confirm-count <N>
   ```
   It writes as the `app` role, so set `AECI_PG_URL_PRODUCTION_APP` too. Each delete batch is one
   transaction. Set `ADMIN_PURGE_TOKEN` in the shell first. After its verify, the run purges the edge cache
   itself: both endpoints, the connector, their vendors and each deleted row's pair page
   (AECI-2352). Without the token it prints the `POST /admin/purge` calls for you to run.
4. Afterwards: `db:reconcile-algolia-drift -- --env production --allow-production` to measure
   orphans (purge with `--apply`), then `RECONCILE_ENV=production db:reconcile-counts --
   --allow-production` as an independent check on the count repair (repair with `-- --fix
   --allow-production`). The
   consumer repairs product counts inside each delete batch (AECI-2224). So a run that stopped
   part way leaves no product count drift from the batches that did commit. Re-run it to finish
   the rest. The taxonomy term counts are recomputed once, after the last batch. A re-run with
   an empty plan recomputes them too, and the daily `taxonomy_count_drift` check flags them if
   they are left stale.

**Three things to know before you run it:**

- **Never confirm an entry you have not deleted.** `confirm_retractions` stamps `synced_at` and
  the entry leaves the feed, which holds the only copy of the row's `supabaseId`. Confirming
  early loses a live public row permanently. The script enforces the order; do not route around
  it. The opposite mistake is harmless — an unconfirmed entry is just re-reported.
- **A product retracted by hand still opens an entry.** The order for a product is
  `ops:retract-product` first, then `delete_product` upstream. That delete opens a journal entry
  for a row that is already gone, and the consumer parks product entries. Read back the 404, then
  call `confirm_retractions` on that entry yourself, or the next audit goes red. The CLI prints
  this as its last follow-up ("Retracting a product or vendor by hand" below). Worked example:
  `scripts/ops/2026-10-cove-retraction/README.md` (AECI-1496).
- **A held entry is not a finding.** Entries on the script's `HELD_RETRACTIONS` list are printed
  with their reason and do not fail the run. If the job is red, something *new* arrived.
  - **The list is EMPTY as of 2026-09-14 (AECI-909).** The two Agave holds were released and their
    rows deleted, verified and confirmed, so every entry the bucket now reports is unhandled. A
    non-zero `pendingRetractions` today means run the consumer, not "check the hold list".
  - **If you add a hold, delete it in the same change as the run that releases it.** A discharged
    hold left in place is worse than no hold: the bucket reports a steady count, the job stays
    green, and the next retraction sits invisible behind ids nobody re-reads. The two Agave holds
    are the worked example of doing it right — each named its release condition, that condition
    was evaluated against live evidence, and the map was emptied the same day.
  - **Write a release condition you can actually evaluate.** The Agave wording had to be corrected
    once: "when AECI-891 ships" would have held those two forever, because that issue delivers the
    claim *anchor* while the reach-tier *render* is AECI-716 and is still unbuilt. The condition
    that worked named two checkable facts — AECI-891 live in production, and the re-anchored claims
    counted in the production database. `REVIEW_APP_PROMOTE_API.md` §5.1.
- **A parked entry is not a consumer job.** Anything whose `entity` is not `integration` is
  reported and then left alone — never deleted, never confirmed. That is deliberate: a `product`
  entry resolves against neither delivered-tier table, so to the consumer it is indistinguishable
  from an edge that is already gone, and confirming it would discard the curator's ruling while
  the live row stayed. Leaving it pending is the harmless direction.
- **A refusal is the script working.** It stops rather than adapting when the resolved shape
  differs from the recorded ruling, when the cascade exceeds its ceiling, when a held id has
  vanished, when an id is in both tables, or when the sentinel edge moves. Re-establish the
  ruling before editing a constant to make it proceed.
- **Expect the first refusal, every time.** `EXPECTED` and `MAX_CASCADE` rest at zero between
  cohorts (reset 2026-09-14, AECI-909), so a new cohort refuses on the shape gate before it can
  delete anything. That is not production having moved unexpectedly — it is the lane asking you
  to measure this cohort and pin it. Reset both to zero again in the same change as the run that
  used them, for the same reason you empty a discharged hold: a spent authorisation left in the
  file would clear a later cohort of the same shape with nobody ruling on it. Raising
  `MAX_CASCADE` is the one edit that can destroy data, so raise it only after confirming by count
  that every claim it will cascade away already exists somewhere else.

**Residue that is normal:** `stats_cache` reads high until the 07:00 cron, and `metrics_daily`
history keeps the pre-delete totals (ADR 0027 — a snapshot is corrected, not final). A retracted
pair leaves a **noindexed empty pair page, not a 404** — and, unlike a re-pointed endpoint,
not a redirect either. AECI-953 301s an emptied pair only when `integration_endpoint_moves`
says the edge moved somewhere; a retraction deletes the edge, writes no move row, and has
nowhere to point.

**Retracting a PRODUCT is the other case, and it 404s unless you seed a mapping.** Every
pair URL under a deleted product 404s — the pair read checks that both slugs resolve to
rows before it uses any other result (its one `runBatch` transaction runs every statement, AECI-1506). If the product was merged into another (rather than simply removed), add
its `slug_redirects` row and every `/products/{retired}/integrations/*` URL 301s onto the
survivor's pair page instead (AECI-991, `STAGE_1_5_SPEC.md` §7.2b). The row can be seeded
before or after the retraction: a live product row always beats a mapping, so an early
seed is inert rather than harmful. Move rows themselves no longer cascade away with the
product — that was the AECI-991 defect, and `apps/api/src/test/d1.spec.ts` pins the
absence of the foreign key that caused it.

---

## Retracting a product or vendor by hand

`ops:retract-product` and `ops:retract-vendor` (`apps/api/scripts/`) delete from the app database
and de-index Algolia. A product retract de-indexes the product and every integration and pair record it
deletes from `<env>_integrations` (AECI-2249). The same delete batch recomputes
`integration_count` on every other product those edges touched. On `--apply` they also mark the
sitemap dirty (AECI-1945). They put `sitemap:dirty` in
`TAXONOMY_KV` through `wrangler kv`, so the next `sitemap-rebuild` tick drops the URLs within
15 minutes. A dry run writes nothing.

**Connection (AECI-2636, DRAFT for the Postgres move, pending the go ruling AECI-2600).** Both
CLIs connect straight to the tier's Postgres through `scripts/lib/pg-script.ts`. A dry run
connects as the read-only role, from `AECI_PG_URL_<TIER>_READONLY`. `--apply` connects as the app
role, from `AECI_PG_URL_<TIER>_APP`. Export the one you need in the shell first. Every
production run needs `--allow-production`, a dry run included. The delete runs in one
transaction, so it lands whole or not at all. The sitemap flag still goes through `wrangler kv`,
so a deployed run also needs a `CLOUDFLARE_API_TOKEN` with Workers KV Storage Edit. Without it
the rows are deleted, and the follow-up list prints the manual flag command.

**A run first checks the tier carries the schema (AECI-2612).** Both CLIs read every optional
table and column off the Drizzle schema in the checkout, then run one zero-row read per table
before anything else. A run that prints "the schema preflight failed" wrote nothing. The tier is
behind the checkout, and the database error below the message names the missing table or column.
Deploy the tier, or run the CLI from the commit the tier runs. Before
AECI-2612 the CLIs probed the tier's own DDL and quietly narrowed the plan instead.

Each run then prints the steps it cannot do itself, numbered in run order. Work down that list.
For a production product it is:

1. Mark the sitemap dirty by hand. This step appears only when the CLI's own write failed. The
   command is the one in `docs/runbooks/alerts.md` "Sitemap is stale", step 3. A `--local` run
   prints it with `--local --preview false`. The local binding declares both `id` and
   `preview_id`, and wrangler refuses the put until told which (AECI-2300).
2. Purge the edge cache with the `POST /admin/purge` body the run printed. It needs
   `ADMIN_PURGE_TOKEN`. A vendor retraction says to run it on each tier you touched.
3. Measure Algolia drift: `db:reconcile-algolia-drift -- --env production --allow-production`. This is a check. The
   run already removed its own records. A product run says how many edge records it removed. It
   should report no orphan. When the run says it did not de-index, the drift check finds those
   records. Re-run it with `--apply --allow-production`.
4. Check the product counts: `RECONCILE_ENV=production db:reconcile-counts -- --allow-production`.
   This is a check too.
   The step says how many endpoint counts the delete recomputed. It should report no drift. A
   vendor run has no such step, because a retractable vendor owns no product.
5. Upstream. For a product, `delete_product` in the review app, read back the 404, then
   `confirm_retractions` on the journal entry the delete opened. For a vendor, clear the record's
   `supabase_vendor_id`, then delete it.

Demo has the drift step but no count step: the drift reconciler takes `--env demo` since AECI-2023,
and the count reconciler does not (AECI-1960). Only production runs have an upstream step.

**Vendor search counts refresh at the next 08:00 sync (AECI-2193).** A product retract stamps
`vendors.updated_at` for every vendor whose products sit on an edge it deletes or detaches. That
covers both endpoints, a pair's connector, and the endpoints of a `powered_by` row it
detaches. The 08:00 Algolia sync then rewrites their counts. There is no step to run. The
stamp has two other visible effects. Those vendors' sitemap `<lastmod>` moves, and they rise
in the public "recently updated" vendor sort (`GET /api/vendors?sort=updated`). Both are
correct, because their integration count changed. A vendor retract needs no stamp: it refuses
a vendor that has any product, so no other vendor's count moves.

**Endpoint product counts are recomputed in the delete (AECI-2249).** A product retract recounts
`integration_count` on every other product on an edge it deletes or detaches. It uses the count
reconciler's own `--fix` statement. It also stamps those products' `updated_at`, so the 08:00
sync rewrites their search records. The stamp moves their sitemap `<lastmod>` and their place in
the "recently updated" product sort. Both are correct, because their count changed.

---

## Promoting a connector and its pairs

Use this for a new Sync Service or any connector that delivers its own pairs (AECI-2047). The
order matters. A pair promoted before its connector lands in `integrations` with no connector.
Once its owner claims it, it can never move to `connector_evidenced_pairs`, because promote never
moves a claimed row (`REVIEW_APP_PROMOTE_API.md` §3.4a, §4b).

1. **Promote the connector product first.** In the review app, `promote_product` on the connector.
   This creates its vendor and product in the live app.
2. **Set its kind.** An AECi admin opens the connector vendor's page, `/admin/vendors/:id`,
   Products tab. On the connector's row, open **Actions** and choose **Set connector type…**, then
   pick Sync Service or Integration platform and save (`PATCH /api/admin/products/:id/connector-kind`).
   The row then reads "Type: Sync Service". There is no product-level admin page. Promote never
   sets the kind. A pair on an owned endpoint is written only once the kind is Sync Service (§4a).
   The save re-indexes the product by id, so the `/search` "Connector type" filter shows it at once.
3. **Re-promote the endpoints of every pair.** A pair travels in its endpoints' bundles, not the
   connector's. One endpoint per pair is enough. When both endpoints of a pair are owned, their
   bundles skip it, so send it as an integration-only push (§3.5).
4. **Read each job's `unresolvedLinks[]`.** A `field: "powered_by"` entry on one of these pairs
   means its connector still did not resolve, and the pair is in the wrong table. Fix the
   connector, then repeat step 3. Do not let the owner claim it first.
5. **Only then tell the owner to claim its pairs.** The claim route refuses a row typed `iPaaS`
   with no connector (`409 INTEGRATION_CONNECTOR_UNRESOLVED`). It cannot see a row typed
   `marketplace-app` with no connector, so step 4 is the only check for that one. The owner needs
   a seat (the vendor page's Seats panel, **Add a seat**) but no subscription: a seat on Free
   claims. It claims each pair on its connector product's **Integrations** tab in the portal with
   **Claim this integration**. One click claims it, with no confirm step. Adding the first seat
   also marks the vendor as owning its records, so promote then skips its vendor row (ADR 0042).

**A pair already stuck.** A claimed pair in `integrations` with no connector stays there until an
admin un-claims it. Ask Chris before changing a claimed row. After the un-claim, repeat steps 3
and 4, then the owner claims it again.

---

## Withdrawing a connector

Use this when a connector product leaves the directory together with the pairs it delivers, for
example a Sync Service that stops trading (AECI-2047). `ops:retract-product` refuses it by default,
because its own vendor holds those pairs. `--withdraw-connector` is the supported path. It implies
`--delete-evidenced-pairs`. It deletes the pairs the product delivers that its own vendor holds,
with their claims and attestations, and writes an `integration.deleted` tombstone for each with
the pair's hold and `metadata.withdraw_connector: true`. It still refuses a pair another vendor
holds, a held pair where the product is an endpoint, any vendor-held integration, and a connector
catalogue.

1. **Retire the catalogue first, if there is one.** The connector-catalogue sync owns it. Send the
   catalogue's `deleted` through the sync (`REVIEW_APP_PROMOTE_API.md` §3a), then check the dry
   run no longer lists a catalogue.
2. **Dry run.** It prints the footprint and one line per pair the run would delete, with each
   pair's endpoints, hold, builder and claim count. Put the product's slug in place of `SLUG`.
   It connects as the read-only role, so export `AECI_PG_URL_PRODUCTION_READONLY` first. To
   rehearse on staging, use `--env staging` and the staging variable instead. Staging needs no
   `--allow-production`. A
   dry run that ends "Refusing without --force" names what else the delete would destroy, such
   as an integration where the product is an endpoint. Stop and check that with Chris.

```bash
pnpm --filter @aeci/api ops:retract-product -- --slug SLUG --env production --allow-production --withdraw-connector
```

3. **Check every listed pair with Chris.** A claimed pair is the vendor's text. Withdrawing it is a
   deletion, not a hide. Each line reads like `[connector; unclaimed; builder …; 3 claim(s)]`.
   "Unclaimed" or "claimed" is the vendor hold. "3 claim(s)" counts the listing's data-flow claims
   (`claims` rows), which the delete removes with their attestations. It is not a vendor claim. A
   pair can be unclaimed and still show claims.
4. **Note the restore point.** Write down the current UTC time, to the minute. PlanetScale's
   point-in-time recovery restores to any moment from 2 days ago up to 5 minutes ago (ADR 0065).
   So a bad withdrawal must be caught within 2 days. The restore steps are in
   `docs/runbooks/postgres-restore-repoint.md`.

```bash
date -u +%Y-%m-%dT%H:%MZ
```

5. **Apply.** Production needs Chris's go-ahead and `--allow-production`. It connects as the app
   role, so export `AECI_PG_URL_PRODUCTION_APP` first. Add `--force` only if the dry run listed
   blockers (integrations, reviews, versions or a live license) you also mean to
   delete.

```bash
pnpm --filter @aeci/api ops:retract-product -- --slug SLUG --env production --withdraw-connector --apply --allow-production --operator chrisw@thewbsproject.com
```

6. **Work down the printed follow-ups**, as in "Retracting a product or vendor by hand" above.
   The run de-indexes each withdrawn pair from `<env>_integrations`. It also recomputes each
   endpoint's `integration_count` in the delete transaction. So the Algolia drift check and the count
   check should both come back clean. If either reports work, tell Chris before you fix it.

   The purge needs `ADMIN_PURGE_TOKEN`. Skip it if a 15-minute lag is acceptable, because detail
   pages cache for 900 s.
7. **Re-send the connector vendor's ownership record.** The withdrawn pairs were in its
   `deliveredPairs[]` (§4d). The steps are in "Ownership records not reaching the review app"
   below, "Re-send one vendor". Production only: staging and demo have no receiver.

If the apply aborts saying a vendor-held row entered scope, another vendor claimed one of the
pairs after the dry run. Nothing was written. Run the dry run again.

---

## Ownership records not reaching the review app

Not a paging alert yet. Use this when the review app shows a vendor's records as editable
after a claim approval, or when `aeci.ownership_sync.delivery` shows anything but
`delivered` and `stale` (AECI-1418, `REVIEW_APP_PROMOTE_API.md` §4d).

**Read the ledger first.** Every delivery attempt is one `ownership_sync_deliveries` row
(`DATABASE_SCHEMA.md` §9.14). Read it as the production `readonly` role, with
`AECI_PG_URL_PRODUCTION_READONLY` exported. Put the vendor's id in place of `VENDOR_UUID`.

```bash
psql "$AECI_PG_URL_PRODUCTION_READONLY" -c "SELECT created_at, reason, attempt, outcome, http_status, error FROM ownership_sync_deliveries WHERE vendor_id = 'VENDOR_UUID' ORDER BY created_at DESC LIMIT 10"
```

| Latest outcome | Meaning | Do |
|---|---|---|
| `unconfigured` | The tier has no `REVIEW_APP_OWNERSHIP_URL` or `_TOKEN`. Expected on staging and demo. On production a promote cannot ship without both (AECI-1427), so a secret was deleted out of band | Restore both (`environments.md` "Ownership receiver per tier"), promote, then re-send the vendor |
| `permanent` with `401` or `403` | The token does not match the review app's | Rotate the pair on both sides, then re-send |
| `permanent` with `404` | The review app has never stored this vendor id. The daily `ownership_sync_unknown_vendor` data-quality check (`warn`) lists it too | Expected for a vendor the review app never promoted. Otherwise check the id mapping in the review app, then re-send |
| `exhausted` | Six attempts over about 15 minutes all failed with a retryable status | Check the review app is up, then re-send |
| no row at all | The message was never enqueued (`aeci.ownership_sync.enqueue{outcome:failed}` or `unbound`) | Re-send |
| no row, with `aeci.ownership_sync.delivery{outcome:read_failed}` | The record could not be built. Either the database read failed, or under v2 (`REVIEW_APP_MIRROR_SCHEMA` = `"2"`) a stored value fails its v2 content schema. The warn, or the error on the last attempt, carries the Zod issue and its field path | Fix the stored value in the live app, then re-send |

**Re-send one vendor.** The record is the whole current state, so a re-send is always safe.
Read the queue id, dry-run, then apply with that id in place of `QUEUE_ID`. Production needs Chris's go-ahead.

```bash
pnpm --filter @aeci/api exec wrangler queues info aeci-ownership-sync-production
pnpm --filter @aeci/api ops:backfill-ownership-sync -- --env production --vendor VENDOR_UUID
pnpm --filter @aeci/api ops:backfill-ownership-sync -- --env production --vendor VENDOR_UUID --apply --allow-production --queue-id QUEUE_ID
```

**The first backfill (ruling Q7).** The same script without `--vendor` sends one message per
vendor with `owned_at` set. Run it once per tier after that tier's receiver is live. The
dry run prints the vendors. The script writes nothing to the database. Its read needs
`AECI_PG_URL_<TIER>_READONLY`. `--apply` also needs `CLOUDFLARE_API_TOKEN` with Queues Edit,
and `CLOUDFLARE_ACCOUNT_ID`.
`--local --apply` is refused: the local queue lives inside `wrangler dev`, so approve a claim
locally instead.

## Review-app mirror drift

Pages through the existing `data-quality-error` alert. Use this when the daily
`aeci.data_quality.check{check:review_mirror_drift}` gauge is above 0 or is -1 (AECI-1455).

**What it means.** For every owned vendor the check builds the v2 ownership record we would
send now, then asks the review app for the hash of the last v2 record it accepted
(`REVIEW_APP_PROMOTE_API.md` §4d). A line means the review app is curating from a stale or
absent copy of that vendor's records. It runs only when the tier sends v2
(`REVIEW_APP_MIRROR_SCHEMA` is `"2"`) and both receiver secrets are set. Otherwise it is
skipped and reads 0.

**The 04:00 run already re-sent what it could (AECI-1651).** After it counts, the cron
re-sends each `hash differs` and `no v2 record` vendor as `backfill`. Its note says how many,
for example `re-sent 4 vendor(s) to repair`. So a page the morning after a deploy that changed
the record's shape usually needs nothing: wait for the next run, which should read 0. A note
that ends `not re-sent (this hash was already delivered)` means the review app accepted this
exact record and still holds another hash. Re-sending will not fix that vendor. Look on the
review side.

**Read the lines first.** Open `/admin/system`, run the data-quality checks, and read the
`review_mirror_drift` sample. Each line names the vendor id and one of five causes. The
`/admin/system` run only reports. It never re-sends.

| Line says | Meaning | Do |
|---|---|---|
| `missing on the review side` | The review app holds no record for this vendor | Read the vendor's ledger ("Ownership records not reaching the review app" above). A `404` there is the unknown-vendor case. Otherwise re-send the vendor |
| `the review side holds no v2 record` | The review app last accepted a v1 record | Expected once, right after the v2 flip and before the backfill. The 04:00 run re-sends it. If the next run still shows it, read the ledger, then re-send the vendor |
| `hash differs` | The review app's v2 record is older than the live state | A mirrored edit did not deliver, or the record's shape changed. The 04:00 run re-sends it. If the next run still shows it, read the ledger, then re-send the vendor |
| `build_failed` | A stored value on this vendor's records violates the v2 contract, so the record cannot be built. The text after it is the builder's error, cut at 200 characters. The queue consumer is retrying this vendor too, and drops it after its last attempt, so nothing reaches the review app | Fix the stored value the error names, then re-send the vendor. Other vendors are still checked, so the rest of the sample is real |
| `partial` | The review app holds this exact record, but did not apply every part of it. The number is its `skipped` count (AECI-1488). Typical causes are a product it could not bind or an endpoint it does not hold | Do not re-send first: the same record skips the same parts again. Read which parts were skipped on the review side (AECI-1490). Fix the cause there, or on our side if it names a live value. Then re-send the vendor |

The re-send is the `--vendor` command in the section above. The record is the whole current
state, so a re-send is always safe. Production needs Chris's go-ahead.

**The value is -1.** The versions read failed: a network error, a timeout after 10 s, a
non-2xx answer, or a body that failed the schema. The check's `error` text on
`/admin/system` names which. A `401` or `403` means the token pair is out of step. A `404`
on the versions path means the review app's receiver does not serve the versions read yet.

**Many vendors drift at once.** Look for one cause before re-sending vendor by vendor. A
review-app deploy that changed how it stores records, or a v2 field change on our side
(`review-mirror-fields.ts`), moves every hash. Fix the cause, then run the full backfill
below.

## Turning on the v2 ownership mirror in production

Run once, in this order (AECI-1413). Each step depends on the one before it. AECI-1455 runs
it on production starting 2026-10-27. The var is `"2"` there from that deploy on.

1. **Confirm the review app's v2 receiver is live in production.** The `REVIEW - ` sub-issue
   of AECI-1413 must be shipped, and so must AECI-1491, which accepts
   `products[].fromProposalRef` (AECI-1489). The live receiver answers `400` to a v2 record
   it does not parse, and the consumer treats a `400` as permanent. So a flip before this
   step drops every send.
2. **Flip the production var.** Set `REVIEW_APP_MIRROR_SCHEMA` to `"2"` in the
   `production` block of `apps/api/wrangler.jsonc`, and update the matching expectation in
   `apps/api/src/wrangler-ownership-sync.spec.ts`. Merge, then promote to production. It is
   a plain var, not a secret, so it ships with the deploy.
3. **Re-send every owned vendor as v2.** Read the queue id, dry-run, then apply with that
   id in place of `QUEUE_ID`. Needs Chris's go-ahead. Run it before the next 04:00 UTC
   data-quality run. Until it lands, every owned vendor's mirror holds a v1 record, so
   `review_mirror_drift` reads above 0 and the `data-quality-error` alert pages. That run
   re-sends them itself since AECI-1651, so a missed step costs one page.

```bash
pnpm --filter @aeci/api exec wrangler queues info aeci-ownership-sync-production
pnpm --filter @aeci/api ops:backfill-ownership-sync -- --env production
pnpm --filter @aeci/api ops:backfill-ownership-sync -- --env production --apply --allow-production --queue-id QUEUE_ID
```

4. **Expect `review_mirror_drift` to read 0 on the next daily run** (04:00 UTC). To check
   sooner, run the data-quality checks on `/admin/system` once the queue has drained. Any
   line left is triaged with "Review-app mirror drift" above.

**Rolling back.** Set the var back to `"1"` and promote. The check then skips, and the
consumer sends v1 again.

---

## Removal requests

Not an alert. Use this when someone asks AECi to take down a listing, or a part of one. The request comes by email to support@aecintegrations.com, or as a correction request. **A request to be removed never deletes anything by itself.** There are two tools. The listing hide (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.6, ADR 0052) takes a company or product off the public site and out of search, and it keeps the data, so a restore is exact. The value hide (§11d.7) blanks one value on a vendor-held record while AECi checks it, and shows "Under review" in its place.

**A Sync Service integration (AECI-2042).** An endpoint vendor with a seat removes one itself, at once, in the portal (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11e.2). An emailed removal is `docs/runbooks/listing-submissions.md` §6b. An endpoint vendor's seat files a "not offered" report from its product's **Integrations** tab in the portal: in **Connectors**, on the Sync Service's card, **Report that it is not offered**, with a required "What you know". The report lands on `/admin/contests`, **Sync Service integrations**, **Reports**. Expand its row to see the text and **Accept** or **Decline**. The accept form needs a note shown to the vendor and an https **Proof link**. An accepted "not offered" report on `/admin/contests` retires, in the same click, every listing of the pair a vendor holds: the same Sync Service and the same two products, in either order, in both tables, whoever owns each (AECI-2170). Before Confirm the accept form says how many listings it retires and whose, and how many AECi holds. A listing AECi holds is never written there. It appears in **To retract in the review app** on the same screen, with its table, its id and a **Retract by** date five business days (Monday to Friday, US federal holidays excluded) after the accept. **Overdue** marks one past its date. The daily data-quality digest reports the same entries once overdue, as `pair_contest_retraction_overdue` (`error`, AECI-2270): the pair, each AECi-held listing by table and id, the Retract-by date and the days overdue. It reads the list this screen shows, so the two never disagree. Still check this list each working day while it has entries: the digest only speaks once the date has passed. For each: reject the pair in the review app, push the retraction, and run the retraction consumer, as for any AECi-held edge. The Listing Accuracy Policy promises the pair is off the public site by that date. The entry drops off the list once the retraction lands. Then check the pair is gone from both product pages and the Sync Service's page. The decision's `audit_log` row (`integration.pair_contest.accepted`) keeps `metadata.retiredRowIds`, `upstreamRowIds` and `alreadyRetiredRowIds`, so the record survives a retraction that deletes the reported row. A `409 PAIR_CONTEST_CHANGED` on Confirm means a listing of the pair changed meanwhile and nothing was written: reload and accept again. A pair an endpoint vendor vetoed is fenced from promote until the veto ends, so do not expect a re-promote to bring it back. A vendor-held listing the accept retired is an admin retire: the owner's admin **Integrations** tab shows it as "Retired by AEC Integrations" with **Restore**, and the owner's own restore answers `403 INTEGRATION_RETIRED_BY_AECI`. Rehearsed on staging 2026-11-28 for a vendor-held pair (AECI-2185). The AECi-held half and the time the retraction takes are rehearsed on production in AECI-2248.

**An objection to a Sync Service removal (AECI-2192, ruling 66).** A removal takes effect when the vendor sends it, with a reason from a fixed list, and nobody checks it first. The Sync Service may then object on three grounds only. The objection lands on `/admin/contests`, in the Sync Service integrations section, inside the removal it names, and the alert email goes to the support inbox. AECi admins see it. The AECi operator, today Chris, owns the queue and decides it. Answer it, accepted or declined, within five business days of receiving it: Monday to Friday, US federal holidays excluded, as the Listing Accuracy Policy defines them. The alert email is the trigger. The queue shows each open objection's answer-by date and marks it "Answer overdue" once that date has passed. The evidence each ground needs and what we never decide are in `ADMIN_PANEL_SPEC.md` §5.12 "Who owns the objection queue". **Accept and end the removal** brings every row on the pair key back at once, and both vendors are told why. **Decline** leaves it, and the Sync Service is told why. The same five grounds are the only reasons to use **End this removal** without an objection: the three objection grounds, the vendor's claim to the product ended or suspended, or the law requires it. A claim ending does not end a removal by itself: when you end or suspend a claim (`docs/runbooks/README.md`), check `/admin/contests` for removals that vendor filed, and end each with `claim_ended_or_suspended`. An objection by email from a Sync Service with no seat is `docs/runbooks/listing-submissions.md` §6c.

**One wrong data flow on a claimed Sync Service integration (AECI-2139).** The owner maintains these flows, and a report from an endpoint vendor is the owner's to decide. But when a public source we can verify shows one flow is wrong, AECi corrects it. The Listing Accuracy Policy promises it within five business days of confirming the error, Monday to Friday, US federal holidays excluded.

1. Open the owner's page, `/admin/vendors/:id`, Vendor tab, **Data flow corrections**. From `/admin/contests` an owner-routed data flow report links there with the row and the flow chosen.
2. Choose the integration and the data flow. A row the review app still holds (unclaimed), a retired or vetoed row, or one no Sync Service delivers says so and offers no flows. Retract an unclaimed row's flow in the review app instead.
3. Choose **Remove it from the public page**, or **List it in the right direction** and the direction. If the owner removed the flow in that direction, the form refuses: remove instead.
4. Paste the https source, write the reason the owner reads, and add an internal note if you need one. Save.
5. Check the pair page. The flow is gone, or listed the right way, and "About this listing" reads "A data flow: Removed by AEC Integrations on {date} · Source" or "Corrected by…". The rest of the integration stays listed. The owner is told in Messages and cannot undo it.
6. If the correction was wrong, **Lift** it on the same panel, with a reason. The flow then follows the owner's own answer again. A replacement flow a redirect listed stays, as an AECi flow the owner can answer.

**What "hidden" means.** Counsel's Q20 answer says a reversible hidden state "will normally meet the practical purpose of removal". It "does not meet an order or duty requiring deletion of the underlying data". Retained data "remains discoverable". So a hide never answers an order to delete. Send any deletion order to Chris before you act.

### Which requests oblige us to act

Counsel's table, from the Q20 and Q21 answers of 2026-11-04 (`LEGAL_COUNSEL_RECORD.md`). The decision rule was recorded on AECI-1238 the same day. The first three columns are that rule. The last column maps it to the tool we have.

| # | Request | Obliged? | Action | In the admin panel |
|---|---|---|---|---|
| 1 | A vendor asks to be removed, and the listing is accurate | No | Refuse politely. Offer the correction route. | No hide. |
| 2 | A vendor says the listing is inaccurate, and we cannot verify either way | No. But knowingly keeping a materially false listing risks a claim under Fla. Stat. 501.204 (FDUTPA) | Investigate. Hide the contested value pending verification. Correct what is proved. Record receipt, verification, interim hide and decision. Act in days. | A single value on any record: the value hide ("Hide a value" below). Once it is proved wrong on a vendor-held record, correct it with a field correction (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.5), which ends the hide. On an AECi-held record, correct it upstream in the review app and promote it. The new value ends the hide. A whole listing that is materially false: hide it as `complaint_under_review`. |
| 3 | The company or product is defunct | Policy | Verify it: a dissolution record, or the product site says it is discontinued. Then take it down. | Hide as `defunct`, with the evidence as the source. The monthly check that finds these is `catalog-freshness.md`. |
| 4 | A trademark or copyright complaint about a name or logo | No for a name, which is nominative use. A compliant DMCA notice (17 U.S.C. 512) or a court order changes that for a logo or screenshot | Name: refuse. Logo or screenshot: the DMCA process (`docs/runbooks/legal.md` "Copyright notice or counter-notice", logged on `/admin/dmca`) or the order. Otherwise refuse. | No hide for a name. A logo under a compliant notice or order: Remove on objection (`docs/runbooks/listing-submissions.md` §6a). An order that covers the whole listing: hide as `lawful_order`. |
| 5 | A defamation claim about a listing's text, not a review | Vendor-authored text: Section 230 applies, and a bare notice creates no duty. Our own text: correct or remove it if proved false | Investigate with proof. Hide pending verification. Correct our own text when it is proved false. Fla. Stat. 770.01's presuit notice rule applies to media defendants. | One text value on any record: the value hide ("Hide a value" below). A whole listing: hide as `complaint_under_review`. Correct our own text upstream in the review app and promote it. The promote ends the value hide. |
| 6 | A court order, or lawful government process | Yes, within its scope | Comply. An informal government request is not an order. | Hide as `lawful_order`, with the order as the source. An order that requires deletion goes to Chris first. |
| 7 | A request about a named person, not a company | No general right. The Florida Digital Bill of Rights does not reach us | Refuse, unless it is personal data we hold in a review. Handle that under the privacy policy. | No hide. |
| 8 | A cease-and-desist letter from a vendor that never claimed its listing and has no contract with us | No. It is a demand, not an obligation | Reply with the correction route as a process we offer, never as terms we impose. Never admit falsity. | No hide. |

Two further rules from the same answers:

- **Notice and a dispute route are not required by statute.** Both bind us once a policy promises them (Q20). The Listing Accuracy Policy promises both. The hide sends the notice and shows the dispute line for you.
- **A hide is interim, never a finding** (Q21 follow-up, 2026-11-05). The reason you write must not say the listing is false.

### The timeline

Counsel set a clock for a contested value (Q21 follow-up, 2026-11-05, ruling 6 in `LEGAL_COUNSEL_RECORD.md`):

| Step | Deadline | Starts |
|---|---|---|
| Hide or flag the value | 2 business days | On receipt of a public source that shows the value is wrong. A bare complaint does not start it |
| Correct a confirmed error | 5 business days | The same receipt. Only where review confirms the error against the named source |
| A disputed or complex value | 5 business days | The same receipt. Tell the requester what further verification is needed and when we expect to decide |

A business day is Monday to Friday, excluding US federal holidays, in America/New_York (`apps/api/src/lib/business-days.ts`). Correct sooner when verification is quick, because "damages can grow while a known error stays live" (Q21 follow-up). Counsel set no fixed clock for a whole-listing hide. The rule there is to "act in days, not weeks, on a documented timetable" (Q21 (c)).

The value hide computes the two value deadlines from the received date: "Hide by" (2 business days) and "Decide by" (5 business days), shown on each row under "Values under review". The same clocks run on a record AECi holds as on one a vendor holds (AECI-2315). The policy promises them for every listing. A whole-listing hide has no computed deadline. Count it from the received date by hand.

### Hide a listing

1. **Record the request.** Note the date AECi received it and the link to the public source. A `complaint_under_review` hide is refused without a source link.
2. **Open the company** at `/admin/vendors/:id`.
   - A whole company: the Vendor tab, "Listing visibility", **Hide from the public site**.
   - One product: the Products tab, open the row's **Actions** menu and choose **Hide from public site**.
3. **Fill in the form.** Pick the kind from the table above. Enter the received date and the source link. Write the reason for the vendor to read. Put anything else in the internal note, which no vendor sees.
4. **Confirm.** For a company, the confirm step lists every product that will also be hidden. That includes a product shared with another company that stays live (ruled 2026-11-09).
5. **Check the result.** The company, product and pair pages answer 404 once the queued purge runs. The records leave Algolia through a sync that runs right after the save.
6. **Tell the requester** by email. A claimed vendor of an affected listing gets a portal notice and a banner automatically. No email goes to it. An unclaimed company gets nothing automatically.

### Restore a listing

1. **Open the company** at `/admin/vendors/:id`.
   - A hidden company: "Listing visibility", **Restore the listing**. The confirm step lists the products that come back with it.
   - A product hidden on its own: the Products tab, open the row's **Actions** menu and choose **Restore to public site**.
2. **Write the reason** for the vendor to read, and confirm. The pages return once the purge runs. The edge caches a 404 for up to 60 seconds, so a page can lag by that much.
3. **A product hidden with its company** has no Restore action; its menu explains why. Restore the company instead. The API answers `409 LISTING_HIDDEN_WITH_VENDOR` for the same case.
4. **A product joined to two hidden companies** stays hidden when you restore one of them. It moves under the other company's hide.

### When something looks wrong

- **`409 LISTING_HIDDEN` or `LISTING_NOT_HIDDEN`.** Someone else acted first. Reload the page.
- **`409 LISTING_CHANGED_WHILE_SAVING`.** The listing changed during the save. Reload and try again.
- **A hidden listing is still in search.** The by-id sync failed. Look for `aeci.api.admin.listing_hide_algolia_sync_failed` in Workers Logs. The hide stamps `updated_at`, so the 08:00 Algolia sync removes it. To clear it sooner, see `docs/runbooks/alerts.md` "Algolia sync failed".
- **The digest reports `product_live_under_hidden_vendor`.** A visible product is joined to a hidden company. A promote or a portal write raced the hide. Hide the product on its own row. It then needs its own restore after the company's. A line ending "still hidden by a restored hide" is the reverse. The product's hide row, or its company's hide, was restored without it, and no restore will ever reach it. Check that no company joined to it is hidden. Then clear its `hidden_at` and `hidden_hide_id` with an ops script, and run a by-id Algolia sync for it.
- **The review app still shows the listing as live.** That is expected. The review mirror does not carry the hide (ADR 0044), and a `REVIEW - ` follow-up covers it.

### Hide a value

Use this for one wrong value on any listing: a company, a product or an integration, held by a vendor or by AECi (AECI-2315). Hiding is an interim step while we verify, not a finding that the value is false.

1. **Record the request.** Note the date AECi received it and the link to the public source. The hide is refused without an https source link.
2. **Open the company** at `/admin/vendors/:id`. On the Vendor tab, find "Values under review" and choose **Hide a value**. For an integration, open the company of either product it connects. An unclaimed company has a page too. A product with no company has no page to hide from. Hide the whole listing instead, or ask for a company to be added to it.
3. **Pick the record and the field.** The fields are the ones a field correction offers, plus the company and product descriptions. A product's categories, audiences, phases and trades cannot be hidden, and neither can an integration's name, type or direction.
4. **Fill in the form.** Enter the received date and the source link. Write the reason for the vendor to read. It must not say the value is false. Put anything else in the internal note. Confirm.
5. **Check the result.** The public page shows the field blank with "Under review. AEC Integrations is checking this detail." once the queued purge runs. The search record drops the value in a sync that runs right after the save. On a vendor-held record the vendor gets a portal notice with the reason and the dispute line, and a note on the field. No email goes to it. On an AECi-held record no vendor is told.
6. **Do it within 2 business days** of the received date. The row's "Hide by" date shows the deadline.

### Decide a hidden value

Decide within 5 business days of the received date. The row's "Decide by" date shows the deadline.

- **The value is right.** Choose **Restore** on the row, and write the reason for the vendor to read. The value returns to the public page.
- **The value is wrong, on a vendor-held record.** Correct it under "Field corrections" with the source. That ends the hide in the same save, and the page's "About this listing" panel shows "Corrected by AEC Integrations".
- **The value is wrong, on a record AECi holds.** Correct it in the review app and promote it. The hide stays in place until the new value arrives, then every reader shows it, and the row reads "Ended: the value changed". Then choose **Record the decision** on the row and write what we decided. That closes the request and is the record the policy promises. A promote that resends the old value does not end the hide. An integration's pricing link is never written by promote, so only **Restore** ends a hide on it.
- **You cannot decide yet.** Email the requester what further verification is needed and when you expect to decide. Then choose **Record status reply** on the row, and note what you told them. The note is internal. It changes nothing public.
- **The vendor changed the value itself.** Its save ended the hide, and the row leaves the list.
- **A vendor claimed the record while it was hidden.** The hide stays. The vendor gets no notice and no reason. Its own save that changes the field ends the hide.

The vendor can always edit a hidden field. A save that changes it ends the hide at once, and the new value goes public. If the new value is still wrong, hide it again.

### When a value hide looks wrong

- **`409 FIELD_HIDE_ACTIVE`.** The field is already hidden. Reload the page.
- **A row reads "Ended: the value changed".** The record's value changed after the hide, so the page and search already show the new value. On an AECi-held record that is a promote bringing the correction. The request is not decided yet. Choose **Record the decision** and write what we decided, before the "Decide by" date. Until then the digest keeps listing it. Hiding the field again clears the old row first.
- **`409 FIELD_HIDE_CLEARED`.** The hide ended before your restore or status reply: someone restored it, corrected it, or the vendor changed the value. Reload the page.
- **The digest reports `pair_contest_retraction_overdue`.** An accepted "not offered" pair still shows a listing AECi holds past its Retract-by date, so the Listing Accuracy Policy's five business days have run out. Retract it in the review app now (Sync Service integration, above). The line drops off the next run after the retraction lands.
- **The digest reports `field_hide_decision_overdue`.** A hide is past its "Decide by" date with no status reply. Decide it now, or send the requester a status reply and record it.
- **A hidden value is still in search.** The by-id sync failed. Check Workers Logs for the field-hide Algolia sync failure, then see `docs/runbooks/alerts.md` "Algolia sync failed".

## Move an integration to another product

Not an alert. This is the procedure for moving an integration whose product is wrong, when the vendor cannot move it itself (AECI-2452, `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.9). The screens are `ADMIN_PANEL_SPEC.md` §5.17c.

**First, who fixes it.** The badge on Operations counts open move requests with the other requests. A move keeps the integration and changes one of its two products. Where it is done depends on who writes the row:

- **Promote still writes it.** The row is unclaimed, AECi seeded it, and no company on it owns its record, or it is an unclaimed Sync Service pair. The console refuses the move with "Promote still writes this integration". Fix its products in the review app and promote. A move made here would be undone by the next promote. Then decline the request with that reason.
- **A vendor maintains it.** Move it from the console, as below.
- **An integration platform or an unclassified connector delivers it.** Nobody can move it in this build. Decline the request with that reason.

**From a request.** Open `/admin/requests` and find "Move requests". Open the row. It shows why the vendor could not move it, its note, the owner on file and the public page.

1. If the row says it no longer has the products the request named, "Move it" is off. Decline the request and say why. If the vendor still wants a move, it files a new request, or you move it from the vendor's page.
2. Choose **Move it**. Read the sentence. It says what the move keeps and clears.
3. Write the reason. The owner reads it in its portal messages. The vendor that asked is told the integration moved.
4. Add an internal note if you need one. No vendor sees it.
5. Confirm. The row turns to Moved. If the panel shows a refusal, the integration changed since the request. Decline the request with the refusal's reason.

**With no request.** Open `/admin/vendors/:id` for the owner, then **Integrations**. Choose **Move** on the row. Pick the product to change and the new product, then **Check this move**. If the check says the move cannot go ahead, it says why. Otherwise read the three lists, write the reason, add a note if you need one, choose **Continue to the move**, then **Move integration now**. An unclaimed row on an owned product is not on that tab. Move it from its request.

**What happens.** One write moves the row, keeps its owner, data flows and the owner's answers, and writes the old page's redirect. On a change of company, the old product's links are deleted, and the company that leaves loses its open change requests and its open private conversations on the row. Other companies' confirmations, the leaving company's included, are cleared unless both products are in one platform family. Every vendor of the products is told. The pair pages are purged, and the review app's ownership record is re-sent.

**Undo.** There is no undo. Moving it back writes a second move and does not restore what the first one cleared. Before a move that clears confirmations, check the outcome lists.

**Decline.** Choose **Decline**, write the reason the vendor reads, and confirm. Nothing public changes.

## Rename a live slug

Not an alert. This is the procedure for changing the slug of a vendor or product that stays live, for example after a rebrand. Retiring a row is a different case: it seeds only the redirect.

Slugs are immutable by default (`STAGE_1_PHASE_2_SPEC.md` §6.2). Promote never sends or changes one. Its update branch keeps the stored slug, so a rename is done on the app side with `ops:rename-slug` (AECI-1960). There is no admin action for it. It is an ops command, not a migration: a rename touches rows that exist only on one tier, and as a migration its redirect rows would land on every fresh database pointing at nothing (ruled 2026-10-28).

**What `--apply` does.** One SERIALIZABLE Postgres transaction, so it lands whole or not at all:

1. A sentinel that aborts the batch if the row no longer has the old slug, or another row took the new one, since the dry run.
2. The `slug` update, with `updated_at` stamped by the database clock and never at or behind the Algolia watermark. The 08:00 UTC sync then rewrites the record.
3. The removal of any redirect from the new slug. The sitemap leaves out every redirected slug, and a rename back would otherwise leave a cycle.
4. One `slug_redirects` row from the old slug to the new one (`DATABASE_SCHEMA.md` §4.3b). The detail resolvers and the pair route then 301 the old URLs.
5. For a product only, the rewrite of the old slug in `integration_endpoint_moves` (`DATABASE_SCHEMA.md` §4.3a). That table keys a moved edge's old pair page on two product slugs. An old pair URL 301s to the new slug first, and the empty pair there looks up its moves under the new slug. Without the rewrite it finds nothing, and the reader lands on an empty `noindex` page. Each pair stays in slug order, compared byte by byte so the database locale never decides it. A row whose order flips swaps its columns. A row whose rewrite already exists for the same edge, or that would pair the new slug with itself, is dropped. The dry run prints both counts as "pair moves", and the audit row records them. A vendor rename does not touch the table.
6. One `vendor.updated` / `product.updated` audit row with the slug in `before_state` and `after_state`, actor `system`, and `--operator`, `--issue` and `--reason` in `metadata`.

It then reads the result back, calls `POST /admin/purge` on the tier with `vendor:` or `product:` for the old and the new slug plus `route:404`, and marks the sitemap dirty. The purge needs `ADMIN_PURGE_TOKEN` in the shell, and on staging and demo also `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`. Without them it prints the call as a follow-up. Detail pages cache for 900 s, so a missed purge only delays the change.

**Run it.** Dry run first, on staging, then production. The dry run prints the plan, the statements, and the follow-ups that would remain. The vendor or product id comes from `/admin` or the preflight read. Production needs Chris's go-ahead.

The dry run connects as the tier's read-only role, so export `AECI_PG_URL_PRODUCTION_READONLY` first. `--apply` connects as the app role and needs `AECI_PG_URL_PRODUCTION_APP`. Every production run needs `--allow-production`, the dry run too. The sitemap mark still goes through `wrangler kv`, so `--apply` also needs `CLOUDFLARE_API_TOKEN` with Workers KV edit.

```bash
pnpm --filter @aeci/api ops:rename-slug -- --vendor VENDOR_UUID --to new-slug --env production --allow-production
pnpm --filter @aeci/api ops:rename-slug -- --vendor VENDOR_UUID --to new-slug --env production --apply --allow-production --operator you@thewbsproject.com --issue AECI-N
```

Use `--product PRODUCT_UUID` for a product. The new slug must be in canonical form (lowercase letters, digits, single hyphens), not reserved, and not held by another row. `--local` runs it on the local database (`AECI_PG_URL_LOCAL_READONLY` or `AECI_PG_URL_LOCAL_APP`).

**What stays manual.** The command prints these last, in run order, and leaves out the ones that do not apply:

1. **The sitemap or the purge**, only if the command's own write or call failed.
2. **Promote from the review app** (production). The review app stores the slug a promote returns, and no tool writes its `supabase_slug` directly. Then read `supabaseSlug` back with the `aeci-review` read tools. If the vendor has `owned_at` set, promote skips the vendor row, and the review app's vendor copy needs a look by hand.
3. **Optional: rewrite the dependent search records.** Product records carry the vendor slug, and integration records carry product slugs. The nightly sync rewrites only rows whose `updated_at` moved, so those cards link the old URL, which 301s. The step prints the `db:algolia-reset-watermark` command for `products` (vendor rename) or `integrations` (product rename).
4. **Report queued old-slug URLs.** The command lists the `gsc_recrawl_queue` rows that name the old slug. They were queued before the redirect existed and now only 301. The IndexNow drain drops its own copies before sending (`indexnow-drain.ts`). Do not delete queue rows without a ruling. For AECI-1574 Chris ruled to delete them, once the promote had queued the new-slug URLs. `scripts/ops/2026-11-openasset-slug-rename/delete-queued-old-slug.sql` is the record of that run. It is D1 SQL and historical. On Postgres, match with `strpos("url", '/products/OLD_SLUG') > 0` and run it in one transaction as the app role.
5. **Check the old URLs.** With a browser user agent (the WAF answers curl's default with 403), `curl -sI` each URL the step names. Each should return `301` with `location` on the new slug.

**Rollback** is the same command with the old slug as `--to`. It removes the redirect from the slug it restores and writes its own audit row.

**History.** AECI-1495 (Coda to Superhuman, 2026-10-28) and AECI-1574 (`openasset-connector` to `openasset-source`, 2026-11-10) ran as hand-edited SQL folders, `scripts/ops/2026-10-coda-slug-rename/` and `scripts/ops/2026-11-openasset-slug-rename/`. Those folders are run records now. Do not copy them.

## After a new Algolia record field

Not an alert. Run this once per environment after a deploy that adds a field to an Algolia record. The first case is AECI-1662 (2026-11-24): the product record gained `connector_kind`, which the `/search` "Connector type" filter and the search card chip read (`SEARCH_RANKING.md` §3.1). The second is AECI-2090 (2026-11-27): `connected_product_names`, which makes a Sync Service findable by the products it connects. Without it a Sync Service matches only its own name and description.

**Why it is needed.** The nightly sync rewrites only rows whose `updated_at` moved. An existing record keeps its old shape until its product is touched. A product record without `connector_kind` reads as unclassified: its card says "Connector" and it matches neither filter option. The CI apply step adds the facet to the index settings, but it rewrites no records.

**What rewrites itself.** A product whose kind an admin sets or changes after the deploy is re-indexed by id at once. Any promote of a product rewrites its record that night.

In run order, per environment (staging, then demo, then production):

1. **Check the deploy.** The environment's settings apply step must have run (`SEARCH_RANKING.md` §1.1). Without it the facet returns no counts. In GitHub Actions, open the latest run for the environment: `deploy.yml` "Deploy staging", `promote-to-demo.yml` or `promote-to-prod.yml`. The step "Update Algolia … index settings" must be green, on a commit that carries the field.
2. **Pick the path.** The cheapest is the watermark reset for `products` (`SEARCH_RANKING.md` §1.2). It schedules a full products sweep at the next 08:00 UTC run and never empties the index. The full reindex (`ops:algolia-full-reindex`) is faster but clears the index, so search returns nothing while it runs. Use it only off-peak.
3. **Reset the `products` watermark.** Run the dry run first, then add `--apply`. Production needs `--allow-production` on both runs. Swap `--env` for each tier. It reads `AECI_PG_URL_<TIER>_APP`.

   ```bash
   pnpm --filter @aeci/api db:algolia-reset-watermark -- --env staging --entity products
   ```
4. **Verify after the next 08:00 UTC run.** Check the field the deploy added:
   - `connector_kind` (AECI-1662): open `/search`, filter "Sync Service", and check that the known Sync Services appear with their chip. The filter lists only products whose kind an admin has set, on that environment. If it shows nothing, check that at least one kind is set ("Promoting a connector and its pairs", step 2) before suspecting the sweep. Production did not have the field on 2026-11-28 (AECI-2248).
   - `connected_product_names` (AECI-2090): search `/search` for two products a known Sync Service connects, such as "Procore Acumatica". The Sync Services that deliver the pair must appear.

Do not run the reindex to fix one product. A change of its kind re-indexes it by id. Saving the same value does nothing.

