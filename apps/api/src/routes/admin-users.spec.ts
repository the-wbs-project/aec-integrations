/**
 * `GET /api/admin/users`, `/:id` (AECI-692) and `/:id/audit` (AECI-693).
 *
 * What each group of assertions earns its keep for:
 *
 *  1. **The tri-state.** `SUPABASE_SERVICE_ROLE_KEY` is legitimately absent on
 *     local dev, so "seam down" is the DEFAULT path here.
 *     Three states must stay distinguishable — seam down / no auth row / field
 *     empty — because collapsing them is what let a misconfigured key read as
 *     "Account status unknown" for a day on 2026-08-24.
 *  2. **`?banned=false`.** `z.coerce.boolean()` would return the BANNED users
 *     (`Boolean("false") === true`, the live AECI-691 defect). On a moderation
 *     surface that is the opposite of the question asked, so it is asserted in
 *     both directions plus the omitted case.
 *  3. **`has_seat` agreeing with `seatsOf()`.** A `reviewer` row carrying a stale
 *     `vendor_id` is NOT a seat. If this surface counted it, `/admin/users` and
 *     `GET /api/vendor/seats` would disagree about who has access.
 *  4. **`null` is not `[]` and not `0`.** `pending_invites` and
 *     `requests_by_email` are keyed by an email address the seam supplies, so
 *     without it they are unknowable — an empty answer would assert a fact.
 *  5. **The reads write nothing** (ADR 0022 / `ADMIN_PANEL_SPEC.md` §9.3).
 *  6. **The audit trail's three legs** (AECI-693). Each scope returns exactly its
 *     legs, and the `all` OR stays flat so every leg is an index SEARCH.
 */

import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  auditLog,
  dmcaNotices,
  licenses,
  products,
  profileAudiences,
  profileDetails,
  profiles,
  reviewResponses,
  reviewUpdates,
  reviews,
  taxonomyAudiences,
  vendorRequests,
  vendorSeatInvites,
  vendors,
  workflowTransitions,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import { adminAuditPageQueries, type FetchAuthEmails } from '../lib/admin-audit-page';
import type { AuthenticatedSession, AuthzVariables } from '../lib/authz';
import type {
  FetchAuthRecords,
  FindAuthUserByEmail,
  ListAllAuthRecords,
} from '../lib/supabase-admin';
import { makeTestDb, type TestDb } from '../test/d1';
import { planLines } from '../test/plan-lines';
import { seedLicense } from '../test/licenses';
import { fakeExecutionContext, TEST_ENV } from '../test/helpers';
import {
  createAdminUserAuditHandler,
  createAdminUserDetailHandler,
  createAdminUsersListHandler,
  userAuditWhere,
} from './admin-users';

vi.mock('../posthog', () => ({
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
  submitDistribution: vi.fn(),
  submitGauge: vi.fn(),
}));

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const ADMIN = u(1);
const REVIEWER = u(20);
const SEAT = u(21);
const BANNED = u(22);
const STALE_VENDOR_REF = u(23);
const VENDOR = u(10);

const ADMIN_SESSION = {
  userId: ADMIN,
  email: 'admin@aecintegrations.com',
  role: 'admin',
  vendorId: null,
  entitlementTier: 'unclaimed',
  entitlement: null,
} as unknown as AuthenticatedSession;

/** The GoTrue record seam, stubbed. `available` is a parameter because the whole
 *  point of the tri-state is that a caller can tell a dead seam from a missing
 *  account from an empty field. */
function recordSeam(
  records: Record<string, Partial<{ email: string | null; last: string | null }>> = {},
  available = true,
): FetchAuthRecords {
  return async () => ({
    available,
    records: new Map(
      Object.entries(records).map(([id, r]) => [
        id,
        {
          email: r.email ?? null,
          last_sign_in_at: r.last ?? null,
          created_at: null,
          email_confirmed_at: null,
        },
      ]),
    ),
    reason: available ? ('ok' as const) : ('no_credentials' as const),
  });
}

/** The by-email seam (#4a). `skipped: true` is how it reports absent creds — a
 *  caller must never read that as "no such user". */
function emailFinder(byEmail: Record<string, string> = {}, skipped = false): FindAuthUserByEmail {
  return async (_env, email) => {
    if (skipped) return { ok: true, skipped: true, user: null };
    const id = byEmail[email.trim().toLowerCase()];
    return { ok: true, user: id ? { id, email: email.trim().toLowerCase() } : null };
  };
}

let t: TestDb;

beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(profiles).values({ id: ADMIN, role: 'admin', displayName: 'Ada Admin' });
});
afterEach(() => t.dispose());

/**
 * Mount one handler on a real Hono app with the shared `errorHandler` and a stub
 * middleware setting the `auth` Variable `requireAdmin()` would.
 *
 * A real app rather than a hand-rolled context: `ApiError` only becomes a 404 by
 * passing through `onError`, so a bare call would throw and every "404s on an
 * unknown id" test would pass for the wrong reason. The gate itself is covered
 * end-to-end by `admin-panel.authz-matrix.spec.ts`.
 */
function mount(
  path: string,
  handler: (c: never) => Promise<Response>,
): Hono<{ Bindings: Env; Variables: AuthzVariables }> {
  const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  app.onError(errorHandler());
  app.use(path, async (c, next) => {
    c.set('auth', ADMIN_SESSION);
    await next();
  });
  app.get(path, handler as never);
  // The list's search twin (AECI-2423). Registered for every mount, harmlessly.
  app.use(`${path}/search`, async (c, next) => {
    c.set('auth', ADMIN_SESSION);
    await next();
  });
  app.post(`${path}/search`, handler as never);
  return app;
}

function call(app: Hono<{ Bindings: Env; Variables: AuthzVariables }>, url: string) {
  return app.fetch(new Request(`https://api.test${url}`), TEST_ENV, fakeExecutionContext());
}

/** `POST /users/search` with a JSON body, the only way a search is sent (AECI-2423). */
function search(
  app: Hono<{ Bindings: Env; Variables: AuthzVariables }>,
  body: unknown,
  rawBody?: string,
) {
  return app.fetch(
    new Request('https://api.test/users/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: rawBody ?? JSON.stringify(body),
    }),
    TEST_ENV,
    fakeExecutionContext(),
  );
}

