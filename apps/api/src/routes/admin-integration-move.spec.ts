/**
 * The AECi move (AECI-2452, `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.9) and the move
 * request queue (`ADMIN_PANEL_SPEC.md` §5.17c).
 *
 * Real migrations on in-memory SQLite. The main fixture is a change of company on a
 * direct row: the owner holds Alpha, the changed side moves from Beta (held by Leave
 * and Stay) to Gamma (held by Stay and Join). Leave leaves. Its confirmation, its
 * contest, its link and its conversation with the owner go. Stay's conversation stays.
 */

import {
  AdminMoveIntegrationResponseSchema,
  DecideMoveRequestResponseSchema,
  ListAdminMoveRequestsResponseSchema,
  ListVendorNotificationsResponseSchema,
} from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  attestations,
  auditLog,
  claimThreads,
  claims,
  connectorEvidencedPairs,
  fieldOverrides,
  integrationEndpointMoves,
  integrationFieldChallenges,
  integrationMoveRequests,
  integrationVendorLinks,
  integrations,
  productExtensions,
  productVendors,
  products,
  profiles,
  taxonomyDataObjects,
  vendors,
  workflowTransitions,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import { NOTIFICATION_SENT_ACTION } from '../lib/attestation-notify';
import type { AuthzVariables } from '../lib/authz';
import { makeTestDb, type TestDb } from '../test/d1';
import { TEST_ENV, fakeExecutionContext } from '../test/helpers';
import {
  createAdminMoveCheckHandler,
  createAdminMoveIntegrationHandler,
  createAdminMoveRequestsListHandler,
  createDecideMoveRequestHandler,
} from './admin-integration-move';
import { createGetVendorThreadByIdHandler } from './vendor-thread-by-id';
import { createListVendorNotificationsHandler } from './vendor-notifications';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const V_OWNER = uuid(1);
const V_LEAVE = uuid(2);
const V_STAY = uuid(3);
const V_JOIN = uuid(4);
const V_HOST = uuid(5);

const P_ALPHA = uuid(10); // owner
const P_BETA = uuid(11); // Leave + Stay
const P_GAMMA = uuid(12); // Stay + Join
const P_MOD = uuid(13); // Leave + Host, a module of P_HOST
const P_HOST = uuid(14); // Host
const P_DELTA = uuid(15); // Join
const P_SS = uuid(16); // the owner's Sync Service

const I_MAIN = uuid(20); // Alpha → Beta, claimed by the owner
const I_FAM = uuid(21); // Alpha → Module, claimed by the owner
const I_PLAIN = uuid(23); // Alpha → Delta, never claimed, no owner
const I_IPAAS = uuid(24); // Alpha → Beta through an iPaaS, claimed
const E_SS = uuid(30); // Alpha ↔ Beta through the owner's Sync Service, claimed

const C_OWNER = uuid(40); // the owner's side, and Leave's side, confirmed
const C_STAY = uuid(41); // Stay's side confirmed
const T_LEAVE = uuid(50); // owner ↔ Leave, on C_OWNER
const T_STAY = uuid(51); // owner ↔ Stay, on C_STAY
const A_OWNER = uuid(60);
const A_LEAVE = uuid(61);
const A_STAY = uuid(62);
const CONTEST = uuid(70);
const LINK = uuid(71);
const DO_1 = uuid(80);
const DO_2 = uuid(81);
const REQUEST = uuid(90);

const CLAIMED_AT = '2026-11-01T00:00:00.000Z';
const REASON = 'Beta was retired by its vendor. The integration runs with Gamma now.';
const NOTE = 'Ticket 4411. Confirmed with Stay by phone.';

const ADMIN: AuthzVariables['auth'] = {
  userId: uuid(100),
  email: 'admin@aeci.test',
  role: 'admin',
  vendorId: null,
  entitlementTier: 'unclaimed',
  entitlement: null,
};
const seat = (n: number, vendorId: string): AuthzVariables['auth'] => ({
  userId: uuid(100 + n),
  email: `seat${n}@example.test`,
  role: 'vendor_admin',
  vendorId,
  entitlementTier: 'unclaimed',
  entitlement: null,
});
const AUTH_OWNER = seat(1, V_OWNER);
const AUTH_LEAVE = seat(2, V_LEAVE);
const AUTH_STAY = seat(3, V_STAY);

