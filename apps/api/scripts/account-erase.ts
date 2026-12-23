/**
 * account-erase.ts — re-run the account erasures recorded after a database restore point
 * (AECI-2463). The Node shell around `src/lib/account-erase-replay.ts`: argv, the Postgres
 * connection (`scripts/lib/pg-script-db.ts`, AECI-2636) and `console`.
 * Runbook: `docs/runbooks/legal.md` "After a D1 Time Travel restore: re-run recorded deletions".
 *
 * WHAT IT DOES:
 *   1. Before the restore, `--replay-since` lists every account with an `account.deleted`
 *      audit row after the restore point, oldest first. Read-only. The list goes to stdout
 *      under a header line that `--ids-file` requires.
 *   2. After the restore, `--ids-file` reads each listed account that came back and plans
 *      its erasure. `--apply` runs it: one batch per account, built from the app's own
 *      erasure statements (`erasureStatements` in `routes/account.ts`) run through
 *      `runBatch`, so a replay removes exactly what the app's erasure removes. Each batch writes a new
 *      `account.deleted` audit row with `metadata.source = 'restore-replay'`.
 *
 * WHAT IT NEVER DOES:
 *   - Print an address or a name. Output is account ids and what will happen to them.
 *   - Erase the last seat of a company. That erasure also ends the claim, which this
 *     script does not plan. It lists the account and exits 1, and an operator decides.
 *   - Delete a sign-in identity, send an email, forward to PostHog or purge a cache. The
 *     original erasure did each of these, and none is undone by a database restore.
 *
 * SAFETY:
 *   - `--reason restore-replay` is required.
 *   - Dry run by default. `--apply` needs `--operator` and `--confirm-count N`, where N is
 *     the number of accounts the dry run would erase. Any production run needs
 *     `--allow-production`, a dry run and `--replay-since` included.
 *   - A dry run and `--replay-since` connect as the `readonly` role, `--apply` as `app`. The
 *     connection string comes from `AECI_PG_URL_<TIER>_<ROLE>`.
 *   - A failed statement prints its SQLSTATE and the server's message only, never the SQL
 *     or its parameters, which hold the recorded address.
 *   - `--ids-file` refuses a file without the replay list header, so a whole-list replay
 *     file, which names living accounts, cannot be used by mistake.
 *   - Each account is re-read and re-planned right before its batch. The batch aborts if
 *     the account changed since that read.
 *
 * USAGE (from the repo root; a dry run needs AECI_PG_URL_<TIER>_READONLY, `--apply` needs
 * AECI_PG_URL_<TIER>_APP):
 *   pnpm --silent --filter @aeci/api ops:account-erase -- --env production --allow-production --reason restore-replay --replay-since 2026-12-01T00:00:00Z
 *   pnpm --filter @aeci/api ops:account-erase -- --env production --allow-production --reason restore-replay --ids-file /tmp/account-replay-ids.txt
 *   pnpm --filter @aeci/api ops:account-erase -- --env production --reason restore-replay --ids-file /tmp/account-replay-ids.txt \
 *     --apply --allow-production --confirm-count 3 --operator you@example.com --issue AECI-N
 *
 * Exit codes: 0 done · 1 a read or write failed, a guard refused, or a last seat was left
 * for an operator · 2 usage.
 */

import { readFileSync } from 'node:fs';

import { runBatch } from '../src/db/batch';
import {
  accountReplayIdsQuery,
  formatReplayPlan,
  parseAccountEraseArgs,
  parseReplayList,
  parseSeats,
  parseTargets,
  planTarget,
  planTargets,
  REPLAY_LIST_HEADER,
  replayStatements,
  replayTargetsQuery,
  seatsQuery,
  type ReplayTarget,
  type Seat,
} from '../src/lib/account-erase-replay';
import type { BatchTuple } from '../src/lib/audit';
import { chunkAccounts } from '../src/lib/stack-employer-deletion';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import {
  describePgTarget,
  pgRows,
  pgTargetFor,
  productionRefusal,
  type PgTarget,
} from './lib/pg-script';
import { openScriptDb, type ScriptDb } from './lib/pg-script-db';

