/**
 * `GET /api/vendor/needs` (AECI-1952, `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.26).
 *
 * The real migrations on in-memory SQLite, the session stubbed with `c.set('auth', …)`.
 * The load-bearing cases:
 *   - each count matches the rows its list would offer an action on, and no more;
 *   - another company's rows never count (the `WHERE` is the authorization);
 *   - the three owner-only counts are `0` for a member seat, re-read from D1;
 *   - unread threads are per seat and `0` with the threads switch off;
 *   - an empty company reads all zeros.
 */

import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { VendorNeedsResponseSchema } from '@aeci/shared';

import {
  claimThreadMessages,
  claimThreads,
  claims,
  integrations,
  licenseGrants,
  productProposals,
  productVendors,
  products,
  profiles,
  reviewResponses,
  reviews,
  syncServicePairContests,
  syncServicePairVetoes,
  syncServiceVetoObjections,
  taxonomyDataObjects,
  vendorRequests,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import type { AuthzVariables } from '../lib/authz';
import { makeTestDb, type TestDb } from '../test/d1';
import { TEST_ENV, fakeExecutionContext } from '../test/helpers';
import { seedBillingAccount } from '../test/licenses';
import { createVendorNeedsHandler } from './vendor-needs';

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const ACME = u(1);
const GLOBEX = u(2);
const P_A = u(10); // Acme's application
const P_B = u(11); // Globex's application
const P_SYNC = u(12); // Acme's Sync Service
const P_C = u(13); // Globex's second application
const P_G = u(14); // Globex's Sync Service
const I_AB = u(20);
const DO = u(30);
const CLAIM = u(40);
const OWNER = u(100);
const MEMBER = u(101);
const G_SEAT = u(102);
const REVIEWER = u(103);
const T_OPEN = u(200);
const FUTURE = '2999-01-01T00:00:00.000Z';
const PAST = '2001-01-01T00:00:00.000Z';
const TS = '2026-12-01T09:00:00.000Z';

const seat = (userId: string, vendorId: string): AuthzVariables['auth'] => ({
  userId,
  email: `${userId}@example.test`,
  role: 'vendor_admin',
  vendorId,
  entitlementTier: 'unclaimed',
  entitlement: null,
  licensedProductIds: [],
});

let t: TestDb;

beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(vendors).values([
    { id: ACME, slug: 'acme', companyName: 'Acme' },
    { id: GLOBEX, slug: 'globex', companyName: 'Globex' },
  ]);
  await t.db.insert(products).values([
    { id: P_A, slug: 'acme-app', name: 'Acme App' },
    { id: P_B, slug: 'globex-app', name: 'Globex App' },
    { id: P_SYNC, slug: 'acme-sync', name: 'Acme Sync' },
    { id: P_C, slug: 'globex-two', name: 'Globex Two' },
    { id: P_G, slug: 'globex-sync', name: 'Globex Sync' },
  ]);
  await t.db.insert(productVendors).values([
    { productId: P_A, vendorId: ACME, isPrimary: true },
    { productId: P_SYNC, vendorId: ACME, isPrimary: false },
    { productId: P_B, vendorId: GLOBEX, isPrimary: true },
    { productId: P_C, vendorId: GLOBEX, isPrimary: false },
    { productId: P_G, vendorId: GLOBEX, isPrimary: false },
  ]);
  await t.db.insert(profiles).values([
    { id: OWNER, role: 'vendor_admin', vendorId: ACME, seatOwner: true },
    { id: MEMBER, role: 'vendor_admin', vendorId: ACME, seatOwner: false },
    { id: G_SEAT, role: 'vendor_admin', vendorId: GLOBEX, seatOwner: true },
    { id: REVIEWER, role: 'reviewer' },
  ]);
  await t.db
    .insert(integrations)
    .values({ id: I_AB, sourceProductId: P_A, targetProductId: P_B, mechanismKind: 'native' });
  await t.db
    .insert(taxonomyDataObjects)
    .values({ id: DO, slug: 'rfis', name: 'RFIs', displayOrder: 1 });
  await t.db
    .insert(claims)
    .values({ id: CLAIM, integrationId: I_AB, dataObjectId: DO, direction: 'a_to_b' });
});
afterEach(() => t.dispose());

