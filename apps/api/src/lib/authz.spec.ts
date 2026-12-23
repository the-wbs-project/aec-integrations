/**
 * Unit coverage for the Phase 5.5 authz middleware (AECI-196), on the Drizzle/D1
 * path (ADR 0016 / AECI-254). A locally-generated ES256 keypair stands in for the
 * Supabase JWKS via the `getKey` seam, tokens are minted with `SignJWT`, and the
 * profile lookup runs against the in-memory D1 harness (seeded `profiles` rows),
 * injected via the `dbFor` seam. Covers the AC matrix: no token → 401, invalid →
 * 401, missing profile → 401, banned → 403 (FORBIDDEN / REVIEW_BANNED), non-admin
 * on an admin route → 403, uid+role threading, cookie-path extraction, and that
 * the DB is never touched before the JWT verifies (via a `dbFor` call counter).
 *
 * AECI-520 extends it with `requireVendor()` (Stage 2 vendor portal,
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §4): the role × `vendor_id` × ban matrix,
 * including the explicit "a site `admin` is NOT a vendor" cell (no impersonation
 * at launch) and the half-granted `vendor_admin` with a null `vendor_id`.
 */

import { ApiErrorCode } from '@aeci/shared';
import {
  CAPABILITIES,
  LICENSE_END_REASONS,
  capabilitiesFor,
  licensePlanSnapshot,
} from '@aeci/shared/entitlements';
import { Hono, type Context } from 'hono';
import { fakeExecutionContext } from '../test/helpers';
import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWK,
  type JWTVerifyGetKey,
} from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { productVendors, products, profiles, vendors } from '../db/schema';
import type { Env } from '../env';
import { ApiError, errorHandler } from '../errors';
import { logToPosthog } from '../posthog';
import { makeTestDb, type TestDb } from '../test/d1';
import { seedLicense } from '../test/licenses';
import {
  auditActorType,
  extractSessionCookieToken,
  sessionCookieNameFor,
  productPlan,
  productTier,
  requireAdmin,
  requireAuth,
  requireCapability,
  requireProductCapability,
  requireVendor,
  sessionPlanFromLicenses,
  type AuthzContext,
  type AuthzOptions,
  type AuthzVariables,
} from './authz';
import { TERMINATED_SEAT_BAN_REASON } from './ban-message';
import type { DbFactory } from './handler-utils';
import type { Db } from '../db/client';

// AECI-2479: written for the pre-launch maps (`test/pre-launch-legal-maps.ts`). Since bump
// day the real maps put Vendor Terms 1.5 in force, so these seats would need an acceptance.
vi.mock('@aeci/shared/api/agreements', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aeci/shared/api/agreements')>()),
  ...(await import('../test/pre-launch-legal-maps')).PRE_LAUNCH_LEGAL_MAPS,
}));

const SUPABASE_URL = 'https://test-project.supabase.co';
const ISSUER = `${SUPABASE_URL}/auth/v1`;

let privateKey: CryptoKey;
let getKey: JWTVerifyGetKey;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey as CryptoKey;
  const publicJwk: JWK = { ...(await exportJWK(pair.publicKey)), kid: 'test-key', alg: 'ES256' };
  getKey = createLocalJWKSet({ keys: [publicJwk] });
});

type SignOptions = {
  sub?: string;
  email?: string;
  expiresIn?: string;
};

async function mintToken(opts: SignOptions = {}): Promise<string> {
  const payload: Record<string, unknown> = { sub: opts.sub ?? 'user-123' };
  if (opts.email !== undefined) payload.email = opts.email;
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'ES256', kid: 'test-key' })
    .setIssuedAt()
    .setIssuer(ISSUER)
    .setAudience('authenticated')
    .setExpirationTime(opts.expiresIn ?? '1h')
    .sign(privateKey);
}

/** Per-test in-memory D1 + a `dbFor` counter (proves the DB is untouched until
 *  the JWT verifies). Reset in `beforeEach`. */
let t: TestDb;
let dbCalls: number;
const dbFor: DbFactory = (env) => {
  dbCalls++;
  return t.factory(env);
};

beforeEach(async () => {
  t = await makeTestDb();
  dbCalls = 0;
});
afterEach(() => t.dispose());

type ProfileSeed = {
  role?: string;
  vendorId?: string | null;
  bannedAt?: string | null;
  banReason?: string | null;
};

/** Seed one `profiles` row keyed by `id` (the verified token `sub`). */
async function seedProfile(id: string, seed: ProfileSeed = {}): Promise<void> {
  await t.db.insert(profiles).values({ id, ...seed });
}

/** The vendor a granted `vendor_admin` seat points at (`profiles.vendor_id`
 *  FKs `vendors.id`, and the harness runs with foreign keys ON). */
const VENDOR_ID = '99999999-9999-4999-8999-999999999999';
/** A second vendor, so the join can be proved to scope by `profiles.vendor_id`
 *  rather than picking up whatever entitlement row happens to exist. */
const OTHER_VENDOR_ID = '88888888-8888-4888-8888-888888888888';
async function seedVendor(): Promise<void> {
  await t.db.insert(vendors).values([
    { id: VENDOR_ID, slug: 'autodesk', companyName: 'Autodesk' },
    { id: OTHER_VENDOR_ID, slug: 'bentley', companyName: 'Bentley' },
  ]);
}

const REVIEWER: ProfileSeed = { role: 'reviewer' };
const ADMIN: ProfileSeed = { role: 'admin' };
/** A fully granted vendor-portal seat (AECI-520). */
const VENDOR_ADMIN: ProfileSeed = { role: 'vendor_admin', vendorId: VENDOR_ID };
const BANNED: ProfileSeed = {
  role: 'reviewer',
  bannedAt: '2026-06-01T00:00:00.000Z',
  banReason: 'Spam reviews',
};

/**
 * Tiny app mounting both guard variants the way the Phase 5.6+ routers will:
 * `POST /api/reviews` behind `requireAuth({ bannedCode: REVIEW_BANNED })`,
 * `DELETE /api/account` behind plain `requireAuth()`, and
 * `PATCH /api/admin/reviews/:id` behind `requireAdmin()`. Each handler echoes
 * `c.get('auth')` so threading is observable. The reviews handler also echoes
 * a client-supplied `reviewer_id` body field next to the server-set value to
 * pin the "client can never supply it" contract. The profile lookup runs against
 * the harness via the `dbFor` seam.
 */
function makeApp() {
  const options: AuthzOptions = { getKey, dbFor };
  const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  app.onError(errorHandler());
  app.post(
    '/api/reviews',
    requireAuth({ ...options, bannedCode: ApiErrorCode.REVIEW_BANNED }),
    async (c) => {
      const auth = c.get('auth');
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      // The §4.5 contract: reviewer_id comes from the verified session,
      // regardless of what the client sent.
      return c.json({ auth, reviewerId: auth.userId, clientSent: body['reviewer_id'] ?? null });
    },
  );
  app.delete('/api/account', requireAuth(options), (c) => c.json({ auth: c.get('auth') }));
  app.patch('/api/admin/reviews/:id', requireAdmin(options), (c) =>
    c.json({ auth: c.get('auth') }),
  );
  // AECI-520 — the vendor-portal guard. Echoes the session so `vendorId`
  // threading (what every `/api/vendor/*` handler scopes by) is observable.
  app.get('/api/vendor/me', requireVendor(options), (c) => c.json({ auth: c.get('auth') }));
  return app;
}

