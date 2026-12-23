# `@aeci/datatool` — internal D1 copy / seed / reindex tool

A small Cloudflare-Access-gated admin Worker + web UI that does three jobs across the
three D1 environments (`staging` / `demo` / `production` — one per deploy tier,
`docs/environments.md`). The `preview` target retired with the preview tier
(AECI-1268, 2026-10-10). The `DB_PREVIEW` binding is gone too, so the deployed Worker needs a hand redeploy:

1. **Copy data env→env** — a **full clone** in **replace/mirror** mode: the
   destination becomes an exact copy of the source, table for table. By default the
   four log tables are emptied instead of copied (below). Saved software lists are
   never copied, whatever the options (below). The
   destination is `staging` or `demo`. Production can be the source, never the
   destination (AECI-1946).
2. **Seed reviews** — generate ~150–200 deterministic anonymous reviews against
   `staging` or `demo` products (the in-Worker port of `apps/api db:seed-reviews`).
   Production is refused as a seed target; only the teardown may run there.
3. **Prune orphaned integrations** — delete stranded `integrations` rows (+ their
   claims/attestations) that no upstream record points at, behind three blocking
   guards (the in-Worker port of
   `scripts/ops/2026-08-orphan-integration-cleanup/cleanup.sh`).

After either write it runs a **clean Algolia reindex** + **edge-cache purge** of
the destination, so search and the site reflect the new data immediately. The purge
is enqueued onto the destination tier's `aeci-cache-purge-{env}` queue (WC-7), which
that tier's own SSR Worker consumes.

> ⚠️ **This is a standing, browser-reachable endpoint (behind Access) that can
> delete rows in the PRODUCTION database.** Since AECI-1946 the server refuses
> production as a copy destination or a seed-apply target with **400
> `PRODUCTION_WRITE_REFUSED`**, on the dry run too, whatever confirms the request
> carries. No runbook copies or seeds into production. Two production writes remain:
> the prune and the seed teardown, which deletes only the synthetic `aeceed00-%`
> reviews. Both are dry-run by default, need the typed DB name, and need
> `prodConfirm: true`. The reindex rewrites production's Algolia indexes with no
> confirm. Treat the Access allowlist and the `TOOL_TOKEN` secret accordingly.
>
> **Check the deployed commit before you rely on this.** The tool deploys by hand,
> so the running code can lag `main`. The UI header shows the deployed commit from
> `GET /api/version`. A deployment older than the AECI-1946 commit still accepts a
> copy into production.

## How it works (and what it deliberately doesn't)

- **Copy = replace/mirror, every table except the log tables by default.** Discovers
  every user table at runtime (`introspect.ts`, excluding `sqlite_%` / `_cf_%` /
  `d1_migrations`), topologically orders by FK, clears the destination child-first,
  and reloads parent-first. The one self-FK
  (`vendor_requests.duplicate_of_request_id`) is nulled then restored. Ordering — not
  deferred FKs — is the correctness contract.
- **Log tables are cleared but not reloaded, by default** (AECI-2408). `LOG_TABLES` in
  `copy.ts` lists `page_views`, `page_view_classifications`, its ledger
  `page_view_classification_days`, `audit_log`, `job_runs` and the five `search_console_*` tables
  (AECI-936: per-URL Google and Bing figures, production only, never pruned). The request field `skipLogTables` defaults to `true`, and the UI
  checkbox "Skip traffic and audit logs" is ticked. The destination's copies are
  still emptied, because their rows reference parents the copy replaces
  (`audit_log.actor_id` → `profiles`). No other table references a log table, so the
  empty tables leave every FK valid. The dry run lists them in `skippedTables` and
  marks each in `tables` with `skipped: true` and `queries: 0`. Send
  `skipLogTables: false` to copy them as before. `page_view_product_daily` is not a
  log table here: the home page's Most viewed and trending reads use it, so it is
  copied. Nor is `promote_jobs` (below).
