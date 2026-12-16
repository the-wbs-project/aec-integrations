/**
 * `POST /api/vendor/integrations/:id/move` (AECI-2448 / `STAGE_2_VENDOR_PORTAL_SPEC.md`
 * §4.9.5, §4.9.7).
 *
 * Real migrations on in-memory SQLite. The fixture is the Rivets Sync case: a claimed
 * `connector_evidenced_pairs` row a Sync Service delivers, eleven data flows with the
 * owner's answers, moved from a module (Procore Project Financials) to its platform
 * (Procore), both held by one vendor. A second pair, with Acumatica, turns its A/B
 * frame on the same move.
 */

import { MoveIntegrationResponseSchema } from '@aeci/shared';
import { and, eq } from 'drizzle-orm';
import { Hono, type MiddlewareHandler } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DbContext } from '../db/client';
import {
  attestations,
  auditLog,
  claimOwnerAnswers,
  claims,
  connectorEvidencedPairs,
  fieldHides,
  fieldOverrides,
  integrationEndpointMoves,
  integrationFieldChallenges,
  integrations,
  integrationVendorLinks,
  productExtensions,
  productVendors,
  products,
  profiles,
  syncServicePairContests,
  syncServicePairVetoes,
  taxonomyDataObjects,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import worker from '../index';
import { NOTIFICATION_SENT_ACTION } from '../lib/attestation-notify';
import type { AuthzVariables } from '../lib/authz';
import { planMoveClaimFlip } from '../lib/integration-move-write';
import { resolveMovedPair } from '../lib/pair-redirect';
import { makeTestDb, type TestDb } from '../test/d1';
import { TEST_ENV, fakeExecutionContext } from '../test/helpers';
import { racingFactory } from '../test/racing-factory';
import type { DbFactory } from '../lib/handler-utils';
import { createProductPairHandler } from './integrations';
import { createMoveIntegrationHandler } from './vendor-integration-move';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const V_RIVETS = uuid(1);
const V_PROCORE = uuid(2);
const V_SAGE = uuid(3);
const V_OUTSIDER = uuid(4);
const V_ACU = uuid(5);

// Id order is the point: Procore (10) < Acumatica (12) < PPF (13) < Sage (14). The Sage
// pair keeps its frame on PPF → Procore. The Acumatica pair turns it.
const P_PROCORE = uuid(10);
const P_ACU = uuid(12);
const P_PPF = uuid(13);
const P_SAGE = uuid(14);
const P_RIVETS = uuid(15);
const P_OUT = uuid(16);
const P_OTHER_PROCORE = uuid(17); // held by Procore, no family link

const E_RIVETS = uuid(30); // PPF ↔ Sage, delivered by Rivets Sync, claimed
const E_FLIP = uuid(31); // Acumatica ↔ PPF, delivered by Rivets Sync, claimed
const I_DIRECT = uuid(40); // PPF → Sage, owner Procore, claimed

const SEAT_USER = uuid(101);
const AUTH: AuthzVariables['auth'] = {
  userId: SEAT_USER,
  email: 'seat@example.test',
  role: 'vendor_admin',
  vendorId: V_RIVETS,
  entitlementTier: 'unclaimed',
  entitlement: null,
};
const as = (vendorId: string): AuthzVariables['auth'] => ({ ...AUTH, vendorId });

const holder: { ctx: DbContext | null } = { ctx: null };

vi.mock('../db/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/client')>()),
  getDb: () => holder.ctx,
}));

vi.mock('../lib/authz', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/authz')>();
  const stub =
    (): MiddlewareHandler<{ Bindings: Env; Variables: AuthzVariables }> => async (c, next) => {
      if (!c.req.header('authorization')) {
        return c.json({ error: { code: 'UNAUTHENTICATED', message: 'No session' } }, 401);
      }
      c.set('auth', AUTH);
      await next();
    };
  return { ...actual, requireVendor: stub };
});

let t: TestDb;
const DATA_OBJECTS = Array.from({ length: 11 }, (_, i) => uuid(200 + i));

