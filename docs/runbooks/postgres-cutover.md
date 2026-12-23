# Postgres cutover

> **Draft. Do not run.** This runbook waits for the go or no-go ruling (AECI-2600) and for the
> production cluster (AECI-2646). Neither exists on 2026-12-23. The loader (AECI-2641) is built
> as a draft and tested on a local Postgres only (`apps/api/scripts/pg-load/README.md`). The
> Postgres migration runner (AECI-2633) is a draft too. The demo rehearsal (AECI-2645) fills in
> the measured times and corrects the steps.

How to move one tier's app database from D1 to PlanetScale Postgres behind Hyperdrive. Decision
record: ADR 0065. The production run is AECI-2647. The demo rehearsal is AECI-2645. Staging uses the
same steps in the order AECI-2640 gives ("Staging variant" below).

## The go-live floor

**The production write freeze cannot start before 2027-01-10** (Chris, 2026-12-21, ADR 0065 §2.7).
That holds even if every other issue is done sooner. Staging and demo may run earlier.

## Who runs what

- **Chris** runs every step that changes production: the freeze, queue pauses, the export, the load,
  the promote and its approval, the unfreeze.
- An agent may run one production step per turn, only with Chris's go in that turn, and reports
  after each (AECI-2647).
- Read-only checks say "Chris or agent".

## Before you start

Every box must be checked. Most are other issues.

- [ ] AECI-2600 ruled go. ADR 0065 is Accepted.
- [ ] AECI-2599, the legal check for PlanetScale as a processor, is closed.
- [ ] The tier's database, roles and Hyperdrive config exist: AECI-2642 for staging and demo,
      AECI-2646 for production. The Hyperdrive config id is recorded on that issue.
- [ ] The loader (AECI-2641) is built and has passed its tests.
- [ ] The flip build passed its proofs on a separate deploy (AECI-2644).
- [ ] The break-glass deploy is proven on demo (AECI-2643, `d1-break-glass.md`).
- [ ] For demo: staging has run 24 hours on Postgres with no stall and no alert.
- [ ] For production: the demo rehearsal is done and the step-times table below is filled in.
- [ ] For production: demo runs the flip SHA you will promote. `promote-to-prod` refuses any
      other SHA.
- [ ] The promote freeze is less than 7 days old. Past 7 days the flip is reverted on main
      (ADR 0065 §3.2).

## The day before

These need no freeze.

1. **Chris:** on the machine you will use, load two connection strings of the new database into
   the shell: the read-only role and the migrator role, both from AECI-2646. The loader reads
   them by these names (`apps/api/scripts/lib/pg-script.ts`). Each command reads one without
   echoing it. Paste it at the prompt. Never paste it into Linear or a commit.

   ```bash
   read -rs AECI_PG_URL_PRODUCTION_READONLY && export AECI_PG_URL_PRODUCTION_READONLY
   ```

   ```bash
   read -rs AECI_PG_URL_PRODUCTION_MIGRATOR && export AECI_PG_URL_PRODUCTION_MIGRATOR
   ```

2. **Chris:** apply the Postgres baseline to the tier's empty database. Use AECI-2633's migration
   runner with the tier's migrator connection. The production database is empty, so this touches
   nothing live.

   ```bash
   pnpm --filter @aeci/api db:migrate:pg -- --env production --apply --allow-production
   ```
3. **Chris:** run the loader's preflight against a fresh export of the tier. It checks every column
   with `typeof()` and scans for U+0000 and invalid UTF-8. It also checks that D1 and Postgres hold
   the same tables and columns. A failing row must be fixed in D1 before the day, never coerced.
   The export blocks the D1 database for about 26 seconds, reads included, so run it in a quiet
   hour.

   ```bash
   mkdir -p .context/pg-cutover && (cd apps/api && env -u CLOUDFLARE_API_TOKEN pnpm exec wrangler d1 export aeci-app-production --env production --remote --output ../../.context/pg-cutover/preflight.sql)
   ```

   ```bash
   pnpm --filter @aeci/api ops:pg-load preflight --env production --export .context/pg-cutover/preflight.sql --allow-production
   ```

   It must print `Preflight clean`. Each failure names the table, column and primary key.

4. **Chris:** pick the window. See "Choosing the window" below.

