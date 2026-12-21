/**
 * account-erase.ts — re-run the account erasures recorded after a D1 Time Travel restore
 * point (AECI-2463). The Node shell around `src/lib/account-erase-replay.ts`: argv, the
 * `wrangler d1 execute` I/O and `console`.
 * Runbook: `docs/runbooks/legal.md` "After a D1 Time Travel restore: re-run recorded deletions".
 *
 * WHAT IT DOES:
 *   1. Before the restore, `--replay-since` lists every account with an `account.deleted`
 *      audit row after the restore point, oldest first. Read-only. The list goes to stdout
 *      under a header line that `--ids-file` requires.
 *   2. After the restore, `--ids-file` reads each listed account that came back and plans
 *      its erasure. `--apply` runs it: one batch per account, built from the app's own
 *      erasure statements (`erasureStatements` in `routes/account.ts`), so a replay
 *      removes exactly what the app's erasure removes. Each batch writes a new
 *      `account.deleted` audit row with `metadata.source = 'restore-replay'`.
 *
 * WHAT IT NEVER DOES:
 *   - Print an address or a name. Output is account ids and what will happen to them.
 *   - Erase the last seat of a company. That erasure also ends the claim, which this
 *     script does not plan. It lists the account and exits 1, and an operator decides.
 *   - Delete a sign-in identity, send an email, forward to PostHog or purge a cache. The
 *     original erasure did each of these, and none is undone by a D1 restore.
 *
 * SAFETY:
 *   - `--reason restore-replay` is required.
 *   - Dry run by default. `--apply` needs `--operator` and `--confirm-count N`, where N is
 *     the number of accounts the dry run would erase. Production needs `--allow-production`.
 *   - `--ids-file` refuses a file without the replay list header, so a whole-list replay
 *     file, which names living accounts, cannot be used by mistake.
 *   - Each account is re-read and re-planned right before its batch. The batch aborts if
 *     the account changed since that read.
 *
 * USAGE (from the repo root; remote needs CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID):
 *   pnpm --silent --filter @aeci/api ops:account-erase -- --env production --reason restore-replay --replay-since 2026-12-01T00:00:00Z
 *   pnpm --filter @aeci/api ops:account-erase -- --env production --reason restore-replay --ids-file /tmp/account-replay-ids.txt
 *   pnpm --filter @aeci/api ops:account-erase -- --env production --reason restore-replay --ids-file /tmp/account-replay-ids.txt \
 *     --apply --allow-production --confirm-count 3 --operator you@example.com --issue AECI-N
 *
 * Exit codes: 0 done · 1 a read or write failed, a guard refused, or a last seat was left
 * for an operator · 2 usage.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { drizzle } from 'drizzle-orm/sqlite-proxy';

import type { Db } from '../src/db/client';
import * as schema from '../src/db/schema';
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
  type AccountEraseArgs,
  type ReplayTarget,
  type Seat,
} from '../src/lib/account-erase-replay';
import { chunkAccounts, renderStatementsSql } from '../src/lib/stack-employer-deletion';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';

export interface Target {
  label: string;
  db: string;
  flags: string[];
  remote: boolean;
}

function targetFor(args: AccountEraseArgs): Target {
  if (!args.env)
    return { label: 'local', db: 'aeci-app-preview', flags: ['--local'], remote: false };
  return {
    label: args.env,
    db: `aeci-app-${args.env}`,
    flags: ['--env', args.env, '--remote'],
    remote: true,
  };
}

interface D1ExecResult<T> {
  results: T[];
  success: boolean;
  meta?: { changes?: number };
}

/**
 * The I/O seam. The spec swaps in a runner over the in-memory test D1. Async so that
 * runner can use the async test harness (AECI-2652). Every call is awaited before the
 * next one starts, so statements run in the same order as before.
 */
export type RunSql = (
  target: Target,
  sql: string,
) => Promise<D1ExecResult<Record<string, unknown>>[]>;

const runWrangler: RunSql = async (target, sql) => {
  const res = spawnSync(
    'wrangler',
    ['d1', 'execute', target.db, ...target.flags, '--json', '--command', sql],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (res.error) throw res.error;
  if (res.status !== 0) {
    // stderr is wrangler's own message. It can quote the SQL, which holds the recorded
    // address, so only its last line is shown.
    const last = res.stderr.trim().split('\n').pop() ?? '';
    throw new Error(`wrangler d1 execute failed on "${target.db}" (exit ${res.status}). ${last}`);
  }
  const start = res.stdout.indexOf('[');
  if (start === -1) throw new Error('Unexpected wrangler output (no JSON).');
  return JSON.parse(res.stdout.slice(start)) as D1ExecResult<Record<string, unknown>>[];
};

/** Builds statements only. Nothing is sent through this client. */
function builderDb(): Db {
  return drizzle(
    async () => {
      throw new Error('builder only');
    },
    { schema },
  ) as unknown as Db;
}

export interface Io {
  run: RunSql;
  log: (line: string) => void;
  error: (line: string) => void;
  readFile: (path: string) => string;
  now: () => string;
}

const defaultIo: Io = {
  run: runWrangler,
  log: (line) => console.log(line),
  error: (line) => console.error(line),
  readFile: (path) => readFileSync(path, 'utf8'),
  now: () => new Date().toISOString(),
};

export async function main(argv: string[], io: Io = defaultIo): Promise<number> {
  const parsed = parseAccountEraseArgs(argv);
  if (!parsed.ok) {
    io.error(parsed.error);
    return 2;
  }
  const args = parsed.args;
  const target = targetFor(args);
  const db = builderDb();

  if (args.apply && args.env === 'production' && !args.allowProduction) {
    io.error('Refusing to --apply on production without --allow-production.');
    return 1;
  }

  // Listing: read-only, the header then ids one per line, then stop.
  if (args.replaySince) {
    const rows =
      (await io.run(target, renderStatementsSql([accountReplayIdsQuery(db, args.replaySince)])))[0]
        ?.results ?? [];
    const ids = rows.map((r) => String(r.id));
    io.error(`${ids.length} account erasure(s) after ${args.replaySince} on ${target.db}.`);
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

  // Reads one set of accounts and the seats on their companies.
  const read = async (
    chunk: readonly string[],
  ): Promise<{ targets: ReplayTarget[]; seats: Seat[] }> => {
    const targets = parseTargets(
      (await io.run(target, renderStatementsSql([replayTargetsQuery(db, chunk)])))[0]?.results ??
        [],
    );
    const vendorIds = [...new Set(targets.flatMap((t) => (t.vendorId ? [t.vendorId] : [])))];
    const seats =
      vendorIds.length === 0
        ? []
        : parseSeats(
            (await io.run(target, renderStatementsSql([seatsQuery(db, vendorIds)])))[0]?.results ??
              [],
          );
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
  io.log(`DB:     ${target.db}${target.remote ? ` (--env ${target.label}, remote)` : ' (local)'}`);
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
      await io.run(target, renderStatementsSql(replayStatements(db, plan, ctx)));
      erased.push(id);
      io.log(`✓ ${id}  erased.`);
    } catch (err) {
      failed.push(id);
      io.error(`✗ ${id}  ${err instanceof Error ? err.message : String(err)}`);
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
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