beforeEach(async () => {
  t = await makeTestDb();
  holder.ctx = t.dbCtx;
  await t.db.insert(vendors).values([
    { id: V_RIVETS, slug: 'rivets', companyName: 'Rivets Sync' },
    { id: V_PROCORE, slug: 'procore', companyName: 'Procore Technologies' },
    { id: V_SAGE, slug: 'sage', companyName: 'Sage' },
    { id: V_OUTSIDER, slug: 'outsider', companyName: 'Outsider' },
    { id: V_ACU, slug: 'acumatica', companyName: 'Acumatica' },
  ]);
  const promoted = { promotionStatus: 'promoted' } as const;
  await t.db.insert(products).values([
    { id: P_PROCORE, slug: 'procore', name: 'Procore', ...promoted },
    { id: P_PPF, slug: 'procore-pf', name: 'Procore Project Financials', ...promoted },
    {
      id: P_RIVETS,
      slug: 'rivets-sync',
      name: 'Rivets Sync',
      productRole: 'connector',
      connectorKind: 'sync_service',
      ...promoted,
    },
    { id: P_SAGE, slug: 'sage-300', name: 'Sage 300', ...promoted },
    { id: P_ACU, slug: 'acumatica', name: 'Acumatica', ...promoted },
    { id: P_OUT, slug: 'outside', name: 'Outside', ...promoted },
    { id: P_OTHER_PROCORE, slug: 'procore-other', name: 'Procore Other', ...promoted },
  ]);
  await t.db.insert(productVendors).values([
    { productId: P_PROCORE, vendorId: V_PROCORE },
    { productId: P_PPF, vendorId: V_PROCORE },
    { productId: P_OTHER_PROCORE, vendorId: V_PROCORE },
    { productId: P_RIVETS, vendorId: V_RIVETS },
    { productId: P_SAGE, vendorId: V_SAGE },
    { productId: P_ACU, vendorId: V_ACU },
    { productId: P_OUT, vendorId: V_OUTSIDER },
  ]);
  await t.db
    .insert(productExtensions)
    .values({ productId: P_PPF, hostProductId: P_PROCORE, kind: 'module' });
  await t.db.insert(profiles).values({ id: SEAT_USER, role: 'vendor_admin', vendorId: V_RIVETS });
  await t.db
    .insert(taxonomyDataObjects)
    .values(DATA_OBJECTS.map((id, i) => ({ id, slug: `object-${i}`, name: `Object ${i}` })));
  const claimed = { builtByVendorId: V_RIVETS, claimedAt: '2026-11-01T00:00:00.000Z' };
  await t.db.insert(connectorEvidencedPairs).values([
    {
      id: E_RIVETS,
      connectorProductId: P_RIVETS,
      productAId: P_PPF,
      productBId: P_SAGE,
      name: 'Rivets Sync for Sage',
      direction: 'a_to_b',
      ...claimed,
    },
    {
      id: E_FLIP,
      connectorProductId: P_RIVETS,
      productAId: P_ACU,
      productBId: P_PPF,
      name: 'Rivets Sync for Acumatica',
      direction: 'a_to_b',
      ...claimed,
    },
  ]);
  // Eleven flows on the Sage pair, each with the owner's Yes.
  const sageClaims = DATA_OBJECTS.map((dataObjectId, i) => ({
    id: uuid(300 + i),
    connectorEvidencedPairId: E_RIVETS,
    dataObjectId,
    direction: i % 3 === 0 ? 'both' : i % 3 === 1 ? 'a_to_b' : 'b_to_a',
  }));
  // The Acumatica pair: object 0 both ways as two one-way flows, object 1 two-way,
  // object 2 one-way.
  const flipClaims = [
    {
      id: uuid(400),
      connectorEvidencedPairId: E_FLIP,
      dataObjectId: DATA_OBJECTS[0]!,
      direction: 'a_to_b',
    },
    {
      id: uuid(401),
      connectorEvidencedPairId: E_FLIP,
      dataObjectId: DATA_OBJECTS[0]!,
      direction: 'b_to_a',
    },
    {
      id: uuid(402),
      connectorEvidencedPairId: E_FLIP,
      dataObjectId: DATA_OBJECTS[1]!,
      direction: 'both',
    },
    {
      id: uuid(403),
      connectorEvidencedPairId: E_FLIP,
      dataObjectId: DATA_OBJECTS[2]!,
      direction: 'a_to_b',
    },
  ];
  await t.db.insert(claims).values([...sageClaims, ...flipClaims]);
  await t.db.insert(claimOwnerAnswers).values(
    [...sageClaims, ...flipClaims].map((c, i) => ({
      claimId: c.id,
      vendorId: V_RIVETS,
      // One No on the Acumatica pair, so the public read withholds one flow.
      asserted: c.id !== uuid(403) || i < 0,
    })),
  );
  await t.db.insert(integrations).values({
    id: I_DIRECT,
    sourceProductId: P_PPF,
    targetProductId: P_SAGE,
    mechanismKind: 'api',
    builtByVendorId: V_PROCORE,
    claimedAt: '2026-11-01T00:00:00.000Z',
  });
});
afterEach(() => t.dispose());