/** The response shapes are already pinned by `AdminUsers*Schema` in
 *  `packages/shared` and by `validateResponseInDev`; re-declaring them here would
 *  be duplication that drifts. Named `readJson` rather than `body` because the
 *  cases below bind their parsed payload to `body`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readJson(res: Response): Promise<any> {
  return res.json();
}

async function seedVendor() {
  await t.db.insert(vendors).values({ id: VENDOR, slug: 'procore', companyName: 'Procore' });
}

async function seedPeople() {
  await seedVendor();
  await t.db.insert(profiles).values([
    { id: REVIEWER, role: 'reviewer', displayName: 'Rita Reviewer' },
    {
      id: SEAT,
      role: 'vendor_admin',
      vendorId: VENDOR,
      seatOwner: true,
      displayName: 'Sam Seat',
    },
    { id: BANNED, role: 'reviewer', displayName: 'Ben Banned', bannedAt: '2026-08-01T00:00:00Z' },
    // The malformed case: a reviewer carrying a vendor_id. NOT a seat.
    { id: STALE_VENDOR_REF, role: 'reviewer', vendorId: VENDOR, displayName: 'Stale Ref' },
  ]);
}

/**
 * A review row with the NOT NULL columns filled — only `status` varies.
 *
 * Each takes its OWN product: `reviews` is UNIQUE on `(product_id, reviewer_id)`,
 * so one person cannot review the same product twice. That is why
 * {@link seedProducts} exists rather than a single PRODUCT constant.
 */
function review(n: number, status: 'pending' | 'approved' | 'rejected' | 'archived' | 'removed') {
  return {
    id: u(500 + n),
    productId: u(300 + n),
    reviewerId: REVIEWER,
    ratingOverall: 5,
    ratingOnboarding: 4,
    title: 'T',
    body: 'B',
    status,
  };
}

/** One product per review the caller is about to insert. */
async function seedProducts(count: number) {
  await t.db.insert(products).values(
    Array.from({ length: count }, (_, n) => ({
      id: u(300 + n),
      slug: `p-${n}`,
      name: `P${n}`,
      vendorId: VENDOR,
    })),
  );
}

