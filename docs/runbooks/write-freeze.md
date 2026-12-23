# Write freeze

How to stop every database write on one tier for a maintenance window, and how to lift it.
Built for the database cutover in ADR 0065 (AECI-2618). The API contract is
`docs/API_CONTRACTS.md` §4.1b.

## What the freeze does

The switch is one KV key, `ops:write-freeze`, in the tier's `TAXONOMY_KV` namespace. Setting
it freezes the tier. Deleting it lifts the freeze. No deploy is involved.

While the key is set:

- Every write route answers `503 WRITE_FROZEN` with a `Retry-After` header. Reads work.
- The Stripe, Resend and Linear webhooks answer 503, so each sender retries later.
- The database client refuses every insert, update and delete, including writes on GET routes,
  in `waitUntil`, in crons, in queue consumers and in the promote Workflow.
- A cron whose job runs inline skips it and logs `aeci.write_freeze.cron_skipped`. A cron whose
  job is queue-backed still sends its message, which waits in the queue.
- A queue consumer runs nothing. It retries the whole batch after the flag's delay and logs
  `aeci.write_freeze.queue_deferred`. Each retry spends one of the message's attempts. That is
  why you pause delivery first: a paused queue delivers nothing, so no attempt is spent.

The web app shows its existing error state on a 503. There is no maintenance page.

**Expect these signals while frozen.** They are the freeze working, not a fault:

- The "Worker 5xx rate" alert can fire, because every refused write is a 503.
- `aeci.user_activity.write` counts `outcome:failed` for signed-in visitors, because the
  activity record is a write.
- PostHog Logs and Workers Logs show `aeci.write_freeze.cron_skipped` and
  `aeci.write_freeze.queue_deferred`.

**How fast it takes effect.** Each Worker isolate re-reads the key every 10 seconds, and only
when something tries to write. KV's own edge cache can add up to 60 seconds. Allow 90 seconds
after a flip before you rely on it.

**If KV fails.** The read fails open. A KV outage during the freeze lets writes through. The
cutover's row-count check is what catches that.

## What the freeze does not cover

- **Ops scripts and CI jobs that connect directly.** On the Postgres flip branch, every script on
  `apps/api/scripts/lib/pg-script.ts` and every workflow with an `AECI_PG_URL_*` secret connects
  straight to the database, not through the Worker's client, so the freeze does not stop it. Do
  not run `ops:*` or `db:*` scripts with `--apply`, `pg-migrate.ts`, or the `tier-copy` or
  `reconcile-counts` workflows against a frozen tier, except as a cutover step names them.
- **`apps/agent` and the retired `apps/datatool`.** On D1 both are separate Workers that bind the
  same database directly, and the datatool can write production. The flip branch deletes
  `apps/datatool` from the repo (AECI-2637), but the deployed `aeci-datatool` Worker keeps its D1
  binding until it is deleted. The agent reads through its own read-only Hyperdrive config on the
  flip branch. Do not use either during the freeze.
- **The review app.** It keeps its own database and keeps working. Its promotes get 503 and
  must be pushed again after the freeze.
- **Supabase Auth.** Sign-in itself still works. The first API call after it that writes, the
  profile check, answers 503.
- **R2 and KV writes.** The page-view raw envelopes in R2, the sitemap keys and the promote
  payloads are not the database, so they carry on.
- **The admin MCP server.** Its read tools work. A tool that writes fails with a tool error.

## The tool

`pnpm --filter @aeci/api ops:write-freeze <command> --env <staging|demo|production>`.

| Command | Does |
|---|---|
| `status` | Shows the flag, each queue's backlog and oldest message age, and the promote Workflow's running, queued and paused instances |
| `pause` | Pauses delivery on every queue the API Worker consumes. 15 per deployed tier on 2026-12-21 |
| `resume` | Resumes delivery on the same queues |
| `flag-on` | Sets the key. `--reason "<text>"` and `--retry-after <seconds>` (default 300) are optional |
| `flag-off` | Deletes the key |

Every command is a dry run until you add `--execute`. A dry run prints the exact `wrangler`
commands and API requests and runs none. A production change also needs `--allow-production`.