function app(auth: AuthzVariables['auth'], dbFor: DbFactory = t.factory) {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  a.post('/api/vendor/integrations/:id/move', createMoveIntegrationHandler(dbFor));
  a.get('/api/products/:slug/integrations/:otherSlug', createProductPairHandler(t.factory));
  return a;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonBody = Record<string, any>;

async function move(
  id: string,
  body: Record<string, unknown>,
  auth: AuthzVariables['auth'] = AUTH,
  dbFor?: DbFactory,
): Promise<{ status: number; body: JsonBody; tags: string[] }> {
  const send = vi.fn().mockResolvedValue(undefined);
  const env: Env = {
    ...TEST_ENV,
    CACHE_PURGE_QUEUE: { send } as unknown as Env['CACHE_PURGE_QUEUE'],
  };
  const execCtx = fakeExecutionContext();
  const res = await app(auth, dbFor).request(
    `/api/vendor/integrations/${id}/move`,
    { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } },
    env,
    execCtx,
  );
  await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
  return {
    status: res.status,
    body: (await res.json()) as JsonBody,
    tags: send.mock.calls.flatMap((c) => (c[0] as { tags: string[] }).tags),
  };
}

async function pairRead(context: string, other: string): Promise<JsonBody> {
  const res = await app(AUTH).request(
    `/api/products/${context}/integrations/${other}`,
    { method: 'GET' },
    TEST_ENV,
    fakeExecutionContext(),
  );
  return (await res.json()) as JsonBody;
}

const body = (from: string, to: string, lane: 1 | 2 = 1) => ({
  from_product_id: from,
  to_product_id: to,
  expected_lane: lane,
});

const countOf = async (id: string) =>
  (await t.db.query.products.findFirst({ where: eq(products.id, id) }))!.integrationCount;

describe('the Rivets Sync move: a claimed Sync Service pair, module to platform', () => {
  it('is lane 1, keeps the record, its eleven flows and every owner answer', async () => {
    const before = await t.db.query.connectorEvidencedPairs.findFirst({
      where: eq(connectorEvidencedPairs.id, E_RIVETS),
    });
    const res = await move(E_RIVETS, body(P_PPF, P_PROCORE));
    expect(res.status).toBe(200);
    const parsed = MoveIntegrationResponseSchema.parse(res.body);
    expect(parsed.integration).toMatchObject({
      id: E_RIVETS,
      anchor: 'evidenced_pair',
      lane: 1,
      frame_reversed: false,
      claimed_now: false,
      pair_path: '/products/procore/integrations/sage-300',
      previous_pair_path: '/products/procore-pf/integrations/sage-300',
    });

    const after = await t.db.query.connectorEvidencedPairs.findFirst({
      where: eq(connectorEvidencedPairs.id, E_RIVETS),
    });
    expect(after).toMatchObject({
      productAId: P_PROCORE,
      productBId: P_SAGE,
      connectorProductId: P_RIVETS,
      builtByVendorId: V_RIVETS,
      claimedAt: before!.claimedAt,
      name: 'Rivets Sync for Sage',
      direction: 'a_to_b',
      maintainedBy: 'vendor',
    });
    expect(after!.vendorEditedAt).not.toBeNull();
    const flows = await t.db
      .select()
      .from(claims)
      .where(eq(claims.connectorEvidencedPairId, E_RIVETS));
    expect(flows).toHaveLength(11);
    const answers = await t.db.select().from(claimOwnerAnswers);
    expect(answers.filter((a) => flows.some((f) => f.id === a.claimId))).toHaveLength(11);
  });

  it('answers 301 on the old pair, through integration_endpoint_moves', async () => {
    // The direct row also sits on PPF ↔ Sage. Without it the old pair is empty.
    await t.db.delete(integrations).where(eq(integrations.id, I_DIRECT));
    await move(E_RIVETS, body(P_PPF, P_PROCORE));
    expect(await t.db.select().from(integrationEndpointMoves)).toEqual([
      expect.objectContaining({
        integrationId: E_RIVETS,
        fromProductASlug: 'procore-pf',
        fromProductBSlug: 'sage-300',
      }),
    ]);
    expect(await resolveMovedPair(t.db, 'sage-300', 'procore-pf')).toEqual({
      context_slug: 'sage-300',
      other_slug: 'procore',
    });
    const old = await pairRead('sage-300', 'procore-pf');
    expect(old.mechanisms).toEqual([]);
    expect(old.moved_to).toEqual({ context_slug: 'sage-300', other_slug: 'procore' });
  });

  it('recomputes the counts of the product left and the product joined', async () => {
    // Seed the stored counts the way promote would have left them.
    await t.db.update(products).set({ integrationCount: 3 }).where(eq(products.id, P_PPF));
    await move(E_RIVETS, body(P_PPF, P_PROCORE));
    // PPF keeps the direct row and the Acumatica pair. Procore gains this one.
    expect(await countOf(P_PPF)).toBe(2);
    expect(await countOf(P_PROCORE)).toBe(1);
  });

  it('queues the purge: both pairs, every product, the connector, the vendor, the index', async () => {
    const res = await move(E_RIVETS, body(P_PPF, P_PROCORE));
    expect(res.tags).toEqual(
      expect.arrayContaining([
        'pair:procore-pf__sage-300',
        'pair:procore__sage-300',
        'product:procore-pf',
        'product:procore',
        'product:sage-300',
        'product:rivets-sync',
        'vendor:rivets',
        'index:products',
        'taxonomy',
      ]),
    );
    // `sitemap` is never sent: it marks the sitemap dirty (AECI-1505).
  });

  it('writes one endpoint_moved row naming the seat, the lane, both ids and both slugs', async () => {
    await move(E_RIVETS, body(P_PPF, P_PROCORE));
    const rows = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, 'integration.endpoint_moved'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: SEAT_USER,
      entityType: 'connector_evidenced_pair',
      entityId: E_RIVETS,
      beforeState: { productIds: [P_PPF, P_SAGE].sort(), productSlugs: ['procore-pf', 'sage-300'] },
      afterState: { productIds: [P_PROCORE, P_SAGE].sort(), productSlugs: ['procore', 'sage-300'] },
    });
    expect(rows[0]!.metadata).toMatchObject({
      source: 'vendor-portal',
      lane: 1,
      sameCompany: true,
      inFamily: true,
      frameReversed: false,
      confirmationsReset: 0,
      connectorPowered: true,
      anchor: 'evidenced_pair',
    });
  });

  it('tells the vendors of the products left, joined and unchanged, never the owner', async () => {
    await move(E_RIVETS, body(P_PPF, P_PROCORE));
    const notices = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, NOTIFICATION_SENT_ACTION));
    const moveNotices = notices.filter(
      (n) => (n.metadata as { kind?: string }).kind === 'integration_move',
    );
    expect(moveNotices.map((n) => n.vendorId).sort()).toEqual([V_PROCORE, V_SAGE].sort());
    const toProcore = moveNotices.find((n) => n.vendorId === V_PROCORE)!;
    expect(toProcore.metadata).toMatchObject({
      role: 'left',
      fromProduct: { slug: 'procore-pf' },
      toProduct: { slug: 'procore' },
      unchangedProduct: { slug: 'sage-300' },
    });
  });
});