describe('GET /api/admin/users — the list', () => {
  it('returns every profile, not just the banned ones', async () => {
    // The whole reason the issue exists: `GET /api/admin/reviewers` is
    // `WHERE banned_at IS NOT NULL`, so an unbanned user was unreachable.
    await seedPeople();
    const app = mount('/users', createAdminUsersListHandler(t.factory, recordSeam()));

    const res = await call(app, '/users');
    const page = await readJson(res);

    expect(res.status).toBe(200);
    expect(page.total).toBe(5); // 4 seeded + the admin
    expect(page.data.map((r: { id: string }) => r.id)).toContain(REVIEWER);
    expect(page.data.map((r: { id: string }) => r.id)).toContain(BANNED);
  });

  it('filters banned=true and banned=false as OPPOSITES', async () => {
    await seedPeople();
    const app = mount('/users', createAdminUsersListHandler(t.factory, recordSeam()));

    const banned = await readJson(await call(app, '/users?banned=true'));
    const unbanned = await readJson(await call(app, '/users?banned=false'));

    expect(banned.data.map((r: { id: string }) => r.id)).toEqual([BANNED]);
    // The AECI-691 trap: `z.coerce.boolean()` makes "false" truthy, so this
    // would return the banned user instead of excluding them.
    expect(unbanned.data.map((r: { id: string }) => r.id)).not.toContain(BANNED);
    expect(unbanned.total).toBe(4);
  });

  it('omitting banned is a third state — neither filter is applied', async () => {
    await seedPeople();
    const app = mount('/users', createAdminUsersListHandler(t.factory, recordSeam()));

    const all = await readJson(await call(app, '/users'));

    expect(all.total).toBe(5);
  });

  it('has_seat agrees with seatsOf() — a reviewer with a vendor_id is NOT a seat', async () => {
    // If this diverged, /admin/users and GET /api/vendor/seats would disagree
    // about who has portal access.
    await seedPeople();
    const app = mount('/users', createAdminUsersListHandler(t.factory, recordSeam()));

    const withSeat = await readJson(await call(app, '/users?has_seat=true'));
    const withoutSeat = await readJson(await call(app, '/users?has_seat=false'));

    expect(withSeat.data.map((r: { id: string }) => r.id)).toEqual([SEAT]);
    expect(withoutSeat.data.map((r: { id: string }) => r.id)).toContain(STALE_VENDOR_REF);
    // The two filters must partition the set exactly.
    expect(withSeat.total + withoutSeat.total).toBe(5);
  });

  it('renders the seat with its vendor and owner flag; null for everyone else', async () => {
    await seedPeople();
    const app = mount('/users', createAdminUsersListHandler(t.factory, recordSeam()));

    const body = await readJson(await call(app, '/users?has_seat=true'));

    expect(body.data[0].seat).toEqual({
      vendor_id: VENDOR,
      company_name: 'Procore',
      slug: 'procore',
      owner: true,
    });
  });

  it('filters by role and 400s on a role the CHECK does not allow', async () => {
    await seedPeople();
    const app = mount('/users', createAdminUsersListHandler(t.factory, recordSeam()));

    const reviewers = await readJson(await call(app, '/users?role=reviewer'));
    expect(reviewers.data.every((r: { role: string }) => r.role === 'reviewer')).toBe(true);

    const bad = await call(app, '/users?role=moderator');
    expect(bad.status).toBe(400);
  });

  it('searches display_name as a substring, escaping wildcards the operator types', async () => {
    await t.db.insert(profiles).values({ id: u(40), role: 'reviewer', displayName: '100% Legit' });
    await seedPeople();
    const app = mount('/users', createAdminUsersListHandler(t.factory, recordSeam()));

    const hit = await readJson(await search(app, { search: 'Rita' }));
    expect(hit.data.map((r: { id: string }) => r.id)).toEqual([REVIEWER]);

    // `%` must match a literal percent, not act as a wildcard — otherwise a
    // stray character in the box silently returns the whole table.
    const literal = await readJson(await search(app, { search: '100%' }));
    expect(literal.data.map((r: { id: string }) => r.id)).toEqual([u(40)]);
  });

  it('sorts by name case-insensitively, unnamed accounts last in both directions (AECI-1243)', async () => {
    await seedPeople();
    await t.db.insert(profiles).values([
      { id: u(24), role: 'reviewer', displayName: 'alice lower' },
      { id: u(25), role: 'reviewer', displayName: null },
    ]);
    const app = mount('/users', createAdminUsersListHandler(t.factory, recordSeam()));

    const asc = await readJson(await call(app, '/users?sort=name'));
    expect(asc.data.map((r: { id: string }) => r.id)).toEqual([
      ADMIN, // Ada Admin
      u(24), // alice lower: case does not push it after the capitals
      BANNED,
      REVIEWER,
      SEAT,
      STALE_VENDOR_REF,
      u(25),
    ]);

    const desc = await readJson(await call(app, '/users?sort=name&order=desc'));
    expect(desc.data.map((r: { id: string }) => r.id)).toEqual([
      STALE_VENDOR_REF,
      SEAT,
      REVIEWER,
      BANNED,
      u(24),
      ADMIN,
      u(25),
    ]);
  });

  describe('sort=last_sign_in', () => {
    /** The whole-project sweep, stubbed. It also holds another tier's account. */
    function sweepOf(last: Record<string, string | null>): ListAllAuthRecords {
      return async () => ({
        available: true,
        reason: 'ok' as const,
        records: new Map(
          Object.entries({ ...last, [u(999)]: '2030-01-01T00:00:00Z' }).map(([id, at]) => [
            id,
            {
              email: `${id}@x.test`,
              last_sign_in_at: at,
              created_at: null,
              email_confirmed_at: null,
            },
          ]),
        ),
      });
    }

    const SIGN_INS = {
      [REVIEWER]: '2026-08-20T09:00:00Z',
      // More fractional digits than its neighbours: a string compare would misplace it.
      [SEAT]: '2026-08-20T09:00:00.5Z',
      [BANNED]: '2026-01-01T00:00:00Z',
      // Never signed in.
      [ADMIN]: null,
    };

    function sortedApp(fanOut = vi.fn(recordSeam())) {
      return {
        fanOut,
        app: mount(
          '/users',
          createAdminUsersListHandler(t.factory, fanOut, emailFinder(), sweepOf(SIGN_INS)),
        ),
      };
    }

    const ids = (page: { data: { id: string }[] }) => page.data.map((r) => r.id);

    it('ranks the whole set most recent first, with no sign-in last', async () => {
      await seedPeople();
      const { app, fanOut } = sortedApp();

      const page = await readJson(await call(app, '/users?sort=last_sign_in'));

      // STALE_VENDOR_REF has no auth row, ADMIN never signed in. Both trail, by id.
      expect(ids(page)).toEqual([SEAT, REVIEWER, BANNED, ADMIN, STALE_VENDOR_REF]);
      expect(page.total).toBe(5);
      expect(page.auth_available).toBe(true);
      // The sweep's records fill the page, so no fan-out follows it.
      expect(page.data[0].auth.email).toBe(`${SEAT}@x.test`);
      expect(fanOut).not.toHaveBeenCalled();
    });

    it('order=asc reverses the dates and keeps no sign-in last', async () => {
      await seedPeople();
      const { app } = sortedApp();

      const page = await readJson(await call(app, '/users?sort=last_sign_in&order=asc'));

      expect(ids(page)).toEqual([BANNED, REVIEWER, SEAT, ADMIN, STALE_VENDOR_REF]);
    });

    it('pages through the global ranking rather than sorting one page', async () => {
      await seedPeople();
      const { app } = sortedApp();

      const second = await readJson(await call(app, '/users?sort=last_sign_in&perPage=2&page=2'));
      const past = await readJson(await call(app, '/users?sort=last_sign_in&perPage=2&page=9'));

      expect(ids(second)).toEqual([BANNED, ADMIN]);
      expect(second.total).toBe(5);
      expect(past.data).toEqual([]);
      expect(past.total).toBe(5);
    });

    it('applies the filters, and total describes the filtered set', async () => {
      await seedPeople();
      const { app } = sortedApp();

      const page = await readJson(await call(app, '/users?sort=last_sign_in&banned=false'));

      expect(ids(page)).toEqual([SEAT, REVIEWER, ADMIN, STALE_VENDOR_REF]);
      expect(page.total).toBe(4);
    });

    it('never lists an account with no profile in this environment', async () => {
      // One Supabase project backs every tier (ADR 0017).
      await seedPeople();
      const { app } = sortedApp();

      const page = await readJson(await call(app, '/users?sort=last_sign_in'));

      expect(ids(page)).not.toContain(u(999));
    });

    it('seam down: orders by created, says auth_available false, skips the fan-out', async () => {
      await t.db.insert(profiles).values([
        { id: u(30), role: 'reviewer', createdAt: '2026-03-01T00:00:00Z' },
        { id: u(31), role: 'reviewer', createdAt: '2026-05-01T00:00:00Z' },
      ]);
      const fanOut = vi.fn(recordSeam());
      const app = mount(
        '/users',
        createAdminUsersListHandler(t.factory, fanOut, emailFinder(), async () => ({
          available: false,
          records: new Map(),
          reason: 'no_credentials' as const,
        })),
      );

      const page = await readJson(await call(app, '/users?sort=last_sign_in&role=reviewer'));

      expect(ids(page)).toEqual([u(31), u(30)]);
      expect(page.total).toBe(2);
      expect(page.auth_available).toBe(false);
      expect(page.data.every((r: { auth: unknown }) => r.auth === null)).toBe(true);
      expect(fanOut).not.toHaveBeenCalled();
    });
  });

  it('count and page agree — total describes the filtered set, not the table', async () => {
    await seedPeople();
    const app = mount('/users', createAdminUsersListHandler(t.factory, recordSeam()));

    const body = await readJson(await call(app, '/users?banned=true&perPage=1'));

    expect(body.total).toBe(1);
    expect(body.data).toHaveLength(1);
  });

  it('rejects perPage above this surface’s cap of 50', async () => {
    const app = mount('/users', createAdminUsersListHandler(t.factory, recordSeam()));
    expect((await call(app, '/users?perPage=51')).status).toBe(400);
    expect((await call(app, '/users?perPage=50')).status).toBe(200);
  });
});

