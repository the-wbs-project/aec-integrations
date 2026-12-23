/**
 * check-account-logins.ts — the seat-grant sign-in check, by hand (AECI-2405, plan P7,
 * `docs/AUTH_AND_RLS.md` §3.3, `docs/runbooks/account-requests.md`). The Node shell
 * around `src/lib/account-logins-report.ts`.
 *
 * WHAT IT DOES:
 *   - `<user-id>`: runs `checkAccountLogins` for that account against the Supabase
 *     project and prints the verdict. Run it before granting the admin role.
 *   - `--all-seats --local | --env <env>`: reads every `vendor_admin` and `admin`
 *     profile id from that tier's Postgres and prints one verdict per account. The existing-seat
 *     sweep.
 *
 * SAFETY:
 *   - READ-ONLY. One GoTrue `GET /auth/v1/admin/users/{id}` per account, and on
 *     `--all-seats` one `SELECT` on Postgres as the `readonly` role. It writes nothing
 *     anywhere.
 *   - Prints user ids, providers, identity ids and rule names. Never an email address.
 *   - `--all-seats` reads a deployed tier only when given `--env`. There is no default.
 *     Production also needs `--allow-production`.
 *   - Every environment shares one Supabase project, so the GoTrue read is always the
 *     production auth project.
 *
 * USAGE (from apps/api). Supabase credentials come from SUPABASE_URL and
 * SUPABASE_SERVICE_ROLE_KEY in the environment, else from `.dev.vars`. `--all-seats`
 * needs `AECI_PG_URL_<TIER>_READONLY` (AECI-2636).
 *   pnpm --filter @aeci/api ops:check-account-logins -- <user-id>
 *   pnpm --filter @aeci/api ops:check-account-logins -- --all-seats --local
 *   pnpm --filter @aeci/api ops:check-account-logins -- --all-seats --env production --allow-production
 *
 * Exit codes: 0 every account clean · 1 any account not clean, or a read failed · 2 usage.
 */

import type { Env } from '../src/env';
import { checkAccountLogins } from '../src/lib/account-logins';
import {
  SEAT_HOLDERS_SQL,
  formatLoginsVerdict,
  parseCheckLoginsArgs,
  type SeatSource,
} from '../src/lib/account-logins-report';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import { readDevVar } from './lib/local-dev-vars.mjs';
import { openScriptDb, type ScriptDb } from './lib/pg-script-db';
import { describePgTarget, pgRows, pgTargetFor } from './lib/pg-script';

export interface CheckLoginsIo {
  env?: Readonly<Record<string, string | undefined>>;
  /** A connection the caller owns (a spec's test database). Not ended here. */
  sdb?: ScriptDb;
  /** The GoTrue check. A spec replaces it. */
  check?: typeof checkAccountLogins;
}

async function readSeatHolders(
  source: SeatSource,
  io: CheckLoginsIo,
): Promise<{ id: string; role: string }[]> {
  if (io.sdb) return pgRows(io.sdb.client, SEAT_HOLDERS_SQL);
  const sdb = await openScriptDb(pgTargetFor(source.label, 'readonly'), {
    env: io.env,
    applicationName: 'check-account-logins',
  });
  try {
    return await pgRows(sdb.client, SEAT_HOLDERS_SQL);
  } finally {
    await sdb.end();
  }
}

export async function main(argv: string[], io: CheckLoginsIo = {}): Promise<number> {
  const args = parseCheckLoginsArgs(argv);
  if (!args.ok) {
    console.error(args.error);
    return 2;
  }
  // An injected env is the whole environment: `.dev.vars` is read only for a real run.
  const shell = io.env ?? process.env;
  const devVar = (name: string) => (io.env ? undefined : readDevVar(name));
  const env = {
    SUPABASE_URL: shell.SUPABASE_URL || devVar('SUPABASE_URL'),
    SUPABASE_SERVICE_ROLE_KEY:
      shell.SUPABASE_SERVICE_ROLE_KEY || devVar('SUPABASE_SERVICE_ROLE_KEY'),
  } as Env;
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, or put them in .dev.vars.');
    return 2;
  }

  const ids =
    args.mode === 'one'
      ? [args.userId]
      : (await readSeatHolders(args.source, io)).map((row) => row.id);
  if (args.mode === 'all-seats') {
    const where = describePgTarget(pgTargetFor(args.source.label, 'readonly'));
    console.log(`Seat holders and admins on ${where}: ${ids.length}`);
  }
  const check = io.check ?? checkAccountLogins;

  let notClean = 0;
  // One account at a time: a sweep of a few dozen needs no fan-out.
  for (const id of ids) {
    const result = await check(env, id);
    if (result.verdict !== 'clean') notClean += 1;
    console.log(formatLoginsVerdict(id, result));
  }
  if (ids.length > 1) console.log(`${ids.length - notClean} clean, ${notClean} not clean.`);
  return notClean === 0 ? 0 : 1;
}

// Entrypoint guard — importing this module must not run main().
if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