## Choosing the window

The freeze makes every cron skip its work instead of failing. A cron whose job runs inline skips
it. A queue-backed cron still enqueues, and the message waits in the paused queue. A daily job that
skips waits a day unless you force-run it. So a window with few daily crons costs less catch-up.

| UTC window | Daily crons that fire in it | Traffic |
|---|---|---|
| 19:00 to 21:55 | None. 22:00 on Sundays is the weekly search ingest | US afternoon, higher |
| 01:20 to 01:55 | None, but it is 35 minutes long | US night, low |
| Other times from 00:00 to 18:59 | Most hours have one, from 00:05 to 18:25 | Varies |

The `*/15`, `7-59/15`, `11-59/15` and hourly crons fire in every window. They catch up at their next
tick after the unfreeze. The 18:00 acceptance chain export reads `agreement_acceptances`. Ending
the cutover before 18:00 means that night's export runs on Postgres. Chris picks the window.

## Steps in run order

Run each step only after the one before it succeeded. Record each step's start and end time in UTC.
Run every command from the repo root.

Every `wrangler` call runs with `CLOUDFLARE_API_TOKEN` unset, because that token reaches only the old
account. Wrangler then uses your OAuth login. The freeze tool unsets it for you.

### 1. Announce

**Chris.** Tell anyone who writes to the tier that writes stop for the window: the curator, and any
pilot vendor or operator who may be working. There is no maintenance page. Writes answer 503 and
the web app shows its error state (`write-freeze.md`).

### 2. Hold promote with the curator

**Chris.** Ask the curator to push no promote until you say so. A promote during the freeze gets
503 and must be pushed again afterwards.

### 3. Turn on the write freeze

**Chris.**

```bash
pnpm --filter @aeci/api ops:write-freeze status --env production --execute
```

Note each queue's backlog. Then set the flag.

```bash
pnpm --filter @aeci/api ops:write-freeze flag-on --env production --reason "postgres cutover" --execute --allow-production
```

Run step 4 straight away. The 90-second wait and the 503 check come after it.

> **Order differs from `write-freeze.md`.** That runbook pauses the queues before it sets the flag.
> A consumer that meets the flag spends one delivery attempt per message. AECI-2645 lists the flag
> first. Between this step and step 4, each delivery spends one attempt. The scheduled-job queues
> allow 3 attempts. Whether to swap steps 3 and 4 is an open question for the rehearsal.

### 4. Pause the 15 queues

**Chris.** The tool reads the consumer list from `apps/api/wrangler.jsonc`, so the count may have
changed since 2026-12-21. The two dead-letter queues have no consumer and are not paused.

```bash
pnpm --filter @aeci/api ops:write-freeze pause --env production --execute --allow-production
```

