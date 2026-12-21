/**
 * `POST /api/vendor/integrations/:id/claim` (AECI-1005 / ADR 0035 /
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.5).
 *
 * Real migrations on in-memory SQLite with `db.batch` shimmed onto one transaction,
 * so the guarded UPDATE, the race sentinel and the audit-in-batch rule run for real.
 */

import {
  ClaimIntegrationResponseSchema,
  ListVendorNotificationsResponseSchema,
} from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  auditLog,
  connectorEvidencedPairs,
  gscRecrawlQueue,
  indexnowQueue,
  integrations,
  productVendors,
  products,
  profiles,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import { NOTIFICATION_SENT_ACTION } from '../lib/attestation-notify';
import type { AuthzVariables } from '../lib/authz';
import { INTEGRATION_CLAIMED_ACTION } from '../lib/integration-claims';
import { routeContest } from '../lib/integration-contests';
import { makeTestDb, type TestDb } from '../test/d1';
import { expectVendorCauses } from '../test/recrawl-causes';
import { TEST_ENV, fakeExecutionContext } from '../test/helpers';
import { racingFactory } from '../test/racing-factory';
import { createClaimIntegrationHandler } from './vendor-integration-claims';
import { createListVendorNotificationsHandler } from './vendor-notifications';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// A owns SOURCE, B owns TARGET and is the recorded owner of I_MAIN. C owns an
// unrelated product. T is a third-party owner: it owns neither endpoint.
const VENDOR_A = uuid(1);
const VENDOR_B = uuid(2);
const VENDOR_C = uuid(3);
const VENDOR_T = uuid(4);

const P_SOURCE = uuid(10);
const P_TARGET = uuid(11);
const P_FOREIGN = uuid(12);
const P_CONNECTOR = uuid(13);
const P_BRIDGE = uuid(14); // a third-party connector product, held by T

const I_MAIN = uuid(20); // SOURCE (A) → TARGET (B), owned by B
const I_NO_OWNER = uuid(21); // SOURCE (A) → TARGET (B), nobody on file
const I_THIRD_PARTY = uuid(22); // SOURCE (A) → TARGET (B), owned by T
const I_POWERED = uuid(23); // SOURCE (A) → CONNECTOR (B), Convention-A self-reference, owned by B

// AECI-1089: `connector_evidenced_pairs` rows, all delivered through BRIDGE (T's).
const E_THIRD = uuid(30); // SOURCE (A) ↔ TARGET (B), owned by T, a third party
const E_ENDPOINT = uuid(31); // SOURCE (A) ↔ FOREIGN (C), owned by A, an endpoint vendor
const E_NO_OWNER = uuid(32); // TARGET (B) ↔ FOREIGN (C), nobody on file

const seat = (n: number, vendorId: string): AuthzVariables['auth'] => ({
  userId: uuid(100 + n),
  email: `seat${n}@example.test`,
  role: 'vendor_admin',
  vendorId,
  // No entitlement at all: a seat is the whole gate (decision 15).
  entitlementTier: 'unclaimed',
  entitlement: null,
});
const AUTH_A = seat(1, VENDOR_A);
const AUTH_B = seat(2, VENDOR_B);
const AUTH_C = seat(3, VENDOR_C);
const AUTH_T = seat(4, VENDOR_T);

/** The same seat with an active entitlement (AECI-1040 ruling 2). */
const entitled = (auth: AuthzVariables['auth']): AuthzVariables['auth'] => ({
  ...auth,
  entitlementTier: 'verified',
  entitlement: { status: 'active', periodEnd: null },
});

let t: TestDb;
/** Spread over `TEST_ENV` in `call()`; the re-crawl plan gate sets it (AECI-1186). */
let callEnv: Partial<Env> = {};