- **Saved software lists are never copied, and no option changes that** (AECI-2468,
  `docs/MY_STACK_SPEC.md` §4 rule 2). `NEVER_COPY_TABLES` in `copy.ts` lists
  `stack_items` and `stack_groups`, a reader's private "My stack" list and its group
  names. The destination's rows are cleared and not reloaded, so both tables end
  empty. A copy on another tier would outlive the owner's account deletion and an
  employer's deletion notice. `skipLogTables: false` does not bring them back, and
  `copyExecute` checks the list again, so an edited plan cannot load them either. The
  source is asked for a row count only. Both tables always appear in `skippedTables`,
  and the dry run also returns the list as `neverCopiedTables`. Nothing outside the
  list references either table, so the empty tables leave every FK valid.
  **Adding a `stack_*` table:** put it in `NEVER_COPY_TABLES` when it holds per-reader
  data, or in `STACK_TABLES_WITHOUT_ACCOUNT_DATA` when it holds none
  (`stack_usage_snapshots` has no account id). `copy.spec.ts` fails until it is on
  one of the two.
- **Cross-env auth coherence (post-ADR 0017).** A full clone copies `profiles` /
  `reviews` etc. whose ids reference Supabase `auth.users`. Per
  [ADR 0017](../../docs/adr/0017-single-supabase-auth-project-across-environments.md)
  **every tier shares one auth project** (`ktuhnlypztujpsseujzx`), so those
  referenced users exist everywhere — a clone from any tier into staging or demo
  stays sign-in-coherent. (This retires the
  earlier two-project caveat, where a prod↔dev clone left auth-linked rows orphaned;
  D1 has no auth FK regardless, so the insert always succeeds.)
- **Not globally atomic.** A clone spans many tables / batches; a mid-clone failure
  leaves the destination partially replaced — **re-run** (replace is idempotent).
- **Copy is sized to two Worker limits.** Memory (128 MB): rows stream one page at a
  time, and page and batch sizes come from each table's measured average row size.
  D1's 1,000 queries per invocation: a `db.batch()` counts once, so each INSERT
  packs as many rows as the 100-bound-parameter cap allows. The dry run returns
  `estimatedQueries` against `queryBudget` (1,000 less 100 held for the reindex).
  Execute refuses with **400 `COPY_TOO_LARGE`** before the destination clear when
  the estimate is over. Production → demo first hit both limits in 2026-10 at about
  680k rows, and estimated 483 queries after the fix. On 2026-12-07 it estimated 958
  queries and was refused. The four log tables cost 739 of those, so skipping them
  (now the default) brings the copy to about 219. With `skipLogTables: false` the
  budget check is unchanged. When the rest of the database outgrows the budget, the
  follow-up is a copy split across several invocations.
- **Cloudflare's D1 export/import is not a substitute** (tried 2026-12-07,
  rejected). `wrangler d1 export` blocks every other query on the source database
  while it runs, so it stalls production. And D1 cannot import its own export: the
  dump inserts rows into child tables before their parent tables exist, and the
  import does not honour `PRAGMA defer_foreign_keys` across its internal
  transactions, so it fails on the first FK.
- **Destination writes are paced against D1's 10-second resource window.** D1
  rate-limits a database that spends too much CPU and memory inside 10 seconds
  ("D1 DB is overloaded. Too many resources consumed within a 10 second window").
  On 2026-11-07 production → demo cleared 1.04M demo rows in 8.2 s of D1 time, and
  the first INSERT 10 ms later was refused, so demo was left empty. Now the copy
  rests a full 10 s after the clear, rests after each write batch for as long as the
  batch took, and retries an overloaded batch after 2, 5, 10, 10 and 13 s. Any other
  D1 error is not retried. A refused batch was never applied, so a retry cannot
  double-write. Expect a large copy to take about twice its D1 write time. Retries
  spend D1 queries from the 100-query reindex reserve.