Wait 90 seconds after step 3's flag. Then check that writes are refused. It must print `503`.
Before the freeze the same request answers `401`.

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://www.aecintegrations.com/api/webhooks/linear
```

### 5. Wait for no running Workflow instance

**Chris or agent.** Repeat until the promote Workflow line says `None active.` Note the job id of
any promote that failed in the window, so the review app can push it again.

```bash
pnpm --filter @aeci/api ops:write-freeze status --env production --execute
```

### 6. Wait 10 minutes with no new `audit_log` row

**Chris or agent.** A new row means a writer the freeze missed. Run this twice, 10 minutes apart. The
newest `created_at` and the count must not change. The command runs from `apps/api`, so the binding
resolves to the ENAM database (`docs/environments.md` "Topology").

```bash
(cd apps/api && env -u CLOUDFLARE_API_TOKEN pnpm exec wrangler d1 execute aeci-app-production --env production --remote --command "SELECT count(*) AS n, max(created_at) AS newest FROM audit_log")
```

If either value changed, stop. Find the writer before you go on. The deployed `aeci-datatool` and
`aeci-agent` Workers bind D1 directly and the freeze does not cover them. The flip branch deletes
`apps/datatool` from the repo, but the deployed Worker survives until it is deleted.

### 7. Drain buffers

**Do not drain them.** The buffer tables, such as `indexnow_queue` and `gsc_recrawl_queue`, empty
only when a cron or a person deletes their rows. The freeze refuses those deletes. The loader copies
buffer rows like any other table (AECI-2641). Record each buffer's row count here. The rows travel
with the load, step 10 proves they arrived, and the buffer's own cron drains them on Postgres after
the unfreeze.

```bash
(cd apps/api && env -u CLOUDFLARE_API_TOKEN pnpm exec wrangler d1 execute aeci-app-production --env production --remote --command "SELECT 'indexnow_queue' AS t, count(*) AS n FROM indexnow_queue UNION ALL SELECT 'gsc_recrawl_queue', count(*) FROM gsc_recrawl_queue")
```

### 8. Export

**Chris.** The export blocks the D1 database while it runs. Reads fail for that time too. On
2026-10-05 it took 26 seconds for 173 MB (`scripts/ops/2026-10-prod-d1-us-move/README.md`).

```bash
mkdir -p .context/pg-cutover && (cd apps/api && env -u CLOUDFLARE_API_TOKEN pnpm exec wrangler d1 export aeci-app-production --env production --remote --output ../../.context/pg-cutover/production.sql)
```

The file is production personal data. It stays under `.context/`, which git ignores. AECI-2649
deletes it within 30 days of the cutover.

### 9. Load

**Chris.** The loader runs preflight first and refuses to load if it fails. Then, in one
transaction, it truncates every table, loads in foreign-key order and resets every identity
sequence. A rerun truncates and reloads, so it is safe. It prints the time per table and the total.
Without `--apply` it prints the plan and writes nothing.

```bash
pnpm --filter @aeci/api ops:pg-load load --env production --export .context/pg-cutover/production.sql --apply --allow-production
```

### 10. Verify

**Chris or agent.** It compares the row count and a checksum of every table between the export and
Postgres. It checks every foreign key and CHECK. It must print `VERIFY CLEAN`.

```bash
pnpm --filter @aeci/api ops:pg-load verify --env production --export .context/pg-cutover/production.sql --allow-production
```

If any table differs, stop. Go to "Rollback before the promote".

### 11. Re-read D1 row counts and compare them with the export

**Chris or agent.** This proves nothing wrote to D1 after the export. With the queues paused and the
flag set, no table may differ, the visitor tables included. First write the count query. It counts
every table in the export.

```bash
pnpm --filter @aeci/api ops:pg-load d1-count-sql --env production --export .context/pg-cutover/production.sql --out .context/pg-cutover/d1-counts.sql --allow-production
```

Run it on D1. `--file` returns no rows, so the query goes in `--command`.

```bash
(cd apps/api && env -u CLOUDFLARE_API_TOKEN pnpm exec wrangler d1 execute aeci-app-production --env production --remote --json --command "$(cat ../../.context/pg-cutover/d1-counts.sql)" > ../../.context/pg-cutover/d1-counts.json)
```

Then compare. It reruns step 10's checks and adds the live counts. It must print `VERIFY CLEAN`.

```bash
pnpm --filter @aeci/api ops:pg-load verify --env production --export .context/pg-cutover/production.sql --d1-counts .context/pg-cutover/d1-counts.json --allow-production
```

If any table differs, stop. Go to "Rollback before the promote".

### 12. Promote the SHA

**Chris.** Run `promote-to-prod` with `commit_sha` blank, so it ships what demo runs. Read the
summary, then approve `deploy-prod-workers` (`docs/environments.md` "Promote runbook").

- The workflow's migration step runs AECI-2633's Postgres runner. The baseline is already applied,
  so it should apply nothing. To be confirmed by AECI-2633.
- The smoke reads `/api/health`. Reads work under the freeze.
- **If the smoke fails, the workflow rolls both Workers back to the D1 version.** The flag is still
  set, so D1 takes no writes. Go to "Rollback before the promote".

For staging and demo this step differs. See "Staging variant" and "Demo variant".

### 13. Smoke test

**Chris or agent.** Writes are still frozen, so test reads only.

- `https://www.aecintegrations.com/api/version` and `/_version` report the promoted SHA.
- A product page and a pair page return 200 with data.
- `/api/health` reports the database as ok.
- `/admin/system` shows the Postgres database. Its fields come from AECI-2635.

If a read fails, stop. Go to "Rollback after the promote, before the point of no return".

### 14. Unfreeze

