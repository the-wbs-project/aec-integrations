/**
 * Which sign-in methods on a Supabase account we can trust before a vendor seat lands
 * on it (AECI-2405, ADR 0061, `docs/AUTH_AND_RLS.md` §3.2).
 *
 * The attack this closes is the pre-account takeover. Someone plants a Microsoft work
 * or school login carrying the victim's address on an UNCONFIRMED account. Supabase
 * keeps that login when the victim later confirms the account by one-time link. A seat
 * granted to that account afterwards is a seat the planter can sign in to.
 *
 * Two halves:
 *
 *  - {@link classifyAccountLogins} is the pure rule. It takes the GoTrue user and
 *    returns `clean` or `unproven` with the logins and the rules each one broke.
 *  - {@link checkAccountLogins} reads the user through `fetchAuthUserLogins`
 *    (`lib/supabase-admin.ts`) and adds a third verdict, `unavailable`, for a read that
 *    could not answer. Every verdict but `clean` refuses the grant.
 *
 * The rule never reads `user_metadata.email_verified` or `identity_data.email_verified`.
 * A sign-in rewrites both, and GoTrue's `signupVerify` sets the planted identity's flag
 * to true when the victim confirms.
 */

import type { Env } from '../env';
import { fetchAuthUserLogins, type AuthUserLoginsResult } from './supabase-admin';

/** Microsoft's tenant id for personal (consumer) accounts. */
export const MICROSOFT_CONSUMER_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';

/**
 * How far an identity's `created_at` may sit before the account's
 * `email_confirmed_at`. A first sign-in with a verified provider creates the identity
 * and confirms the account in one transaction, well inside this window. Production on
 * 2026-12-07 had every OAuth login 0 to 10 seconds before confirmation or after it.
 */
export const CONFIRMATION_WINDOW_MS = 10_000;

/** The rule a login broke. Stable strings: they go into `audit_log.metadata.rules`. */
export type LoginRule =
  /** R1: created more than 10 s before the account was confirmed. */
  | 'created_before_confirmation'
  /** R2: the login's address is missing or is not the account's address. */
  | 'different_address'
  /** R3: a Microsoft work or school login whose domain Microsoft did not verify. */
  | 'microsoft_domain_unverified';

export interface UnprovenLogin {
  /** The `auth.identities` row id (`identity_id`), or `'unknown'` when absent. Never the
   *  API's `id`, which is the PROVIDER's user id, and never an email. */
  identityId: string;
  provider: string;
  rules: LoginRule[];
}

export type UnprovenReason = 'unconfirmed_account' | 'unproven_login';

export type AccountLoginsVerdict =
  | { verdict: 'clean' }
  | { verdict: 'unproven'; reason: UnprovenReason; logins: UnprovenLogin[] };

/** Why a read could not answer. `not_found` is a 404: no such auth user. */
export type LoginsUnavailableReason =
  | 'no_credentials'
  | 'not_found'
  | 'http_error'
  | 'error'
  | 'malformed';

export type AccountLoginsCheck =
  | AccountLoginsVerdict
  | { verdict: 'unavailable'; reason: LoginsUnavailableReason };

/** One GoTrue identity, as the admin API returns it. Every field is untrusted. */
export interface RawIdentity {
  id?: unknown;
  identity_id?: unknown;
  provider?: unknown;
  created_at?: unknown;
  identity_data?: unknown;
}

/** The slice of a GoTrue user the rule reads. */
export interface AccountLogins {
  email: string | null;
  emailConfirmedAt: string | null;
  identities: readonly unknown[];
}

function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length > 0 ? email : null;
}

function parseTime(value: unknown): number | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** GoTrue's own issuer shape for Azure. Anything else (a CIAM or B2C host, a GUID in a
 *  subdomain) yields no tenant, so R3 fails unless `tid` is present. */
const MICROSOFT_ISS_RE = /^https:\/\/login\.microsoftonline\.com\/([0-9a-f-]{36})\/v2\.0\/?$/i;

/** The Microsoft tenant of an Azure identity: `custom_claims.tid`, else the tid in an
 *  `iss` of exactly `https://login.microsoftonline.com/<tid>/v2.0`. Lowercased, or null. */
