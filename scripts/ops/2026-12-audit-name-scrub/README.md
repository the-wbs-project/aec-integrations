# Audit name scrub (AECI-2396)

**Postgres: use `apps/api/scripts/audit-name-scrub.ts` (`pnpm --filter @aeci/api
ops:audit-name-scrub`).** AECI-2636 ported it. The `.sql` files and the `wrangler` steps below
are the D1 version, kept as history. They do not run on Postgres. If the scrub was not run on a
tier before the flip, run the ported script there:

```bash
pnpm --filter @aeci/api ops:audit-name-scrub -- --env staging
```

```bash
pnpm --filter @aeci/api ops:audit-name-scrub -- --env staging --apply
```

It reads `AECI_PG_URL_<TIER>_APP`. Production also needs `--allow-production`. Record the
counts in the table below.

**Status: not run.** A read-only count on 2026-12-06, before the AECI-2396 code was deployed, found nothing to clear on any environment. Run it after the deploy anyway, so the count is recorded on the deployed code.

| Environment | Deployed with the AECI-2396 code | Bookmark | Count before | Count after |
|---|---|---|---|---|
| `aeci-app-staging` | | | 0 (dry run, 2026-12-06) | |
| `aeci-app-demo` | | | 0 (dry run, 2026-12-06) | |
| `aeci-app-production-us` | | | 0 (dry run, 2026-12-06) | |

On 2026-12-06 production held no `account.deleted` row. Its 14 audit rows that hold a name all belong to live accounts.

## What this changes

Chris ruled on 2026-12-06 (ruling 3 on AECI-2396, ruling 88 in `docs/LEGAL_COUNSEL_RECORD.md`) that the person's name leaves the audit record when their account is deleted. The rows stay. Since AECI-2396 the erasure does it in the same batch (`auditNameErasure` in `apps/api/src/routes/account.ts`). This script does the same for accounts deleted before that.

- "Deleted" means no `profiles` row has the id. A live account is never touched.
- On rows about a deleted profile (`entity_type = 'profile'`), `apply.sql` sets `display_name` in `before_state` and `after_state`, and `seatName` in `metadata`, to JSON `null`. These are `profile.updated` and the `notification.sent` row of a seat AECi revoked.
- On `vendor_claim.granted` rows whose `metadata.seat_user_id` is a deleted profile, it sets `seat_display_name` in both states to `null`.
- The keys match `AUDIT_NAME_KEYS` in `apps/api/src/routes/account.ts`. `apps/api/src/test/audit-name-scrub.spec.ts` checks that and runs the SQL on a database built from every migration.
- Each changed row gets `metadata.names_cleared = "AECI-2396"`. Rows the erasure changes get `"erasure"`.
- The script writes one `system` audit row, `audit_log.names_scrubbed`, with the number of rows changed in `metadata.rows`.
- Every JSON function is behind `json_valid`, as in the erasure. A malformed value written by hand is skipped, not an error.
- `count.sql` is read-only. It counts the rows that still hold a name of a deleted account.

**Why an ops script and not a migration.** These rows exist only in deployed databases. A migration should only change data the migrations created (ruled 2026-10-28).

**Safe to run twice.** Each UPDATE matches only rows that still hold a name. The marker row is written only when there is at least one. The spec runs it twice and checks nothing changes the second time.

**A legal hold does not stop it.** A hold pauses the scheduled deletion of rows. This script deletes no row. Ruling 45 says a person's deletion is never blocked or delayed by a hold. If a hold names a deleted person, export their audit rows first, as `docs/runbooks/legal.md` step 2a says.

**No rollback.** `rollback.sql` only prints a note. The scrub clears names the policy says are gone, and no copy is kept in the database. The step-1 bookmark does keep them, for the D1 Time Travel window of up to 30 days. Anyone with D1 rights could restore it in that time. Restore the step-1 Time Travel bookmark only if the scrub broke something, and run `apply.sql` again straight after. Do not restore it for any other reason.

## Run order

Run each environment only after the AECI-2396 code is deployed to it. Do staging first, then demo, then production.

The commands below are for production. For staging and demo, run the same steps with `aeci-app-staging` or `aeci-app-demo` in place of `aeci-app-production-us`. Every command runs from `/tmp`, except the copy in step 0. The bare name `aeci-app-production` reaches the retired APAC copy.

### 0. Copy the SQL to /tmp

Run this from the repo root.

```bash
cp scripts/ops/2026-12-audit-name-scrub/apply.sql scripts/ops/2026-12-audit-name-scrub/count.sql /tmp/
```

### 1. Record a Time Travel bookmark

Write the bookmark into the table above.

```bash
cd /tmp && CLOUDFLARE_ACCOUNT_ID=004dc1af737b22a8aa83b3550fa9b9d3 env -u CLOUDFLARE_API_TOKEN npx wrangler d1 time-travel info aeci-app-production-us
```

### 2. Dry run: count before

`--file` returns no rows, so the count goes through `--command`. It changes nothing. If it returns `0`, record it and stop: there is nothing to apply.

```bash
cd /tmp && CLOUDFLARE_ACCOUNT_ID=004dc1af737b22a8aa83b3550fa9b9d3 env -u CLOUDFLARE_API_TOKEN npx wrangler d1 execute aeci-app-production-us --remote --json --command "$(grep -v '^--' count.sql)"
```

### 3. Apply

```bash
cd /tmp && CLOUDFLARE_ACCOUNT_ID=004dc1af737b22a8aa83b3550fa9b9d3 env -u CLOUDFLARE_API_TOKEN npx wrangler d1 execute aeci-app-production-us --remote --file apply.sql
```

### 4. Count after

Run step 2 again. It must return `0`. Then read the marker row. Its `metadata.rows` must equal the step-2 count.

```bash
cd /tmp && CLOUDFLARE_ACCOUNT_ID=004dc1af737b22a8aa83b3550fa9b9d3 env -u CLOUDFLARE_API_TOKEN npx wrangler d1 execute aeci-app-production-us --remote --json --command "SELECT created_at, metadata FROM audit_log WHERE action = 'audit_log.names_scrubbed'"
```

When production reads 0, comment the counts on AECI-2396.