- **`promote_jobs` is cloned too, and that is correct** (AECI-571). The table is the
  promote ingest's exactly-once ledger, keyed by job id, holding the committed ID map
  as JSON — so it must travel with the rows it describes, or a replayed job id in the
  clone would resolve to ids that no longer exist there. One thing to watch: it is the
  first table whose rows can reach ~100 KB (typical ~10 KB, capped at 512 KiB).
  `copy.ts` sizes its read page by average row bytes, so this wide table reads about
  1,000 rows per page instead of 10,000.
- **Algolia reindex = clear + repopulate, promoted-only.** The incremental cron
  can't self-heal a clone (it syncs by an `updated_at` watermark the clone
  overwrites, and `scripts/algolia-bulk-sync.ts` doesn't exist yet), so datatool
  rebuilds `{env}_products|vendors|integrations` from the fresh D1. `clear` keeps
  index settings/replicas; there's a brief empty-index window (acceptable here).
- **Records must match the API Worker's field for field.** `algolia-reindex.ts` builds
  them from raw SQL, a second copy of `toAlgoliaProduct` / `toAlgoliaVendor` in
  `apps/api/src/lib/algolia-transforms.ts`. Nothing in the type system links the two,
  and the Zod schemas default some fields (vendor `verified` defaults to `false`), so a
  forgotten field still parses. That is how a full reindex used to un-verify every
  vendor (AECI-1038). `apps/api/src/lib/algolia-builder-parity.spec.ts` builds the same
  D1 rows through both paths and asserts the product and vendor records are strictly
  equal. **Add a new record field to both builders in the same PR**, or that spec fails.
- **Vendor headquarters and founded year pass the company-facts display rule (AECI-1635).**
  The vendor builder reads each fact's source URL, `owned_at` and AECi's corrections on
  the two fields, and calls `publicCompanyFact` / `correctionFor` from
  `@aeci/shared/company-facts-display`, the same helpers the Worker uses. An unsourced
  value on a vendor that does not own its record is `null` in the record. The listing
  tier still reads the stored value (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.23).
- **Edge-cache purge = queue enqueue, `purgeEverything` (WC-7 / AECI-321).** A
  clone/seed invalidates the whole cache, so after the reindex the tool enqueues a
  single `{ purgeEverything: true, source: 'datatool' }` message onto the
  **destination tier's** `aeci-cache-purge-{env}` queue (WC-5 / ADR 0020); that tier's
  own SSR Worker consumes it and evicts its native Workers Cache. Per-Worker caches →
  **no cross-tier bleed**. An unbound queue → graceful no-op; a `queue.send`
  failure never fails the write. (The old zone HTTP purge is inert against Workers
  Cache, hence the queue.) No CF secret is needed — the producer bindings
  `CACHE_PURGE_QUEUE_{STAGING,DEMO,PRODUCTION}` are declared in `wrangler.jsonc`.
- **Prune takes the id list as INPUT, and does not derive it.** "Orphan" means
  *no upstream record points at this row* — deciding that requires reading the
  review app's curation catalog, which this Worker deliberately holds no credentials
  for. (`scripts/ops/2026-09-stranded-row-audit/` is what reads it, over MCP.)
  So the operator supplies the ids (the ops runbook's `orphan-ids.txt` produces
  them) and datatool owns the dangerous half: guards, rollback SQL, an ordered
  delete, count repair, and the refresh. That split also keeps the tool reusable
  for any future stranded-row set instead of hard-coding one batch.
- **A vendor-held row is never pruned (AECI-1005 / ADR 0035).** A row its owner has
  claimed (`claimed_at` set) or a vendor created (`origin = 'vendor'`) belongs to the
  vendor, so "no upstream record points at it" is not evidence that it is residue. The
  plan lists such ids in `vendorHeld`, and the execute path refuses with **409
  `VENDOR_HELD`**. Unlike the three guards below, **no acknowledgment overrides it**.
  The check reads `SELECT *`, so it degrades to "none held" on a tier that has not yet
  applied migration `0044`. The three DELETEs also re-assert `claimed_at IS NULL AND
  origin <> 'vendor'` at write time when the columns exist, so a row claimed after the
  check survives with its claims and attestations. **Since AECI-1088** an id that names a
  vendor-held `connector_evidenced_pairs` row is refused with `VENDOR_HELD` too. The prune
  never deletes from that table, so such an id would otherwise only show as `missing`.
