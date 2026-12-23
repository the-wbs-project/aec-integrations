/**
 * backfill-ownership-sync.ts — send one ownership message per already-owned vendor
 * (AECI-1418, ruling Q7 on AECI-1341; `docs/REVIEW_APP_PROMOTE_API.md` §4d). The Node
 * shell around the tested core (`src/lib/backfill-ownership-sync.ts`): argv, the
 * Postgres read (`scripts/lib/pg-script.ts`, AECI-2636, as the `readonly` role), the
 * Queues HTTP publish, and `console`. Same shape as the retired `backfill-licenses.ts`.
 *
 * WHAT IT DOES:
 *   1. Reads every vendor with `owned_at` set (or the one `--vendor` names).
 *   2. Prints them. That is the whole dry run.
 *   3. On `--apply`, publishes one `{ vendorId, reason: 'backfill', enqueuedAt }`
 *      message per vendor onto `aeci-ownership-sync-{env}`. The Worker's consumer
 *      then reads each vendor's current state and PUTs it to the review app, writing
 *      an `ownership_sync_deliveries` row per attempt. Check those rows for the result.
 *
 * SAFETY:
 *   - Dry run by default; `--apply` publishes.
 *   - Refuses any production run, a dry run too, without `--allow-production`. Its prod
 *     run needs Chris's go-ahead on the day, and AECI-1412 (the receiver) must be live
 *     first.
 *   - Refuses `--apply` with `--local`: the local queue lives inside `wrangler dev`.
 *   - Writes nothing to the database and calls nothing but the Queues API. Re-runnable: the
 *     record is the whole current state, so a second send converges to the same place.
 *
 * USAGE (from apps/api). The read needs `AECI_PG_URL_<TIER>_READONLY`. `--apply` also
 * needs CLOUDFLARE_API_TOKEN with Queues Edit, and CLOUDFLARE_ACCOUNT_ID:
 *   pnpm --filter @aeci/api ops:backfill-ownership-sync -- --local
 *   pnpm --filter @aeci/api ops:backfill-ownership-sync -- --env staging
 *   pnpm --filter @aeci/api ops:backfill-ownership-sync -- --env staging --apply --queue-id <id>
 *   pnpm --filter @aeci/api ops:backfill-ownership-sync -- --env production --apply --allow-production --queue-id <id>
 *   pnpm --filter @aeci/api ops:backfill-ownership-sync -- --env staging --vendor <uuid>
 *
 * The queue id comes from `pnpm exec wrangler queues info aeci-ownership-sync-<env>`.
 *
 * Exit codes: 0 clean · 1 a publish failed or a refusal · 2 usage.
 */

import {
  buildOwnedVendorsSql,
  formatBackfillReport,
  parseBackfillArgs,
  planOwnershipBackfill,
  publishOwnershipMessages,
  type BackfillOwnedVendorRow,
} from '../src/lib/backfill-ownership-sync';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import { openScriptDb, type ScriptDb } from './lib/pg-script-db';
import { describePgTarget, pgRows, pgTargetFor } from './lib/pg-script';

export interface BackfillIo {
  env?: Readonly<Record<string, string | undefined>>;
  /** A connection the caller owns (a spec's test database). Not ended here. */
  sdb?: ScriptDb;
  fetch?: typeof fetch;
}

export async function main(argv: string[], io: BackfillIo = {}): Promise<number> {
  const args = parseBackfillArgs(argv);
  if (!args.ok) {
    console.error(args.error);
    return 2;
  }
  const { target, apply, vendorId, queueId } = args;

  console.log('── backfill-ownership-sync ─────────────────────────────────');
  const pgTarget = pgTargetFor(target.label, 'readonly');
  console.log(`Target: ${describePgTarget(pgTarget)} → ${target.queue}`);
  console.log(`Mode:   ${apply ? 'APPLY' : 'DRY RUN'}`);
  console.log('');

  const sql = buildOwnedVendorsSql(vendorId);
  let rows: BackfillOwnedVendorRow[];
  if (io.sdb) {
    rows = await pgRows<BackfillOwnedVendorRow>(io.sdb.client, sql);
  } else {
    const sdb = await openScriptDb(pgTarget, {
      env: io.env,
      applicationName: 'backfill-ownership-sync',
    });
    try {
      rows = await pgRows<BackfillOwnedVendorRow>(sdb.client, sql);
    } finally {
      await sdb.end();
    }
  }
  console.log(formatBackfillReport(rows));
  console.log('');
  if (vendorId && rows.length === 0) {
    console.error(`✗ No vendor ${vendorId} on ${target.label}.`);
    return 1;
  }
  const messages = planOwnershipBackfill(rows, new Date());
  if (messages.length === 0) {
    console.log(`✓ Nothing to send from ${target.label}.`);
    return 0;
  }
  if (!apply) {
    console.log(
      `Dry run: would enqueue ${messages.length} message(s) on ${target.queue}. Re-run with --apply --queue-id <id>.`,
    );
    return 0;
  }

  const env = io.env ?? process.env;
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !apiToken) {
    console.error('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Queues Edit) to --apply.');
    return 2;
  }
  const outcomes = await publishOwnershipMessages({
    fetch: io.fetch ?? fetch,
    accountId,
    queueId: queueId!,
    apiToken,
    messages,
  });
  const failed = outcomes.filter((o) => !o.ok);
  for (const o of failed) {
    console.error(`  ✗ ${o.vendorId}: HTTP ${o.status ?? 'none'} ${o.error ?? ''}`);
  }
  console.log(
    `${failed.length === 0 ? '✓' : '✗'} Enqueued ${outcomes.length - failed.length} of ${outcomes.length} on ${target.queue}. Check ownership_sync_deliveries for the deliveries.`,
  );
  return failed.length === 0 ? 0 : 1;
}

// Entrypoint guard — importing this module (e.g. in tests) must not run main().
if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