let t: TestDb;

beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(vendors).values([
    { id: V_OWNER, slug: 'owner', companyName: 'Owner Co' },
    { id: V_LEAVE, slug: 'leave', companyName: 'Leave Co' },
    { id: V_STAY, slug: 'stay', companyName: 'Stay Co' },
    { id: V_JOIN, slug: 'join', companyName: 'Join Co' },
    { id: V_HOST, slug: 'host', companyName: 'Host Co' },
  ]);
  const promoted = { promotionStatus: 'promoted' } as const;
  await t.db.insert(products).values([
    { id: P_ALPHA, slug: 'alpha', name: 'Alpha', ...promoted },
    { id: P_BETA, slug: 'beta', name: 'Beta', ...promoted },
    { id: P_GAMMA, slug: 'gamma', name: 'Gamma', ...promoted },
    { id: P_MOD, slug: 'host-module', name: 'Host Module', ...promoted },
    { id: P_HOST, slug: 'host', name: 'Host', ...promoted },
    { id: P_DELTA, slug: 'delta', name: 'Delta', ...promoted },
    {
      id: P_SS,
      slug: 'owner-sync',
      name: 'Owner Sync',
      productRole: 'connector',
      connectorKind: 'sync_service',
      ...promoted,
    },
  ]);
  await t.db.insert(productVendors).values([
    { productId: P_ALPHA, vendorId: V_OWNER },
    { productId: P_SS, vendorId: V_OWNER },
    { productId: P_BETA, vendorId: V_LEAVE },
    { productId: P_BETA, vendorId: V_STAY },
    { productId: P_GAMMA, vendorId: V_STAY },
    { productId: P_GAMMA, vendorId: V_JOIN },
    { productId: P_MOD, vendorId: V_LEAVE },
    { productId: P_MOD, vendorId: V_HOST },
    { productId: P_HOST, vendorId: V_HOST },
    { productId: P_DELTA, vendorId: V_JOIN },
  ]);
  await t.db
    .insert(productExtensions)
    .values({ productId: P_MOD, hostProductId: P_HOST, kind: 'module' });
  await t.db.insert(profiles).values([
    { id: ADMIN.userId, role: 'admin' },
    ...[AUTH_OWNER, AUTH_LEAVE, AUTH_STAY].map((a) => ({
      id: a.userId,
      role: 'vendor_admin',
      vendorId: a.vendorId,
    })),
  ]);
  await t.db.insert(taxonomyDataObjects).values([
    { id: DO_1, slug: 'rfis', name: 'RFIs' },
    { id: DO_2, slug: 'submittals', name: 'Submittals' },
  ]);
  const claimed = {
    builtByVendorId: V_OWNER,
    claimedAt: CLAIMED_AT,
    maintainedBy: 'vendor',
  } as const;
  await t.db.insert(integrations).values([
    {
      id: I_MAIN,
      name: 'Alpha for Beta',
      sourceProductId: P_ALPHA,
      targetProductId: P_BETA,
      mechanismKind: 'api',
      ...claimed,
    },
    {
      id: I_FAM,
      name: 'Alpha for Host Module',
      sourceProductId: P_ALPHA,
      targetProductId: P_MOD,
      mechanismKind: 'api',
      ...claimed,
    },
    {
      id: I_PLAIN,
      name: 'Alpha for Delta',
      sourceProductId: P_ALPHA,
      targetProductId: P_DELTA,
      mechanismKind: 'api',
    },
    {
      id: I_IPAAS,
      name: 'Alpha to Beta by iPaaS',
      sourceProductId: P_ALPHA,
      targetProductId: P_BETA,
      mechanismKind: 'iPaaS',
      ...claimed,
    },
  ]);
  await t.db.insert(connectorEvidencedPairs).values({
    id: E_SS,
    connectorProductId: P_SS,
    productAId: P_ALPHA,
    productBId: P_BETA,
    name: 'Owner Sync for Beta',
    direction: 'a_to_b',
    builtByVendorId: V_OWNER,
    claimedAt: CLAIMED_AT,
  });
  await t.db.insert(claims).values([
    { id: C_OWNER, integrationId: I_MAIN, dataObjectId: DO_1, direction: 'a_to_b' },
    { id: C_STAY, integrationId: I_MAIN, dataObjectId: DO_2, direction: 'a_to_b' },
  ]);
  await t.db.insert(attestations).values([
    { id: A_OWNER, claimId: C_OWNER, source: 'vendor_a', attestedByVendorId: V_OWNER },
    { id: A_LEAVE, claimId: C_OWNER, source: 'vendor_b', attestedByVendorId: V_LEAVE },
    { id: A_STAY, claimId: C_STAY, source: 'vendor_b', attestedByVendorId: V_STAY },
  ]);
  await t.db.insert(claimThreads).values([
    { id: T_LEAVE, claimId: C_OWNER, vendorAId: V_OWNER, vendorBId: V_LEAVE },
    { id: T_STAY, claimId: C_STAY, vendorAId: V_OWNER, vendorBId: V_STAY },
  ]);
  await t.db.insert(integrationFieldChallenges).values({
    id: CONTEST,
    integrationId: I_MAIN,
    field: 'name',
    currentValue: 'Alpha for Beta',
    proposedValue: 'Alpha Link',
    reason: 'Out of date.',
    submitterVendorId: V_LEAVE,
    submittedBy: AUTH_LEAVE.userId,
    routedTo: 'owner',
    ownerVendorId: V_OWNER,
  });
  await t.db.insert(integrationVendorLinks).values({
    id: LINK,
    integrationId: I_MAIN,
    productId: P_BETA,
    kind: 'docs',
    url: 'https://leave.example/docs',
    vendorId: V_LEAVE,
  });
});
afterEach(() => t.dispose());