The queue list comes from the tier's `queues.consumers` block in `apps/api/wrangler.jsonc`. A
new consumer is included without a code change. The two dead-letter queues have no consumer,
so the tool never pauses them, but `status` shows their depth.

The tool runs wrangler from `apps/api`, so the config's `account_id` picks The WBS Project
account. It unsets `CLOUDFLARE_API_TOKEN` for every call, because that token reaches only the
old account. Wrangler uses your OAuth login. Run `pnpm --filter @aeci/api exec wrangler login`
first if it has expired.

## Freezing a tier

Run each step only after the one before it succeeded. The examples use staging. For
production add `--allow-production` to every changing command.

1. Read the starting state. Note each queue's backlog.

   ```bash
   pnpm --filter @aeci/api ops:write-freeze status --env staging --execute
   ```

2. Pause delivery on every consumer queue. Messages keep arriving and wait in the queue.

   ```bash
   pnpm --filter @aeci/api ops:write-freeze pause --env staging --execute
   ```

3. Set the flag.

   ```bash
   pnpm --filter @aeci/api ops:write-freeze flag-on --env staging --reason "database cutover" --execute
   ```

4. Wait 90 seconds.

5. Check that writes are refused. On production, this must print `503`:

   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' -X POST https://www.aecintegrations.com/api/webhooks/linear
   ```

   Demo is the same with `https://demo.aecintegrations.com`. Staging sits behind Access, so
   open `https://staging.aecintegrations.com` in a signed-in browser and run this in the
   developer console. It must print `503`:

   ```js
   fetch('/api/webhooks/linear', { method: 'POST' }).then((r) => console.log(r.status))
   ```

   Before the freeze the same request answers `401`, because it carries no signature.

6. Wait until no promote Workflow is active. Repeat `status` until it says `None active.` A
   promote that was mid-step when the flag landed fails cleanly with nothing written. Note
   its job id, so the review app can push it again after the freeze.

The tier is now frozen. Do the maintenance.

## Lifting the freeze

1. Delete the flag.

   ```bash
   pnpm --filter @aeci/api ops:write-freeze flag-off --env staging --execute
   ```

2. Wait 90 seconds. Resuming earlier makes consumers meet a still-frozen isolate, which
   spends one attempt per message.

3. Resume delivery.

   ```bash
   pnpm --filter @aeci/api ops:write-freeze resume --env staging --execute
   ```

4. Watch the backlog drain. Repeat until every consumer queue is near its starting count.
   Check that the dead-letter queues did not grow.

   ```bash
   pnpm --filter @aeci/api ops:write-freeze status --env staging --execute
   ```

5. Catch up what the freeze skipped:
   - Ask the review app to push again any promote that failed or got 503 in the window.
   - Read the `aeci.write_freeze.cron_skipped` logs in PostHog. Each names a job. A job that
     runs every few minutes catches up at its next tick. A daily job waits a day unless you
     force-run it. Check `/admin/system` for the daily ones.

## Limits

- **Queue retention.** A message expires after 4 days in the queue. `status` warns when the
  oldest message is past half of that. No planned freeze comes close.
- **Webhook retries.** Stripe retries a failed delivery for up to 3 days, and the daily Stripe
  reconcile repairs a missed one. Resend retries on a schedule of about a day. We have not
  confirmed Linear's retry window. Keep the freeze under an hour if a Linear status change
  must not be lost, or re-apply it by hand from the Linear issue afterwards.
- **Retries spent while frozen.** If a queue was not paused, each delivery during the freeze
  spends one attempt. The scheduled-job queues allow 3, so they give up after about 15 minutes
  at the default delay. Page views allow 20, then move to their dead-letter queue.

## Staging drill (AECI-2618)

Not yet run. Deferred by Chris on 2026-12-21 until this code merges after the AECI-2600 go ruling, because staging runs `main` and a flag set before then refuses nothing. The acceptance test is: freeze staging with the steps above, load a few public
pages, see the page-view queue backlog grow in `status`, lift the freeze, and see the views
land in `page_views`. Record the run on AECI-2618.