beforeEach(async () => {
  callEnv = {};
  t = await makeTestDb();
  await t.db.insert(vendors).values([
    { id: VENDOR_A, slug: 'autodesk', companyName: 'Autodesk' },
    { id: VENDOR_B, slug: 'bentley', companyName: 'Bentley' },
    { id: VENDOR_C, slug: 'graphisoft', companyName: 'Graphisoft' },
    { id: VENDOR_T, slug: 'integrator', companyName: 'Integrator Co' },
  ]);
  await t.db.insert(products).values([
    { id: P_SOURCE, slug: 'revit', name: 'Revit' },
    { id: P_TARGET, slug: 'microstation', name: 'MicroStation' },
    { id: P_FOREIGN, slug: 'archicad', name: 'ArchiCAD' },
    { id: P_CONNECTOR, slug: 'bentley-connect', name: 'Bentley Connect', productRole: 'connector' },
    { id: P_BRIDGE, slug: 'bridge', name: 'Bridge', productRole: 'connector' },
  ]);
  await t.db.insert(productVendors).values([
    { productId: P_SOURCE, vendorId: VENDOR_A, isPrimary: true },
    { productId: P_TARGET, vendorId: VENDOR_B, isPrimary: true },
    { productId: P_FOREIGN, vendorId: VENDOR_C, isPrimary: true },
    { productId: P_CONNECTOR, vendorId: VENDOR_B, isPrimary: true },
    { productId: P_BRIDGE, vendorId: VENDOR_T, isPrimary: true },
  ]);
  await t.db.insert(integrations).values([
    {
      id: I_MAIN,
      name: 'Revit for MicroStation',
      sourceProductId: P_SOURCE,
      targetProductId: P_TARGET,
      mechanismKind: 'native',
      builtByVendorId: VENDOR_B,
      lastReviewedAt: '2026-01-01T00:00:00.000Z',
    },
    { id: I_NO_OWNER, sourceProductId: P_SOURCE, targetProductId: P_TARGET },
    {
      id: I_THIRD_PARTY,
      sourceProductId: P_SOURCE,
      targetProductId: P_TARGET,
      builtByVendorId: VENDOR_T,
    },
    {
      id: I_POWERED,
      sourceProductId: P_SOURCE,
      targetProductId: P_CONNECTOR,
      mechanismKind: 'iPaaS',
      poweredByProductId: P_CONNECTOR,
      builtByVendorId: VENDOR_B,
    },
  ]);
  await t.db.insert(connectorEvidencedPairs).values([
    {
      id: E_THIRD,
      connectorProductId: P_BRIDGE,
      productAId: P_SOURCE,
      productBId: P_TARGET,
      name: 'Revit and MicroStation via Bridge',
      builtByVendorId: VENDOR_T,
      lastReviewedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: E_ENDPOINT,
      connectorProductId: P_BRIDGE,
      productAId: P_SOURCE,
      productBId: P_FOREIGN,
      builtByVendorId: VENDOR_A,
    },
    { id: E_NO_OWNER, connectorProductId: P_BRIDGE, productAId: P_TARGET, productBId: P_FOREIGN },
  ]);
  // `audit_log.actor_id` is an FK to `profiles`, so every seat needs its row.
  await t.db.insert(profiles).values(
    [AUTH_A, AUTH_B, AUTH_C, AUTH_T].map((auth) => ({
      id: auth.userId,
      role: 'vendor_admin',
      vendorId: auth.vendorId,
    })),
  );
});
afterEach(() => t.dispose());