- **A private row thread on a pruned claim is detached and closed (AECI-1542).** In the
  delete batch, before the claims DELETE: `claim_id` is NULLed, `anchor_snapshot` is
  written, an open thread closes `claim_removed`, and each close writes one
  `thread.closed` audit row and one `portal-thread-closed` notice per company
  (`STAGE_2_ATTESTATIONS_SPEC.md` §15.5, §15.8). The messages stay.
  The table is probed, so a tier without migration `0100` skips this. The rollback SQL
  restores the claims but does not re-attach the thread: a close never reopens.
- **Three guards block the prune**, and a non-zero value on *any* of them refuses
  the run — on the execute path too, not just in the dry-run summary. Each means
  "this row is not actually a redundant copy": `claimsUniqueToOrphans` (the
  cascade would destroy curation, not a duplicate), `orphansWithoutATwin` (no
  surviving row shares its source/target/mechanism — it is the only copy), and
  `orphansRicherThanTwin` (its `description`/`notes` are longer than its twin's,
  so editorial content would be lost).
- **A tripped guard is overridable, but only by name and with a reason.** "Not a
  redundant copy" is usually a reason to stop — but not always: when a curator has
  *editorially retracted* an edge (deleted the upstream record on purpose), the live
  D1 row must go even though it has no twin, because promote has no delete semantics
  and nothing else will ever remove it (AECI-593). So the execute path accepts
  `acknowledgeGuards` + `acknowledgeReason`:

  ```jsonc
  { "target": "production", "ids": "…", "dryRun": false,
    "confirmName": "aeci-app-production", "prodConfirm": true,
    "acknowledgeGuards": ["claimsUniqueToOrphans", "orphansWithoutATwin"],
    "acknowledgeReason": "AECI-593: curator ruled 2026-08-09 …" }
  ```

  The acknowledged set must **exactly equal** the dry run's `blocked` list — not a
  superset, not a subset. Naming a guard that reads zero proves the plan under review
  is not the plan that just ran (the data moved, or the wrong ids were pasted), so the
  run refuses rather than proceeding on a stale understanding. The reason is mandatory
  (min 20 chars) and is load-bearing: a prune writes **no** `audit_log` row for the rows
  it deletes, so the `datatool.operation` log line — operator identity, guards, reason — is the only
  durable record of why a guard was overridden. The UI renders a checkbox per tripped
  guard straight from the dry-run response, so you cannot tick one the plan did not
  report.

  **None of the three retractions this was built for ran through here.** AECI-593 was
  executed on 2026-09-07, AECI-794 and AECI-795 on 2026-09-08, all three via one-off
  scripts (`scripts/ops/2026-09-polycam-retraction/`,
  `scripts/ops/2026-09-procore-followup-retraction/`,
  `scripts/ops/2026-09-dynamics-monday-retraction/`) driving `wrangler d1 execute
  --remote`, because a script reaching this endpoint needs the Cloudflare Access service token
  and `TOOL_TOKEN` (since AECI-2667 the service token alone is a 403) and **neither is provisioned in an operator workspace** — while
  `CLOUDFLARE_API_TOKEN` is. Worth knowing before you plan the next prune around this
  API: budget for minting a credential, or expect the operation to route around the
  guards this Worker owns. **Three for three, and that was the entire stranded-row
  backlog** — this endpoint has now never been used in anger. If it is meant to be the
  path, it needs a credential an operator actually has.

  **`orphansWithoutATwin` is orientation-blind, and that produces false positives.** It
  looks for a surviving row sharing `(source_product_id, target_product_id,
  mechanism_name)`, so a **reverse-orientation** duplicate (`B → A` against the orphan's
  `A → B`) is invisible to it and the guard reports "no twin". An unequal
  `mechanism_name` does the same, including `NULL` against a set value.
  `claimsUniqueToOrphans` inherits both, and adds an exact `direction` match, so
  `a_to_b` never matches a widened `both`.

  AECI-794 is the worked example: a mirror row deliberately merged away upstream, whose
  reverse twin survives with strictly wider claims, reported
  `claimsUniqueToOrphans: 2, orphansWithoutATwin: 1`. The delete was correct and both
  guards had to be acknowledged. **A tripped guard still means stop and check — it just
  cannot, on its own, tell a unique mechanism from a reverse-orientation duplicate.**
  Check the claim data and the upstream ruling before concluding either way.

  **AECI-795 is the other side of the same coin**, so do not over-generalise from
  AECI-794. On AECI-794 both guards were false positives. On AECI-795 the same two
  guards read `claimsUniqueToOrphans: 1, orphansWithoutATwin: 1` and were **true** — no
  row of any orientation shared that pair. Identical guard sheets, opposite meanings.
  The way to tell them apart is not the guard sheet: query the pair directly in **both**
  orientations, which is what `scripts/ops/2026-09-dynamics-monday-retraction/retract.mjs`
  does. It prints that query alongside the guards and **refuses the run** if it returns
  anything, because the guard sheet alone would read identically either way.

  Error codes: `GUARD_TRIPPED` (409, a tripped guard is unacknowledged),
  `GUARD_ACK_STALE` (400, acknowledged a guard that reads zero), `ACK_REASON_REQUIRED`
  (400), `BAD_ACK_GUARDS` (400, unknown guard name). The production double-confirm
  still applies on top.