**Chris.** Record the cutover time in the shell first. Every rollback and point-of-no-return check
below counts from it. Write it on AECI-2647 too.

```bash
export CUTOVER_AT="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" && echo "$CUTOVER_AT"
```

```bash
pnpm --filter @aeci/api ops:write-freeze flag-off --env production --execute --allow-production
```

Wait 90 seconds before step 15.

### 15. Resume queues

**Chris.**

```bash
pnpm --filter @aeci/api ops:write-freeze resume --env production --execute --allow-production
```

Repeat `status` until each consumer queue is near its starting count from step 3.

```bash
pnpm --filter @aeci/api ops:write-freeze status --env production --execute
```

Then check that writes land in Postgres. A page view should arrive within a minute.

```bash
psql "$AECI_PG_URL_PRODUCTION_READONLY" -c "SELECT count(*) AS n, max(created_at) AS newest FROM page_views"
```

### 16. Replay dead-letter queues

**Chris.** `status` shows the depth of `aeci-page-view-ingest-dlq-production` and
`aeci-link-check-dlq-production`. If both are at their step 3 depth, there is nothing to replay.
There is no replay tool today (open question). `alerts.md` describes moving page views back by hand.
A replayed page view is deduped by its key.

## After the cutover

1. **Chris:** tell the curator promotes may resume. Ask for every promote that failed in the window
   to be pushed again.
2. **Chris or agent:** catch up skipped crons, as `write-freeze.md` "Lifting the freeze" step 5 says.
3. **Chris or agent:** watch for 24 hours. No stall, no alert (AECI-2647).
4. **Chris:** record on AECI-2647 the freeze length, each step's time, and any lost work.
5. **Chris:** lift the promote freeze on main.
6. **Nobody:** touch the D1 database. It is the rollback copy until AECI-2649 deletes it, no later
   than 30 days after the cutover.
7. **Nobody:** use the deployed `aeci-datatool` Worker. The flip branch deleted `apps/datatool`
   (AECI-2637), and `ops:tier-copy`, `ops:prune-integrations` and `ops:algolia-full-reindex`
   replace it. The deployed Worker still binds D1 and can write it. Chris deletes it.
8. **Nobody:** use `aeci-agent-production` until it is redeployed with its own read-only
   production Hyperdrive config. AECI-2637 ported it to Postgres, but its id is still a
   placeholder.

## Step times

The demo rehearsal fills this table. Production then fills its own column. Staging is for
reference. Its data is smaller.

| Step | Staging (AECI-2640) | Demo (AECI-2645) | Production (AECI-2647) |
|---|---|---|---|
| 3. Freeze on | | | |
| 4. Pause queues, 90 s wait and 503 check | | | |
| 5. No running Workflow | | | |
| 6. 10 minutes with no audit row | | | |
| 7. Drain buffers | | | |
| 8. Export | | | |
| 9. Load | | | |
| 10. Verify | | | |
| 11. Re-read D1 counts | | | |
| 12. Promote, from dispatch to smoke green | | | |
| 13. Smoke test | | | |
| 14. Unfreeze, plus 90 s wait | | | |
| **Freeze length, step 3 to step 14** | | | |

**Expected freeze length.** Not measured yet. AECI-2645 states it here from the demo times. Until
then, the fixed parts add up to about 21 minutes: the two 90-second waits, 10 minutes of audit quiet,
the 26-second export and a promote of about 7 minutes. Load and verify took 7 s and 6.5 s for a
synthetic 170 MB export on a local Postgres (AECI-2641). A remote target adds network time, and
step 11 runs verify a second time.

## The point of no return

**The point of no return is the first write on Postgres that cannot be replayed into D1.** Known
examples:

- An `agreement_acceptances` row. Each night at 18:00 UTC its fingerprint enters the locked R2
  chain (ADR 0057). A rollback would leave a chain entry with no database row.
- A Stripe webhook that changes a subscription, recorded in `stripe_events`. Stripe retries a
  webhook that got 503 during the freeze, so the first one can land seconds after the unfreeze.

Check after the unfreeze, and before any rollback. `CUTOVER_AT` is the time recorded in step 14.