function app() {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  let auth: AuthzVariables['auth'] | null = null;
  a.use('*', async (c, next) => {
    c.set('auth', auth!);
    await next();
  });
  a.get('/api/vendor/needs', createVendorNeedsHandler(t.factory));
  return {
    as(next: AuthzVariables['auth']) {
      auth = next;
      return a;
    },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonBody = Record<string, any>;

async function needs(auth: AuthzVariables['auth'], env: Env = TEST_ENV) {
  const res = await app()
    .as(auth)
    .request('/api/vendor/needs', { method: 'GET' }, env, fakeExecutionContext());
  const body = (await res.json()) as JsonBody;
  return { status: res.status, body, cache: res.headers.get('Cache-Control') };
}

const THREADS_ON: Env = { ...TEST_ENV, THREADS_ENABLED: 'true' } as Env;

describe('GET /api/vendor/needs (AECI-1952)', () => {
  it('reads all zeros for a company with nothing pending, never cached', async () => {
    const res = await needs(seat(OWNER, ACME), THREADS_ON);
    expect(res.status).toBe(200);
    expect(() => VendorNeedsResponseSchema.parse(res.body)).not.toThrow();
    expect(res.body).toEqual({
      unread_threads: 0,
      reports_to_answer: 0,
      removals_to_object: 0,
      seat_claims: 0,
      license_grants: 0,
      proposals: 0,
      replies_not_published: [],
    });
    expect(res.cache).toContain('no-store');
  });

  it('counts unread threads per seat, and none with the threads switch off', async () => {
    await t.db.insert(claimThreads).values({
      id: T_OPEN,
      claimId: CLAIM,
      vendorAId: ACME,
      vendorBId: GLOBEX,
      createdAt: TS,
    });
    await t.db.insert(claimThreadMessages).values({
      id: u(300),
      threadId: T_OPEN,
      authorProfileId: G_SEAT,
      authorVendorId: GLOBEX,
      body: 'A question',
      createdAt: TS,
    });
    expect((await needs(seat(OWNER, ACME), THREADS_ON)).body.unread_threads).toBe(1);
    expect((await needs(seat(MEMBER, ACME), THREADS_ON)).body.unread_threads).toBe(1);
    // Globex wrote it, so it is not unread for Globex.
    expect((await needs(seat(G_SEAT, GLOBEX), THREADS_ON)).body.unread_threads).toBe(0);
    // Off, the thread routes answer 404, so nothing counts.
    expect(
      (await needs(seat(OWNER, ACME), { ...TEST_ENV, THREADS_ENABLED: 'false' } as Env)).body
        .unread_threads,
    ).toBe(0);
  });

  it('counts open data flow reports routed to the company as owner, only', async () => {
    const report = (id: number, over: Partial<typeof syncServicePairContests.$inferInsert>) => ({
      id: u(id),
      kind: 'existence',
      integrationId: I_AB,
      reason: 'Not real.',
      submitterVendorId: GLOBEX,
      routedTo: 'owner',
      ownerVendorId: ACME,
      status: 'open',
      ...over,
    });
    await t.db
      .insert(syncServicePairContests)
      .values([
        report(500, {}),
        report(501, { status: 'declined' }),
        report(502, { routedTo: 'aeci' }),
        report(503, { ownerVendorId: GLOBEX, submitterVendorId: ACME }),
      ] as never);
    expect((await needs(seat(OWNER, ACME))).body.reports_to_answer).toBe(1);
    expect((await needs(seat(G_SEAT, GLOBEX))).body.reports_to_answer).toBe(1);
  });

  it('counts removals in force with no open objection, on pairs the company delivers', async () => {
    const veto = (id: number, over: Partial<typeof syncServicePairVetoes.$inferInsert>) => ({
      id: u(id),
      connectorProductId: P_SYNC,
      productAId: P_A,
      productBId: P_B,
      vendorId: GLOBEX,
      reason: 'Not ours.',
      filedAt: TS,
      ...over,
    });
    await t.db.insert(syncServicePairVetoes).values([
      veto(600, {}),
      // The same key, a second vendor: both open.
      veto(601, { productAId: P_A, productBId: P_C }),
      // Ended: nothing to object to.
      veto(602, { productBId: P_C, vendorId: ACME, endedAt: TS, endedHow: 'withdrawn' }),
      // Another company's Sync Service.
      veto(603, { connectorProductId: P_G }),
    ]);
    // An open objection on 601 takes it out. A decided one on 600 does not.
    await t.db.insert(syncServiceVetoObjections).values([
      { id: u(610), vetoId: u(601), vendorId: ACME, ground: 'wrong_product', explanation: 'e' },
      {
        id: u(611),
        vetoId: u(600),
        vendorId: ACME,
        ground: 'wrong_product',
        explanation: 'e',
        status: 'declined',
      },
    ]);
    expect((await needs(seat(OWNER, ACME))).body.removals_to_object).toBe(1);
    expect((await needs(seat(G_SEAT, GLOBEX))).body.removals_to_object).toBe(1);
  });

  it('counts seat claims, grants and proposals for an owner and zero for a member', async () => {
    await t.db.insert(vendorRequests).values([
      {
        id: u(700),
        kind: 'claim',
        status: 'open',
        targetType: 'vendor',
        targetId: ACME,
        submitterEmail: 'casey@acme.com',
        domainMatch: 'match',
        body: 'Please add me.',
        routedToOwnersAt: TS,
      },
      // Not routed to the owners: AECi's queue, not theirs.
      {
        id: u(701),
        kind: 'claim',
        status: 'open',
        targetType: 'vendor',
        targetId: ACME,
        submitterEmail: 'sam@acme.com',
        domainMatch: 'match',
        body: 'Me too.',
      },
    ] as never);
    const account = await seedBillingAccount(t.db, ACME);
    const grant = (id: number, endsAt: string, status = 'pending_acceptance') => ({
      id: u(id),
      billingAccountId: account,
      vendorId: ACME,
      kind: 'grant',
      source: 'complimentary',
      quantity: 3,
      endsAt,
      termsVersion: '1.1',
      status,
      createdAt: TS,
      updatedAt: TS,
    });
    await t.db
      .insert(licenseGrants)
      .values([grant(710, FUTURE), grant(711, PAST), grant(712, FUTURE, 'accepted')] as never);
    await t.db.insert(productProposals).values([
      { id: u(720), vendorId: ACME, ref: 'a', proposedAt: TS, payload: {} },
      { id: u(721), vendorId: ACME, ref: 'b', proposedAt: TS, payload: {}, decision: 'declined' },
      { id: u(722), vendorId: GLOBEX, ref: 'c', proposedAt: TS, payload: {} },
    ] as never);

    const owner = (await needs(seat(OWNER, ACME))).body;
    expect(owner).toMatchObject({ seat_claims: 1, license_grants: 1, proposals: 1 });
    const member = (await needs(seat(MEMBER, ACME))).body;
    expect(member).toMatchObject({ seat_claims: 0, license_grants: 0, proposals: 0 });
  });

  it('re-reads the owner bit, so a demotion takes effect on the next read', async () => {
    await t.db
      .insert(productProposals)
      .values({ id: u(720), vendorId: ACME, ref: 'a', proposedAt: TS, payload: {} } as never);
    expect((await needs(seat(OWNER, ACME))).body.proposals).toBe(1);
    await t.db.update(profiles).set({ seatOwner: false }).where(eq(profiles.id, OWNER));
    expect((await needs(seat(OWNER, ACME))).body.proposals).toBe(0);
  });

  it('counts rejected replies per owned product, on approved reviews only', async () => {
    // One reviewer per review: a reviewer reviews a product once.
    const reviewers = [801, 802, 803, 804].map((n) => ({ id: u(n + 1000), role: 'reviewer' }));
    await t.db.insert(profiles).values(reviewers as never);
    const review = (id: number, productId: string, status = 'approved') => ({
      id: u(id),
      productId,
      reviewerId: id === 800 ? REVIEWER : u(id + 1000),
      ratingOverall: 4,
      ratingOnboarding: 4,
      title: 'T',
      body: 'B',
      status,
    });
    await t.db
      .insert(reviews)
      .values([
        review(800, P_A),
        review(801, P_A),
        review(802, P_SYNC),
        review(803, P_A, 'pending'),
        review(804, P_B),
      ] as never);
    const reply = (id: number, reviewId: number, vendorId: string, status: string) => ({
      id: u(id),
      reviewId: u(reviewId),
      vendorId,
      body: 'Thanks.',
      status,
    });
    await t.db.insert(reviewResponses).values([
      reply(900, 800, ACME, 'rejected'),
      reply(901, 801, ACME, 'rejected'),
      reply(902, 802, ACME, 'published'),
      reply(903, 803, ACME, 'rejected'),
      // Globex's rejected reply on Globex's product never reaches Acme.
      reply(904, 804, GLOBEX, 'rejected'),
    ] as never);

    expect((await needs(seat(MEMBER, ACME))).body.replies_not_published).toEqual([
      { product: { id: P_A, slug: 'acme-app', name: 'Acme App' }, count: 2 },
    ]);
    expect((await needs(seat(G_SEAT, GLOBEX))).body.replies_not_published).toEqual([
      { product: { id: P_B, slug: 'globex-app', name: 'Globex App' }, count: 1 },
    ]);
  });
});