- **Prune repairs `integration_count` itself.** The column is denormalized, so
  the instant the rows are gone every affected product card overstates its count;
  leaving that to a follow-up CLI run is how drift ships. Same rule as
  `apps/api/src/lib/recompute-counts.ts` (source OR target). The reindex that
  follows is also what evicts the deleted objects from Algolia, so there is no
  separate `ops:purge-algolia-orphans` step.
- **Rollback SQL, not a backup file.** A Worker has no filesystem, and D1 has no
  undo — so *every* prune response (dry-run included) carries a complete
  `rollbackSql`: parent→child `INSERT OR IGNORE` statements recreating everything
  the delete removes. **Save it before executing.**
- **LOCAL D1 is out of scope.** A deployed Worker can't reach a dev's
  `.wrangler/state`. For local seeding use `pnpm --filter @aeci/api db:seed-reviews`.

## API

All routes are `POST` and gated by `requireAccess` (a person's Cloudflare Access
JWT, or `Authorization: Bearer <TOOL_TOKEN>`). A service-token Access JWT, which
has no `email` claim, is not enough on its own: a script sends the bearer token
too (AECI-2667). `GET /` (UI) and `GET /api/version` are
ungated (the edge Access gates the host).

Every `POST` must also send `content-type: application/json`, or it gets **415
`UNSUPPORTED_MEDIA_TYPE`**. If it sends an `Origin` header, that must be this
Worker's own origin, or it gets **403 `CROSS_SITE_REQUEST`** (AECI-2422). Both
checks run before the credential check. They stop another site, including a
sibling `*.thewbsproject.workers.dev` Worker, from posting on the operator's
Access cookie. curl sends no `Origin`, so the commands below pass as written.

