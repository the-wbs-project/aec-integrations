/**
 * The tested core of `scripts/check-account-logins.ts` (AECI-2405, plan P7): argv, the
 * seat-holder read and the report. The script adds the Node shell: the Postgres read
 * (`scripts/lib/pg-script.ts`, AECI-2636, as the `readonly` role), the Supabase
 * credentials and `console`.
 *
 * READ-ONLY. It runs `checkAccountLogins` (one GoTrue GET per account) and prints the
 * verdict. It prints user ids, providers, identity ids and rule names. It never prints
 * an email address.
 */

import type { AccountLoginsCheck } from './account-logins';

export const CHECK_LOGINS_D1_ENVS = ['staging', 'demo', 'production'] as const;
export type CheckLoginsEnv = (typeof CHECK_LOGINS_D1_ENVS)[number];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Where `--all-seats` reads the seat holders: the `pg-script` tier. */
export interface SeatSource {
  label: 'local' | CheckLoginsEnv;
}

export type CheckLoginsArgs =
  | { ok: true; mode: 'one'; userId: string }
  | { ok: true; mode: 'all-seats'; source: SeatSource }
  | { ok: false; error: string };

const USAGE =
  'Usage: ops:check-account-logins <user-id> | --all-seats --local | --all-seats --env staging|demo|production [--allow-production]';

function readValueFlag(argv: readonly string[], name: string): string | undefined {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  if (i !== -1 && i + 1 < argv.length) return argv[i + 1];
  return undefined;
}

/**
 * One user id, or `--all-seats` with an EXPLICIT source. There is no default database:
 * the sweep reads production only when told `--env production --allow-production`.
 */
export function parseCheckLoginsArgs(argv: readonly string[]): CheckLoginsArgs {
  const args = argv.filter((a) => a !== '--');
  if (args.includes('--all-seats')) {
    if (args.includes('--local')) {
      return {
        ok: true,
        mode: 'all-seats',
        source: { label: 'local' },
      };
    }
    const env = readValueFlag(args, '--env');
    if (!env || !(CHECK_LOGINS_D1_ENVS as readonly string[]).includes(env)) {
      return { ok: false, error: `--all-seats needs --local or --env. ${USAGE}` };
    }
    if (env === 'production' && !args.includes('--allow-production')) {
      return {
        ok: false,
        error: 'Refusing to connect to production without --allow-production.',
      };
    }
    return { ok: true, mode: 'all-seats', source: { label: env as CheckLoginsEnv } };
  }
  const userId = args.find((a) => !a.startsWith('--'));
  if (!userId || !UUID_RE.test(userId)) return { ok: false, error: USAGE };
  return { ok: true, mode: 'one', userId };
}

/** Every account that holds a vendor seat or the admin role, banned or not. Ids only. */
export const SEAT_HOLDERS_SQL =
  "SELECT id, role FROM profiles WHERE role IN ('vendor_admin', 'admin') ORDER BY id";

/** One line per account. No email address, by construction: the check carries none. */
export function formatLoginsVerdict(userId: string, check: AccountLoginsCheck): string {
  switch (check.verdict) {
    case 'clean':
      return `${userId}  clean`;
    case 'unavailable':
      return `${userId}  UNAVAILABLE (${check.reason}): do not grant on this`;
    case 'unproven': {
      const logins = check.logins
        .map((l) => `${l.provider}:${l.identityId} [${l.rules.join(', ')}]`)
        .join('; ');
      return `${userId}  UNPROVEN (${check.reason})${logins ? `  ${logins}` : ''}`;
    }
  }
}