describe('GET /api/admin/users — the GoTrue tri-state', () => {
  it('seam down: auth_available false, every auth null, page still 200s', async () => {
    // This is the DEFAULT local-dev state, not an edge case.
    await seedPeople();
    const app = mount('/users', createAdminUsersListHandler(t.factory, recordSeam({}, false)));

    const body = await readJson(await call(app, '/users'));

    expect(body.auth_available).toBe(false);
    expect(body.data.every((r: { auth: unknown }) => r.auth === null)).toBe(true);
    expect(body.data.length).toBeGreaterThan(0);
  });

  it('seam up but no auth row: available true, that row null — an orphaned profile', async () => {
    await seedPeople();
    const app = mount(
      '/users',
      createAdminUsersListHandler(
        t.factory,
        recordSeam({ [REVIEWER]: { email: 'rita@acme.com' } }),
      ),
    );

    const body = await readJson(await call(app, '/users'));
    const rita = body.data.find((r: { id: string }) => r.id === REVIEWER);
    const sam = body.data.find((r: { id: string }) => r.id === SEAT);

    expect(body.auth_available).toBe(true);
    expect(rita.auth.email).toBe('rita@acme.com');
    // Present in the response, absent from the seam ⇒ no auth.users row.
    expect(sam.auth).toBeNull();
  });

  it('seam up, account present, field empty: the block renders with nulls', async () => {
    await seedPeople();
    const app = mount(
      '/users',
      createAdminUsersListHandler(
        t.factory,
        recordSeam({ [REVIEWER]: { email: 'rita@acme.com', last: null } }),
      ),
    );

    const body = await readJson(await call(app, '/users'));
    const rita = body.data.find((r: { id: string }) => r.id === REVIEWER);

    // Distinct from both cases above: the account exists and has simply never
    // signed in.
    expect(rita.auth).toEqual({
      email: 'rita@acme.com',
      last_sign_in_at: null,
      created_at: null,
      email_confirmed_at: null,
    });
  });
});

describe('GET /api/admin/users — email search', () => {
  it('resolves an exact address to its profile and reports matched', async () => {
    await seedPeople();
    const app = mount(
      '/users',
      createAdminUsersListHandler(
        t.factory,
        recordSeam(),
        emailFinder({ 'rita@acme.com': REVIEWER }),
      ),
    );

    const body = await readJson(await search(app, { search: 'rita@acme.com' }));

    expect(body.email_search).toBe('matched');
    expect(body.data.map((r: { id: string }) => r.id)).toEqual([REVIEWER]);
  });

  it('reports no_match when no account owns the address', async () => {
    await seedPeople();
    const app = mount(
      '/users',
      createAdminUsersListHandler(t.factory, recordSeam(), emailFinder({})),
    );

    const body = await readJson(await search(app, { search: 'nobody@acme.com' }));

    expect(body.email_search).toBe('no_match');
    expect(body.data).toEqual([]);
  });

  it('reports UNAVAILABLE, not no_match, when the seam is down', async () => {
    // The single most important case in this file. A seam-down email search that
    // just returned an empty page reads as "no such user" — the exact false
    // negative this surface was built to stop.
    await seedPeople();
    const app = mount(
      '/users',
      createAdminUsersListHandler(t.factory, recordSeam({}, false), emailFinder({}, true)),
    );

    const body = await readJson(await search(app, { search: 'rita@acme.com' }));

    expect(body.email_search).toBe('unavailable');
  });

  it('does not call the email seam for a term without @', async () => {
    // Typing a name must not cost a GoTrue round trip.
    await seedPeople();
    const finder = vi.fn(emailFinder({}));
    const app = mount('/users', createAdminUsersListHandler(t.factory, recordSeam(), finder));

    const body = await readJson(await search(app, { search: 'Rita' }));

    expect(finder).not.toHaveBeenCalled();
    expect(body.email_search).toBeNull();
  });
});

describe('the search never rides a URL (AECI-2423)', () => {
  it('refuses a GET that carries a search, without running it', async () => {
    // Both Workers log request URLs. A GET that quietly ran the search would
    // keep an email address in those logs, which is the whole defect.
    await seedPeople();
    const finder = vi.fn(emailFinder({ 'rita@acme.com': REVIEWER }));
    const app = mount('/users', createAdminUsersListHandler(t.factory, recordSeam(), finder));

    const res = await call(app, '/users?search=rita%40acme.com');

    expect(res.status).toBe(400);
    const body = await readJson(res);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.message).toContain('POST /api/admin/users/search');
    expect(finder).not.toHaveBeenCalled();
  });

  it('keeps the other filters on the POST', async () => {
    await seedPeople();
    const app = mount('/users', createAdminUsersListHandler(t.factory, recordSeam()));

    const hit = await readJson(await search(app, { search: 'Rita', role: 'reviewer', page: 1 }));
    expect(hit.data.map((r: { id: string }) => r.id)).toEqual([REVIEWER]);

    const none = await readJson(await search(app, { search: 'Rita', role: 'admin' }));
    expect(none.data).toEqual([]);
  });

  it('400s a POST with no search term, or a blank one', async () => {
    const app = mount('/users', createAdminUsersListHandler(t.factory, recordSeam()));
    expect((await search(app, {})).status).toBe(400);
    expect((await search(app, { search: '   ' })).status).toBe(400);
  });

  it('400s a POST whose body is not JSON', async () => {
    const app = mount('/users', createAdminUsersListHandler(t.factory, recordSeam()));
    const res = await search(app, null, 'search=rita');
    expect(res.status).toBe(400);
    expect((await readJson(res)).error.code).toBe('MALFORMED_REQUEST');
  });
});

