/**
 * Test-only doubles for the seat-grant sign-in check (AECI-2405). Imported by specs
 * only: `grantable-account.guard.spec.ts` fails on an import from anywhere else.
 *
 * `grantableForTest` is the one place outside `lib/authz.ts` that may mint a
 * {@link GrantableAccount}, so a builder spec can call a seat builder without a Hono
 * context. Production code reaches a `GrantableAccount` only through
 * `assertGrantableAccount`.
 */

import type { AccountLoginsCheck, CheckAccountLogins } from './account-logins';
import type { GrantableAccount, SeatGrantCheckDeps } from './authz';

export function grantableForTest(userId: string): GrantableAccount {
  return { userId } as unknown as GrantableAccount;
}

/** A check that always reads `clean`, with an alert sender that sends nothing. */
export const CLEAN_LOGINS_FOR_TEST: SeatGrantCheckDeps = {
  checkLogins: async () => ({ verdict: 'clean' }),
  sendAlert: async () => 'skipped',
};

/** A check that returns `verdict` for every account. */
export function loginsCheckForTest(verdict: AccountLoginsCheck): CheckAccountLogins {
  return async () => verdict;
}