```bash
psql "$AECI_PG_URL_PRODUCTION_READONLY" -c "SELECT (SELECT count(*) FROM agreement_acceptances WHERE accepted_at >= '$CUTOVER_AT') AS acceptances, (SELECT count(*) FROM stripe_events WHERE received_at >= '$CUTOVER_AT') AS stripe_events"
```

If either count is above 0, the point of no return has passed.

## Rollback before the promote

Nothing has changed for visitors. D1 still serves every read.

1. **Chris:** lift the freeze and resume the queues, as `write-freeze.md` "Lifting the freeze" says.
2. **Chris:** tell the curator promotes may resume.
3. **Chris:** record what failed on AECI-2647. Do not promote (AECI-2647 notes).

## Rollback after the promote, before the point of no return

Writes made on Postgres since the cutover time are lost unless replayed into D1.

1. **Chris:** freeze the tier again: steps 3 and 4.
2. **Chris:** roll both Workers back to the D1 version. Inside the promote freeze the previous
   version is the D1 one. List the deployments first and check that.

   ```bash
   (cd apps/api && env -u CLOUDFLARE_API_TOKEN pnpm exec wrangler deployments list --env production)
   ```

   ```bash
   (cd apps/api && env -u CLOUDFLARE_API_TOKEN pnpm exec wrangler rollback --env production --message "postgres cutover rollback")
   ```

   ```bash
   (cd apps/web && env -u CLOUDFLARE_API_TOKEN pnpm exec wrangler rollback --env production --message "postgres cutover rollback")
   ```

   If the D1 version is no longer in the history, deploy it from the last D1 tag with
   `d1-break-glass.md`.
3. **Chris:** replay into D1 every `audit_log` row written on Postgres since the cutover time. No tool
   does this yet (open question).
4. **Chris:** lift the freeze and resume the queues.
5. **Chris:** purge the route-class cache tags (`docs/CICD_PLAN.md` §6.3).

## Rollback after the point of no return

There is none. Fix forward on Postgres. For data damage, use `postgres-restore-repoint.md`.

## Staging variant

Staging tracks main, so merging the flip is the staging deploy. AECI-2640 gives the order:

1. Steps 3 to 6 above, with `--env staging` and no `--allow-production`. Staging sits behind Access,
   so check the 503 from a signed-in browser, as `write-freeze.md` step 5 says.
2. Apply the baseline to the staging database.
3. Steps 8 to 11 with `--env staging`.
4. Squash-merge the batch PR to main. The deploy points staging at Postgres. This replaces step 12.
5. Steps 13 to 16 with `--env staging`.

## Demo variant

Demo uses steps 1 to 16 with `--env demo` and no `--allow-production`. Step 12 is `promote-to-demo`
with `commit_sha` blank, which ships what staging runs. It has no approval gate. The 503 check uses
`https://demo.aecintegrations.com`, because `/api/webhooks/*` bypasses Access. Time every step into
the table above.

## Open questions this runbook depends on

1. **The loader's commands.** Settled by AECI-2641 as a draft. The live-D1 re-read in step 11 has
   not run against a real D1. Whether one `wrangler d1 execute --json` call returns one result per
   statement is checked at the demo rehearsal.
2. **The migration runner.** Built by AECI-2633 as a draft (`db:migrate:pg`). On an
   already-applied baseline the promote's migration step applies nothing and re-upserts the three
   reference seeds. The flags above are confirmed at the demo rehearsal.
3. **Draining buffers under the freeze.** Settled: the rows travel with the load (step 7). The
   loader copies buffer tables like any other.
4. **Flag before pause.** AECI-2645 sets the flag before pausing the queues. `write-freeze.md` pauses
   first so no delivery attempt is spent. The rehearsal should settle which order to keep.
5. **Replaying `audit_log` into D1.** The pre-point-of-no-return rollback needs it. No tool exists.
6. **Replaying dead-letter queues.** No tool exists. `alerts.md` only describes a by-hand move.
7. **Other writes that cannot be replayed.** The list has acceptances and Stripe events. Sent emails
   and Linear issues may belong on it too.
8. **The window.** Chris picks it. The quiet-cron window is US afternoon. The low-traffic window is
   35 minutes long.
9. **Announcement channel.** There is no maintenance page or banner. Whether one is wanted for
   production is Chris's call.