describe('a move that turns the pair frame', () => {
  const view = (read: JsonBody) => ({
    direction: read.mechanisms[0].direction,
    effective: read.mechanisms[0].effective_direction,
    flows: (read.mechanisms[0].claims as JsonBody[])
      .map((c) => `${c.data_object_slug}:${c.direction}:${c.agreement}`)
      .sort(),
  });

  it('reads the same to the public before and after, from the unchanged product', async () => {
    const before = view(await pairRead('acumatica', 'procore-pf'));
    const res = await move(E_FLIP, body(P_PPF, P_PROCORE));
    expect(res.status).toBe(200);
    expect(res.body.integration.frame_reversed).toBe(true);
    const after = view(await pairRead('acumatica', 'procore'));
    expect(after).toEqual(before);
  });

  it('stores the pair in id order, reverses each one-way flow and keeps every id', async () => {
    await move(E_FLIP, body(P_PPF, P_PROCORE));
    const pair = await t.db.query.connectorEvidencedPairs.findFirst({
      where: eq(connectorEvidencedPairs.id, E_FLIP),
    });
    expect([pair!.productAId, pair!.productBId, pair!.direction]).toEqual([
      P_PROCORE,
      P_ACU,
      'b_to_a',
    ]);
    const rows = await t.db
      .select()
      .from(claims)
      .where(eq(claims.connectorEvidencedPairId, E_FLIP));
    const dir = new Map(rows.map((r) => [r.id, r.direction]));
    expect(dir.get(uuid(400))).toBe('b_to_a');
    expect(dir.get(uuid(401))).toBe('a_to_b');
    expect(dir.get(uuid(402))).toBe('both');
    expect(dir.get(uuid(403))).toBe('b_to_a');
    // The owner's No still sits on the same flow.
    const no = await t.db
      .select()
      .from(claimOwnerAnswers)
      .where(eq(claimOwnerAnswers.claimId, uuid(403)));
    expect(no[0]!.asserted).toBe(false);
  });

  it('reverses the direction on an open data flow report and an open direction contest', async () => {
    await t.db.insert(syncServicePairContests).values({
      id: uuid(500),
      kind: 'data_flow',
      evidencedPairId: E_FLIP,
      claimId: uuid(403),
      currentDirection: 'a_to_b',
      proposedDirection: 'b_to_a',
      reason: 'It flows the other way',
      submitterVendorId: V_ACU,
      routedTo: 'owner',
      ownerVendorId: V_RIVETS,
    });
    await t.db.insert(integrationFieldChallenges).values({
      id: uuid(501),
      evidencedPairId: E_FLIP,
      field: 'direction',
      currentValue: 'a_to_b',
      proposedValue: 'both',
      reason: 'It is two-way',
      submitterVendorId: V_ACU,
      routedTo: 'owner',
      ownerVendorId: V_RIVETS,
    });
    const res = await move(E_FLIP, body(P_PPF, P_PROCORE));
    expect(res.status).toBe(200);
    const report = await t.db.query.syncServicePairContests.findFirst({
      where: eq(syncServicePairContests.id, uuid(500)),
    });
    expect([report!.status, report!.currentDirection, report!.proposedDirection]).toEqual([
      'open',
      'b_to_a',
      'a_to_b',
    ]);
    const contest = await t.db.query.integrationFieldChallenges.findFirst({
      where: eq(integrationFieldChallenges.id, uuid(501)),
    });
    expect([contest!.status, contest!.currentValue, contest!.proposedValue]).toEqual([
      'open',
      'b_to_a',
      'both',
    ]);
  });

  it('refuses a data object listed both ways and as two-way, and writes nothing', async () => {
    await t.db.insert(claims).values({
      id: uuid(404),
      connectorEvidencedPairId: E_FLIP,
      dataObjectId: DATA_OBJECTS[0]!,
      direction: 'both',
    });
    const res = await move(E_FLIP, body(P_PPF, P_PROCORE));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_MOVE_FRAME_CONFLICT');
    const pair = await t.db.query.connectorEvidencedPairs.findFirst({
      where: eq(connectorEvidencedPairs.id, E_FLIP),
    });
    expect(pair!.productBId).toBe(P_PPF);
  });

  it('plans the rotation through `both` for a data object with both one-way flows', () => {
    expect(
      planMoveClaimFlip([
        { id: 'x', dataObjectId: 'd', direction: 'a_to_b' },
        { id: 'y', dataObjectId: 'd', direction: 'b_to_a' },
      ]),
    ).toEqual({
      steps: [
        { claimId: 'x', from: 'a_to_b', to: 'both' },
        { claimId: 'y', from: 'b_to_a', to: 'a_to_b' },
        { claimId: 'x', from: 'both', to: 'b_to_a' },
      ],
      final: [
        { claimId: 'x', from: 'a_to_b', to: 'b_to_a' },
        { claimId: 'y', from: 'b_to_a', to: 'a_to_b' },
      ],
    });
  });
});

