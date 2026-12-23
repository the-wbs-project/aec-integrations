# Postgres restore and repoint

> **Draft. Do not run on a live tier.** This runbook waits for the go or no-go ruling (AECI-2600) and
> for the production cluster (AECI-2646). It is first run as the restore drill on the proof deploy
> (AECI-2644), which records the time it takes. Several steps depend on answers still open in
> ADR 0065 §5.1. Each one says so.

How to rebuild the app database to a point in time on PlanetScale, and point Hyperdrive at the
rebuilt copy. This is the slow switchover Chris chose over HA on 2026-12-21 (ADR 0065 §2.1 item 4,
risk 7). HA means a standby copy with automatic failover. It is turned on at first revenue.

## When to use it

- **The single node is down** and PlanetScale cannot bring it back soon.
- **Data is damaged**, for example by a bad promote or a bad script, and must go back to a time
  before the damage.

For a bad Worker deploy with good data, roll the Worker back instead (`docs/CICD_PLAN.md` §6.1).

## What it costs

- **Every write after the restore point is lost.** That includes page views, admin edits, promotes,
  claims and acceptances.
- **Uncached pages fail while the database is down.** Cached pages keep serving.
- **It takes minutes to hours.** PlanetScale restores from a base backup and replays the write-ahead
  log to the requested time. Its docs say "typically minutes to under an hour" when a backup is
  close, and hours when it is far. The drill time goes in the table below.

## What PlanetScale offers

From the PlanetScale Postgres docs, read 2026-12-23:

- **Point-in-time recovery** restores to any moment from 2 days ago up to 5 minutes ago. A custom
  backup schedule, a manual backup or a protected backup extends the start of the window back to
  the oldest backup kept.
- **A restore creates a new branch.** It never changes the source branch. Each branch has its own
  connection details.
- **Roles come back with the branch, but their passwords are reset.** Credentials from the source
  branch do not work on the restored branch.
- **A restored branch can be promoted to production.** Production branches get the weekly
  maintenance window.
- Automatic backups run every 12 hours and are kept 2 days by default.

From the Cloudflare Hyperdrive docs, read 2026-12-23:

- `wrangler hyperdrive update` changes an existing config's origin in place. The config id does
  not change, so no Worker deploy is needed.
- "Updating the settings of an existing Hyperdrive configuration does not purge Hyperdrive's cache
  and does not tear down the existing database connection pool. New connections will be
  established using the new connection information." Our configs have caching off.

## Who runs what

Chris runs every step that changes a live tier. An agent may run read-only checks.

## Steps in run order

Run every command from the repo root. Every `wrangler` call runs with `CLOUDFLARE_API_TOKEN` unset,
because that token reaches only the old account.

### 1. Pick the restore point

**Chris.** For damaged data, pick a time just before the damage. Read `audit_log` or the promote
job's start time to find it. For a down node, pick the latest time the window allows: 5 minutes ago.
Write it down in ISO 8601 UTC.

### 2. Freeze the tier

**Chris.** Follow `write-freeze.md` "Freezing a tier". The freeze stops writes reaching the old
branch while you work, and the paused queues keep their messages for after.

If the node is down, the flag still lands, because it lives in KV. The 503 check in that runbook
still works.

### 3. List the deletions to replay

**Chris.** A restore brings back rows deleted after the restore point, such as saved software lists
and erased accounts. Take the two lists from `legal.md` "After a D1 Time Travel restore: re-run
recorded deletions" step 1, with `SINCE` set to the restore point. AECI-2636 ports those scripts to
Postgres. Their exact commands follow it.

**If the node is down, the lists cannot be taken now.** They read the audit rows on the old branch.
Take them later, if the old branch comes back, and replay them then. Record on the incident issue
that the replay is owed.

### 4. Record the current Hyperdrive config

**Chris or agent.** Load the tier's Hyperdrive config id into the shell. It is in the tier's block of
`apps/api/wrangler.jsonc` and on AECI-2646. Paste it at the prompt.

```bash
read -r AECI_HYPERDRIVE_ID && export AECI_HYPERDRIVE_ID
```

```bash
(cd apps/api && env -u CLOUDFLARE_API_TOKEN pnpm exec wrangler hyperdrive get "$AECI_HYPERDRIVE_ID")
```

Save the output on the incident issue with the password removed. Note the origin host, database,
user, caching setting and origin connection limit. Step 7 must keep the last two.

### 5. Restore to a new branch

**Chris.** In the PlanetScale dashboard:

1. Open the database, then **Backups**.
2. In **Point-in-time recovery**, choose the tier's production branch as the source.
3. Enter the restore point from step 1.
4. Click **Restore backup**.
5. Name the branch `restore-` and the restore point's date and time, for example
   `restore-20270115-1430`. Choose the same cluster size as the source.
6. Click **Restore backup** again. Wait until the branch is ready.

Depends on ADR 0065 §5.1: **can a restore run while the single node is down?** If it cannot, restore
the newest backup to a new branch instead, from the same **Backups** page. That loses up to 12 hours
of writes.

Depends on how the database was bought: **it is bought through the Cloudflare dashboard.** Whether
the PlanetScale dashboard's Backups page is reachable for it is to be confirmed on AECI-2596.

### 6. Reset the role passwords on the new branch

**Chris.** The restore keeps the app, migrator and read-only roles but resets their passwords. Reset
each role's password on the new branch in the PlanetScale dashboard. Keep the three new connection
strings in your password manager. Never paste them into Linear or a commit.

Then load the new read-only connection string into the shell.