export interface Io {
  /** Connect to the tier. The spec passes the test database instead. */
  openDb: (target: PgTarget) => Promise<ScriptDb>;
  log: (line: string) => void;
  error: (line: string) => void;
  readFile: (path: string) => string;
  now: () => string;
}

const defaultIo: Io = {
  openDb: (target) => openScriptDb(target, { applicationName: 'account-erase' }),
  log: (line) => console.log(line),
  error: (line) => console.error(line),
  readFile: (path) => readFileSync(path, 'utf8'),
  now: () => new Date().toISOString(),
};

/** A built query's rows keyed by their SQL column names, as the parsers read them. */
function rawRows(
  sdb: ScriptDb,
  query: { toSQL(): { sql: string; params: unknown[] } },
): Promise<Record<string, unknown>[]> {
  const { sql, params } = query.toSQL();
  return pgRows<Record<string, unknown>>(sdb.client, sql, params);
}

/**
 * A failure as one line with no SQL and no parameters. Drizzle's error quotes both, and
 * the parameters hold the recorded address. The driver's error (on `cause`) carries the
 * SQLSTATE and the server's message, which name a constraint or a guard token only.
 */
export function safeErrorText(err: unknown): string {
  const cause = (err as { cause?: unknown } | null)?.cause ?? err;
  const code = (cause as { code?: unknown } | null)?.code;
  const message = cause instanceof Error ? cause.message : String(cause);
  if (/^Failed query:/.test(message)) return 'A statement failed.';
  return `${typeof code === 'string' ? `${code} ` : ''}${message.split('\n')[0]}`;
}

/** Connect, run `fn`, and always close the connection. */
async function withDb<T>(io: Io, target: PgTarget, fn: (sdb: ScriptDb) => Promise<T>): Promise<T> {
  const sdb = await io.openDb(target);
  try {
    return await fn(sdb);
  } finally {
    await sdb.end();
  }
}