describe('refusals, each with the new check in details and nothing written', () => {
  const unchanged = async () =>
    (await t.db.query.connectorEvidencedPairs.findFirst({
      where: eq(connectorEvidencedPairs.id, E_RIVETS),
    }))!.productAId;

  it('a duplicate on the new pair: 409 INTEGRATION_MOVE_DUPLICATE', async () => {
    await t.db.insert(connectorEvidencedPairs).values({
      id: uuid(60),
      connectorProductId: P_RIVETS,
      productAId: P_PROCORE,
      productBId: P_SAGE,
    });
    const res = await move(E_RIVETS, body(P_PPF, P_PROCORE));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_MOVE_DUPLICATE');
    expect(res.body.error.details.lane).toBe(5);
    expect(await unchanged()).toBe(P_PPF);
  });

  it('a duplicate created between the read and the batch aborts the move', async () => {
    const racing = racingFactory(t.factory, async (attempt) => {
      if (attempt !== 1) return;
      await t.db.insert(connectorEvidencedPairs).values({
        id: uuid(61),
        connectorProductId: P_RIVETS,
        productAId: P_PROCORE,
        productBId: P_SAGE,
      });
    });
    const res = await move(E_RIVETS, body(P_PPF, P_PROCORE), AUTH, racing);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_MOVE_DUPLICATE');
    expect(await unchanged()).toBe(P_PPF);
    expect(await t.db.select().from(integrationEndpointMoves)).toEqual([]);
  });

  it('a retire between the read and the batch: 409 INTEGRATION_RETIRED, nothing written', async () => {
    const racing = racingFactory(t.factory, async (attempt) => {
      if (attempt !== 1) return;
      await t.db
        .update(connectorEvidencedPairs)
        .set({ retiredAt: '2026-12-08T00:00:00.000Z', retiredBy: 'owner' })
        .where(eq(connectorEvidencedPairs.id, E_RIVETS));
    });
    const res = await move(E_RIVETS, body(P_PPF, P_PROCORE), AUTH, racing);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_RETIRED');
    expect(await unchanged()).toBe(P_PPF);
  });

  it('a change that keeps the move allowed: 409 INTEGRATION_CHANGED_WHILE_SAVING', async () => {
    const racing = racingFactory(t.factory, async (attempt) => {
      if (attempt !== 1) return;
      // A new flow lands between the read and the batch. The move is still lane 1.
      await t.db.insert(syncServicePairContests).values({
        id: uuid(62),
        kind: 'existence',
        evidencedPairId: E_RIVETS,
        reason: 'Not offered',
        submitterVendorId: V_SAGE,
        routedTo: 'aeci',
      });
    });
    const res = await move(E_RIVETS, body(P_PPF, P_PROCORE), AUTH, racing);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_CHANGED_WHILE_SAVING');
    expect(await unchanged()).toBe(P_PPF);
  });

  it('a removal in force on the row, and on the new pair key: 409 INTEGRATION_VETOED', async () => {
    await t.db.insert(syncServicePairVetoes).values({
      connectorProductId: P_RIVETS,
      productAId: P_PROCORE,
      productBId: P_SAGE,
      vendorId: V_SAGE,
      reason: 'Not offered',
      reasonCode: 'not_supported',
      filedAt: '2026-12-01T00:00:00.000Z',
    });
    const res = await move(E_RIVETS, body(P_PPF, P_PROCORE));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_VETOED');
    expect(res.body.error.details.reason).toBe('destination_vetoed');

    await t.db
      .update(connectorEvidencedPairs)
      .set({ vetoedAt: '2026-12-01T00:00:00.000Z' })
      .where(eq(connectorEvidencedPairs.id, E_FLIP));
    const own = await move(E_FLIP, body(P_PPF, P_OUT));
    expect(own.status).toBe(409);
    expect(own.body.error.details.reason).toBe('vetoed');
  });

  it('an endpoint vendor that is not the owner: 403 INTEGRATION_NOT_OWNER', async () => {
    const res = await move(E_RIVETS, body(P_PPF, P_PROCORE), as(V_SAGE));
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('INTEGRATION_NOT_OWNER');
    expect(res.body.error.details.reason).toBe('not_owner');
  });

  it('a Sync Service owner that no longer lists its connector: 403 INTEGRATION_CONNECTOR_POWERED', async () => {
    await t.db.delete(productVendors).where(eq(productVendors.productId, P_RIVETS));
    const res = await move(E_RIVETS, body(P_PPF, P_PROCORE));
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('INTEGRATION_CONNECTOR_POWERED');
    // The read still says lane 1. The write refuses with the check attached.
    expect(res.body.error.details.lane).toBe(1);
    expect(await unchanged()).toBe(P_PPF);
  });

  it('lane 2 when the body said 1: 409 INTEGRATION_MOVE_OUTCOME_CHANGED; said 2, it moves', async () => {
    // A change of company on the Sage side, with Sage's open report: lane 2.
    await t.db.insert(syncServicePairContests).values({
      id: uuid(63),
      kind: 'existence',
      evidencedPairId: E_RIVETS,
      reason: 'Not offered',
      submitterVendorId: V_SAGE,
      routedTo: 'aeci',
    });
    const refused = await move(E_RIVETS, body(P_SAGE, P_OUT, 1));
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('INTEGRATION_MOVE_OUTCOME_CHANGED');
    expect(refused.body.error.details.lane).toBe(2);

    const res = await move(E_RIVETS, body(P_SAGE, P_OUT, 2));
    expect(res.status).toBe(200);
    const report = await t.db.query.syncServicePairContests.findFirst({
      where: eq(syncServicePairContests.id, uuid(63)),
    });
    expect(report!.status).toBe('withdrawn');
    const sageNotice = (
      await t.db.select().from(auditLog).where(eq(auditLog.action, NOTIFICATION_SENT_ACTION))
    ).find(
      (n) => n.vendorId === V_SAGE && (n.metadata as { kind?: string }).kind === 'integration_move',
    );
    expect(sageNotice!.metadata).toMatchObject({ role: 'left', cleared: { reports: 1 } });
  });

  it('a direct row whose leaving company confirmed data: 409 INTEGRATION_MOVE_NEEDS_AECI', async () => {
    await t.db.insert(claims).values({
      id: uuid(600),
      integrationId: I_DIRECT,
      dataObjectId: DATA_OBJECTS[0]!,
      direction: 'a_to_b',
    });
    await t.db.insert(attestations).values({
      claimId: uuid(600),
      source: 'vendor_b',
      attestedByVendorId: V_SAGE,
    });
    const res = await move(I_DIRECT, body(P_SAGE, P_OUT), as(V_PROCORE));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_MOVE_NEEDS_AECI');
  });

  it('an unknown key in the body: 400', async () => {
    const res = await move(E_RIVETS, { ...body(P_PPF, P_PROCORE), extra: true });
    expect(res.status).toBe(400);
  });
});