| Route | Body | Notes |
|---|---|---|
| `/api/copy` | `{ source, dest, dryRun?, skipLogTables?, confirmName?, refresh? }` | `dest` is `staging` or `demo`; `dest:"production"` ⇒ **400 `PRODUCTION_WRITE_REFUSED`**, dry run included. `dryRun` defaults **true** (per-table count diff + `skippedTables` + `neverCopiedTables` + `estimatedQueries` / `queryBudget`). `skipLogTables` defaults **true** (log tables cleared, not reloaded); a non-boolean ⇒ **400 `BAD_REQUEST`**. `stack_items` and `stack_groups` are cleared and never reloaded, whatever the body says. Over budget ⇒ **400 `COPY_TOO_LARGE`**, nothing written. Execute needs `confirmName === "aeci-app-<dest>"`. |
| `/api/seed` | `{ target, action:"apply"\|"teardown", seed?, dryRun?, confirmName?, prodConfirm?, refresh? }` | `seed` default `24301` (`0x5eed`). `apply` on `production` ⇒ **400 `PRODUCTION_WRITE_REFUSED`**. `teardown` on `production` needs `prodConfirm:true`, and the UI does not offer it (use curl). |
| `/api/reindex` | `{ target, entities?, purge? }` | Rebuild search from current D1 (no DB write). |
| `/api/prune-integrations` | `{ target, ids, dryRun?, confirmName?, prodConfirm?, refresh? }` | `ids` = a JSON array **or** a pasted blob (newline/comma separated); non-UUIDs throw rather than being dropped, max 500. `dryRun` defaults **true**. Returns `footprint`, `guards`, `blocked`, `affectedSlugs`, and `rollbackSql`. A tripped guard ⇒ **409 `GUARD_TRIPPED`**; a vendor-held id ⇒ **409 `VENDOR_HELD`**, not overridable (AECI-1005); same confirm rules as above. |

`refresh` defaults **true** (reindex + cache purge after a write); set `false` to
skip. The reindex is a graceful no-op without Algolia creds; the purge is a no-op on
a tier with no cache-purge queue (local).

## Deploy (manual — not in CI, like `apps/landing`)

```bash
pnpm install
pnpm --filter @aeci/datatool deploy   # wrangler deploy + COMMIT_SHA/DEPLOYED_AT --var
```

Needs `CLOUDFLARE_API_TOKEN` (Workers Scripts: Edit + D1: Edit on all three DBs) +
`CLOUDFLARE_ACCOUNT_ID`, or `wrangler login`. Publishes to
`https://aeci-datatool.thewbsproject.workers.dev`.

### One-time config

1. **`ACCESS_TEAM_DOMAIN`** in `wrangler.jsonc` — set to
   `the-wbs-project.cloudflareaccess.com` (The WBS Project Zero Trust org,
   `docs/access.md` §1). This enables the in-Worker Access-JWT path, so an
   allowlisted operator hitting the browser UI can run the `/api/*` routes with no
   `TOOL_TOKEN`. ✅ Done.
2. **Secrets** (`wrangler secret put <NAME>` — all optional / graceful-skip).
   With step 1 done, the browser path already works; these add reindex and a
   curl/CI fallback:
   - `TOOL_TOKEN` — bearer fallback for curl/CI (and a belt-and-suspenders auth).
   - `ALGOLIA_APP_ID` + `ALGOLIA_ADMIN_KEY` — reindex. **Single shared values** (one
     Algolia app; the admin key reaches every `{env}_*` index — only the index prefix
     is per-env, derived from the target). Same un-suffixed values the `apps/api` /
     `apps/web` Workers receive from the `ALGOLIA_*` GitHub secrets — provision once,
     not per-env.
   - The **cache purge needs no secret** since WC-7: it enqueues onto the target
     tier's `aeci-cache-purge-{env}` queue (producer bindings in `wrangler.jsonc`).
     `CF_PURGE_API_TOKEN` / `CF_ZONE_ID` are no longer used (they backed the old zone
     HTTP purge) — retired in WC-10; leave them unset.

   **Deploy prerequisite:** the three `aeci-cache-purge-{staging,demo,production}`
   queues must already exist (provisioned by the WC-5 SSR/API deploy workflows). If
   they don't yet, `wrangler queues create aeci-cache-purge-<tier>` before deploying.