```bash
read -rs AECI_PG_RESTORED_RO_URL && export AECI_PG_RESTORED_RO_URL
```

Check the restored data. The newest audit row must be at or before the restore point.

```bash
psql "$AECI_PG_RESTORED_RO_URL" -c "SELECT count(*) AS n, max(created_at) AS newest FROM audit_log"
```

Check the database's locale is what the baseline expects. It must match the source database.

```bash
psql "$AECI_PG_RESTORED_RO_URL" -c "SELECT datname, datcollate, datctype FROM pg_database WHERE datname = current_database()"
```

### 7. Repoint Hyperdrive

**Chris.** Load the new branch's app connection string, then update the config. Keep caching off.
The origin connection limit is kept from step 4. Check that in step 8.

```bash
read -rs AECI_PG_RESTORED_APP_URL && export AECI_PG_RESTORED_APP_URL
```

```bash
(cd apps/api && env -u CLOUDFLARE_API_TOKEN pnpm exec wrangler hyperdrive update "$AECI_HYPERDRIVE_ID" --connection-string "$AECI_PG_RESTORED_APP_URL" --caching-disabled)
```

### 8. Check the repoint

**Chris or agent.**

```bash
(cd apps/api && env -u CLOUDFLARE_API_TOKEN pnpm exec wrangler hyperdrive get "$AECI_HYPERDRIVE_ID")
```

The origin host must be the new branch. Caching must be off. The origin connection limit must match
step 4. If it does not, run `wrangler hyperdrive update` again with `--origin-connection-limit` set
to the step 4 value.

**Old connections.** Hyperdrive keeps its existing pool after an update. Only new connections reach
the new branch. When the node was down, the old connections are dead anyway. When the data was
damaged, the old branch is still up and old connections can still reach it. The freeze stops them
writing. How long Hyperdrive keeps an old connection is not documented. To be measured in the
AECI-2644 drill. If the old branch is reachable, check that no app-role session remains on it before
you lift the freeze. Load the old branch's read-only string first.

```bash
read -rs AECI_PG_OLD_RO_URL && export AECI_PG_OLD_RO_URL
```

Only the read-only role may remain.

```bash
psql "$AECI_PG_OLD_RO_URL" -c "SELECT usename, count(*) FROM pg_stat_activity WHERE datname = current_database() GROUP BY usename"
```

### 9. Smoke test reads

**Chris or agent.**

- A product page and a pair page return 200 with data.
- `/api/health` reports the database as ok.
- `/admin/system` shows the database. Its fields come from AECI-2635.

### 10. Promote the new branch to production

**Chris.** In the PlanetScale dashboard, promote the restored branch to production and make it the
default branch. Then confirm its backup schedule keeps nothing longer than 30 days (AECI-2646 step
7). The Privacy Policy promises deleted data leaves backups within 30 days.

### 11. Replace the migrator secret

**Chris.** Replace the tier's migrator connection string in its GitHub environment with the new
branch's migrator string. The secret's name is set by AECI-2633. Without this, the next promote's
migration step reaches the old branch.

### 12. Lift the freeze

**Chris.** Follow `write-freeze.md` "Lifting the freeze", including its catch-up step.

### 13. Repair what the restore undid

**Chris.**

1. Re-run the recorded deletions from step 3, as `legal.md` steps 3 and 4 say. If step 3 could not
   run, the replay is still owed.
2. Purge the route-class cache tags, so pages stop showing rows the restore removed
   (`docs/CICD_PLAN.md` §6.3).
3. Ask the curator to push again every promote after the restore point.
4. Let the daily Stripe reconcile repair subscriptions changed after the restore point. Check
   `/admin/system` the next day.
5. Check the next Algolia drift run. Records promoted after the restore point may be in the index
   but not in the database.
6. Check whether any `agreement_acceptances` row after the restore point already entered the R2
   chain. Those chain entries now have no database row. Record them on the incident issue
   (`legal.md`).

### 14. Retire the old branch

**Chris.** Keep the old branch only while you investigate. Delete it within 30 days of the restore,
for the same Privacy Policy reason as step 10. PlanetScale will not delete the default branch. Step
10 moved the default first.

## Drill result

Filled in by the AECI-2644 restore drill.

| Step | Time |
|---|---|
| 5. Restore to a new branch | |
| 6. Reset passwords and check | |
| 7 and 8. Repoint and check | |
| Old connections gone from the old branch | |
| **Total, step 2 to step 12** | |

## Open questions this runbook depends on

1. **Restore while the node is down.** ADR 0065 §5.1 asks whether a restore can run while the single
   node is down. Step 5 has a fallback to the newest backup if it cannot.
2. **What happens when a single node fails, and is there an uptime commitment.** ADR 0065 §5.1.
   This decides how long to wait for PlanetScale before starting this runbook.
3. **Maintenance restarts.** ADR 0065 §5.1. A short restart is not a reason to restore.
4. **Dashboard access for a database bought through Cloudflare.** Steps 5, 6 and 10 assume the
   PlanetScale dashboard's Backups, roles and branch pages are reachable. AECI-2596.
5. **How long Hyperdrive keeps old pool connections after an update.** Not documented. The drill
   measures it.
6. **The database locale.** Pending PlanetScale's answer (AECI-2596). The docs do not say a restore
   keeps the source's locale. Step 6 checks that the two match.
7. **The migrator secret's name.** AECI-2633.
8. **Ops scripts on Postgres.** Step 3 uses the deletion-replay scripts, which AECI-2636 ports.