function app(auth: AuthzVariables['auth']) {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  a.get('/api/admin/integrations/:id/move-check', createAdminMoveCheckHandler(t.factory));
  a.post('/api/admin/integrations/:id/move', createAdminMoveIntegrationHandler(t.factory));
  a.get('/api/admin/move-requests', createAdminMoveRequestsListHandler(t.factory));
  a.patch('/api/admin/move-requests/:id', createDecideMoveRequestHandler(t.factory));
  a.get('/api/vendor/notifications', createListVendorNotificationsHandler(t.factory));
  a.get('/api/vendor/threads/:threadId', createGetVendorThreadByIdHandler(t.factory));
  return a;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonBody = Record<string, any>;

async function call(
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  body?: unknown,
  auth: AuthzVariables['auth'] = ADMIN,
): Promise<{ status: number; body: JsonBody; tags: string[] }> {
  const send = vi.fn().mockResolvedValue(undefined);
  const env: Env = {
    ...TEST_ENV,
    CACHE_PURGE_QUEUE: { send } as unknown as Env['CACHE_PURGE_QUEUE'],
  };
  const execCtx = fakeExecutionContext();
  const init: RequestInit =
    body !== undefined
      ? { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }
      : { method };
  const res = await app(auth).request(path, init, env, execCtx);
  await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
  return {
    status: res.status,
    body: (await res.json()) as JsonBody,
    tags: send.mock.calls.flatMap((c) => (c[0] as { tags: string[] }).tags),
  };
}

const move = (id: string, from: string, to: string, extra: Record<string, unknown> = {}) =>
  call('POST', `/api/admin/integrations/${id}/move`, {
    from_product_id: from,
    to_product_id: to,
    reason: REASON,
    internalNote: NOTE,
    ...extra,
  });

const auditsFor = (action: string) =>
  t.db.select().from(auditLog).where(eq(auditLog.action, action));
const notices = async (kind: string) =>
  (await auditsFor(NOTIFICATION_SENT_ACTION)).filter(
    (n) => (n.metadata as { kind?: string }).kind === kind,
  );
const attestation = async (id: string) =>
  (await t.db.query.attestations.findFirst({ where: eq(attestations.id, id) }))!;
const thread = async (id: string) =>
  (await t.db.query.claimThreads.findFirst({ where: eq(claimThreads.id, id) }))!;

describe('POST /api/admin/integrations/:id/move: a change of company on a direct row', () => {
  it('moves the row and answers the documented shape', async () => {
    const res = await move(I_MAIN, P_BETA, P_GAMMA);
    expect(res.status).toBe(200);
    const parsed = AdminMoveIntegrationResponseSchema.parse(res.body);
    expect(parsed.integration).toMatchObject({
      id: I_MAIN,
      anchor: 'integration',
      lane: 2,
      same_company: false,
      pair_path: '/products/alpha/integrations/gamma',
      previous_pair_path: '/products/alpha/integrations/beta',
      closed_thread_ids: [T_LEAVE],
    });
    const row = await t.db.query.integrations.findFirst({ where: eq(integrations.id, I_MAIN) });
    expect(row).toMatchObject({
      sourceProductId: P_ALPHA,
      targetProductId: P_GAMMA,
      builtByVendorId: V_OWNER,
      claimedAt: CLAIMED_AT,
      maintainedBy: 'vendor',
    });
    expect(await t.db.select().from(integrationEndpointMoves)).toHaveLength(1);
  });

  it("keeps the owner's confirmation and retracts the others off the platform family", async () => {
    await move(I_MAIN, P_BETA, P_GAMMA);
    expect((await attestation(A_OWNER)).retractedAt).toBeNull();
    expect((await attestation(A_LEAVE)).retractedAt).not.toBeNull();
    expect((await attestation(A_STAY)).retractedAt).not.toBeNull();
  });

  it("withdraws the leaving company's contest and deletes its link", async () => {
    await move(I_MAIN, P_BETA, P_GAMMA);
    const contest = await t.db.query.integrationFieldChallenges.findFirst({
      where: eq(integrationFieldChallenges.id, CONTEST),
    });
    expect(contest!.status).toBe('withdrawn');
    expect(await t.db.select().from(integrationVendorLinks)).toEqual([]);
  });

  it('closes the conversation with the company that left, and keeps the other open', async () => {
    await move(I_MAIN, P_BETA, P_GAMMA);
    const closed = await thread(T_LEAVE);
    expect(closed).toMatchObject({ claimId: null, closedReason: 'claim_removed' });
    expect(closed.closedAt).not.toBeNull();
    expect(closed.anchorSnapshot).toMatchObject({
      anchorId: I_MAIN,
      dataObjectId: DO_1,
      cause: 'integration_moved',
    });
    expect(await thread(T_STAY)).toMatchObject({ claimId: C_STAY, closedAt: null });

    const closedNotices = await notices('thread_closed');
    expect(closedNotices.map((n) => n.vendorId).sort()).toEqual([V_LEAVE, V_OWNER].sort());
    for (const n of closedNotices) {
      expect(n.metadata).toMatchObject({ cause: 'integration_moved' });
    }
    const [audit] = await auditsFor('thread.closed');
    expect(audit!.metadata).toMatchObject({ cause: 'integration_moved' });

    // The thread page tells the leaving company why.
    const page = await call('GET', `/api/vendor/threads/${T_LEAVE}`, undefined, AUTH_LEAVE);
    expect(page.status).toBe(200);
    expect(page.body.thread).toMatchObject({
      closed_reason: 'claim_removed',
      closed_cause: 'integration_moved',
    });
  });

  it('records the admin, the source, the vendor-visible reason and the internal note', async () => {
    await move(I_MAIN, P_BETA, P_GAMMA);
    const rows = await auditsFor('integration.endpoint_moved');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: ADMIN.userId,
      entityType: 'integration',
      entityId: I_MAIN,
      vendorId: V_OWNER,
    });
    expect(rows[0]!.metadata).toMatchObject({
      source: 'admin',
      reason: REASON,
      reasonVisibility: 'vendor',
      internalNote: NOTE,
      ownerVendorId: V_OWNER,
      sameCompany: false,
    });
  });

  it('tells the owner the reason, never the note, and the others without either', async () => {
    await move(I_MAIN, P_BETA, P_GAMMA);
    const [owner, ...extra] = await notices('aeci_override');
    expect(extra).toEqual([]);
    expect(owner!.vendorId).toBe(V_OWNER);
    expect(owner!.metadata).toMatchObject({
      notificationId: 'portal-integration-moved-by-aeci',
      event: 'integration_moved',
      reason: REASON,
      reasonVisibility: 'vendor',
    });
    expect(JSON.stringify(owner!.metadata)).not.toContain(NOTE);

    const generic = await notices('integration_move');
    expect(generic.map((n) => n.vendorId).sort()).toEqual([V_JOIN, V_LEAVE, V_STAY].sort());
    for (const n of generic) {
      expect(JSON.stringify(n.metadata)).not.toContain(REASON);
      expect(JSON.stringify(n.metadata)).not.toContain(NOTE);
    }
  });

  it("renders the owner's notice in its feed, with both products and the reason", async () => {
    await move(I_MAIN, P_BETA, P_GAMMA);
    const res = await call('GET', '/api/vendor/notifications', undefined, AUTH_OWNER);
    expect(res.status).toBe(200);
    const feed = ListVendorNotificationsResponseSchema.parse(res.body);
    const item = feed.notifications.find((n) => n.kind === 'aeci_override');
    expect(item).toMatchObject({
      event: 'integration_moved',
      reason: REASON,
      move_from_product: { slug: 'beta' },
      move_to_product: { slug: 'gamma' },
    });
  });

  it('queues the purge: both pairs, every product, the owner and the index', async () => {
    const res = await move(I_MAIN, P_BETA, P_GAMMA);
    expect(res.tags).toEqual(
      expect.arrayContaining([
        'pair:alpha__beta',
        'pair:alpha__gamma',
        'product:alpha',
        'product:beta',
        'product:gamma',
        'vendor:owner',
        'index:products',
        'taxonomy',
      ]),
    );
  });
});