export function microsoftTenant(identityData: Record<string, unknown> | null): string | null {
  const claims = record(identityData?.['custom_claims']);
  const tid = claims?.['tid'];
  if (typeof tid === 'string' && GUID_RE.test(tid.trim())) return tid.trim().toLowerCase();
  const iss = identityData?.['iss'];
  if (typeof iss === 'string') {
    const tenant = iss.match(MICROSOFT_ISS_RE)?.[1];
    if (tenant && GUID_RE.test(tenant)) return tenant.toLowerCase();
  }
  return null;
}

/** `xms_edov` reads as verified only for `true`, `"1"` or `"true"`. */
function domainVerified(identityData: Record<string, unknown> | null): boolean {
  const value = record(identityData?.['custom_claims'])?.['xms_edov'];
  return value === true || value === '1' || value === 'true';
}

function identityIdOf(identity: RawIdentity): string {
  // Never fall back to `identity.id`: GoTrue sets it to the provider's user id.
  if (typeof identity.identity_id === 'string' && identity.identity_id) return identity.identity_id;
  return 'unknown';
}

/**
 * The pure rule (plan P1). An account with no `email_confirmed_at` is unproven as a
 * whole. Otherwise each non-email login is unproven when any of R1, R2 or R3 holds.
 * A personal Microsoft login (consumer tenant) is exempt from R3 only, by Chris's
 * ruling. R1 and R2 still apply to it.
 *
 * R1 is the rule that holds against an attacker. GoTrue never rewrites an identity's
 * `created_at`, so a planted login stays unproven whatever its data says later. R2 and
 * R3 are defence in depth: a later sign-in rewrites `identity_data`.
 */
export function classifyAccountLogins(user: AccountLogins): AccountLoginsVerdict {
  const confirmedAt = parseTime(user.emailConfirmedAt);
  if (confirmedAt === null) {
    return { verdict: 'unproven', reason: 'unconfirmed_account', logins: [] };
  }
  const accountEmail = normalizeEmail(user.email);

  const logins: UnprovenLogin[] = [];
  for (const entry of user.identities) {
    // The read rejects a non-object entry as malformed. Kept safe here too: an entry we
    // cannot read is an unproven login, never a throw.
    const identity: RawIdentity = record(entry) ?? {};
    const provider = typeof identity.provider === 'string' ? identity.provider : 'unknown';
    if (provider === 'email') continue;
    const data = record(identity.identity_data);
    const rules: LoginRule[] = [];

    // R1. An unreadable `created_at` cannot be shown to be inside the window, so it fails.
    const createdAt = parseTime(identity.created_at);
    if (createdAt === null || confirmedAt - createdAt > CONFIRMATION_WINDOW_MS) {
      rules.push('created_before_confirmation');
    }

    // R2.
    const loginEmail = normalizeEmail(data?.['email']);
    if (loginEmail === null || accountEmail === null || loginEmail !== accountEmail) {
      rules.push('different_address');
    }

    // R3. No readable tenant fails whatever `xms_edov` says: we cannot tell which
    // tenant vouched for the address, so a verified-looking flag proves nothing.
    if (provider === 'azure') {
      const tenant = microsoftTenant(data);
      if (tenant === null || (tenant !== MICROSOFT_CONSUMER_TENANT && !domainVerified(data))) {
        rules.push('microsoft_domain_unverified');
      }
    }

    if (rules.length > 0) logins.push({ identityId: identityIdOf(identity), provider, rules });
  }

  return logins.length > 0
    ? { verdict: 'unproven', reason: 'unproven_login', logins }
    : { verdict: 'clean' };
}

/** The injectable read. Production passes `fetchAuthUserLogins`. */
export type FetchAuthUserLogins = (env: Env, userId: string) => Promise<AuthUserLoginsResult>;

/** The injectable whole check, for the authz seam and its specs. */
export type CheckAccountLogins = (env: Env, userId: string) => Promise<AccountLoginsCheck>;

/**
 * Read the account and classify it (plan P2). `unavailable` when the Supabase
 * credentials are absent, GoTrue errors, the user does not exist, or the body is
 * malformed. The caller refuses on every verdict but `clean`.
 */
export async function checkAccountLogins(
  env: Env,
  userId: string,
  fetchLogins: FetchAuthUserLogins = fetchAuthUserLogins,
): Promise<AccountLoginsCheck> {
  const result = await fetchLogins(env, userId);
  if (!result.ok) return { verdict: 'unavailable', reason: result.reason };
  return classifyAccountLogins(result.user);
}