function app(auth: AuthzVariables['auth']) {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  a.post('/api/vendor/integrations/:id/claim', createClaimIntegrationHandler(t.factory));
  a.get('/api/vendor/notifications', createListVendorNotificationsHandler(t.factory));
  return a;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonBody = Record<string, any>;

async function call(
  auth: AuthzVariables['auth'],
  path: string,
  method: 'GET' | 'POST' = 'POST',
): Promise<{ status: number; body: JsonBody; send: ReturnType<typeof vi.fn> }> {
  const send = vi.fn().mockResolvedValue(undefined);
  const env: Env = {
    ...TEST_ENV,
    ...callEnv,
    CACHE_PURGE_QUEUE: { send } as unknown as Env['CACHE_PURGE_QUEUE'],
  };
  const execCtx = fakeExecutionContext();
  const res = await app(auth).request(path, { method }, env, execCtx);
  await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
  return { status: res.status, body: (await res.json()) as JsonBody, send };
}

const claim = (auth: AuthzVariables['auth'], id: string) =>
  call(auth, `/api/vendor/integrations/${id}/claim`);

const row = async (id: string) =>
  (await t.db.query.integrations.findFirst({ where: eq(integrations.id, id) }))!;
const auditRows = () => t.db.select().from(auditLog);
const claimAudits = () =>
  t.db.select().from(auditLog).where(eq(auditLog.action, INTEGRATION_CLAIMED_ACTION));
const notificationRows = () =>
  t.db.select().from(auditLog).where(eq(auditLog.action, NOTIFICATION_SENT_ACTION));

describe('POST /api/vendor/integrations/:id/claim — the owner claims', () => {
  it('stamps claimed_at and transfers maintenance, with no approval', async () => {
    const res = await claim(AUTH_B, I_MAIN);

    expect(res.status).toBe(200);
    expect(() => ClaimIntegrationResponseSchema.parse(res.body)).not.toThrow();
    expect(res.body.integration).toMatchObject({
      id: I_MAIN,
      owner_vendor_id: VENDOR_B,
      maintained_by: 'vendor',
    });
    const after = await row(I_MAIN);
    expect(after.claimedAt).toBe(res.body.integration.claimed_at);
    expect(after.maintainedBy).toBe('vendor');
    expect(after.lastReviewedAt).toBe(res.body.integration.claimed_at);
    // The owner does not change, and the content is untouched.
    expect(after.builtByVendorId).toBe(VENDOR_B);
    expect(after.name).toBe('Revit for MicroStation');
    expect(after.origin).toBe('aeci');
  });

  it('writes the integration.claimed audit row in the same batch, marking the transfer', async () => {
    await claim(AUTH_B, I_MAIN);
    const [audit] = await claimAudits();
    expect(audit).toMatchObject({
      actorId: AUTH_B.userId,
      entityType: 'integration',
      entityId: I_MAIN,
    });
    expect(audit!.beforeState).toMatchObject({
      claimed_at: null,
      maintained_by: 'aeci',
      last_reviewed_at: '2026-01-01T00:00:00.000Z',
    });
    expect(audit!.afterState).toMatchObject({
      maintained_by: 'vendor',
      built_by_vendor_id: VENDOR_B,
    });
    expect(audit!.metadata).toMatchObject({
      source: 'vendor-portal',
      vendorId: VENDOR_B,
      reason: 'owner-claim',
      maintenanceTransfer: true,
    });
  });

  it('notifies the other endpoint vendor, and never the owner', async () => {
    await claim(AUTH_B, I_MAIN);
    const rows = await notificationRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ entityType: 'integration', entityId: I_MAIN });
    expect(rows[0]!.metadata).toMatchObject({
      kind: 'integration_claim',
      vendorId: VENDOR_A,
      ownerVendorId: VENDOR_B,
      ownerName: 'Bentley',
      integrationName: 'Revit for MicroStation',
      pairSlugs: ['microstation', 'revit'],
    });
  });

  it('surfaces the notification in the other vendor’s feed only', async () => {
    await claim(AUTH_B, I_MAIN);
    const feedA = await call(AUTH_A, '/api/vendor/notifications', 'GET');
    expect(() => ListVendorNotificationsResponseSchema.parse(feedA.body)).not.toThrow();
    expect(feedA.body.notifications).toEqual([
      expect.objectContaining({
        kind: 'integration_claim',
        integration_id: I_MAIN,
        owner_name: 'Bentley',
        pair_path: '/products/microstation/integrations/revit',
      }),
    ]);
    const feedB = await call(AUTH_B, '/api/vendor/notifications', 'GET');
    expect(feedB.body.notifications).toEqual([]);
  });

  it('purges the pair page and both product pages', async () => {
    const res = await claim(AUTH_B, I_MAIN);
    expect(res.send).toHaveBeenCalledWith({
      tags: ['pair:microstation__revit', 'product:revit', 'product:microstation'],
      source: 'vendor',
    });
  });

  it('lets a third-party owner claim, and notifies BOTH endpoint vendors', async () => {
    const res = await claim(AUTH_T, I_THIRD_PARTY);
    expect(res.status).toBe(200);
    const recipients = (await notificationRows())
      .map((r) => (r.metadata as { vendorId: string }).vendorId)
      .sort();
    expect(recipients).toEqual([VENDOR_A, VENDOR_B].sort());
  });

  it('lets a Free-plan owner claim a connector-powered row, with its audit row (AECI-1663)', async () => {
    // Ruling 14: a seat is the whole gate here too. AUTH_B holds no license.
    const res = await claim(AUTH_B, I_POWERED);
    expect(res.status).toBe(200);
    expect((await row(I_POWERED)).claimedAt).toBe(res.body.integration.claimed_at);
    const [audit] = await claimAudits();
    expect(audit).toMatchObject({ entityType: 'integration', entityId: I_POWERED });
    expect(audit!.metadata).toMatchObject({ connectorPowered: true, anchor: 'integration' });
  });

  it('refuses an iPaaS row with no powered_by on any plan, until its connector is recorded (AECI-2047)', async () => {
    // Until AECI-2047 this claimed. The plan still plays no part: the refusal is about
    // the row's unrecorded connector, which would strand a claimed row in this table.
    await t.db
      .update(integrations)
      .set({ poweredByProductId: null, mechanismKind: 'iPaaS' })
      .where(eq(integrations.id, I_MAIN));
    const res = await claim(entitled(AUTH_B), I_MAIN);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_CONNECTOR_UNRESOLVED');
  });

  it('lets an owner whose plan lapsed claim it too', async () => {
    const res = await claim(
      { ...AUTH_B, entitlement: { status: 'expired', periodEnd: '2026-01-01T00:00:00.000Z' } },
      I_POWERED,
    );
    expect(res.status).toBe(200);
  });

  it('lets an entitled owner claim a connector-powered integrations row (AECI-1089)', async () => {
    const res = await claim(entitled(AUTH_B), I_POWERED);
    expect(res.status).toBe(200);
    const after = await row(I_POWERED);
    expect(after.claimedAt).toBe(res.body.integration.claimed_at);
    expect(after.maintainedBy).toBe('vendor');
    // The row stays connector-powered: the claim changes ownership, not routing.
    expect(after.poweredByProductId).toBe(P_CONNECTOR);
    expect(after.mechanismKind).toBe('iPaaS');
    const [audit] = await claimAudits();
    expect(audit).toMatchObject({ entityType: 'integration', entityId: I_POWERED });
    expect(audit!.metadata).toMatchObject({ connectorPowered: true, anchor: 'integration' });
  });

  it('never asks for an entitlement on a row that is not connector-powered', async () => {
    // AUTH_B has no entitlement at all. A seat stays the whole gate here (decision 15).
    const res = await claim(AUTH_B, I_MAIN);
    expect(res.status).toBe(200);
    const [audit] = await claimAudits();
    expect(audit!.metadata).not.toHaveProperty('connectorPowered');
  });

  it('still answers a non-owner on a connector-powered row with the ownership refusal', async () => {
    // Entitled or not: ownership is asked first, so the entitlement never leaks.
    for (const auth of [AUTH_A, entitled(AUTH_A)]) {
      const res = await claim(auth, I_POWERED);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('INTEGRATION_NOT_OWNER');
    }
  });
});