describe('a direct row', () => {
  beforeEach(async () => {
    await t.db.insert(claims).values({
      id: uuid(600),
      integrationId: I_DIRECT,
      dataObjectId: DATA_OBJECTS[0]!,
      direction: 'a_to_b',
    });
    await t.db.insert(attestations).values({
      id: uuid(601),
      claimId: uuid(600),
      source: 'vendor_b',
      attestedByVendorId: V_SAGE,
    });
    await t.db.insert(integrationVendorLinks).values({
      integrationId: I_DIRECT,
      productId: P_PPF,
      kind: 'docs',
      url: 'https://procore.example/docs',
      vendorId: V_PROCORE,
    });
  });

  it('in family: keeps the other company’s confirmation and re-keys the changed side’s links', async () => {
    const res = await move(I_DIRECT, body(P_PPF, P_PROCORE), as(V_PROCORE));
    expect(res.status).toBe(200);
    const row = await t.db.query.integrations.findFirst({ where: eq(integrations.id, I_DIRECT) });
    expect([row!.sourceProductId, row!.targetProductId]).toEqual([P_PROCORE, P_SAGE]);
    const attestation = await t.db.query.attestations.findFirst({
      where: eq(attestations.id, uuid(601)),
    });
    expect(attestation!.retractedAt).toBeNull();
    const links = await t.db.select().from(integrationVendorLinks);
    expect(links.map((l) => l.productId)).toEqual([P_PROCORE]);
    expect(res.tags).toEqual(
      expect.arrayContaining(['pair:procore-pf__sage-300', 'pair:procore__sage-300']),
    );
  });

  it('not in family: lane 2 retracts it with one audit row, never deletes it', async () => {
    const refused = await move(I_DIRECT, body(P_PPF, P_OTHER_PROCORE), as(V_PROCORE));
    expect(refused.body.error.code).toBe('INTEGRATION_MOVE_OUTCOME_CHANGED');
    const res = await move(I_DIRECT, body(P_PPF, P_OTHER_PROCORE, 2), as(V_PROCORE));
    expect(res.status).toBe(200);
    const attestation = await t.db.query.attestations.findFirst({
      where: eq(attestations.id, uuid(601)),
    });
    expect(attestation!.retractedAt).not.toBeNull();
    const retractions = await t.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, 'attestation.retracted'), eq(auditLog.entityId, uuid(601))));
    expect(retractions).toHaveLength(1);
    const moved = (
      await t.db.select().from(auditLog).where(eq(auditLog.action, 'integration.endpoint_moved'))
    )[0]!;
    expect(moved.metadata).toMatchObject({ lane: 2, inFamily: false, confirmationsReset: 1 });
  });
});

