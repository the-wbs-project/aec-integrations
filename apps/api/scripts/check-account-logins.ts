/**
 * check-account-logins.ts — the seat-grant sign-in check, by hand (AECI-2405, plan P7,
 * `docs/AUTH_AND_RLS.md` §3.3, `docs/runbooks/account-requests.md`). The Node shell
 * around `src/lib/account-logins-report.ts`.
 *
 * WHAT IT DOES:
 *   - `<user-id>`: runs `checkAccountLogins` for that account against the Supabase
 *     project and prints the verdict. Run it before granting the admin role.
 *   - `--all-seats --local | --env <env>`: reads every `vendor_admin` and `admin`
 *     profile id from that D1 and prints one verdict per account. The existing-seat
 *     sweep.
 *
 * SAFETY:
 *   - READ-ONLY. One GoTrue `GET /auth/v1/admin/users/{id}` per account, and on
 *     `--all-seats` one `SELECT` on D1. It writes nothing anywhere.
 *   - Prints user ids, providers, identity ids and rule names. Never an email address.
 *   - `--all-seats` reads a remote D1 only when given `--env`. There is no default.
 *   - Every environment shares one Supabase project, so the GoTrue read is always the
 *     production auth project.
 *
 * USAGE (from apps/api). Supabase credentials come from SUPABASE_URL and
 * SUPABASE_SERVICE_ROLE_KEY in the environment, else from `.dev.vars`. `--env` needs
 * CLOUDFLARE_API_TOKEN (D1 Read) and CLOUDFLARE_ACCOUNT_ID.
 *   pnpm --filter @aeci/api ops:check-account-logins -- <user-id>
 *   pnpm --filter @aeci/api ops:check-account-logins -- --all-seats --local
 *   pnpm --filter @aeci/api ops:check-account-logins -- --all-seats --env production
 *
 * Exit codes: 0 every account clean · 1 any account not clean, or a read failed · 2 usage.
 */

import { spawnSync } from 'node:child_process';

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

interface D1ExecResult<T> {
  results: T[];
  success: boolean;
}

function readSeatHolders(source: SeatSource): { id: string; role: string }[] {
  const res = spawnSync(
    'wrangler',
    ['d1', 'execute', source.db, ...source.flags, '--json', '--command', SEAT_HOLDERS_SQL],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(
      `wrangler d1 execute failed on "${source.db}" (exit ${res.status}).\n${res.stderr}`,
    );
  }
  const start = res.stdout.indexOf('[');
  if (start === -1) throw new Error(`Unexpected wrangler output (no JSON):\n${res.stdout}`);
  return (
    (JSON.parse(res.stdout.slice(start)) as D1ExecResult<{ id: string; role: string }>[])[0]
      ?.results ?? []
  );
}

export async function main(argv: string[]): Promise<number> {
  const args = parseCheckLoginsArgs(argv);
  if (!args.ok) {
    console.error(args.error);
    return 2;
  }
  const env = {
    SUPABASE_URL: process.env.SUPABASE_URL || readDevVar('SUPABASE_URL'),
    SUPABASE_SERVICE_ROLE_KEY:
      process.env.SUPABASE_SERVICE_ROLE_KEY || readDevVar('SUPABASE_SERVICE_ROLE_KEY'),
  } as Env;
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, or put them in .dev.vars.');
    return 2;
  }

  const ids =
    args.mode === 'one' ? [args.userId] : readSeatHolders(args.source).map((row) => row.id);
  if (args.mode === 'all-seats') {
    console.log(
      `Seat holders and admins on ${args.source.db} (${args.source.label}): ${ids.length}`,
    );
  }

  let notClean = 0;
  // One account at a time: a sweep of a few dozen needs no fan-out.
  for (const id of ids) {
    const check = await checkAccountLogins(env, id);
    if (check.verdict !== 'clean') notClean += 1;
    console.log(formatLoginsVerdict(id, check));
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