3. **Access** — the `aeci-*.thewbsproject.workers.dev` host is already covered by the
   single `AECi Non-Prod` app (`docs/access.md`); **no new Access app/policy**.
   Verify: `curl -I https://aeci-datatool.thewbsproject.workers.dev` → `302` to
   `cloudflareaccess.com`; a browser hit prompts the OTP for the allowlist.

## Verify (production → staging; never write production)

The first call checks the deployed commit against `main`.

```bash
H=(-H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" -H 'content-type: application/json')
U=https://aeci-datatool.thewbsproject.workers.dev

curl -s "${H[@]}" $U/api/version

# Copy dry-run → execute
curl -s "${H[@]}" -d '{"source":"production","dest":"staging","dryRun":true}'  $U/api/copy   # per-table counts
curl -s "${H[@]}" -d '{"source":"production","dest":"staging","dryRun":false,"confirmName":"aeci-app-staging"}' $U/api/copy

# Confirm dest mirrors source + Algolia matches the promoted count
pnpm --filter @aeci/api exec wrangler d1 execute aeci-app-staging --env staging --remote \
  --command "SELECT (SELECT count(*) FROM products) p, (SELECT count(*) FROM integrations) i"
#   compare with Algolia: GET https://$ALGOLIA_APP_ID-dsn.algolia.net/1/indexes/staging_products → nbHits

# Seed dry-run → apply → teardown
curl -s "${H[@]}" -d '{"target":"staging","action":"apply","dryRun":true}'  $U/api/seed   # plan summary
curl -s "${H[@]}" -d '{"target":"staging","action":"apply","dryRun":false,"confirmName":"aeci-app-staging"}' $U/api/seed
curl -s "${H[@]}" -d '{"target":"staging","action":"teardown","dryRun":false,"confirmName":"aeci-app-staging"}' $U/api/seed

# Prune orphans: dry-run, SAVE the rollback, then execute
IDS=$(paste -sd, - < scripts/ops/2026-08-orphan-integration-cleanup/orphan-ids.txt)
curl -s "${H[@]}" -d "{\"target\":\"staging\",\"ids\":\"$IDS\"}" $U/api/prune-integrations \
  | tee /tmp/prune-plan.json | jq '{found, footprint, guards, blocked, affectedSlugs}'
jq -r .rollbackSql /tmp/prune-plan.json > /tmp/prune-rollback.sql   # ← keep this
curl -s "${H[@]}" -d "{\"target\":\"staging\",\"ids\":\"$IDS\",\"dryRun\":false,\"confirmName\":\"aeci-app-staging\"}" $U/api/prune-integrations

# If (and only if) an editorial ruling retracted the content, acknowledge exactly the
# guards the dry run reported. `blocked` is pasted back verbatim — no hand-typing.
ACK=$(jq -c .blocked /tmp/prune-plan.json)
curl -s "${H[@]}" -d "{\"target\":\"staging\",\"ids\":\"$IDS\",\"dryRun\":false,\"confirmName\":\"aeci-app-staging\",\"acknowledgeGuards\":$ACK,\"acknowledgeReason\":\"AECI-NNN: <the ruling, and where it is recorded>\"}" $U/api/prune-integrations
```

**Rollback** (D1 has no undo; the saved SQL is the undo):

```bash
pnpm --filter @aeci/api exec wrangler d1 execute aeci-app-staging --env staging --remote \
  --file=/tmp/prune-rollback.sql
```

**Determinism cross-check:** the same `seed` yields byte-identical review ids in
the Worker and the CLI (both call the shared `buildPlan`). Compare the Worker's
seeded ids against `pnpm --filter @aeci/api db:seed-reviews -- --seed=24301` (dry-run
writes `seed/reviews.sql`).

## Tests

```bash
pnpm --filter @aeci/datatool test       # introspect/copy/seed/reindex/prune/routes
pnpm --filter @aeci/datatool typecheck
```

Tests run against an in-memory better-sqlite3 D1 shim (`src/test/d1.ts`) that applies
the real `apps/api/migrations`, so the schema/FKs/constraints are real.