const ENV = { SUPABASE_URL } as Env;

type CallResult = {
  status: number;
  body: {
    error?: { code: string; message?: string };
    auth?: {
      userId: string;
      email?: string;
      role: string;
      vendorId: string | null;
      entitlementTier?: string;
      entitlement?: { status: string; periodEnd: string | null; endedAt?: string | null } | null;
      licensedProductIds?: string[];
      licenses?: { product_id: string | null; ended_at: string | null }[];
    };
    reviewerId?: string;
    clientSent?: unknown;
  };
};

async function call(
  app: Hono<{ Bindings: Env; Variables: AuthzVariables }>,
  path: string,
  method: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<CallResult> {
  const res = await app.request(path, { method, headers, body }, ENV);
  return { status: res.status, body: (await res.json()) as CallResult['body'] };
}

function bearer(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

/** Encode a session object the way `@supabase/ssr` writes its cookie value. */
function encodeSessionCookie(session: Record<string, unknown>): string {
  const b64 = btoa(JSON.stringify(session))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `base64-${b64}`;
}

describe('requireAuth', () => {
  it('rejects a missing token with 401 UNAUTHENTICATED and never touches the DB', async () => {
    await seedProfile('user-123', REVIEWER);
    const { status, body } = await call(makeApp(), '/api/account', 'DELETE');
    expect(status).toBe(401);
    expect(body.error?.code).toBe(ApiErrorCode.UNAUTHENTICATED);
    expect(dbCalls).toBe(0);
  });

  it('rejects an invalid token with 401 and never touches the DB', async () => {
    await seedProfile('user-123', REVIEWER);
    const { status, body } = await call(makeApp(), '/api/account', 'DELETE', bearer('not-a-jwt'));
    expect(status).toBe(401);
    expect(body.error?.code).toBe(ApiErrorCode.UNAUTHENTICATED);
    expect(dbCalls).toBe(0);
  });

  it('rejects an expired token with 401', async () => {
    await seedProfile('user-123', REVIEWER);
    const token = await mintToken({ expiresIn: '-1h' });
    const { status } = await call(makeApp(), '/api/account', 'DELETE', bearer(token));
    expect(status).toBe(401);
  });

  it('rejects a verified token whose profile row is missing with 401', async () => {
    const token = await mintToken({ sub: 'user-ghost' });
    const { status, body } = await call(makeApp(), '/api/account', 'DELETE', bearer(token));
    expect(status).toBe(401);
    expect(body.error?.code).toBe(ApiErrorCode.UNAUTHENTICATED);
    expect(dbCalls).toBe(1); // the DB WAS queried (after verify) and returned no row
  });

  it("a seat banned by Terminate reads Terminate's own vendor-facing reason", async () => {
    await seedProfile('user-terminated', { ...BANNED, banReason: TERMINATED_SEAT_BAN_REASON });
    const token = await mintToken({ sub: 'user-terminated' });
    const { status, body } = await call(makeApp(), '/api/account', 'DELETE', bearer(token));
    expect(status).toBe(403);
    expect(body.error?.message).toBe(TERMINATED_SEAT_BAN_REASON);
  });

  it("rejects a banned user with 403 FORBIDDEN (default) and keeps the admin's ban reason internal", async () => {
    await seedProfile('user-banned', BANNED);
    const token = await mintToken({ sub: 'user-banned' });
    const { status, body } = await call(makeApp(), '/api/account', 'DELETE', bearer(token));
    expect(status).toBe(403);
    expect(body.error?.code).toBe(ApiErrorCode.FORBIDDEN);
    expect(body.error?.message).toBe('Account suspended');
    expect(JSON.stringify(body)).not.toContain('Spam reviews');
  });

  it('rejects a banned user with 403 REVIEW_BANNED on a review write', async () => {
    await seedProfile('user-banned', BANNED);
    const token = await mintToken({ sub: 'user-banned' });
    const { status, body } = await call(makeApp(), '/api/reviews', 'POST', bearer(token));
    expect(status).toBe(403);
    expect(body.error?.code).toBe(ApiErrorCode.REVIEW_BANNED);
  });

  it('threads the verified uid, email, and DB role to the handler', async () => {
    await seedProfile('user-abc', REVIEWER);
    const token = await mintToken({ sub: 'user-abc', email: 'a@example.com' });
    const { status, body } = await call(makeApp(), '/api/account', 'DELETE', bearer(token));
    expect(status).toBe(200);
    expect(body.auth).toEqual({
      userId: 'user-abc',
      email: 'a@example.com',
      role: 'reviewer',
      vendorId: null,
      // AECI-611: a non-vendor session never resolves to a paid tier, and never
      // runs the entitlement join.
      entitlementTier: 'unclaimed',
      entitlement: null,
    });
    expect(dbCalls).toBe(1);
  });

  it('server-sets reviewer_id from the verified uid, ignoring the client-supplied value', async () => {
    await seedProfile('user-abc', REVIEWER);
    const token = await mintToken({ sub: 'user-abc' });
    const { status, body } = await call(
      makeApp(),
      '/api/reviews',
      'POST',
      { ...bearer(token), 'Content-Type': 'application/json' },
      JSON.stringify({ reviewer_id: 'user-evil' }),
    );
    expect(status).toBe(200);
    expect(body.reviewerId).toBe('user-abc');
    expect(body.clientSent).toBe('user-evil');
  });

  it('accepts the session via an sb-*-auth-token cookie (verified, not trusted)', async () => {
    await seedProfile('user-abc', REVIEWER);
    const token = await mintToken({ sub: 'user-abc' });
    const cookie = `sb-test-project-auth-token=${encodeSessionCookie({ access_token: token })}`;
    const { status, body } = await call(makeApp(), '/api/account', 'DELETE', { Cookie: cookie });
    expect(status).toBe(200);
    expect(body.auth?.userId).toBe('user-abc');
  });

  it('reassembles a chunked session cookie', async () => {
    await seedProfile('user-abc', REVIEWER);
    const token = await mintToken({ sub: 'user-abc' });
    const encoded = encodeSessionCookie({ access_token: token, padding: 'x'.repeat(64) });
    const mid = Math.floor(encoded.length / 2);
    const cookie = [
      `sb-test-project-auth-token.0=${encoded.slice(0, mid)}`,
      `sb-test-project-auth-token.1=${encoded.slice(mid)}`,
    ].join('; ');
    const { status, body } = await call(makeApp(), '/api/account', 'DELETE', { Cookie: cookie });
    expect(status).toBe(200);
    expect(body.auth?.userId).toBe('user-abc');
  });

  // AECI-1990: the reported bug. A stale cookie from another project sat beside the
  // right one and was read first, so a signed-in user got 401 from /api/account.
  it('reads the configured project cookie when another project cookie comes first', async () => {
    await seedProfile('user-abc', REVIEWER);
    const token = await mintToken({ sub: 'user-abc' });
    // Any token another project issued fails this project's JWKS check.
    const cookie = [
      `sb-old-project-auth-token=${encodeSessionCookie({ access_token: 'old.project.jwt' })}`,
      `sb-test-project-auth-token=${encodeSessionCookie({ access_token: token })}`,
    ].join('; ');
    const { status, body } = await call(makeApp(), '/api/account', 'DELETE', { Cookie: cookie });
    expect(status).toBe(200);
    expect(body.auth?.userId).toBe('user-abc');
  });

  it('401s when only another project cookie is present', async () => {
    await seedProfile('user-abc', REVIEWER);
    const token = await mintToken({ sub: 'user-abc' });
    const cookie = `sb-old-project-auth-token=${encodeSessionCookie({ access_token: token })}`;
    const { status } = await call(makeApp(), '/api/account', 'DELETE', { Cookie: cookie });
    expect(status).toBe(401);
  });

  it('rejects an invalid cookie session token with 401', async () => {
    await seedProfile('user-abc', REVIEWER);
    const cookie = `sb-test-project-auth-token=${encodeSessionCookie({ access_token: 'garbage' })}`;
    const { status } = await call(makeApp(), '/api/account', 'DELETE', { Cookie: cookie });
    expect(status).toBe(401);
  });

  it('does not fall back to the cookie when a bearer token is present but invalid', async () => {
    await seedProfile('user-abc', REVIEWER);
    const token = await mintToken({ sub: 'user-abc' });
    const cookie = `sb-test-project-auth-token=${encodeSessionCookie({ access_token: token })}`;
    const { status } = await call(makeApp(), '/api/account', 'DELETE', {
      ...bearer('not-a-jwt'),
      Cookie: cookie,
    });
    expect(status).toBe(401);
  });
});

describe('requireAdmin', () => {
  it('rejects a non-admin with 403 FORBIDDEN', async () => {
    await seedProfile('user-abc', REVIEWER);
    const token = await mintToken({ sub: 'user-abc' });
    const { status, body } = await call(makeApp(), '/api/admin/reviews/r1', 'PATCH', bearer(token));
    expect(status).toBe(403);
    expect(body.error?.code).toBe(ApiErrorCode.FORBIDDEN);
  });

  it('rejects a banned admin with 403 before the role grants access', async () => {
    await seedProfile('user-banned-admin', {
      ...ADMIN,
      bannedAt: '2026-06-01T00:00:00.000Z',
      banReason: null,
    });
    const token = await mintToken({ sub: 'user-banned-admin' });
    const { status } = await call(makeApp(), '/api/admin/reviews/r1', 'PATCH', bearer(token));
    expect(status).toBe(403);
  });

  it('rejects a missing token with 401', async () => {
    await seedProfile('user-admin', ADMIN);
    const { status } = await call(makeApp(), '/api/admin/reviews/r1', 'PATCH');
    expect(status).toBe(401);
  });

  it('accepts an admin and threads the session', async () => {
    await seedProfile('user-admin', ADMIN);
    const token = await mintToken({ sub: 'user-admin' });
    const { status, body } = await call(makeApp(), '/api/admin/reviews/r1', 'PATCH', bearer(token));
    expect(status).toBe(200);
    expect(body.auth).toEqual({
      userId: 'user-admin',
      email: undefined,
      role: 'admin',
      vendorId: null,
      entitlementTier: 'unclaimed',
      entitlement: null,
    });
  });
});

/**
 * AECI-520 — the vendor-portal guard (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4).
 * The matrix is role × `vendor_id` × ban. Two cells are the ones worth being
 * loud about:
 *   - a site `admin` is REJECTED (no impersonation at launch — admins act
 *     through `/api/admin/*` so the audit trail names the real actor);
 *   - a `vendor_admin` with a NULL `vendor_id` is rejected, because there is
 *     nothing to scope its queries by (a half-granted seat).
 */
describe('requireVendor', () => {
  const VENDOR_PATH = '/api/vendor/me';

  it('rejects an anonymous caller with 401', async () => {
    const { status, body } = await call(makeApp(), VENDOR_PATH, 'GET');
    expect(status).toBe(401);
    expect(body.error?.code).toBe(ApiErrorCode.UNAUTHENTICATED);
  });

  it('rejects a verified token with no profiles row with 401', async () => {
    const token = await mintToken({ sub: 'user-ghost' });
    const { status } = await call(makeApp(), VENDOR_PATH, 'GET', bearer(token));
    expect(status).toBe(401);
  });

  it('rejects a reviewer with 403 FORBIDDEN', async () => {
    await seedProfile('user-reviewer', REVIEWER);
    const token = await mintToken({ sub: 'user-reviewer' });
    const { status, body } = await call(makeApp(), VENDOR_PATH, 'GET', bearer(token));
    expect(status).toBe(403);
    expect(body.error?.code).toBe(ApiErrorCode.FORBIDDEN);
  });

  it('rejects a site admin with 403 — no impersonation at launch', async () => {
    await seedProfile('user-admin', ADMIN);
    const token = await mintToken({ sub: 'user-admin' });
    const { status, body } = await call(makeApp(), VENDOR_PATH, 'GET', bearer(token));
    expect(status).toBe(403);
    expect(body.error?.message).toBe('Vendor admin role required');
  });

  it('rejects a vendor_admin whose vendor_id is null with 403', async () => {
    await seedProfile('user-halfgrant', { role: 'vendor_admin', vendorId: null });
    const token = await mintToken({ sub: 'user-halfgrant' });
    const { status, body } = await call(makeApp(), VENDOR_PATH, 'GET', bearer(token));
    expect(status).toBe(403);
    expect(body.error?.message).toBe('Vendor account is not linked to a vendor');
  });

  it('rejects a banned vendor_admin with 403 before the role grants access', async () => {
    await seedVendor();
    await seedProfile('user-banned-vendor', {
      ...VENDOR_ADMIN,
      bannedAt: '2026-07-01T00:00:00.000Z',
      banReason: 'Portal abuse',
    });
    const token = await mintToken({ sub: 'user-banned-vendor' });
    const { status, body } = await call(makeApp(), VENDOR_PATH, 'GET', bearer(token));
    expect(status).toBe(403);
    // The ban message surfaces, which is only possible if the ban check ran
    // BEFORE the role check — the §7 / AECI-524 gate ordering. The admin's reason
    // stays internal (AECI-1973).
    expect(body.error?.message).toBe('Account suspended');
  });

  it('accepts a granted seat and threads vendorId onto the session', async () => {
    await seedVendor();
    await seedProfile('user-vendor', VENDOR_ADMIN);
    const token = await mintToken({ sub: 'user-vendor', email: 'ops@autodesk.test' });
    const { status, body } = await call(makeApp(), VENDOR_PATH, 'GET', bearer(token));
    expect(status).toBe(200);
    expect(body.auth).toEqual({
      userId: 'user-vendor',
      email: 'ops@autodesk.test',
      role: 'vendor_admin',
      vendorId: VENDOR_ID,
      // The license read ran and found nothing — this vendor has no license, so
      // it authenticates, passes the guard, reads its dashboard, and writes
      // nothing Managed (AECI-611 fail-closed, AECI-1355).
      entitlementTier: 'unclaimed',
      entitlement: null,
      licensedProductIds: [],
      licenses: [],
    });
  });

  it('never touches the DB when the token fails verification', async () => {
    await seedVendor();
    await seedProfile('user-vendor', VENDOR_ADMIN);
    dbCalls = 0;
    const { status } = await call(makeApp(), VENDOR_PATH, 'GET', bearer('not-a-jwt'));
    expect(status).toBe(401);
    expect(dbCalls).toBe(0);
  });
});

/**
 * AECI-611 — the plan on the session (`STAGE_2_PAID_TIERS_SPEC.md` §4.1), read from
 * `licenses` since AECI-1355 (E1.6).
 *
 * `requireVendor()`'s profile read became a two-statement batch: the profile, and
 * the vendor's licenses. Everything below is about ONE property: **the plan fails
 * closed on every axis**. There is no input — no license, only ended licenses,
 * another vendor's license — that yields anything but `'unclaimed'` unless the
 * vendor genuinely holds a live license, and a PRODUCT is Managed only when the
 * live license is on it.
 */
describe('requireVendor — the plan from licenses', () => {
  const VENDOR_PATH = '/api/vendor/me';
  const PRODUCT_1 = '55555555-5555-4555-8555-000000000001';
  const PRODUCT_2 = '55555555-5555-4555-8555-000000000002';

  async function sessionFor(sub: string) {
    const token = await mintToken({ sub });
    const { status, body } = await call(makeApp(), VENDOR_PATH, 'GET', bearer(token));
    return { status, auth: body.auth };
  }

  async function seedSeat(): Promise<void> {
    await seedVendor();
    await seedProfile('user-vendor', VENDOR_ADMIN);
    await t.db.insert(products).values([
      { id: PRODUCT_1, slug: 'revit', name: 'Revit' },
      { id: PRODUCT_2, slug: 'navisworks', name: 'Navisworks' },
    ]);
  }

  it('resolves a live license to verified, with the term and the licensed product', async () => {
    await seedSeat();
    await seedLicense(t.db, VENDOR_ID, {
      productId: PRODUCT_1,
      endsAt: '2027-01-01T00:00:00.000Z',
    });
    const { status, auth } = await sessionFor('user-vendor');
    expect(status).toBe(200);
    expect(auth?.entitlementTier).toBe('verified');
    expect(auth?.entitlement).toEqual({
      status: 'active',
      // The RAW tier (AECI-1193), for the audit plan snapshot.
      tier: 'verified',
      periodEnd: '2027-01-01T00:00:00.000Z',
      endedAt: null,
    });
    expect(auth?.licensedProductIds).toEqual([PRODUCT_1]);
    expect(auth?.licenses).toEqual([
      {
        product_id: PRODUCT_1,
        source: 'complimentary',
        ends_at: '2027-01-01T00:00:00.000Z',
        ended_at: null,
        end_reason: null,
      },
    ]);
  });

  it('an UNASSIGNED live license makes the vendor verified and no product Managed', async () => {
    await seedSeat();
    await seedLicense(t.db, VENDOR_ID);
    const { auth } = await sessionFor('user-vendor');
    expect(auth?.entitlementTier).toBe('verified');
    expect(auth?.licensedProductIds).toEqual([]);
  });

  it('resolves a vendor with NO license to unclaimed, and still lets it in', async () => {
    await seedSeat();
    const { status, auth } = await sessionFor('user-vendor');
    // The guard still passes — the plan decides what you may WRITE, never whether
    // you may authenticate or read (§4.3).
    expect(status).toBe(200);
    expect(auth?.entitlementTier).toBe('unclaimed');
    // `null` is "never had one", which the pilot-ended banner must tell from "ended".
    expect(auth?.entitlement).toBeNull();
    expect(auth?.licensedProductIds).toEqual([]);
  });

  it.each([
    ['lapsed', 'expired'],
    ['released', 'expired'],
    ['revoked', 'revoked'],
  ])(
    'resolves a vendor whose only license ended (%s) to unclaimed, reporting %s',
    async (endReason, status) => {
      await seedSeat();
      await seedLicense(t.db, VENDOR_ID, {
        productId: PRODUCT_1,
        endsAt: '2026-01-01T00:00:00.000Z',
        endedAt: '2026-01-02T00:00:00.000Z',
        endReason,
      });
      const { auth } = await sessionFor('user-vendor');
      expect(auth?.entitlementTier).toBe('unclaimed');
      expect(auth?.licensedProductIds).toEqual([]);
      // The term readout survives the downgrade on purpose: the §8 dashboard needs
      // to say "ended on …", and the pilot-ended banner reads `endedAt` (§13.11).
      expect(auth?.entitlement).toEqual({
        status,
        tier: 'verified',
        periodEnd: '2026-01-01T00:00:00.000Z',
        endedAt: '2026-01-02T00:00:00.000Z',
      });
    },
  );

  it('an ended license past its scheduled end does not matter while another is live', async () => {
    await seedSeat();
    await seedLicense(t.db, VENDOR_ID, {
      productId: PRODUCT_1,
      endedAt: '2026-01-02T00:00:00.000Z',
      endReason: 'revoked',
    });
    await seedLicense(t.db, VENDOR_ID, { productId: PRODUCT_2 });
    const { auth } = await sessionFor('user-vendor');
    expect(auth?.entitlementTier).toBe('verified');
    expect(auth?.entitlement?.status).toBe('active');
    expect(auth?.licensedProductIds).toEqual([PRODUCT_2]);
  });

  it('trusts stored state: a live license past its ends_at still grants until the lapse ends it', async () => {
    await seedSeat();
    await seedLicense(t.db, VENDOR_ID, {
      productId: PRODUCT_1,
      endsAt: '2020-01-01T00:00:00.000Z',
    });
    const { auth } = await sessionFor('user-vendor');
    expect(auth?.entitlementTier).toBe('verified');
    expect(auth?.licensedProductIds).toEqual([PRODUCT_1]);
  });

  it('reads only the latest ended license per product, and every live one', async () => {
    await seedSeat();
    await seedLicense(t.db, VENDOR_ID, {
      productId: PRODUCT_1,
      endedAt: '2025-01-01T00:00:00.000Z',
      endReason: 'lapsed',
    });
    await seedLicense(t.db, VENDOR_ID, {
      productId: PRODUCT_1,
      endedAt: '2026-03-01T00:00:00.000Z',
      endReason: 'revoked',
    });
    await seedLicense(t.db, VENDOR_ID, { productId: PRODUCT_2 });
    const { auth } = await sessionFor('user-vendor');
    const ended = auth?.licenses?.filter((l) => l.ended_at !== null);
    expect(ended).toEqual([
      expect.objectContaining({ product_id: PRODUCT_1, ended_at: '2026-03-01T00:00:00.000Z' }),
    ]);
    expect(auth?.licenses).toHaveLength(2);
  });

  it('a CO-OWNED product licensed on the other owner’s account stays Free for this vendor (only the payer gets Managed rights)', async () => {
    await seedSeat();
    await t.db.insert(productVendors).values([
      { productId: PRODUCT_1, vendorId: OTHER_VENDOR_ID, isPrimary: true },
      { productId: PRODUCT_1, vendorId: VENDOR_ID, isPrimary: false },
    ]);
    await seedLicense(t.db, OTHER_VENDOR_ID, {
      productId: PRODUCT_1,
      endsAt: '2027-09-01T00:00:00.000Z',
    });
    const { auth } = await sessionFor('user-vendor');
    // Ruled 2026-10-14: a co-owned product is Managed only for the vendor whose
    // billing account holds its license. The other owner paid, so this one is Free.
    expect(auth?.licensedProductIds).toEqual([]);
    expect(productTier(auth!, PRODUCT_1)).toBe('unclaimed');
    // The vendor itself holds no license, and the other vendor's term never enters
    // this session.
    expect(auth?.entitlementTier).toBe('unclaimed');
    expect(auth?.entitlement).toBeNull();
    expect(auth?.licenses).toEqual([]);
  });

  it('the PAYING co-owner is Managed on the co-owned product', async () => {
    await seedSeat();
    await t.db.insert(productVendors).values([
      { productId: PRODUCT_1, vendorId: OTHER_VENDOR_ID, isPrimary: true },
      { productId: PRODUCT_1, vendorId: VENDOR_ID, isPrimary: false },
    ]);
    await seedLicense(t.db, VENDOR_ID, { productId: PRODUCT_1 });
    const { auth } = await sessionFor('user-vendor');
    expect(auth?.licensedProductIds).toEqual([PRODUCT_1]);
    expect(productTier(auth!, PRODUCT_1)).toBe('verified');
  });

  it('never picks up another vendor’s license', async () => {
    await seedSeat();
    await seedLicense(t.db, OTHER_VENDOR_ID);
    const { auth } = await sessionFor('user-vendor');
    expect(auth?.entitlementTier).toBe('unclaimed');
    expect(auth?.licenses).toEqual([]);
  });

  it('resolves a BANNED seat with a live license to 403, before any plan question', async () => {
    await seedVendor();
    await seedLicense(t.db, VENDOR_ID);
    await seedProfile('user-banned-vendor', {
      ...VENDOR_ADMIN,
      bannedAt: '2026-07-01T00:00:00.000Z',
      banReason: 'Portal abuse',
    });
    const token = await mintToken({ sub: 'user-banned-vendor' });
    const { status, body } = await call(makeApp(), VENDOR_PATH, 'GET', bearer(token));
    // AECI-524: the ban is orthogonal to and STRICTLY EARLIER than the plan. A
    // paid-up vendor's banned seat is still locked out, and the rejection names the
    // ban rather than the plan.
    expect(status).toBe(403);
    expect(body.error?.code).toBe(ApiErrorCode.FORBIDDEN);
    expect(body.error?.message).toBe('Account suspended');
  });

  it('takes exactly ONE round-trip — the batch replaces the profile read', async () => {
    await seedSeat();
    await seedLicense(t.db, VENDOR_ID);
    dbCalls = 0;
    const { status } = await sessionFor('user-vendor');
    expect(status).toBe(200);
    // §4.1's whole argument for putting this on the session rather than in a
    // separate middleware: a middleware would need `vendorId` first, so its read
    // would SERIALIZE after the guard's — 2 round-trips per `/api/vendor/*` call.
    expect(dbCalls).toBe(1);
  });
});

/** The pure derivations behind the session's plan fields (AECI-1355). */
describe('sessionPlanFromLicenses / productPlan / productTier', () => {
  const live = (product_id: string | null, ends_at: string | null = null) => ({
    product_id,
    source: 'stripe',
    ends_at,
    ended_at: null,
    end_reason: null,
  });

  it('reports the latest live term, and null once any live license is monthly', () => {
    const annual = sessionPlanFromLicenses([
      live('p1', '2027-01-01T00:00:00.000Z'),
      live('p2', '2027-06-01T00:00:00.000Z'),
    ]);
    expect(annual.entitlement?.periodEnd).toBe('2027-06-01T00:00:00.000Z');
    const mixed = sessionPlanFromLicenses([live('p1', '2027-01-01T00:00:00.000Z'), live('p2')]);
    expect(mixed.entitlement?.periodEnd).toBeNull();
  });

  it('gives each product its own plan', () => {
    const session = sessionPlanFromLicenses([
      live('p1', '2027-01-01T00:00:00.000Z'),
      {
        product_id: 'p2',
        source: 'invoice',
        ends_at: '2026-05-01T00:00:00.000Z',
        ended_at: '2026-05-01T00:00:00.000Z',
        end_reason: 'lapsed',
      },
    ]);
    expect(productTier(session, 'p1')).toBe('verified');
    expect(productTier(session, 'p2')).toBe('unclaimed');
    expect(productTier(session, 'p3')).toBe('unclaimed');
    expect(productPlan(session, 'p1').entitlement).toEqual({
      status: 'active',
      tier: 'verified',
      periodEnd: '2027-01-01T00:00:00.000Z',
      endedAt: null,
    });
    expect(productPlan(session, 'p2')).toEqual({
      entitlementTier: 'unclaimed',
      entitlement: {
        status: 'expired',
        tier: 'verified',
        periodEnd: '2026-05-01T00:00:00.000Z',
        endedAt: '2026-05-01T00:00:00.000Z',
      },
    });
    // Never on Managed: no term at all.
    expect(productPlan(session, 'p3')).toEqual({ entitlementTier: 'unclaimed', entitlement: null });
  });

  // `endedStatus` is a copy of `licensePlanSnapshot`'s ended split (AECI-1589 added
  // `banned`). Pinned per reason so a new end reason cannot drift the two apart.
  it.each([...LICENSE_END_REASONS, null])(
    'an ended license (%s) reads the status licensePlanSnapshot gives it',
    (endReason) => {
      const ended = {
        product_id: 'p1',
        source: 'stripe',
        ends_at: '2026-05-01T00:00:00.000Z',
        ended_at: '2026-05-02T00:00:00.000Z',
        end_reason: endReason,
      };
      const snapshot = licensePlanSnapshot(
        [{ endsAt: ended.ends_at, endedAt: ended.ended_at, endReason: endReason }],
        '2026-06-01T00:00:00.000Z',
      );
      const session = sessionPlanFromLicenses([ended]);
      expect(session.entitlement?.status).toBe(snapshot.status);
      expect(productPlan(session, 'p1').entitlement?.status).toBe(snapshot.status);
      if (endReason === 'banned') expect(snapshot.status).toBe('revoked');
    },
  );

  it('a session with no license fields grants nothing per product (fail closed)', () => {
    expect(productTier({}, 'p1')).toBe('unclaimed');
    expect(productPlan({}, 'p1')).toEqual({ entitlementTier: 'unclaimed', entitlement: null });
  });
});

/**
 * §4.1's other half, and the reason the license read is on ONE branch:
 * `requireAuth()` fronts the review-submit hot path and `requireAdmin()` fronts
 * `/api/admin/*`. Both must keep issuing exactly the read they issued before.
 */
describe('requireAuth / requireAdmin do not read licenses', () => {
  it('reports unclaimed for a vendor_admin WITH a live license, via requireAuth', async () => {
    await seedVendor();
    await seedLicense(t.db, VENDOR_ID);
    await seedProfile('user-vendor', VENDOR_ADMIN);
    const token = await mintToken({ sub: 'user-vendor' });

    // Same user, same DB, two guards. Through `requireVendor()` the tier is
    // real; through `requireAuth()` it is the fail-closed floor — which is only
    // possible if `requireAuth()` never read licenses.
    const viaVendor = await call(makeApp(), '/api/vendor/me', 'GET', bearer(token));
    expect(viaVendor.body.auth?.entitlementTier).toBe('verified');

    const viaAuth = await call(makeApp(), '/api/account', 'DELETE', bearer(token));
    expect(viaAuth.status).toBe(200);
    expect(viaAuth.body.auth?.entitlementTier).toBe('unclaimed');
    expect(viaAuth.body.auth?.entitlement).toBeNull();
    // The non-vendor session is unchanged: no license fields at all.
    expect(viaAuth.body.auth).not.toHaveProperty('licensedProductIds');
    expect(viaAuth.body.auth).not.toHaveProperty('licenses');
  });

  /**
   * The structural half: a fake `Db` that implements BOTH read shapes and records
   * which one the guard reached for. `requireAuth()`/`requireAdmin()` must call
   * `db.query.profiles.findFirst` and never `db.batch()`; the vendor branch must do
   * the opposite. This is the assertion that fails if someone "simplifies" the
   * branch into an unconditional license read.
   */
  function fakeDb(row: Record<string, unknown>) {
    const findFirst = vi.fn(async () => row);
    // `batch` records each `runBatch` transaction: it is called once per transaction, with
    // the statements the transaction awaited, and a throw from it fails the transaction.
    const batch = vi.fn(async (_stmts: unknown[]): Promise<unknown> => [[row], [], []]);
    let current: unknown[] | null = null;
    const chain: Record<string, unknown> = {};
    for (const step of ['from', 'innerJoin', 'where', 'limit']) chain[step] = () => chain;
    // A statement awaited inside the transaction: the first reads the profile row, the
    // rest read nothing.
    chain.then = (resolve: (rows: unknown) => void) => {
      const index = current!.length;
      current!.push(chain);
      resolve(index === 0 ? [row] : []);
    };
    const select = vi.fn(() => chain);
    const $client = {
      query: async () => ({ rows: [], rowCount: 0 }),
      exclusive: async <T>(fn: () => Promise<T>): Promise<T> => {
        current = [];
        try {
          const out = await fn();
          await batch(current);
          return out;
        } finally {
          current = null;
        }
      },
    };
    const db = { query: { profiles: { findFirst } }, select, $client } as unknown as Db;
    const dbFor: DbFactory = () => ({ db, getBookmark: () => null });
    return { findFirst, batch, dbFor };
  }

  const VENDOR_ROW = {
    role: 'vendor_admin',
    vendorId: VENDOR_ID,
    bannedAt: null,
    banReason: null,
  };

  it.each([
    ['requireAuth', requireAuth, '/api/account', 'DELETE'],
    ['requireAdmin', requireAdmin, '/api/admin/reviews/r1', 'PATCH'],
  ] as const)('%s issues findFirst and never batch()', async (_label, guard, path, method) => {
    const role = guard === requireAdmin ? 'admin' : 'reviewer';
    const { findFirst, batch, dbFor: fake } = fakeDb({ ...VENDOR_ROW, role, vendorId: null });
    const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    app.onError(errorHandler());
    app.all(path, guard({ getKey, dbFor: fake }), (c) => c.json({ auth: c.get('auth') }));

    const token = await mintToken({ sub: 'user-x' });
    const res = await app.request(path, { method, headers: bearer(token) }, ENV);
    expect(res.status).toBe(200);
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(batch).not.toHaveBeenCalled();
  });

  it('requireVendor issues ONE batch() and never findFirst', async () => {
    const { findFirst, batch, dbFor: fake } = fakeDb(VENDOR_ROW);
    const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    app.onError(errorHandler());
    app.get('/api/vendor/me', requireVendor({ getKey, dbFor: fake }), (c) =>
      c.json({ auth: c.get('auth') }),
    );

    const token = await mintToken({ sub: 'user-vendor' });
    const res = await app.request('/api/vendor/me', { headers: bearer(token) }, ENV);
    expect(res.status).toBe(200);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(findFirst).not.toHaveBeenCalled();
  });

  // AECI-1677: on a write the Vendor Terms rows ride the same one batch, never a second trip.
  it('requireVendor on a write reads the Vendor Terms rows in the same ONE batch', async () => {
    const { batch, dbFor: fake } = fakeDb(VENDOR_ROW);
    const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    app.onError(errorHandler());
    app.patch('/api/vendor/profile', requireVendor({ getKey, dbFor: fake }), (c) => c.json({}));
    const token = await mintToken({ sub: 'user-vendor' });
    const res = await app.request(
      '/api/vendor/profile',
      { method: 'PATCH', headers: bearer(token) },
      ENV,
    );
    expect(res.status).toBe(200);
    expect(batch).toHaveBeenCalledTimes(1);
    expect((batch.mock.calls[0] as unknown as [unknown[]])[0]).toHaveLength(5);
  });

  // AECI-1677: the current behaviour, kept on purpose. A D1 error while reading the Vendor
  // Terms rows FAILS CLOSED for that write: a 500, and the handler never runs. It cannot
  // fail open into a write the block should have refused. Reads never run the statements.
  it('a D1 error in the Vendor Terms read fails closed: the write answers 500, no handler', async () => {
    const { batch, dbFor: fake } = fakeDb(VENDOR_ROW);
    batch.mockImplementation(async (stmts: unknown[]) => {
      if (stmts.length > 3) throw new Error('D1_ERROR: network');
      return [[VENDOR_ROW], [], []];
    });
    const handler = vi.fn((c: Context) => c.json({}));
    const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    app.onError(errorHandler());
    app.patch('/api/vendor/profile', requireVendor({ getKey, dbFor: fake }), handler);
    app.get('/api/vendor/me', requireVendor({ getKey, dbFor: fake }), (c) => c.json({}));
    const token = await mintToken({ sub: 'user-vendor' });
    const write = await app.request(
      '/api/vendor/profile',
      { method: 'PATCH', headers: bearer(token) },
      ENV,
      fakeExecutionContext(),
    );
    expect(write.status).toBe(500);
    expect(handler).not.toHaveBeenCalled();
    const readRes = await app.request('/api/vendor/me', { headers: bearer(token) }, ENV);
    expect(readRes.status).toBe(200);
  });
});

/**
 * `requireCapability` — the DB-free gate (§3.3a / §4.2). No harness, no seam:
 * it reads one field off the session a guard already populated.
 */
describe('requireCapability', () => {
  const ctxFor = (auth: Partial<AuthzVariables['auth']>) =>
    ({
      get: () => ({
        userId: 'u',
        role: 'vendor_admin',
        vendorId: VENDOR_ID,
        entitlementTier: 'unclaimed',
        entitlement: null,
        ...auth,
      }),
    }) as unknown as AuthzContext;

  it('passes when the tier holds the capability', () => {
    expect(() =>
      requireCapability(ctxFor({ entitlementTier: 'verified' }), 'profile.edit'),
    ).not.toThrow();
  });

  it('throws 403 ENTITLEMENT_REQUIRED — not 402, not 404 — when it does not', () => {
    let thrown: unknown;
    try {
      requireCapability(ctxFor({ entitlementTier: 'unclaimed' }), 'product.edit');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ApiError);
    const err = thrown as ApiError;
    // 402 Payment Required is semantically tempting and wrong: it leaks a
    // billing model into a contract that must stay payer-model-agnostic
    // (§8.1(4)), and API_CONTRACTS.md §4.1 has no 402 row.
    expect(err.status).toBe(403);
    expect(err.code).toBe(ApiErrorCode.ENTITLEMENT_REQUIRED);
    expect(err.details).toEqual({ capability: 'product.edit', tier: 'unclaimed' });
  });

  it('never mentions ranking or placement — an entitlement buys capability, not position', () => {
    let message = '';
    try {
      requireCapability(ctxFor({}), 'product.edit');
    } catch (e) {
      message = (e as ApiError).message;
    }
    expect(message).not.toMatch(/rank|placement|position|boost|sponsor|priorit|top of/i);
  });

  it('gates every capability the unclaimed tier lacks, and passes the Free ones (AECI-1214)', () => {
    for (const capability of CAPABILITIES) {
      const free = capabilitiesFor('unclaimed').includes(capability);
      if (free) expect(() => requireCapability(ctxFor({}), capability)).not.toThrow();
      else expect(() => requireCapability(ctxFor({}), capability)).toThrow(ApiError);
      expect(() =>
        requireCapability(ctxFor({ entitlementTier: 'verified' }), capability),
      ).not.toThrow();
    }
    // Not vacuous: the Free set is the three §13.3 ids plus `attestation.author`
    // (AECI-2038) and `review.reply` (AECI-1590), five ids, and the rest are gated.
    expect(capabilitiesFor('unclaimed')).toEqual([
      'profile.edit',
      'product.listing.edit',
      'product.categories.edit',
      'attestation.author',
      'review.reply',
    ]);
  });
});

/**
 * `requireProductCapability` — the per-product gate (AECI-1355). DB-free like the
 * vendor gate; the product's own license decides.
 */
describe('requireProductCapability', () => {
  const ctxFor = (auth: Partial<AuthzVariables['auth']>) =>
    ({
      get: () => ({
        userId: 'u',
        role: 'vendor_admin',
        vendorId: VENDOR_ID,
        entitlementTier: 'verified',
        entitlement: { status: 'active', periodEnd: null },
        ...auth,
      }),
    }) as unknown as AuthzContext;

  it('passes on the licensed product and 403s on the other, with the same details shape', () => {
    const ctx = ctxFor({ licensedProductIds: ['p1'] });
    expect(() => requireProductCapability(ctx, 'p1', 'product.usefulness.edit')).not.toThrow();

    let thrown: unknown;
    try {
      requireProductCapability(ctx, 'p2', 'product.usefulness.edit');
    } catch (e) {
      thrown = e;
    }
    const err = thrown as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(403);
    expect(err.code).toBe(ApiErrorCode.ENTITLEMENT_REQUIRED);
    // The vendor holds a license, but `details.tier` is the PRODUCT's.
    expect(err.details).toEqual({ capability: 'product.usefulness.edit', tier: 'unclaimed' });
    // The same copy as the vendor-level gate.
    let vendorLevel = '';
    try {
      requireCapability(ctxFor({ entitlementTier: 'unclaimed' }), 'product.usefulness.edit');
    } catch (e) {
      vendorLevel = (e as ApiError).message;
    }
    expect(err.message).toBe(vendorLevel);
  });

  it('passes the Free capabilities on every product, licensed or not', () => {
    for (const capability of capabilitiesFor('unclaimed')) {
      expect(() => requireProductCapability(ctxFor({}), 'p9', capability)).not.toThrow();
    }
  });

  it('fails closed on a session that never loaded licenses', () => {
    expect(() => requireProductCapability(ctxFor({}), 'p1', 'product.edit')).toThrow(ApiError);
  });
});

describe('extractSessionCookieToken', () => {
  // SUPABASE_URL is https://test-project.supabase.co, so the session cookie is
  // `sb-test-project-auth-token`.
  const OURS = 'sb-test-project-auth-token';
  const THEIRS = 'sb-otherproject-auth-token';
  const read = (cookies: Record<string, string>) =>
    extractSessionCookieToken(cookies, SUPABASE_URL);
  const raw = (token: string) => JSON.stringify({ access_token: token });
  /** A cookie record built in the given order, so iteration order is pinned. */
  const ordered = (...pairs: [string, string][]) => Object.fromEntries(pairs);
  const chunked = (name: string, token: string): [string, string][] => {
    const encoded = encodeSessionCookie({ access_token: token, padding: 'x'.repeat(64) });
    const mid = Math.floor(encoded.length / 2);
    return [
      [`${name}.0`, encoded.slice(0, mid)],
      [`${name}.1`, encoded.slice(mid)],
    ];
  };

  it('returns null when no session cookie is present', () => {
    expect(read({ theme: 'dark', other: 'x' })).toBeNull();
  });

  it('returns null for an unparseable cookie value', () => {
    expect(read({ [OURS]: 'base64-!!!notbase64' })).toBeNull();
    expect(read({ [OURS]: 'not-json' })).toBeNull();
  });

  it('returns null when the session JSON has no access_token', () => {
    const value = encodeSessionCookie({ refresh_token: 'r' });
    expect(read({ [OURS]: value })).toBeNull();
  });

  it('parses a raw-JSON (non-base64) cookie value', () => {
    expect(read({ [OURS]: raw('tok') })).toBe('tok');
  });

  it('orders chunks numerically (10 after 2)', () => {
    const encoded = encodeSessionCookie({ access_token: 'tok', pad: 'y'.repeat(300) });
    const size = Math.ceil(encoded.length / 11);
    const cookies: Record<string, string> = {};
    for (let i = 0; i < 11; i++) {
      cookies[`${OURS}.${i}`] = encoded.slice(i * size, (i + 1) * size);
    }
    expect(read(cookies)).toBe('tok');
  });

  // AECI-1990: a stale cookie from another Supabase project must never be read.
  it('ignores a cookie from another project', () => {
    expect(read({ [THEIRS]: raw('stale') })).toBeNull();
  });

  it('reads the configured project with two projects present, in both orders', () => {
    expect(read(ordered([THEIRS, raw('stale')], [OURS, raw('mine')]))).toBe('mine');
    expect(read(ordered([OURS, raw('mine')], [THEIRS, raw('stale')]))).toBe('mine');
  });

  it('reads the configured chunked cookie with another project chunked too, in both orders', () => {
    expect(read(ordered(...chunked(THEIRS, 'stale'), ...chunked(OURS, 'mine')))).toBe('mine');
    expect(read(ordered(...chunked(OURS, 'mine'), ...chunked(THEIRS, 'stale')))).toBe('mine');
  });

  it('mixes forms: a whole cookie of ours beside a chunked one of theirs, and the reverse', () => {
    expect(read(ordered(...chunked(THEIRS, 'stale'), [OURS, raw('mine')]))).toBe('mine');
    expect(read(ordered([THEIRS, raw('stale')], ...chunked(OURS, 'mine')))).toBe('mine');
  });

  it('does not match a ref that merely starts or ends like ours', () => {
    expect(read({ 'sb-test-project-x-auth-token': raw('a') })).toBeNull();
    expect(read({ 'sb-test-auth-token': raw('b') })).toBeNull();
    expect(read({ 'sb-my-test-project-auth-token': raw('c') })).toBeNull();
    expect(read({ [`${OURS}.x`]: raw('d'), [`${OURS}-1`]: raw('e') })).toBeNull();
  });

  it('keeps the chunked form ahead of a stale whole cookie of the same project', () => {
    expect(read(ordered([OURS, raw('old')], ...chunked(OURS, 'new')))).toBe('new');
  });

  it('falls back to the whole cookie when the chunks do not parse', () => {
    expect(read({ [OURS]: raw('whole'), [`${OURS}.0`]: 'base64-!!!' })).toBe('whole');
  });

  it('returns null for a gapped chunk set (.0 and .2, no .1)', () => {
    const [first, second] = chunked(OURS, 'mine');
    const encoded = first![1] + second![1];
    const third = Math.floor(encoded.length / 3);
    expect(
      read({
        [`${OURS}.0`]: encoded.slice(0, third),
        [`${OURS}.2`]: encoded.slice(2 * third),
      }),
    ).toBeNull();
  });

  it('fails closed when the configured project cannot be derived', () => {
    const cookies = { [OURS]: raw('mine') };
    expect(extractSessionCookieToken(cookies, undefined)).toBeNull();
    expect(extractSessionCookieToken(cookies, '')).toBeNull();
    expect(extractSessionCookieToken(cookies, 'not a url')).toBeNull();
  });
});

describe('sessionCookieNameFor', () => {
  it('matches the supabase-js default storage key', () => {
    expect(sessionCookieNameFor('https://ktuhnlypztujpsseujzx.supabase.co')).toBe(
      'sb-ktuhnlypztujpsseujzx-auth-token',
    );
    expect(sessionCookieNameFor('https://abc.supabase.co/')).toBe('sb-abc-auth-token');
    expect(sessionCookieNameFor('http://127.0.0.1:54321')).toBe('sb-127-auth-token');
  });

  it('is null without a usable URL', () => {
    expect(sessionCookieNameFor(undefined)).toBeNull();
    expect(sessionCookieNameFor('')).toBeNull();
    expect(sessionCookieNameFor('::')).toBeNull();
  });
});

describe('auditActorType', () => {
  it('maps admin → admin and everything else → user', () => {
    expect(auditActorType({ role: 'admin' })).toBe('admin');
    expect(auditActorType({ role: 'reviewer' })).toBe('user');
    expect(auditActorType({ role: 'vendor' })).toBe('user');
  });

  // AECI-520: deliberate, not an oversight. `audit_log_actor_type_check` is
  // ('user','admin','system','workflow') and the Stage 2 vendor-portal epic
  // ships no migration, so vendor writes are identified by actorId +
  // `metadata.source = 'vendor-portal'` rather than a new actor_type.
  it('maps vendor_admin → user (no new actor_type, no migration)', () => {
    expect(auditActorType({ role: 'vendor_admin' })).toBe('user');
  });
});
/**
 * AECI-644 / §AW3 — the end-to-end pin: the guard registers the verified
 * Supabase user id, and every log the request goes on to emit carries it as
 * `posthogDistinctId`. Runs the REAL transport (fetch stubbed) rather than a
 * mock, because the thing under test is precisely that the attribute reaches
 * the wire. Datadog is unconfigured here, so exactly one intake call happens.
 */
describe('posthogDistinctId threading', () => {
  const TELEMETRY_ENV = {
    SUPABASE_URL,
    POSTHOG_PROJECT_KEY: 'phc_test_token',
    POSTHOG_HOST: 'https://us.i.posthog.com',
    ENV: 'staging',
  } as Env;

  let fetchSpy: ReturnType<typeof vi.fn>;
  let waited: Promise<unknown>[];

  beforeEach(() => {
    waited = [];
    fetchSpy = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function execCtx(): ExecutionContext {
    return {
      waitUntil: (p: Promise<unknown>) => {
        waited.push(p);
      },
      passThroughOnException: () => undefined,
      props: {},
    } as unknown as ExecutionContext;
  }

  /**
   * `/api/account` behind `requireAuth()` and an UNGUARDED `/api/public`, both
   * emitting a log from the handler. `logClientErrors` is on so the banned-403
   * branch emits one too.
   */
  function makeLoggingApp() {
    const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    app.onError(errorHandler({ logClientErrors: true, source: 'test' }));
    const emit = (c: AuthzContext) => {
      logToPosthog(c.executionCtx, c.env, c.req.raw, { message: 'handler ran' });
      return c.json({ ok: true });
    };
    app.delete('/api/account', requireAuth({ getKey, dbFor }), emit);
    app.get('/api/public', emit as never);
    return app;
  }

  /** Log-record attributes from the single PostHog OTLP body, as a map. */
  async function logAttributes(): Promise<Record<string, unknown>> {
    await Promise.all(waited);
    const call = fetchSpy.mock.calls.find((c) => c[0] === 'https://us.i.posthog.com/i/v1/logs') as [
      string,
      { body: string },
    ];
    const body = JSON.parse(call[1].body) as {
      resourceLogs: {
        scopeLogs: {
          logRecords: { attributes: { key: string; value: { stringValue?: string } }[] }[];
        }[];
      }[];
    };
    return Object.fromEntries(
      body.resourceLogs[0]!.scopeLogs[0]!.logRecords[0]!.attributes.map((a) => [
        a.key,
        a.value.stringValue,
      ]),
    );
  }

  it('stamps the verified token sub on a log emitted by an authed handler', async () => {
    await seedProfile('user-abc', REVIEWER);
    const token = await mintToken({ sub: 'user-abc' });
    const res = await makeLoggingApp().request(
      '/api/account',
      { method: 'DELETE', headers: bearer(token) },
      TELEMETRY_ENV,
      execCtx(),
    );
    expect(res.status).toBe(200);
    expect(await logAttributes()).toHaveProperty('posthogDistinctId', 'user-abc');
  });

  it('omits the key entirely on an anonymous request', async () => {
    const res = await makeLoggingApp().request('/api/public', {}, TELEMETRY_ENV, execCtx());
    expect(res.status).toBe(200);
    // Key ABSENCE — never `null`, `''`, or a synthesized stand-in.
    expect(Object.keys(await logAttributes())).not.toContain('posthogDistinctId');
  });

  it('stamps the banned-403 error log too — identity is verified even when authorization fails', async () => {
    await seedProfile('user-banned', BANNED);
    const token = await mintToken({ sub: 'user-banned' });
    const res = await makeLoggingApp().request(
      '/api/account',
      { method: 'DELETE', headers: bearer(token) },
      TELEMETRY_ENV,
      execCtx(),
    );
    expect(res.status).toBe(403);
    expect(await logAttributes()).toHaveProperty('posthogDistinctId', 'user-banned');
  });
});