describe('POST /api/vendor/integrations/:id/claim — refusals', () => {
  it('refuses a second claim with 409 and writes nothing', async () => {
    await claim(AUTH_B, I_MAIN);
    const before = (await auditRows()).length;
    const res = await claim(AUTH_B, I_MAIN);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_ALREADY_CLAIMED');
    expect(await auditRows()).toHaveLength(before);
  });

  it('answers 403 to an endpoint vendor that is not the owner', async () => {
    const res = await claim(AUTH_A, I_MAIN);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('INTEGRATION_NOT_OWNER');
    // AECI-1267: the wording a vendor reads.
    expect(res.body.error.message).toBe(
      'Another company is recorded as the owner of this integration. Request a change to the owner field if that is wrong.',
    );
    expect((await row(I_MAIN)).claimedAt).toBeNull();
    expect(await auditRows()).toHaveLength(0);
  });

  it('answers 409 INTEGRATION_OWNER_UNKNOWN when nobody is on file', async () => {
    const res = await claim(AUTH_A, I_NO_OWNER);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_OWNER_UNKNOWN');
    expect(res.body.error.message).toBe(
      'No owner is on file for this integration. Request a change to the owner field to ask AEC Integrations to record you as the owner.',
    );
    expect(await auditRows()).toHaveLength(0);
  });

  it('answers the same 404 for a row the caller cannot see and for an unknown id', async () => {
    const hidden = await claim(AUTH_C, I_MAIN);
    const unknown = await claim(AUTH_C, uuid(999));
    expect(hidden.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(hidden.body.error.code).toBe(unknown.body.error.code);
    // Nor may an unrelated vendor learn that a row has no owner.
    expect((await claim(AUTH_C, I_NO_OWNER)).status).toBe(404);
    expect(await auditRows()).toHaveLength(0);
  });

  it('lets exactly one of two racing claims win, and the loser writes nothing', async () => {
    const [first, second] = await Promise.all([claim(AUTH_B, I_MAIN), claim(AUTH_B, I_MAIN)]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    expect(await claimAudits()).toHaveLength(1);
    expect(await notificationRows()).toHaveLength(1);
  });

  it('refuses the old owner when promote re-pointed the owner before the batch ran', async () => {
    // The guarded UPDATE is also keyed on `built_by_vendor_id`, so a claim planned
    // against a stale owner aborts at the sentinel rather than claiming for them.
    const racing = createClaimIntegrationHandler(
      racingFactory(t.factory, async (attempt) => {
        if (attempt > 1) return;
        await t.run(
          `UPDATE integrations SET built_by_vendor_id = ? WHERE id = ?`,
          VENDOR_A,
          I_MAIN,
        );
      }),
    );
    const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    a.onError(errorHandler());
    a.use('*', async (c, next) => {
      c.set('auth', AUTH_B);
      await next();
    });
    a.post('/api/vendor/integrations/:id/claim', racing);
    const res = await a.request(
      `/api/vendor/integrations/${I_MAIN}/claim`,
      { method: 'POST' },
      TEST_ENV,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(403);
    expect((await row(I_MAIN)).claimedAt).toBeNull();
    expect(await claimAudits()).toHaveLength(0);
  });
});

describe('AECI-2047: a row whose connector AECi has not recorded yet', () => {
  const I_UNRESOLVED = uuid(24); // SOURCE (A) → TARGET (B), iPaaS, no connector, owned by T

  const seedUnresolved = async (fields: Partial<typeof integrations.$inferInsert> = {}) => {
    await t.db.insert(integrations).values({
      id: I_UNRESOLVED,
      name: 'Revit and MicroStation (Bridge)',
      sourceProductId: P_SOURCE,
      targetProductId: P_TARGET,
      mechanismKind: 'iPaaS',
      builtByVendorId: VENDOR_T,
      ...fields,
    });
  };

  it('refuses the owner with 409 INTEGRATION_CONNECTOR_UNRESOLVED and writes nothing', async () => {
    await seedUnresolved();
    const res = await claim(AUTH_T, I_UNRESOLVED);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_CONNECTOR_UNRESOLVED');
    expect(res.body.error.message).toMatch(/not finished recording the connector/);
    expect((await row(I_UNRESOLVED)).claimedAt).toBeNull();
    expect(await auditRows()).toHaveLength(0);
    expect(res.send).not.toHaveBeenCalled();
  });

  it('answers a non-owner with the ownership answers first, so it learns nothing new', async () => {
    await seedUnresolved();
    expect((await claim(AUTH_A, I_UNRESOLVED)).body.error.code).toBe('INTEGRATION_NOT_OWNER');
    expect((await claim(AUTH_C, I_UNRESOLVED)).status).toBe(404);
  });

  it('claims once the connector is on file', async () => {
    await seedUnresolved({ poweredByProductId: P_BRIDGE });
    expect((await claim(AUTH_T, I_UNRESOLVED)).status).toBe(200);
  });

  it('is not triggered by another kind with no connector', async () => {
    await seedUnresolved({ mechanismKind: 'marketplace-app' });
    expect((await claim(AUTH_T, I_UNRESOLVED)).status).toBe(200);
  });

  it('holds under a race: a connector cleared between the read and the batch', async () => {
    await seedUnresolved({ poweredByProductId: P_BRIDGE });
    const racing = createClaimIntegrationHandler(
      racingFactory(t.factory, async (attempt) => {
        if (attempt > 1) return;
        await t.run(
          `UPDATE integrations SET powered_by_product_id = NULL WHERE id = ?`,
          I_UNRESOLVED,
        );
      }),
    );
    const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    a.onError(errorHandler());
    a.use('*', async (c, next) => {
      c.set('auth', AUTH_T);
      await next();
    });
    a.post('/api/vendor/integrations/:id/claim', racing);
    const res = await a.request(
      `/api/vendor/integrations/${I_UNRESOLVED}/claim`,
      { method: 'POST' },
      TEST_ENV,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(409);
    expect(((await res.json()) as JsonBody).error.code).toBe('INTEGRATION_CONNECTOR_UNRESOLVED');
    expect((await row(I_UNRESOLVED)).claimedAt).toBeNull();
    expect(await claimAudits()).toHaveLength(0);
  });
});

describe('POST /api/vendor/integrations/:id/claim — evidenced pairs (AECI-1089)', () => {
  const pair = async (id: string) =>
    (await t.db.query.connectorEvidencedPairs.findFirst({
      where: eq(connectorEvidencedPairs.id, id),
    }))!;

  it('lets an entitled third-party owner claim its evidenced pair', async () => {
    const before = (await pair(E_THIRD)).updatedAt;
    const res = await claim(entitled(AUTH_T), E_THIRD);
    expect(res.status).toBe(200);
    expect(() => ClaimIntegrationResponseSchema.parse(res.body)).not.toThrow();
    expect(res.body.integration).toMatchObject({ id: E_THIRD, owner_vendor_id: VENDOR_T });
    const after = await pair(E_THIRD);
    expect(after.claimedAt).toBe(res.body.integration.claimed_at);
    expect(after.maintainedBy).toBe('vendor');
    expect(after.lastReviewedAt).toBe(res.body.integration.claimed_at);
    // The claim moves `updated_at`, which is what the §2.2 cursor reads.
    expect(after.updatedAt >= before).toBe(true);
    expect(after.builtByVendorId).toBe(VENDOR_T);
    expect(after.origin).toBe('aeci');
    // It is written to the pair's table, not to `integrations`.
    expect(
      await t.db.query.integrations.findFirst({ where: eq(integrations.id, E_THIRD) }),
    ).toBeUndefined();
  });

  it('writes the audit row on the pair entity, in the same batch', async () => {
    await claim(entitled(AUTH_T), E_THIRD);
    const [audit] = await claimAudits();
    expect(audit).toMatchObject({
      actorId: AUTH_T.userId,
      entityType: 'connector_evidenced_pair',
      entityId: E_THIRD,
    });
    expect(audit!.beforeState).toMatchObject({ claimed_at: null, maintained_by: 'aeci' });
    expect(audit!.metadata).toMatchObject({
      reason: 'owner-claim',
      maintenanceTransfer: true,
      connectorPowered: true,
      anchor: 'evidenced_pair',
    });
  });

  it('notifies both endpoint vendors and never the connector product’s vendor', async () => {
    await claim(entitled(AUTH_T), E_THIRD);
    const rows = await notificationRows();
    expect(rows.map((r) => (r.metadata as { vendorId: string }).vendorId).sort()).toEqual(
      [VENDOR_A, VENDOR_B].sort(),
    );
    // The notification names the pair's table, as the claim's own audit row does.
    for (const r of rows) {
      expect(r).toMatchObject({ entityType: 'connector_evidenced_pair', entityId: E_THIRD });
    }
    expect(rows[0]!.metadata).toMatchObject({
      kind: 'integration_claim',
      integrationId: E_THIRD,
      ownerVendorId: VENDOR_T,
      integrationName: 'Revit and MicroStation via Bridge',
      pairSlugs: ['microstation', 'revit'],
    });
  });

  it('purges the pair page, both endpoint pages and the connector page', async () => {
    const res = await claim(entitled(AUTH_T), E_THIRD);
    expect(res.send).toHaveBeenCalledWith({
      tags: ['pair:microstation__revit', 'product:revit', 'product:microstation', 'product:bridge'],
      source: 'vendor',
    });
  });

  it('lets an entitled endpoint-vendor owner claim, notifying only the other side', async () => {
    const res = await claim(entitled(AUTH_A), E_ENDPOINT);
    expect(res.status).toBe(200);
    const recipients = (await notificationRows()).map(
      (r) => (r.metadata as { vendorId: string }).vendorId,
    );
    expect(recipients).toEqual([VENDOR_C]);
  });

  it('lets a Free-plan owner claim it, with its audit row (AECI-1663)', async () => {
    const res = await claim(AUTH_T, E_THIRD);
    expect(res.status).toBe(200);
    expect((await pair(E_THIRD)).claimedAt).toBe(res.body.integration.claimed_at);
    const [audit] = await claimAudits();
    expect(audit).toMatchObject({ entityType: 'connector_evidenced_pair', entityId: E_THIRD });
  });

  it('answers an endpoint vendor that is not the owner with 403, entitled or not', async () => {
    for (const auth of [AUTH_A, entitled(AUTH_A), AUTH_B]) {
      const res = await claim(auth, E_THIRD);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('INTEGRATION_NOT_OWNER');
    }
    expect(await auditRows()).toHaveLength(0);
  });

  it('answers 409 INTEGRATION_OWNER_UNKNOWN to an endpoint vendor when nobody is on file', async () => {
    const res = await claim(entitled(AUTH_C), E_NO_OWNER);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_OWNER_UNKNOWN');
  });

  it('answers the unknown-id 404 to a vendor holding neither endpoint, the connector vendor included', async () => {
    const unknown = await claim(entitled(AUTH_T), uuid(998));
    // T holds BRIDGE, the connector, but neither endpoint of these two pairs.
    for (const id of [E_ENDPOINT, E_NO_OWNER]) {
      const hidden = await claim(entitled(AUTH_T), id);
      expect(hidden.status).toBe(404);
      expect(hidden.body.error.code).toBe(unknown.body.error.code);
    }
    // A vendor holding nothing on the pair learns nothing either.
    expect((await claim(entitled(AUTH_C), E_THIRD)).status).toBe(404);
    expect(await auditRows()).toHaveLength(0);
  });

  it('refuses a second claim with 409 and writes nothing', async () => {
    await claim(entitled(AUTH_T), E_THIRD);
    const before = (await auditRows()).length;
    const res = await claim(entitled(AUTH_T), E_THIRD);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_ALREADY_CLAIMED');
    expect(await auditRows()).toHaveLength(before);
  });

  it('lets exactly one of two racing claims win, and the loser writes nothing', async () => {
    const [first, second] = await Promise.all([
      claim(entitled(AUTH_T), E_THIRD),
      claim(entitled(AUTH_T), E_THIRD),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    expect(await claimAudits()).toHaveLength(1);
    expect(await notificationRows()).toHaveLength(2);
  });

  it('refuses the old owner when promote re-pointed the pair’s owner before the batch ran', async () => {
    const racing = createClaimIntegrationHandler(
      racingFactory(t.factory, async (attempt) => {
        if (attempt > 1) return;
        await t.run(
          `UPDATE connector_evidenced_pairs SET built_by_vendor_id = ? WHERE id = ?`,
          VENDOR_A,
          E_THIRD,
        );
      }),
    );
    const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    a.onError(errorHandler());
    a.use('*', async (c, next) => {
      c.set('auth', entitled(AUTH_T));
      await next();
    });
    a.post('/api/vendor/integrations/:id/claim', racing);
    const res = await a.request(
      `/api/vendor/integrations/${E_THIRD}/claim`,
      { method: 'POST' },
      TEST_ENV,
      fakeExecutionContext(),
    );
    // T no longer owns it and holds neither endpoint, so the re-read answers 404.
    expect(res.status).toBe(404);
    expect((await pair(E_THIRD)).claimedAt).toBeNull();
    expect(await claimAudits()).toHaveLength(0);
  });

  it('answers 409 INTEGRATION_CHANGED_WHILE_SAVING when promote moved the row to the other table mid-claim', async () => {
    // The owner reads I_POWERED in `integrations`; before the batch runs, a promote
    // de-routes it into `connector_evidenced_pairs` under the same id. The guarded
    // UPDATE aims at the old table and matches nothing. The re-read finds an
    // unclaimed pair the caller owns, so there is nothing to refuse, and it must not
    // answer "already claimed".
    const racing = createClaimIntegrationHandler(
      racingFactory(t.factory, async (attempt) => {
        if (attempt > 1) return;
        await t.run(`DELETE FROM integrations WHERE id = ?`, I_POWERED);
        await t.run(
          `INSERT INTO connector_evidenced_pairs (id, connector_product_id, product_a_id, product_b_id, built_by_vendor_id, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
          I_POWERED,
          P_BRIDGE,
          P_SOURCE,
          P_CONNECTOR,
          VENDOR_B,
        );
      }),
    );
    const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    a.onError(errorHandler());
    a.use('*', async (c, next) => {
      c.set('auth', entitled(AUTH_B));
      await next();
    });
    a.post('/api/vendor/integrations/:id/claim', racing);
    const res = await a.request(
      `/api/vendor/integrations/${I_POWERED}/claim`,
      { method: 'POST' },
      TEST_ENV,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(409);
    expect(((await res.json()) as JsonBody).error.code).toBe('INTEGRATION_CHANGED_WHILE_SAVING');
    expect((await pair(I_POWERED)).claimedAt).toBeNull();
    expect(await auditRows()).toHaveLength(0);
  });
});

describe('contest routing once claimed (the isIntegrationClaimed stub, replaced)', () => {
  it('routes a content contest to the owner and an owner contest to AECi', async () => {
    await claim(AUTH_B, I_MAIN);
    const claimed = await row(I_MAIN);
    expect(routeContest(claimed, 'listing_url').routedTo).toBe('owner');
    expect(routeContest(claimed, 'owner').routedTo).toBe('aeci');
    // An unclaimed row with an owner on file still routes to AECi.
    expect(routeContest(await row(I_THIRD_PARTY), 'listing_url').routedTo).toBe('aeci');
  });
});

// AECI-1186: search-engine submission is a Managed-only benefit. A Free seat's
// claim still commits; it buffers nothing into either re-crawl queue.
describe('re-crawl plan gate (AECI-1186)', () => {
  beforeEach(() => {
    callEnv = { INDEXNOW_KEY: 'test-key', PUBLIC_SITE_URL: 'https://www.aecintegrations.com' };
  });

  it("leaves no row in either queue after a Free seat's claim", async () => {
    const res = await claim(AUTH_B, I_MAIN);
    expect(res.status).toBe(200);
    expect(await t.db.select().from(indexnowQueue)).toHaveLength(0);
    expect(await t.db.select().from(gscRecrawlQueue)).toHaveLength(0);
  });

  it("buffers an entitled seat's claim into both queues", async () => {
    // Per product since the 2026-10-14 ruling: the claimant's endpoint holds the license.
    const res = await claim({ ...entitled(AUTH_B), licensedProductIds: [P_TARGET] }, I_MAIN);
    expect(res.status).toBe(200);
    expect((await t.db.select().from(indexnowQueue)).length).toBeGreaterThan(0);
    expect((await t.db.select().from(gscRecrawlQueue)).length).toBeGreaterThan(0);
    // AECI-1184: a cause per queued URL, naming the claimant's own endpoint.
    await expectVendorCauses(t, VENDOR_B);
    // AECI-1376: read before the batch, so the claim row records the endpoint as Managed.
    expect(await productTiers('integration.claimed')).toEqual(['verified']);
  });

  it('records the endpoint as Free when the license is on another product (AECI-1376)', async () => {
    const res = await claim({ ...entitled(AUTH_B), licensedProductIds: [P_CONNECTOR] }, I_MAIN);
    expect(res.status).toBe(200);
    expect(await t.db.select().from(indexnowQueue)).toHaveLength(0);
    expect(await productTiers('integration.claimed')).toEqual(['none']);
  });
});

/** AECI-1376: the cause product's plan on the audit rows written for `action`. */
async function productTiers(action: string) {
  const rows = await t.db
    .select({ tier: auditLog.productTier })
    .from(auditLog)
    .where(eq(auditLog.action, action));
  return rows.map((r) => r.tier);
}