describe('claim and move', () => {
  it('claims an unclaimed row its owner on file moves, in the same batch', async () => {
    await t.db
      .update(connectorEvidencedPairs)
      .set({ claimedAt: null })
      .where(eq(connectorEvidencedPairs.id, E_RIVETS));
    const res = await move(E_RIVETS, body(P_PPF, P_PROCORE));
    expect(res.status).toBe(200);
    expect(res.body.integration.claimed_now).toBe(true);
    const row = await t.db.query.connectorEvidencedPairs.findFirst({
      where: eq(connectorEvidencedPairs.id, E_RIVETS),
    });
    expect(row!.claimedAt).not.toBeNull();
    expect(row!.productAId).toBe(P_PROCORE);
    const claimed = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, 'integration.claimed'));
    expect(claimed).toHaveLength(1);
  });
});

describe('rename in the move (AECI-2481)', () => {
  const pairRow = async () =>
    (await t.db.query.connectorEvidencedPairs.findFirst({
      where: eq(connectorEvidencedPairs.id, E_RIVETS),
    }))!;
  const movedRows = () =>
    t.db.select().from(auditLog).where(eq(auditLog.action, 'integration.endpoint_moved'));
  const lockName = (entityType: string, entityId: string) =>
    t.db.insert(fieldOverrides).values({
      entityType,
      entityId,
      field: 'name',
      value: 'Locked name',
      reason: 'Corrected from the vendor page',
      setAt: '2026-12-01T00:00:00.000Z',
    });

  it('writes the new name on a pair in the move batch and records it on the audit row', async () => {
    const res = await move(E_RIVETS, {
      ...body(P_PPF, P_PROCORE),
      name: '  Rivets Sync for Procore ',
    });
    expect(res.status).toBe(200);
    const row = await pairRow();
    expect(row).toMatchObject({ productAId: P_PROCORE, name: 'Rivets Sync for Procore' });
    const moved = await movedRows();
    expect(moved).toHaveLength(1);
    expect(moved[0]!.metadata).toMatchObject({
      name: { from: 'Rivets Sync for Sage', to: 'Rivets Sync for Procore' },
    });
    // The notices quote the new name.
    const notices = (
      await t.db.select().from(auditLog).where(eq(auditLog.action, NOTIFICATION_SENT_ACTION))
    ).filter((n) => (n.metadata as { kind?: string }).kind === 'integration_move');
    expect(notices.length).toBeGreaterThan(0);
    for (const n of notices) {
      expect((n.metadata as { integrationName?: string }).integrationName).toBe(
        'Rivets Sync for Procore',
      );
    }
    // The post-commit purge already covers the renamed row's pages.
    expect(res.tags).toEqual(
      expect.arrayContaining([
        'pair:procore-pf__sage-300',
        'pair:procore__sage-300',
        'product:procore',
        'product:sage-300',
        'vendor:rivets',
      ]),
    );
    // No field lock on a rename.
    expect(await t.db.select().from(fieldOverrides)).toEqual([]);
  });

  it('writes the new name on a direct row', async () => {
    await t.db
      .update(integrations)
      .set({ name: 'Procore Project Financials and Sage 300' })
      .where(eq(integrations.id, I_DIRECT));
    const res = await move(
      I_DIRECT,
      { ...body(P_PPF, P_PROCORE), name: 'Procore and Sage 300' },
      as(V_PROCORE),
    );
    expect(res.status).toBe(200);
    const row = await t.db.query.integrations.findFirst({ where: eq(integrations.id, I_DIRECT) });
    expect(row).toMatchObject({ sourceProductId: P_PROCORE, name: 'Procore and Sage 300' });
    expect((await movedRows())[0]!.metadata).toMatchObject({
      name: { from: 'Procore Project Financials and Sage 300', to: 'Procore and Sage 300' },
    });
    expect(res.tags).toEqual(expect.arrayContaining(['pair:procore__sage-300']));
  });

  it('treats the current name as a no-op: the move runs and records no name', async () => {
    const res = await move(E_RIVETS, { ...body(P_PPF, P_PROCORE), name: 'Rivets Sync for Sage' });
    expect(res.status).toBe(200);
    expect((await movedRows())[0]!.metadata).not.toHaveProperty('name');
  });

  it('refuses an empty name with 422 INTEGRATION_INVALID_VALUE, and moves nothing', async () => {
    const res = await move(E_RIVETS, { ...body(P_PPF, P_PROCORE), name: '   ' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('INTEGRATION_INVALID_VALUE');
    expect((await pairRow()).productAId).toBe(P_PPF);
    expect(await movedRows()).toEqual([]);
  });

  it('refuses a change to a name AECi locked with 409 FIELD_LOCKED_BY_AECI', async () => {
    await lockName('connector_evidenced_pair', E_RIVETS);
    const res = await move(E_RIVETS, { ...body(P_PPF, P_PROCORE), name: 'Something else' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('FIELD_LOCKED_BY_AECI');
    expect(await pairRow()).toMatchObject({ productAId: P_PPF, name: 'Rivets Sync for Sage' });
    // The locked name resent unchanged is a no-op, so the move itself goes through.
    const ok = await move(E_RIVETS, { ...body(P_PPF, P_PROCORE), name: 'Rivets Sync for Sage' });
    expect(ok.status).toBe(200);
  });

  it('refuses a lock set between the read and the batch with the same 409', async () => {
    const racing = racingFactory(t.factory, async (attempt) => {
      if (attempt !== 1) return;
      await lockName('connector_evidenced_pair', E_RIVETS);
    });
    const res = await move(
      E_RIVETS,
      { ...body(P_PPF, P_PROCORE), name: 'Something else' },
      AUTH,
      racing,
    );
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('FIELD_LOCKED_BY_AECI');
    expect((await pairRow()).productAId).toBe(P_PPF);
    expect(await t.db.select().from(integrationEndpointMoves)).toEqual([]);
  });

  it('ends an AECi hide on the name, as the owner edit does', async () => {
    await t.db.insert(fieldHides).values({
      id: uuid(700),
      entityType: 'connector_evidenced_pair',
      entityId: E_RIVETS,
      field: 'name',
      reason: 'Trademark',
      sourceUrl: 'https://example.test/notice',
      receivedAt: '2026-12-01',
      setAt: '2026-12-01T00:00:00.000Z',
    });
    const res = await move(E_RIVETS, {
      ...body(P_PPF, P_PROCORE),
      name: 'Rivets Sync for Procore',
    });
    expect(res.status).toBe(200);
    const hide = await t.db.query.fieldHides.findFirst({ where: eq(fieldHides.id, uuid(700)) });
    expect(hide).toMatchObject({ clearKind: 'vendor_edit' });
    expect(hide!.clearedAt).not.toBeNull();
  });
});

describe('POST /api/vendor/integrations/:id/move — registration', () => {
  it('asks the write limiter after the vendor guard', async () => {
    const keys: string[] = [];
    const limiter = {
      limit: async ({ key }: { key: string }) => {
        keys.push(key);
        return { success: false };
      },
    };
    const res = await worker.fetch(
      new Request(`https://api/api/vendor/integrations/${E_RIVETS}/move`, {
        method: 'POST',
        headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
        body: JSON.stringify(body(P_PPF, P_PROCORE)),
      }),
      { ENV: 'staging', WRITE_RATE_LIMIT: limiter, TOKEN_RATE_LIMIT: limiter } as unknown as Env,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(429);
    expect(keys.length).toBeGreaterThan(0);
    const unauth = await worker.fetch(
      new Request(`https://api/api/vendor/integrations/${E_RIVETS}/move`, { method: 'POST' }),
      { ENV: 'staging', WRITE_RATE_LIMIT: limiter } as unknown as Env,
      fakeExecutionContext(),
    );
    expect(unauth.status).toBe(401);
  });
});
