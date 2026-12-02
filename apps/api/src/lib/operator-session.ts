/**
 * "Was this request made by the operator?" — the ingest-time half of the
 * internal-traffic exclusion (`ADMIN_PANEL_SPEC.md` §13 **D13**) — and, since
 * AECI-934 (§13 **D26**), "which vendor's admin made it?", so ingest can flag a
 * vendor viewing its own listing (`page_views.is_owner_visit`, decided in
 * `lib/owner-visit.ts`).
 *
 * Both answers come from ONE token verification and ONE `profiles` read: the
 * vendor half is the same session fact, read off the same row. It inherits all
 * three properties below and the expiry grace window unchanged. The vendor id
 * never leaves the ingest handler: what is stored is one boolean, the same
 * D7-safe shape as `is_operator`.
 *
 * ─── Why this exists next to two filters that already sound like it ──────────
 *
 * Three mechanisms now carry the word "internal", and they are not
 * interchangeable:
 *
 *   1. **`UNTRACKED_ROUTE_PREFIXES`** (§9.6 / D12) — `/admin/*` and `/account`
 *      are internal *by construction*. Zero false positives, but it only sees
 *      the operator while they are standing on an operator-only page.
 *   2. **`ANALYTICS_INTERNAL_ASNS`** (§13 D10, `lib/internal-asns.ts`) — a
 *      read-time `WHERE` on the network. Coarse by design, and shipped unset.
 *   3. **This module** — the operator browsing the PUBLIC site while signed in
 *      as an admin, which is what "checking my own work" actually looks like and
 *      which neither of the other two catches.
 *
 * The gap is not theoretical. Measured against production on 2026-08-19: 368 of
 * 2,493 human public-page views (**15%**) came from the operator's own browser,
 * spread over AS23089/US (Jun 23 → Jul 30), AS23314/US, and AS23700/ID (Aug 3 →
 * Aug 18) as their network changed. An ASN list pinned to the current network
 * would have missed 183 of those and excluded 112 rows that were NOT the
 * operator — wrong in both directions at once. Session identity is the only
 * signal that survives the operator changing ISP, country, or device.
 *
 * ─── Three properties this must keep ────────────────────────────────────────
 *
 * **Server-derived, never claimed.** The verdict comes from the same two checks
 * `lib/authz.ts` runs — JWKS signature verification, then a fresh `profiles.role`
 * read from D1. A caller cannot assert it, so nobody can hide their traffic from
 * the operator's own analytics by setting a header.
 *
 * **Free for anonymous traffic.** No token on the request → `false` before any
 * crypto or D1 work. The overwhelming majority of `page_views` writes are
 * anonymous, and this is the hottest write path in the app; it must not grow a
 * per-view auth round trip for visitors who have no session at all.
 *
 * **Never throws, never blocks.** Every failure — malformed token, expired
 * beyond the grace window below, JWKS fetch down, missing profile — resolves to
 * `false`. This runs inside the fire-and-forget `waitUntil` capture; an auth
 * hiccup must cost a correct `is_operator` flag, never the page-view row and
 * never the visitor's 204. Failing to `false` also fails in the safe direction:
 * a view stays counted rather than silently vanishing from the numbers.
 *
 * ─── The expiry grace window (AECI-689) ─────────────────────────────────────
 *
 * A recently-expired access token still flags. That is the one narrowing of
 * "failure" this module makes, and it closes §13 **D15(a)**'s measured leak: an
 * operator browsing across a token expiry wrote 22 page views as a stranger over
 * 105 minutes on 2026-08-26, and AECI-683's read-side pair retro-join could
 * only recover the ones a `(user_agent_hash, cf_asn)` pair proved.
 *
 * **Why this is sound, and why it is not the fail-open the issue forbids.**
 * AECI-689's note rules out treating an *unverifiable* session as an operator,
 * because anyone could then suppress their own traffic with a malformed token.
 * A token inside the grace window is not unverifiable — its signature is checked
 * against the project JWKS, its issuer and audience are checked, and the role is
 * still read fresh from D1. Only the clock moved. Forging one means signing a JWT
 * with Supabase's key, at which point analytics suppression is not the concern.
 *
 * **Why not refresh the token instead**, which is what the issue first proposed.
 * Two independent blockers. The leak happens while the operator browses PUBLIC
 * pages, which render on the cacheable branch, so the re-issued `Set-Cookie`
 * would be stored by the native Workers Cache and served to other visitors. And
 * Supabase rotates refresh tokens, so spending the browser's refresh token
 * without handing the replacement back — which that first blocker prevents —
 * invalidates the operator's own session. A refresh also puts a network round
 * trip on the hottest write path in the app. This costs nothing: no refresh
 * token, no round trip, no cookie write, and nothing at all on the anonymous
 * path, which still returns before any crypto.
 *
 * **What it does not close.** An expiry older than the window still writes an
 * unflagged row, and the read-side retro-join remains the repair for those. The
 * window is deliberately generous rather than tight because the cost of being
 * wrong is one analytics row either way, while the cost of being too tight is
 * the defect recurring unnoticed.
 */

import { eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import type { JWTVerifyGetKey } from 'jose';

import type { Db } from '../db/client';
import { profiles } from '../db/schema';
import type { Env } from '../env';
import { extractSessionCookieToken } from './authz';
import { extractBearer, verifySupabaseJwtWithinGrace } from './user-auth';

/**
 * How long after `exp` a signature-valid admin token still flags its own traffic
 * (AECI-689). 24 hours.
 *
 * Chosen to cover the two shapes that actually produce the leak: browsing
 * straight across an hourly expiry (the measured 105-minute case), and a tab
 * left open overnight, which AECI-689 names as the reason a proactive
 * client-side refresh would not have been enough on its own.
 *
 * **It is a report-quality knob, not a security parameter**, which is what makes
 * "generous" the right default. Widening it can only move a row from "counted as
 * a visitor" to "excluded as the operator", and the only party who could benefit
 * from that holds a validly-signed admin token already. Narrowing it does not
 * make anything safer; it just lets the defect back in. Tune it if the operator
 * ever reports their own traffic being excluded after a genuinely ended session
 * — which requires the browser to keep sending a cookie that sign-out clears.
 *
 * It applies to `vendor_admin` sessions too (§13 D26, AECI-934). The reasoning
 * carries over word for word: `is_owner_visit` grants nothing, and a vendor
 * browsing its own listing across an hourly expiry would otherwise be counted
 * as a buyer in its own report.
 */
export const OPERATOR_TOKEN_GRACE_SECONDS = 24 * 60 * 60;

/**
 * What a request's session says about the page view it is writing.
 *
 * `isOperator` — a verified `admin` session (§13 D13).
 * `ownerVendorId` — the vendor a verified `vendor_admin` session administers
 * (§13 D26), or `null` for every other case: anonymous, a reviewer, an admin
 * (a site admin is not a vendor, as in `lib/authz.ts`), and a half-granted seat
 * whose `profiles.vendor_id` is still NULL.
 */
export type VisitorSession = {
  isOperator: boolean;
  ownerVendorId: string | null;
};

const ANONYMOUS: VisitorSession = { isOperator: false, ownerVendorId: null };

export type OperatorSessionOptions = {
  /** Test seam: local key resolver (jose `createLocalJWKSet`) so specs verify
   *  offline, mirroring `AuthzOptions.getKey`. Production callers omit it. */
  getKey?: JWTVerifyGetKey;
  /** Test seam: override {@link OPERATOR_TOKEN_GRACE_SECONDS} so a spec can pin
   *  both sides of the window without manufacturing a 24-hour-old token. */
  graceSeconds?: number;
};

/**
 * Whether `request` carries a verified `profiles.role = 'admin'` session, and
 * which vendor a verified `profiles.role = 'vendor_admin'` session belongs to.
 *
 * Token sources mirror `lib/authz.ts` exactly — `Authorization: Bearer` first
 * (the service-binding form), then the `sb-<ref>-auth-token` session cookie the
 * `/api/*` passthrough forwards untouched — so "signed in" means the same thing
 * on this path as it does on every guarded endpoint. Bearer wins, with no
 * fallback to the cookie when it is present but invalid.
 *
 * @param c the Hono context (for the raw request's cookies + `env`)
 * @param db a client on the SAME request-scoped D1 connection the caller is
 *   already using, so the role read joins that session rather than opening a
 *   second one
 */
export async function resolveVisitorSession(
  c: Context<{ Bindings: Env }>,
  db: Db,
  options: OperatorSessionOptions = {},
): Promise<VisitorSession> {
  const userId = await resolveVisitorUserId(c, options);
  return userId === null ? ANONYMOUS : visitorSessionForUser(db, userId);
}

/**
 * The verified user id behind the request's session, or null (AECI-2260). The token
 * half of {@link resolveVisitorSession}: signature, issuer and audience checked, `exp`
 * tolerated inside the grace window. No D1 I/O, so the page-view request path can call
 * it and queue the id, and the consumer reads the role with {@link visitorSessionForUser}.
 */
export async function resolveVisitorUserId(
  c: Context<{ Bindings: Env }>,
  options: OperatorSessionOptions = {},
): Promise<string | null> {
  const supabaseUrl = c.env.SUPABASE_URL;
  if (!supabaseUrl) return null;

  // The fast path: no credentials at all. Returns before touching WebCrypto, which is
  // what keeps this affordable on anonymous traffic.
  const token =
    extractBearer(c.req.header('Authorization')) ??
    extractSessionCookieToken(getCookie(c), supabaseUrl);
  if (!token) return null;

  try {
    // The ONLY caller of the grace-window verifier. Signature, issuer and
    // audience are checked exactly as `requireUserAuth` checks them; only `exp`
    // is tolerated, and only for these analytics flags. See the module header.
    const { userId } = await verifySupabaseJwtWithinGrace(
      token,
      supabaseUrl,
      options.graceSeconds ?? OPERATOR_TOKEN_GRACE_SECONDS,
      options.getKey,
    );
    return userId;
  } catch {
    // Signature / issuer / JWKS-fetch failures and an expiry older than the grace
    // window. An unverifiable session is not an operator session (AECI-689), nor a
    // vendor's.
    return null;
  }
}

/** The D1 half of {@link resolveVisitorSession}: the verified user's role. A D1 error is
 *  ANONYMOUS, as before, unless `throwOnError` is set. */
export async function visitorSessionForUser(
  db: Db,
  userId: string,
  options: { throwOnError?: boolean } = {},
): Promise<VisitorSession> {
  try {
    const profile = await db.query.profiles.findFirst({
      columns: { role: true, vendorId: true },
      where: eq(profiles.id, userId),
    });
    return {
      isOperator: profile?.role === 'admin',
      ownerVendorId: profile?.role === 'vendor_admin' ? (profile.vendorId ?? null) : null,
    };
  } catch (error) {
    if (options.throwOnError) throw error;
    return ANONYMOUS;
  }
}