describe('GET /api/admin/users/:id — the detail', () => {
  async function detailApp(seam = recordSeam()) {
    return mount('/users/:id', createAdminUserDetailHandler(t.factory, seam));
  }

  it('404s on an unknown id rather than returning a page of zeroes', async () => {
    const app = await detailApp();
    const res = await call(app, `/users/${u(999)}`);
    expect(res.status).toBe(404);
  });

  it('returns the profile, its seat, and the auth block', async () => {
    await seedPeople();
    const app = await detailApp(
      recordSeam({ [SEAT]: { email: 'sam@procore.com', last: '2026-08-20T09:00:00Z' } }),
    );

    const body = await readJson(await call(app, `/users/${SEAT}`));

    expect(body.id).toBe(SEAT);
    expect(body.role).toBe('vendor_admin');
    expect(body.seat_owner).toBe(true);
    expect(body.seat.company_name).toBe('Procore');
    expect(body.auth.last_sign_in_at).toBe('2026-08-20T09:00:00Z');
    expect(body.auth_available).toBe(true);
  });

  it('counts reviews across ALL FIVE statuses so the numbers sum', async () => {
    await seedPeople();
    await seedProducts(5);
    await t.db
      .insert(reviews)
      .values([
        review(0, 'approved'),
        review(1, 'rejected'),
        review(2, 'rejected'),
        review(3, 'archived'),
        review(4, 'removed'),
      ]);
    const app = await detailApp();

    const body = await readJson(await call(app, `/users/${REVIEWER}`));

    expect(body.counts.reviews).toEqual({
      pending: 0,
      approved: 1,
      rejected: 2,
      archived: 1,
      removed: 1,
    });
  });

  it('flags repeat_offender at the SAME threshold the moderation queue uses', async () => {
    await seedPeople();
    await seedProducts(3);
    await t.db.insert(reviews).values([0, 1, 2].map((n) => review(n, 'rejected')));
    const app = await detailApp();

    const body = await readJson(await call(app, `/users/${REVIEWER}`));

    expect(body.counts.reviews.rejected).toBe(3);
    expect(body.repeat_offender).toBe(true);
  });

  it('counts invites sent and licenses granted by this account', async () => {
    await seedPeople();
    await t.db.insert(vendorSeatInvites).values({
      id: u(70),
      vendorId: VENDOR,
      email: 'newbie@procore.com',
      token: 'tok-1',
      invitedById: SEAT,
      expiresAt: '2099-01-01T00:00:00Z',
    });
    const license = await seedLicense(t.db, VENDOR);
    await t.db.update(licenses).set({ grantedBy: ADMIN }).where(eq(licenses.id, license));
    const app = await detailApp();

    const seat = await readJson(await call(app, `/users/${SEAT}`));
    const admin = await readJson(await call(app, `/users/${ADMIN}`));

    expect(seat.counts.seat_invites_sent).toBe(1);
    expect(admin.counts.licenses_granted).toBe(1);
  });

  it('counts the pending updates and replies a ban would reject (AECI-1949)', async () => {
    await seedPeople();
    await seedProducts(3);
    await t.db
      .insert(reviews)
      .values([review(0, 'approved'), review(1, 'approved'), review(2, 'pending')]);
    const update = (n: number, reviewId: string, status: string) => ({
      id: u(600 + n),
      reviewId,
      body: 'An update long enough to pass the minimum length rule for updates.',
      status,
    });
    await t.db
      .insert(reviewUpdates)
      .values([update(0, u(500), 'pending'), update(1, u(501), 'rejected')]);
    const reply = (n: number, reviewId: string, author: string, status: string) => ({
      id: u(650 + n),
      reviewId,
      vendorId: VENDOR,
      authorProfileId: author,
      body: 'Thanks.',
      status,
    });
    // SEAT wrote one pending reply and one published one.
    await t.db
      .insert(reviewResponses)
      .values([reply(0, u(500), SEAT, 'pending'), reply(1, u(501), SEAT, 'published')]);
    const app = await detailApp();

    const reviewer = await readJson(await call(app, `/users/${REVIEWER}`));
    const seat = await readJson(await call(app, `/users/${SEAT}`));

    expect(reviewer.counts.reviews.pending).toBe(1);
    expect(reviewer.counts.pending_moderation).toEqual({ review_updates: 1, review_responses: 0 });
    expect(seat.counts.pending_moderation).toEqual({ review_updates: 0, review_responses: 1 });
  });

  it('counts copyright takedowns and counter-notices with the shared predicate (AECI-1665)', async () => {
    await seedPeople();
    const notice = (n: number, action: string) => ({
      id: u(90 + n),
      kind: 'notice',
      receivedAt: '2026-11-01T12:00:00.000Z',
      submitterName: 'Rights Holder',
      submitterContact: 'rights@example.test',
      contentIdentified: 'https://example.test/x',
      accountId: REVIEWER,
      action,
      createdBy: ADMIN,
      updatedBy: ADMIN,
    });
    await t.db.insert(dmcaNotices).values([
      notice(1, 'removed'),
      notice(2, 'disabled'),
      notice(3, 'no_action'),
      notice(4, 'pending'),
      // A counter-notice on the second notice that ended in a restore: it stops counting.
      {
        ...notice(5, 'pending'),
        kind: 'counter_notice',
        noticeId: u(92),
        restoreOutcome: 'restored',
      },
    ]);
    const app = await detailApp();

    const body = await readJson(await call(app, `/users/${REVIEWER}`));
    const other = await readJson(await call(app, `/users/${SEAT}`));

    expect(body.counts.dmca_takedowns).toBe(1);
    expect(body.counts.dmca_counter_notices).toBe(1);
    expect(other.counts).toMatchObject({ dmca_takedowns: 0, dmca_counter_notices: 0 });
  });

  it('matches vendor_requests case-INSENSITIVELY — submitter_email is not lowercased on write', async () => {
    // `submitter_email` is `.trim()`-ed but not lowercased (api/requests.ts), so
    // a bare `eq` against the GoTrue address silently misses a mixed-case one.
    await seedPeople();
    await t.db.insert(vendorRequests).values({
      id: u(80),
      kind: 'claim',
      targetType: 'vendor',
      targetId: VENDOR,
      submitterEmail: 'Rita@Acme.COM',
      body: 'x',
      status: 'open',
    });
    const app = await detailApp(recordSeam({ [REVIEWER]: { email: 'rita@acme.com' } }));

    const body = await readJson(await call(app, `/users/${REVIEWER}`));

    expect(body.counts.requests_by_email).toBe(1);
  });

  it('lists only LIVE pending invites addressed to this account', async () => {
    await seedPeople();
    await t.db.insert(vendorSeatInvites).values([
      {
        id: u(90),
        vendorId: VENDOR,
        email: 'rita@acme.com',
        token: 'tok-live',
        invitedById: SEAT,
        expiresAt: '2099-01-01T00:00:00Z',
      },
      // Expired: still "pending" by the partial index (both terminal cols null),
      // but NOT live — the caller applies the expiry, the shared predicate does not.
      {
        id: u(91),
        vendorId: VENDOR,
        email: 'rita@acme.com',
        token: 'tok-expired',
        invitedById: SEAT,
        expiresAt: '2020-01-01T00:00:00Z',
      },
      // Revoked.
      {
        id: u(92),
        vendorId: VENDOR,
        email: 'rita@acme.com',
        token: 'tok-revoked',
        invitedById: SEAT,
        expiresAt: '2099-01-01T00:00:00Z',
        revokedAt: '2026-08-01T00:00:00Z',
      },
    ]);
    const app = await detailApp(recordSeam({ [REVIEWER]: { email: 'rita@acme.com' } }));

    const body = await readJson(await call(app, `/users/${REVIEWER}`));

    expect(body.pending_invites).toHaveLength(1);
    expect(body.pending_invites[0]).toMatchObject({
      id: u(90),
      vendor_id: VENDOR,
      vendor_name: 'Procore',
      invited_by: 'Sam Seat',
    });
    // The token is the redeem handle and is never on the wire.
    expect(body.pending_invites[0].token).toBeUndefined();
  });

  it('lists pending invites newest first, id breaking a tie (AECI-1243)', async () => {
    await seedPeople();
    await t.db.insert(vendors).values([
      { id: u(11), slug: 'acme', companyName: 'Acme' },
      { id: u(12), slug: 'zeta', companyName: 'Zeta' },
    ]);
    const invite = (id: string, vendorId: string, createdAt: string) => ({
      id,
      vendorId,
      email: 'rita@acme.com',
      token: `tok-${id}`,
      invitedById: SEAT,
      expiresAt: '2099-01-01T00:00:00Z',
      createdAt,
    });
    await t.db
      .insert(vendorSeatInvites)
      .values([
        invite(u(93), VENDOR, '2026-08-01T00:00:00.000Z'),
        invite(u(94), u(11), '2026-09-01T00:00:00.000Z'),
        invite(u(95), u(12), '2026-09-01T00:00:00.000Z'),
      ]);
    const app = await detailApp(recordSeam({ [REVIEWER]: { email: 'rita@acme.com' } }));

    const body = await readJson(await call(app, `/users/${REVIEWER}`));
    expect(body.pending_invites.map((i: { id: string }) => i.id)).toEqual([u(95), u(94), u(93)]);
  });

  it('reports pending_invites null and requests_by_email null when the seam is down', async () => {
    // Both are keyed by an address the seam supplies. `[]` would assert "no
    // invites" and `0` would assert "filed no requests" — neither is known.
    await seedPeople();
    await t.db.insert(vendorSeatInvites).values({
      id: u(93),
      vendorId: VENDOR,
      email: 'rita@acme.com',
      token: 'tok-x',
      invitedById: SEAT,
      expiresAt: '2099-01-01T00:00:00Z',
    });
    const app = await detailApp(recordSeam({}, false));

    const body = await readJson(await call(app, `/users/${REVIEWER}`));

    expect(body.auth_available).toBe(false);
    expect(body.pending_invites).toBeNull();
    expect(body.counts.requests_by_email).toBeNull();
    // The counts that need no address still compute.
    expect(body.counts.reviews.approved).toBe(0);
  });

  it('ships seat_owner raw on a demoted profile, so stale state stays visible', async () => {
    await seedPeople();
    await t.db.update(profiles).set({ seatOwner: true }).where(eq(profiles.id, REVIEWER));
    const app = await detailApp();

    const body = await readJson(await call(app, `/users/${REVIEWER}`));

    expect(body.seat).toBeNull();
    expect(body.seat_owner).toBe(true);
  });
});

