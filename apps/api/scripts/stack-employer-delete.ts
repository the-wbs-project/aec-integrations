/**
 * stack-employer-delete.ts — delete staff software lists ("My stack") on an employer's
 * notice, and re-run recorded deletions after a D1 Time Travel restore (AECI-2220,
 * `docs/MY_STACK_SPEC.md` §11.2). The Node shell around `src/lib/stack-employer-deletion.ts`:
 * argv, the `wrangler d1 execute` I/O, the Supabase read for `--domain`, and `console`.
 * Runbook: `docs/runbooks/legal.md` "Employer asks us to delete its staff's software lists".
 *
 * WHAT IT DOES (on `--apply`):
 *   For every named account that has a profile on the tier, one batch deletes its
 *   `stack_items` and `stack_groups` rows (`stackErasureStatements`, the same deletes as
 *   the account erasure) and writes one `audit_log` row, `stack.employer_deleted`, or
 *   `stack.restore_replayed` with `--reason restore-replay`. Up to 100 accounts go in one
 *   batch. A larger run uses more batches, each with its own audit rows.
 *
 * WHAT IT NEVER DOES:
 *   - Read or print list contents. The one read returns an account id and two counts.
 *     Output is account ids and counts only. `--domain` prints no email address.
 *   - Recompute vendor totals. That arrives with epic C (AECI-2210).
 *
 * SAFETY:
 *   - Dry run by default. `--apply` needs `--operator` and `--confirm-count N`, where N is
 *     the number of accounts the dry run listed. Production needs `--allow-production`.
 *   - `--replay-since` is read-only. It prints the ids to replay, one per line.
 *
 *   - `--domain` on a remote tier (any `--env`) reads SUPABASE_URL and
 *     SUPABASE_SERVICE_ROLE_KEY from the shell environment only. `.dev.vars` names the
 *     local sign-in project, so it is refused there. `--local` keeps the fallback.
 *   - The run prints the sign-in project's host before the plan.
 *   - A `--domain` that matches no sign-in account exits 1. It is never "nothing to do":
 *     the usual cause is the wrong sign-in project.
 *   - A free mailbox domain (`packages/shared/src/free-email-domains.ts`) is refused.
 *
 * USAGE (from the repo root; remote needs CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID;
 * `--domain` needs SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY in the shell):
 *   pnpm --filter @aeci/api ops:stack-employer-delete -- --env production --domain acme.com
 *   pnpm --filter @aeci/api ops:stack-employer-delete -- --env production --ids <id>,<id>
 *   pnpm --filter @aeci/api ops:stack-employer-delete -- --env production --domain acme.com \
 *     --apply --allow-production --confirm-count 12 --operator you@example.com --issue AECI-N
 *   pnpm --filter @aeci/api ops:stack-employer-delete -- --env production --replay-since 2026-12-01T00:00:00Z
 *   pnpm --filter @aeci/api ops:stack-employer-delete -- --local --ids <id>
 *
 * Exit codes: 0 done · 1 a read or write failed, a guard refused, or `--domain` matched
 * no sign-in account · 2 usage.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { drizzle } from 'drizzle-orm/sqlite-proxy';

import type { Db } from '../src/db/client';
import * as schema from '../src/db/schema';
import type { Env } from '../src/env';
import {
  accountIdsAtDomains,
  chunkAccounts,
  employerDeletionStatements,
  formatPlan,
  parseCounts,
  parseEmployerDeletionArgs,
  parseIdsFile,
  renderStatementsSql,
  replayIdsQuery,
  resolveSignInProject,
  stackCountsQuery,
  type EmployerDeletionArgs,
  type SignInProject,
} from '../src/lib/stack-employer-deletion';
import { listAllAuthUserRecords } from '../src/lib/supabase-admin';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import { readDevVar } from './lib/local-dev-vars.mjs';

interface Target {
  label: string;
  db: string;
  flags: string[];
  remote: boolean;
}

function targetFor(args: EmployerDeletionArgs): Target {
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
    // stderr is wrangler's own message. The SQL holds ids and counts only.
    throw new Error(
      `wrangler d1 execute failed on "${target.db}" (exit ${res.status}).\n${res.stderr}`,
    );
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
  listAuthRecords: (env: Env) => ReturnType<typeof listAllAuthUserRecords>;
  /** The sign-in project for a `--domain` lookup. `remote` is true for any `--env`. */
  signInProject: (remote: boolean) => SignInProject;
}

const defaultIo: Io = {
  run: runWrangler,
  log: (line) => console.log(line),
  error: (line) => console.error(line),
  readFile: (path) => readFileSync(path, 'utf8'),
  listAuthRecords: listAllAuthUserRecords,
  signInProject: (remote) => resolveSignInProject(remote, process.env, readDevVar),
};