describe('rename in the AECi move (AECI-2481)', () => {
  const lockName = () =>
    t.db.insert(fieldOverrides).values({
      entityType: 'integration',
      entityId: I_MAIN,
      field: 'name',
      value: 'Alpha for Beta',
      reason: 'Corrected',
      setAt: '2026-12-01T00:00:00.000Z',
    });
  const row = async () =>
    (await t.db.query.integrations.findFirst({ where: eq(integrations.id, I_MAIN) }))!;

  it('writes the name in the move batch, records it, and sets no lock', async () => {
    const res = await move(I_MAIN, P_BETA, P_GAMMA, { name: 'Alpha for Gamma' });
    expect(res.status).toBe(200);
    expect(await row()).toMatchObject({ targetProductId: P_GAMMA, name: 'Alpha for Gamma' });
    const [moved] = await auditsFor('integration.endpoint_moved');
    expect(moved!.metadata).toMatchObject({
      source: 'admin',
      name: { from: 'Alpha for Beta', to: 'Alpha for Gamma' },
    });
    expect(await t.db.select().from(fieldOverrides)).toEqual([]);
    // The owner's override notice and the generic notices quote the new name.
    const [owner] = (await notices('aeci_override')).filter((n) => n.vendorId === V_OWNER);
    expect((owner!.metadata as { integrationName?: string }).integrationName).toBe(
      'Alpha for Gamma',
    );
    for (const n of await notices('integration_move')) {
      expect((n.metadata as { integrationName?: string }).integrationName).toBe('Alpha for Gamma');
    }
    expect(res.tags).toEqual(expect.arrayContaining(['pair:alpha__beta', 'pair:alpha__gamma']));
  });

  it('treats the current name as a no-op', async () => {
    const res = await move(I_MAIN, P_BETA, P_GAMMA, { name: 'Alpha for Beta' });
    expect(res.status).toBe(200);
    const [moved] = await auditsFor('integration.endpoint_moved');
    expect(moved!.metadata).not.toHaveProperty('name');
  });

  it('refuses an empty name: 422, nothing written', async () => {
    const res = await move(I_MAIN, P_BETA, P_GAMMA, { name: '' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('INTEGRATION_INVALID_VALUE');
    expect((await row()).targetProductId).toBe(P_BETA);
  });

  it('refuses to change a locked name: 409 FIELD_LOCKED_BY_AECI, nothing written', async () => {
    await lockName();
    const res = await move(I_MAIN, P_BETA, P_GAMMA, { name: 'Alpha for Gamma' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('FIELD_LOCKED_BY_AECI');
    expect(await row()).toMatchObject({ targetProductId: P_BETA, name: 'Alpha for Beta' });
  });

  it('the move check reports the name and its lock', async () => {
    const open = await call('GET', `/api/admin/integrations/${I_MAIN}/move-check`);
    expect(open.body.status).toMatchObject({ name: 'Alpha for Beta', name_locked: false });
    await lockName();
    const locked = await call('GET', `/api/admin/integrations/${I_MAIN}/move-check`);
    expect(locked.body.status.name_locked).toBe(true);
  });
});

describe('the refusals', () => {
  it('a row promote still writes: 409 naming the review app, nothing written', async () => {
    const res = await move(I_PLAIN, P_DELTA, P_GAMMA);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_MOVE_PROMOTE_WRITABLE');
    expect(res.body.error.message).toContain('review app');
    expect(res.tags).toEqual([]);
    expect(await auditsFor('integration.endpoint_moved')).toEqual([]);
  });

  it('a retired row: 409', async () => {
    await t.db
      .update(integrations)
      .set({ retiredAt: CLAIMED_AT, retiredBy: 'aeci' })
      .where(eq(integrations.id, I_MAIN));
    const res = await move(I_MAIN, P_BETA, P_GAMMA);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_RETIRED');
  });

  it('a duplicate on the new pair: 409', async () => {
    await t.db.insert(integrations).values({
      id: uuid(25),
      name: 'Already there',
      sourceProductId: P_ALPHA,
      targetProductId: P_GAMMA,
      mechanismKind: 'api',
    });
    const res = await move(I_MAIN, P_BETA, P_GAMMA);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_MOVE_DUPLICATE');
  });

  it('a row an iPaaS delivers: 403', async () => {
    const res = await move(I_IPAAS, P_BETA, P_GAMMA);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('INTEGRATION_CONNECTOR_POWERED');
  });

  it('a blank reason: 400', async () => {
    const res = await move(I_MAIN, P_BETA, P_GAMMA, { reason: '   ' });
    expect(res.status).toBe(400);
  });
});

describe('the rows AECi can move that an owner cannot', () => {
  it('a claimed Sync Service pair, across companies', async () => {
    const res = await move(E_SS, P_BETA, P_GAMMA);
    expect(res.status).toBe(200);
    const row = await t.db.query.connectorEvidencedPairs.findFirst({
      where: eq(connectorEvidencedPairs.id, E_SS),
    });
    expect([row!.productAId, row!.productBId]).toEqual([P_ALPHA, P_GAMMA]);
    expect(res.tags).toEqual(expect.arrayContaining(['product:owner-sync']));
  });

  it('a row nobody claimed, once a vendor of its products owns its record', async () => {
    await t.db.update(vendors).set({ ownedAt: CLAIMED_AT }).where(eq(vendors.id, V_OWNER));
    const res = await move(I_PLAIN, P_DELTA, P_GAMMA);
    expect(res.status).toBe(200);
    // No owner: no override notice, and the generic notice goes to every vendor.
    expect(await notices('aeci_override')).toEqual([]);
    const generic = await notices('integration_move');
    expect(generic.map((n) => n.vendorId).sort()).toEqual([V_JOIN, V_OWNER, V_STAY].sort());
    expect(res.tags).toEqual(expect.arrayContaining(['pair:alpha__delta', 'pair:alpha__gamma']));
  });
});

// Ruling 9 (§4.9.1, ruled 2026-12-09): in family, confirmations stay on a change of
// company too, the leaving company's included.
describe('an in-family change of company (ruling 9)', () => {
  const C_LEAVE = uuid(42);
  const C_HOST = uuid(43);
  const A_FAM_LEAVE = uuid(63);
  const A_FAM_HOST = uuid(64);

  beforeEach(async () => {
    await t.db.insert(claims).values([
      { id: C_LEAVE, integrationId: I_FAM, dataObjectId: DO_1, direction: 'a_to_b' },
      { id: C_HOST, integrationId: I_FAM, dataObjectId: DO_2, direction: 'a_to_b' },
    ]);
    await t.db.insert(attestations).values([
      { id: A_FAM_LEAVE, claimId: C_LEAVE, source: 'vendor_b', attestedByVendorId: V_LEAVE },
      { id: A_FAM_HOST, claimId: C_HOST, source: 'vendor_b', attestedByVendorId: V_HOST },
    ]);
  });

  it("keeps every confirmation, the leaving company's included", async () => {
    const checked = await call(
      'GET',
      `/api/admin/integrations/${I_FAM}/move-check?from_product_id=${P_MOD}&to_product_id=${P_HOST}`,
    );
    expect(checked.status).toBe(200);
    expect(checked.body.outcome.kept).toContainEqual({ item: 'other_confirmations', count: 2 });
    expect(checked.body.outcome.cleared).not.toContainEqual(
      expect.objectContaining({ item: 'other_confirmations' }),
    );
    const res = await move(I_FAM, P_MOD, P_HOST);
    expect(res.status).toBe(200);
    expect((await attestation(A_FAM_LEAVE)).retractedAt).toBeNull();
    expect((await attestation(A_FAM_HOST)).retractedAt).toBeNull();
    expect(await auditsFor('attestation.retracted')).toEqual([]);
    const [audit] = await auditsFor('integration.endpoint_moved');
    expect(audit!.metadata).toMatchObject({ inFamily: true, sameCompany: false });
  });
});

describe('the move request queue', () => {
  const seedRequest = (overrides: Partial<typeof integrationMoveRequests.$inferInsert> = {}) =>
    t.db.insert(integrationMoveRequests).values({
      id: REQUEST,
      integrationId: I_MAIN,
      vendorId: V_STAY,
      profileId: AUTH_STAY.userId,
      fromProductId: P_BETA,
      toProductId: P_GAMMA,
      reasonCode: 'not_owner',
      note: 'Beta is gone.',
      createdAt: '2026-12-01T00:00:00.000Z',
      ...overrides,
    });
  const decide = (body: unknown) => call('PATCH', `/api/admin/move-requests/${REQUEST}`, body);
  const requestRow = async () =>
    (await t.db.query.integrationMoveRequests.findFirst({
      where: eq(integrationMoveRequests.id, REQUEST),
    }))!;

  it('lists open requests with the asking vendor, the owner and no staleness', async () => {
    await seedRequest();
    const res = await call('GET', '/api/admin/move-requests');
    expect(res.status).toBe(200);
    const parsed = ListAdminMoveRequestsResponseSchema.parse(res.body);
    expect(parsed.total).toBe(1);
    expect(parsed.data[0]).toMatchObject({
      id: REQUEST,
      vendor: { id: V_STAY, slug: 'stay' },
      owner: { id: V_OWNER, slug: 'owner' },
      stale_reason: null,
    });
  });

  it('marks a request stale when the row moved after it was filed', async () => {
    await seedRequest();
    await move(I_MAIN, P_BETA, P_GAMMA);
    const res = await call('GET', '/api/admin/move-requests');
    expect(res.body.data[0].stale_reason).toBe('endpoint_changed');
  });

  it('"Move it" moves the row and sets the request moved, in one batch', async () => {
    await seedRequest();
    const res = await decide({ action: 'move', reason: REASON, internalNote: NOTE });
    expect(res.status).toBe(200);
    const parsed = DecideMoveRequestResponseSchema.parse(res.body);
    expect(parsed.request.status).toBe('moved');
    expect(parsed.lane).toBe(2);
    const row = await t.db.query.integrations.findFirst({ where: eq(integrations.id, I_MAIN) });
    expect(row!.targetProductId).toBe(P_GAMMA);
    expect(await requestRow()).toMatchObject({
      status: 'moved',
      decisionReason: REASON,
      decidedBy: ADMIN.userId,
    });
    const [moved] = await auditsFor('integration.endpoint_moved');
    expect(moved!.metadata).toMatchObject({ moveRequestId: REQUEST, internalNote: NOTE });
    const requester = (await notices('integration_move_request')).filter(
      (n) => n.vendorId === V_STAY,
    );
    expect(requester.map((n) => (n.metadata as { event: string }).event)).toEqual(['moved']);
    expect(res.tags).toEqual(expect.arrayContaining(['pair:alpha__beta', 'pair:alpha__gamma']));
  });

  it('"Decline" needs a reason, and the vendor reads it', async () => {
    await seedRequest();
    expect((await decide({ action: 'decline', reason: ' ' })).status).toBe(400);
    expect((await requestRow()).status).toBe('open');

    const res = await decide({ action: 'decline', reason: REASON, internalNote: NOTE });
    expect(res.status).toBe(200);
    expect(res.body.request.status).toBe('declined');
    expect(await requestRow()).toMatchObject({ status: 'declined', decisionReason: REASON });
    const [notice] = (await notices('integration_move_request')).filter(
      (n) => n.vendorId === V_STAY,
    );
    expect(notice!.metadata).toMatchObject({ event: 'declined', reason: REASON });
    expect(JSON.stringify(notice!.metadata)).not.toContain(NOTE);
    // The note is on the decision's audit row, never on the workflow transition.
    const [decision] = await auditsFor('integration.move_request.declined');
    expect(decision!.metadata).toMatchObject({ internalNote: NOTE, reasonVisibility: 'vendor' });
    const transitions = await t.db.select().from(workflowTransitions);
    expect(JSON.stringify(transitions)).not.toContain(NOTE);
    // Nothing public changed: the row stays, and no purge is queued.
    const row = await t.db.query.integrations.findFirst({ where: eq(integrations.id, I_MAIN) });
    expect(row!.targetProductId).toBe(P_BETA);
    expect(res.tags).toEqual([]);
  });

  it('"Move it" with a name renames the row, and the requester reads the new name', async () => {
    await seedRequest();
    const listed = await call('GET', '/api/admin/move-requests');
    expect(listed.body.data[0]).toMatchObject({
      integration_name: 'Alpha for Beta',
      name_locked: false,
    });
    const res = await decide({ action: 'move', reason: REASON, name: 'Alpha for Gamma' });
    expect(res.status).toBe(200);
    const row = await t.db.query.integrations.findFirst({ where: eq(integrations.id, I_MAIN) });
    expect(row).toMatchObject({ targetProductId: P_GAMMA, name: 'Alpha for Gamma' });
    const [moved] = await auditsFor('integration.endpoint_moved');
    expect(moved!.metadata).toMatchObject({
      moveRequestId: REQUEST,
      name: { from: 'Alpha for Beta', to: 'Alpha for Gamma' },
    });
    const [requester] = (await notices('integration_move_request')).filter(
      (n) => n.vendorId === V_STAY,
    );
    expect((requester!.metadata as { integrationName?: string }).integrationName).toBe(
      'Alpha for Gamma',
    );
    expect(res.tags).toEqual(expect.arrayContaining(['pair:alpha__gamma']));
  });

  it('"Move it" refuses a locked name and an empty one, and the list flags the lock', async () => {
    await seedRequest();
    expect((await decide({ action: 'move', reason: REASON, name: ' ' })).status).toBe(422);
    await t.db.insert(fieldOverrides).values({
      entityType: 'integration',
      entityId: I_MAIN,
      field: 'name',
      reason: 'Corrected',
      setAt: '2026-12-01T00:00:00.000Z',
    });
    const listed = await call('GET', '/api/admin/move-requests');
    expect(listed.body.data[0].name_locked).toBe(true);
    const res = await decide({ action: 'move', reason: REASON, name: 'Alpha for Gamma' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('FIELD_LOCKED_BY_AECI');
    expect((await requestRow()).status).toBe('open');
    expect(await auditsFor('integration.endpoint_moved')).toEqual([]);
    // The locked name resent unchanged is a no-op: the move runs.
    const ok = await decide({ action: 'move', reason: REASON, name: 'Alpha for Beta' });
    expect(ok.status).toBe(200);
  });

  it('a stale request: 409 with the reason, and nothing written', async () => {
    await seedRequest({ fromProductId: P_ALPHA, toProductId: P_DELTA });
    await t.db.delete(integrations).where(eq(integrations.id, I_PLAIN));
    await t.db
      .update(integrationMoveRequests)
      .set({ fromProductId: P_DELTA })
      .where(eq(integrationMoveRequests.id, REQUEST));
    const res = await decide({ action: 'move', reason: REASON });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_MOVE_REQUEST_STALE');
    expect(res.body.error.details.stale_reason).toBe('endpoint_changed');
    expect((await requestRow()).status).toBe('open');
    expect(await auditsFor('integration.endpoint_moved')).toEqual([]);
    expect(res.tags).toEqual([]);
  });

  it('a decided request: 409 not open', async () => {
    await seedRequest({ status: 'withdrawn' });
    const res = await decide({ action: 'decline', reason: REASON });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_MOVE_REQUEST_NOT_OPEN');
  });
});