describe('the reads write nothing (ADR 0022)', () => {
  it('emits no audit_log or workflow_transitions row', async () => {
    await seedPeople();
    const list = mount('/users', createAdminUsersListHandler(t.factory, recordSeam()));
    const detail = mount('/users/:id', createAdminUserDetailHandler(t.factory, recordSeam()));

    await call(list, '/users');
    await call(detail, `/users/${REVIEWER}`);

    expect(await t.db.select().from(auditLog)).toHaveLength(0);
    expect(await t.db.select().from(workflowTransitions)).toHaveLength(0);
  });
});

// ─── AECI-1296: the "About you" answers ──────────────────────────────────────

describe('GET /api/admin/users — About you (AECI-1296)', () => {
  it('carries company type and size on the list, null when unanswered', async () => {
    await seedPeople();
    await t.db
      .insert(profileDetails)
      .values({ profileId: REVIEWER, companyType: 'architect', companySize: '51-200' });
    const app = mount('/users', createAdminUsersListHandler(t.factory, recordSeam()));
    const page = await readJson(await call(app, '/users'));
    // The join must not multiply rows.
    expect(page.total).toBe(5);
    expect(page.data).toHaveLength(5);
    const byId = new Map((page.data as Array<{ id: string }>).map((row) => [row.id, row] as const));
    expect(byId.get(REVIEWER)).toMatchObject({ company_type: 'architect', company_size: '51-200' });
    expect(byId.get(SEAT)).toMatchObject({ company_type: null, company_size: null });
  });

  it('returns every answer, LinkedIn included, and the audiences A to Z on the detail', async () => {
    await seedPeople();
    await t.db.insert(taxonomyAudiences).values([
      { id: u(801), slug: 'superintendent', name: 'Superintendent' },
      { id: u(802), slug: 'architecture', name: 'architecture' },
    ]);
    await t.db.insert(profileDetails).values({
      profileId: REVIEWER,
      companyType: 'general_contractor',
      companySize: '201-1000',
      primaryRole: 'manager',
      firmName: 'Turner Build',
      linkedinUrl: 'https://www.linkedin.com/in/rita',
      onboardingSkippedAt: '2026-10-01T00:00:00.000Z',
      foundVia: 'ai_tool',
      foundViaDetail: 'best estimating integrations',
    });
    await t.db.insert(profileAudiences).values([
      { profileId: REVIEWER, audienceId: u(801) },
      { profileId: REVIEWER, audienceId: u(802) },
    ]);
    const app = mount('/users/:id', createAdminUserDetailHandler(t.factory, recordSeam()));
    const body = await readJson(await call(app, `/users/${REVIEWER}`));
    expect(body.about).toEqual({
      company_type: 'general_contractor',
      company_size: '201-1000',
      primary_role: 'manager',
      firm_name: 'Turner Build',
      linkedin_url: 'https://www.linkedin.com/in/rita',
      // Case never decides the order.
      audiences: [
        { id: u(802), name: 'architecture', slug: 'architecture' },
        { id: u(801), name: 'Superintendent', slug: 'superintendent' },
      ],
      onboarding: 'skipped',
      // AECI-2208: the /welcome "How did you find us?" answer.
      found_via: 'ai_tool',
      found_via_detail: 'best estimating integrations',
    });
  });

  it('reports an unanswered person as all-null and pending', async () => {
    await seedPeople();
    const app = mount('/users/:id', createAdminUserDetailHandler(t.factory, recordSeam()));
    const body = await readJson(await call(app, `/users/${SEAT}`));
    expect(body.about).toEqual({
      company_type: null,
      company_size: null,
      primary_role: null,
      firm_name: null,
      linkedin_url: null,
      audiences: [],
      onboarding: 'pending',
      found_via: null,
      found_via_detail: null,
    });
  });

  it('reads an off-vocabulary found_via as null (AECI-2208)', async () => {
    await seedPeople();
    await t.db.insert(profileDetails).values({ profileId: REVIEWER, foundVia: 'newspaper' });
    const app = mount('/users/:id', createAdminUserDetailHandler(t.factory, recordSeam()));
    const body = await readJson(await call(app, `/users/${REVIEWER}`));
    expect(body.about).toMatchObject({ found_via: null, found_via_detail: null });
  });
});