export async function main(argv: string[], io: Io = defaultIo): Promise<number> {
  const parsed = parseAccountEraseArgs(argv);
  if (!parsed.ok) {
    io.error(parsed.error);
    return 2;
  }
  const args = parsed.args;
  const target = pgTargetFor(args.env, args.apply ? 'app' : 'readonly');

  const refusal = productionRefusal(args.env, args.allowProduction);
  if (refusal) {
    io.error(refusal);
    return 1;
  }

  // Listing: read-only, the header then ids one per line, then stop.
  if (args.replaySince) {
    const since = args.replaySince;
    const ids = await withDb(io, target, async (sdb) =>
      (await accountReplayIdsQuery(sdb.db, since)).map((r) => String(r.id)),
    );
    io.error(`${ids.length} account erasure(s) after ${since} on ${target.tier}.`);
    io.log(REPLAY_LIST_HEADER);
    for (const id of ids) io.log(id);
    return 0;
  }

  const list = parseReplayList(io.readFile(args.idsFile!));
  if (!list.ok) {
    io.error(list.error);
    return 2;
  }
  const ids = list.ids;
  if (ids.length === 0) {
    io.log('The list names no account. Nothing to do.');
    return 0;
  }

  return withDb(io, target, async (sdb) => {
    // Reads one set of accounts and the seats on their companies.
    const read = async (
      chunk: readonly string[],
    ): Promise<{ targets: ReplayTarget[]; seats: Seat[] }> => {
      const targets = parseTargets(await rawRows(sdb, replayTargetsQuery(sdb.db, chunk)));
      const vendorIds = [...new Set(targets.flatMap((t) => (t.vendorId ? [t.vendorId] : [])))];
      const seats =
        vendorIds.length === 0 ? [] : parseSeats(await rawRows(sdb, seatsQuery(sdb.db, vendorIds)));
      return { targets, seats };
    };
    // One chunk at a time, in order, never in parallel.
    const readAll = async (
      all: readonly string[],
    ): Promise<{ targets: ReplayTarget[]; seats: Seat[] }[]> => {
      const out: { targets: ReplayTarget[]; seats: Seat[] }[] = [];
      for (const chunk of chunkAccounts(all)) out.push(await read(chunk));
      return out;
    };

    // 1. Plan, in list order (oldest erasure first).
    const found = await readAll(ids);
    const byId = new Map(found.flatMap((f) => f.targets).map((t) => [t.id, t]));
    const seats = found.flatMap((f) => f.seats);
    const targets = ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
    const notFound = ids.filter((id) => !byId.has(id));
    const plans = planTargets(targets, seats);
    const toErase = plans.filter((p) => p.kind === 'erase');
    const lastSeats = plans.filter((p) => p.kind === 'last-seat');

    io.log(`── account-erase ─────────────────────────────────────`);
    io.log(`Mode:   ${args.apply ? 'APPLY' : 'DRY RUN'}`);
    io.log(`DB:     ${describePgTarget(target)}`);
    io.log(`Reason: restore-replay`);
    io.log(formatReplayPlan(plans, notFound));

    if (toErase.length === 0) {
      io.log('No listed account came back as a profile to erase.');
      return lastSeats.length > 0 ? 1 : 0;
    }
    if (!args.apply) {
      io.log(
        `DRY RUN. Nothing erased. Re-run with --apply --confirm-count ${toErase.length} --operator <your email>` +
          (args.env === 'production' ? ' --allow-production' : '') +
          '.',
      );
      return 0;
    }
    if (args.confirmCount !== toErase.length) {
      io.error(
        `--confirm-count must equal the ${toErase.length} account(s) to erase listed above. Got: ${args.confirmCount ?? '(unset)'}. Nothing erased.`,
      );
      return 1;
    }

    // 2. Apply. One batch per account, re-read and re-planned right before it, as the app
    // plans each erasure against the seats that are there.
    const ctx = { operator: args.operator!, issue: args.issue, now: io.now() };
    const erased: string[] = [];
    const failed: string[] = [];
    const leftForOperator = lastSeats.map((p) => p.target.id);
    for (const planned of toErase) {
      const id = planned.target.id;
      const fresh = await read([id]);
      const t = fresh.targets[0];
      if (!t) {
        io.log(`  ${id}  already gone. Nothing to erase.`);
        continue;
      }
      const plan = planTarget(t, fresh.seats);
      if (plan.kind === 'last-seat') {
        io.error(`  ${id}  NOT ERASED: now the last seat of its company (${plan.outcome}).`);
        leftForOperator.push(id);
        continue;
      }
      try {
        await runBatch(sdb.db, replayStatements(sdb.db, plan, ctx) as BatchTuple);
        erased.push(id);
        io.log(`✓ ${id}  erased.`);
      } catch (err) {
        failed.push(id);
        io.error(`✗ ${id}  ${safeErrorText(err)}`);
      }
    }

    // 3. Verify: no erased account still has a profile.
    const left =
      erased.length === 0 ? [] : (await readAll(erased)).flatMap((f) => f.targets.map((t) => t.id));
    for (const id of left) io.error(`✗ ${id}  still has a profile after its batch.`);

    io.log(`Erased: ${erased.length - left.length}. Failed: ${failed.length + left.length}.`);
    if (leftForOperator.length > 0) {
      io.error(
        `Not erased, last seat of a company: ${leftForOperator.length}. Their erasure also ends the claim. Tell Chris:`,
      );
      for (const id of leftForOperator) io.error(`  ${id}`);
    }
    if (failed.length > 0 || left.length > 0) {
      io.error(
        'Each batch is all or nothing. Run the dry run again, then --apply with the count it lists.',
      );
    }
    return failed.length + left.length + leftForOperator.length > 0 ? 1 : 0;
  });
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