export async function main(argv: string[], io: Io = defaultIo): Promise<number> {
  const parsed = parseEmployerDeletionArgs(argv);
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

  // Replay listing: read-only, ids one per line, then stop.
  if (args.replaySince) {
    const rows = (
      await io.run(target, renderStatementsSql([replayIdsQuery(db, args.replaySince)]))
    )[0]?.results;
    const ids = (rows ?? []).map((r) => String(r.id));
    io.error(
      `${ids.length} account(s) with a whole-list, account or employer deletion after ${args.replaySince} on ${target.db}.`,
    );
    for (const id of ids) io.log(id);
    return 0;
  }

  // 1. The accounts.
  let ids = args.ids;
  let basis: 'ids' | 'domain' | 'replay' = args.reason === 'restore-replay' ? 'replay' : 'ids';
  if (args.idsFile) {
    const file = parseIdsFile(io.readFile(args.idsFile));
    if (!file.ok) {
      io.error(file.error);
      return 2;
    }
    ids = file.ids;
  }
  if (args.domains.length > 0) {
    const project = io.signInProject(target.remote);
    if (!project.ok) {
      io.error(project.error);
      return 1;
    }
    io.log(`Sign-in project: ${project.host}`);
    const lookup = await io.listAuthRecords({
      SUPABASE_URL: project.url,
      SUPABASE_SERVICE_ROLE_KEY: project.serviceRoleKey,
    } as Env);
    if (!lookup.available) {
      io.error(
        `Could not list sign-in accounts (${lookup.reason}). Check SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.`,
      );
      return 1;
    }
    ids = accountIdsAtDomains(lookup.records, args.domains);
    basis = 'domain';
    io.log(`Sign-in accounts at ${args.domains.join(', ')}: ${ids.length}.`);
    if (ids.length === 0) {
      io.error(
        `No sign-in account is at ${args.domains.join(', ')} in the sign-in project ${project.host}. ` +
          `Check that SUPABASE_URL names the sign-in project of ${target.label}, and that the domain is spelled as the employer's addresses are. Nothing deleted.`,
      );
      return 1;
    }
  }
  if (ids.length === 0) {
    io.log('No accounts to delete. Nothing to do.');
    return 0;
  }

  // 2. Counts, per account with a profile on this tier.
  // One chunk at a time, in order, never in parallel.
  const read = async (): Promise<ReturnType<typeof parseCounts>> => {
    const out: ReturnType<typeof parseCounts> = [];
    for (const chunk of chunkAccounts(ids)) {
      out.push(
        ...parseCounts(
          (await io.run(target, renderStatementsSql([stackCountsQuery(db, chunk)])))[0]?.results ??
            [],
        ),
      );
    }
    return out;
  };
  const accounts = await read();
  const found = new Set(accounts.map((a) => a.id));
  const notFound = ids.filter((id) => !found.has(id));

  io.log(`── stack-employer-delete ─────────────────────────────`);
  io.log(`Mode:   ${args.apply ? 'APPLY' : 'DRY RUN'}`);
  io.log(`DB:     ${target.db}${target.remote ? ` (--env ${target.label}, remote)` : ' (local)'}`);
  io.log(`Reason: ${args.reason}`);
  io.log(formatPlan(accounts, notFound));

  if (accounts.length === 0) {
    io.log('No named account has a profile on this tier. Nothing to delete.');
    return 0;
  }
  if (!args.apply) {
    io.log(
      `DRY RUN. Nothing deleted. Re-run with --apply --confirm-count ${accounts.length} --operator <your email>` +
        (args.env === 'production' ? ' --allow-production' : '') +
        '.',
    );
    return 0;
  }
  if (args.confirmCount !== accounts.length) {
    io.error(
      `--confirm-count must equal the ${accounts.length} account(s) listed above. Got: ${args.confirmCount ?? '(unset)'}. Nothing deleted.`,
    );
    return 1;
  }

  // 3. Apply. One batch per chunk: each account's deletes, then its audit row.
  const ctx = { reason: args.reason, operator: args.operator!, basis, issue: args.issue };
  const batches = chunkAccounts(accounts);
  for (const [i, chunk] of batches.entries()) {
    await io.run(target, renderStatementsSql(employerDeletionStatements(db, chunk, ctx)));
    io.log(
      `✓ Batch ${i + 1} of ${batches.length}: ${chunk.length} account(s), one audit row each.`,
    );
  }

  // 4. Verify: every account now reads zero.
  const left = (await read()).filter((a) => a.items > 0 || a.groups > 0);
  if (left.length > 0) {
    io.error(`✗ ${left.length} account(s) still hold rows. Re-run the same command:`);
    for (const a of left) io.error(`  ${a.id}`);
    return 1;
  }
  io.log(`✓ Deleted. ${accounts.length} account(s) now hold no stack rows.`);
  io.log('Vendor totals are not recomputed here. That arrives with epic C (AECI-2210).');
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