// ─── AECI-693: the audit trail ───────────────────────────────────────────────

describe('GET /api/admin/users/:id/audit (AECI-693)', () => {
  const ROW = {
    profileUpdated: u(801),
    claimGranted: u(802),
    cancelCleared: u(803),
    wroteElsewhere: u(804),
    tieLow: u(805),
    tieHigh: u(806),
  };
  const DECOY = {
    otherProfile: u(851),
    otherSeatGrant: u(852),
    unlistedAction: u(853),
  };

  /** One row per leg for REVIEWER, a same-millisecond pair, and three decoys. */
  async function seedTrail() {
    await seedPeople();
    await t.db.insert(auditLog).values([
      // Entity leg.
      {
        id: ROW.profileUpdated,
        actorId: ADMIN,
        actorType: 'admin',
        action: 'profile.updated',
        entityType: 'profile',
        entityId: REVIEWER,
        beforeState: { display_name: 'Rita' },
        afterState: { display_name: 'Rita Reviewer' },
        createdAt: '2026-10-01T00:00:00.000Z',
      },
      // Metadata leg, both actions.
      {
        id: ROW.claimGranted,
        actorId: ADMIN,
        actorType: 'admin',
        action: 'vendor_claim.granted',
        entityType: 'vendor_request',
        entityId: u(700),
        metadata: { seat_user_id: REVIEWER },
        createdAt: '2026-10-02T00:00:00.000Z',
      },
      {
        id: ROW.cancelCleared,
        actorId: null,
        actorType: 'system',
        action: 'license.cancel_at_term_end_cleared',
        entityType: 'billing_account',
        entityId: u(701),
        metadata: { seat_user_id: REVIEWER },
        createdAt: '2026-10-03T00:00:00.000Z',
      },
      // Actor leg: REVIEWER wrote it, on someone else's entity.
      {
        id: ROW.wroteElsewhere,
        actorId: REVIEWER,
        actorType: 'user',
        action: 'review.created',
        entityType: 'review',
        entityId: u(702),
        createdAt: '2026-10-04T00:00:00.000Z',
      },
      // Two entity-leg rows in one millisecond: `id DESC` breaks the tie.
      {
        id: ROW.tieLow,
        actorId: ADMIN,
        actorType: 'admin',
        action: 'reviewer.banned',
        entityType: 'profile',
        entityId: REVIEWER,
        createdAt: '2026-10-05T00:00:00.000Z',
      },
      {
        id: ROW.tieHigh,
        actorId: ADMIN,
        actorType: 'admin',
        action: 'notification.sent',
        entityType: 'profile',
        entityId: REVIEWER,
        createdAt: '2026-10-05T00:00:00.000Z',
      },
      // Decoys: another person's profile row and seat grant, and an action off
      // the metadata list that still carries REVIEWER's id.
      {
        id: DECOY.otherProfile,
        actorId: ADMIN,
        actorType: 'admin',
        action: 'profile.updated',
        entityType: 'profile',
        entityId: BANNED,
        createdAt: '2026-10-06T00:00:00.000Z',
      },
      {
        id: DECOY.otherSeatGrant,
        actorId: ADMIN,
        actorType: 'admin',
        action: 'vendor_claim.granted',
        entityType: 'vendor_request',
        entityId: u(703),
        metadata: { seat_user_id: BANNED },
        createdAt: '2026-10-07T00:00:00.000Z',
      },
      {
        id: DECOY.unlistedAction,
        actorId: ADMIN,
        actorType: 'admin',
        action: 'vendor_claim.rejected',
        entityType: 'vendor_request',
        entityId: u(704),
        metadata: { seat_user_id: REVIEWER },
        createdAt: '2026-10-08T00:00:00.000Z',
      },
    ]);
  }

  function emailSeam(available = true): FetchAuthEmails {
    return async (_env, ids) => ({
      available,
      emails: new Map(available ? ids.map((id) => [id, `${id}@example.com`]) : []),
      reason: available ? ('ok' as const) : ('error' as const),
    });
  }

  function auditApp(seam = emailSeam()) {
    return mount('/users/:id/audit', createAdminUserAuditHandler(t.factory, seam));
  }

  async function ids(query = '') {
    const res = await call(auditApp(), `/users/${REVIEWER}/audit${query}`);
    expect(res.status).toBe(200);
    const body = await readJson(res);
    return (body.data as { id: string }[]).map((r) => r.id);
  }

  it('404s on an unknown id rather than returning an empty trail', async () => {
    const res = await call(auditApp(), `/users/${u(999)}/audit`);
    expect(res.status).toBe(404);
  });

  it('400s on a bad scope or page', async () => {
    await seedPeople();
    const app = auditApp();
    expect((await call(app, `/users/${REVIEWER}/audit?scope=everything`)).status).toBe(400);
    expect((await call(app, `/users/${REVIEWER}/audit?page=0`)).status).toBe(400);
    expect((await call(app, `/users/${REVIEWER}/audit?perPage=101`)).status).toBe(400);
  });

  it('all (the default) returns the three legs, newest first, id breaking a tie', async () => {
    await seedTrail();
    const all = [
      ROW.tieHigh,
      ROW.tieLow,
      ROW.wroteElsewhere,
      ROW.cancelCleared,
      ROW.claimGranted,
      ROW.profileUpdated,
    ];
    expect(await ids()).toEqual(all);
    expect(await ids('?scope=all')).toEqual(all);
  });

  it('entity returns the profile rows and the two metadata actions only', async () => {
    await seedTrail();
    expect(await ids('?scope=entity')).toEqual([
      ROW.tieHigh,
      ROW.tieLow,
      ROW.cancelCleared,
      ROW.claimGranted,
      ROW.profileUpdated,
    ]);
  });

  it('actor returns the rows this person wrote only', async () => {
    await seedTrail();
    expect(await ids('?scope=actor')).toEqual([ROW.wroteElsewhere]);
  });

  it('pages with offset paging and reports the total', async () => {
    await seedTrail();
    const res = await call(auditApp(), `/users/${REVIEWER}/audit?perPage=4&page=2`);
    const body = await readJson(res);
    expect(body).toMatchObject({ page: 2, perPage: 4, total: 6 });
    expect(body.data.map((r: { id: string }) => r.id)).toEqual([
      ROW.claimGranted,
      ROW.profileUpdated,
    ]);
  });

  it('maps the diff and the actor, with emails when the seam answers', async () => {
    await seedTrail();
    const body = await readJson(await call(auditApp(), `/users/${REVIEWER}/audit?scope=entity`));
    expect(body.actor_emails_available).toBe(true);
    const row = body.data.find((r: { id: string }) => r.id === ROW.profileUpdated);
    expect(row).toMatchObject({
      action: 'profile.updated',
      actor: { id: ADMIN, display_name: 'Ada Admin', email: `${ADMIN}@example.com` },
      entity_type: 'profile',
      entity_id: REVIEWER,
      before_state: { display_name: 'Rita' },
      after_state: { display_name: 'Rita Reviewer' },
    });
    const system = body.data.find((r: { id: string }) => r.id === ROW.cancelCleared);
    expect(system.actor).toBeNull();
  });

  it('reports actor_emails_available false when the email seam fails', async () => {
    await seedTrail();
    const res = await call(auditApp(emailSeam(false)), `/users/${REVIEWER}/audit`);
    expect(res.status).toBe(200);
    const body = await readJson(res);
    expect(body.actor_emails_available).toBe(false);
    expect(
      body.data.every((r: { actor: { email: string | null } | null }) => !r.actor?.email),
    ).toBe(true);
  });

  it('writes no audit_log or workflow_transitions row', async () => {
    await seedTrail();
    const before = (await t.db.select().from(auditLog)).length;
    for (const scope of ['all', 'entity', 'actor']) {
      await call(auditApp(), `/users/${REVIEWER}/audit?scope=${scope}`);
    }
    expect(await t.db.select().from(auditLog)).toHaveLength(before);
    expect(await t.db.select().from(workflowTransitions)).toHaveLength(0);
  });

  /**
   * Index discipline, measured, on the exact SQL `readAdminAuditPage` sends. Every
   * leg must be an index SEARCH and nothing may SCAN `audit_log`. An OR term that
   * no single index can serve, such as AECI-1484's `AND(OR(...), OR(...))`, makes
   * SQLite give up on the MULTI-INDEX OR and walk the table. Do not weaken this.
   * On Postgres the plan is read with `seekOnly` (`test/plan-lines.ts`): an OR leg no
   * index can seek still plans as a SCAN.
   */
  describe('every scope uses an index (EXPLAIN QUERY PLAN)', () => {
    async function plan(q: { sql: string; params: unknown[] }): Promise<string[]> {
      return planLines(t, q, 'audit_log', { seekOnly: true });
    }

    async function plansFor(scope: 'all' | 'entity' | 'actor') {
      const queries = adminAuditPageQueries(t.db, userAuditWhere(REVIEWER, scope), {
        page: 1,
        perPage: 24,
      });
      return { page: await plan(queries.page.toSQL()), total: await plan(queries.total.toSQL()) };
    }

    const scans = (lines: string[]) => lines.filter((l) => /^SCAN audit_log\b/.test(l));
    const searchesWith = (lines: string[], index: string) =>
      lines.some((l) =>
        new RegExp(`^SEARCH audit_log USING (COVERING )?INDEX ${index}\\b`).test(l),
      );

    const EXPECTED: Record<'all' | 'entity' | 'actor', string[]> = {
      all: ['audit_log_entity_idx', 'audit_log_action_idx', 'audit_log_actor_idx'],
      entity: ['audit_log_entity_idx', 'audit_log_action_idx'],
      actor: ['audit_log_actor_idx'],
    };

    for (const scope of ['all', 'entity', 'actor'] as const) {
      it(`${scope}: SEARCHes ${EXPECTED[scope].join(' + ')}, never a SCAN`, async () => {
        await seedTrail();
        const { page, total } = await plansFor(scope);
        for (const lines of [page, total]) {
          expect(scans(lines), lines.join('\n')).toEqual([]);
          for (const index of EXPECTED[scope]) {
            expect(searchesWith(lines, index), lines.join('\n')).toBe(true);
          }
        }
      });
    }
  });
});
