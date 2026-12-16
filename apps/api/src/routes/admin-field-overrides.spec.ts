/**
 * The AECi field correction with a lock (AECI-1237, ADR 0039, §11d.5).
 *
 *   POST /api/admin/field-overrides, POST /api/admin/field-overrides/:id/lift,
 *   GET  /api/admin/vendors/:id/field-overrides
 *
 * and the lock's effect on every vendor writer: the profile and product PATCH, the
 * integration PATCH on both anchor tables, and the contest submit and owner accept.
 *
 * Real migrations on in-memory SQLite with `db.batch` shimmed onto one transaction,
 * so the lock row, the column write, the audit row and the notice commit or roll back
 * together, and the partial unique index and the sentinels run for real.
 */

import {
  AdminFieldOverrideResponseSchema,
  AdminFieldOverridesResponseSchema,
  AdminVendorProductsResponseSchema,
  ListVendorIntegrationsResponseSchema,
  ListVendorNotificationsResponseSchema,
  VendorMeResponseSchema,
} from '@aeci/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  auditLog,
  connectorEvidencedPairs,
  fieldOverrides,
  integrationFieldChallenges,
  integrations,
  productAudiences,
  productCategories,
  productDataObjects,
  productExtensions,
  productTrades,
  productVendors,
  products,
  profiles,
  taxonomyAudiences,
  taxonomyCategories,
  taxonomyDataObjects,
  taxonomyTrades,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import { NOTIFICATION_SENT_ACTION } from '../lib/attestation-notify';
import type { AuthzVariables } from '../lib/authz';
import type { DbFactory } from '../lib/handler-utils';
import { makeTestDb, type TestDb } from '../test/d1';
import { TEST_ENV, fakeExecutionContext } from '../test/helpers';
import {
  createAdminVendorFieldOverridesHandler,
  createLiftFieldOverrideHandler,
  createSetFieldOverrideHandler,
} from './admin-field-overrides';
import { createAdminVendorProductsHandler } from './admin-vendors';
import { correctionRecordInsert, RECORD_ONLY_LIFT_REASON } from '../lib/field-overrides';
import {
  createUpdateVendorProductHandler,
  createUpdateVendorProfileHandler,
  createVendorMeHandler,
} from './vendor';
import { createListVendorIntegrationsHandler } from './vendor-attestations';
import { createDecideContestHandler, createSubmitContestHandler } from './vendor-contests';
import { createUpdateVendorIntegrationHandler } from './vendor-integration-edits';
import { createListVendorNotificationsHandler } from './vendor-notifications';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// A owns REVIT; B owns MICROSTATION, holds I_MAIN (claimed) and PAIR (claimed).
// A and B own their records (`owned_at`, AECI-1415). C owns ORPHAN but is not owned,
// so nothing of C's is vendor-held.
const VENDOR_A = uuid(1);
const VENDOR_B = uuid(2);
const VENDOR_C = uuid(3);
const P_REVIT = uuid(10);
const P_MICRO = uuid(11);
const P_CONN = uuid(12);
const P_ORPHAN = uuid(13);
const I_MAIN = uuid(20);
const I_UNCLAIMED = uuid(21);
const PAIR = uuid(30);
const CONTEST = uuid(40);
const CLAIMED_AT = '2026-09-01T00:00:00.000Z';
const REASON = 'The number on file reaches a different company.';
const SOURCE_URL = 'https://example.com/registry-extract';
const NOTE = 'Checked against the company register on 2026-10-03.';

type Auth = AuthzVariables['auth'];
const ADMIN: Auth = {
  userId: uuid(90),
  email: 'admin@aeci.test',
  role: 'admin',
  vendorId: null,
  entitlementTier: 'unclaimed',
  entitlement: null,
};
const seat = (n: number, vendorId: string): Auth =>
  ({
    userId: uuid(100 + n),
    email: `seat${n}@example.test`,
    role: 'vendor_admin',
    vendorId,
    entitlementTier: 'verified',
    entitlement: { status: 'active', periodEnd: null },
  }) as Auth;
const AUTH_A = seat(1, VENDOR_A);
const AUTH_B = seat(2, VENDOR_B);

let t: TestDb;
let factory: DbFactory;

beforeEach(async () => {
  t = await makeTestDb();
  factory = t.factory;
  await t.db.insert(vendors).values([
    {
      id: VENDOR_A,
      slug: 'autodesk',
      companyName: 'Autodesk',
      phoneNumber: '+1 555 0000',
      ownedAt: CLAIMED_AT,
    },
    { id: VENDOR_B, slug: 'bentley', companyName: 'Bentley', ownedAt: CLAIMED_AT },
    { id: VENDOR_C, slug: 'nobody', companyName: 'Nobody', phoneNumber: '+1 555 0001' },
  ]);
  await t.db.insert(products).values([
    { id: P_REVIT, slug: 'revit', name: 'Revit', website: 'https://revit.example' },
    { id: P_MICRO, slug: 'microstation', name: 'MicroStation' },
    { id: P_CONN, slug: 'agave', name: 'Agave', productRole: 'connector' },
    { id: P_ORPHAN, slug: 'orphan', name: 'Orphan' },
  ]);
  await t.db.insert(productVendors).values([
    { productId: P_REVIT, vendorId: VENDOR_A, isPrimary: true },
    { productId: P_MICRO, vendorId: VENDOR_B, isPrimary: true },
    { productId: P_ORPHAN, vendorId: VENDOR_C, isPrimary: true },
  ]);
  await t.db.insert(integrations).values([
    {
      id: I_MAIN,
      name: 'Revit for MicroStation',
      sourceProductId: P_REVIT,
      targetProductId: P_MICRO,
      mechanismKind: 'native',
      docsUrl: 'https://docs.example/old',
      builtByVendorId: VENDOR_B,
      claimedAt: CLAIMED_AT,
      maintainedBy: 'vendor',
    },
    {
      id: I_UNCLAIMED,
      name: 'Curated',
      sourceProductId: P_REVIT,
      targetProductId: P_MICRO,
      builtByVendorId: VENDOR_B,
    },
  ]);
  await t.db.insert(connectorEvidencedPairs).values({
    id: PAIR,
    connectorProductId: P_CONN,
    productAId: P_REVIT,
    productBId: P_MICRO,
    name: 'Revit and MicroStation via Agave',
    direction: 'a_to_b',
    builtByVendorId: VENDOR_B,
    claimedAt: CLAIMED_AT,
  });
  await t.db.insert(profiles).values([
    { id: ADMIN.userId, role: 'admin' },
    ...[AUTH_A, AUTH_B].map((auth) => ({
      id: auth.userId,
      role: 'vendor_admin',
      vendorId: auth.vendorId,
    })),
  ]);
});
afterEach(() => t.dispose());

function app(auth: Auth) {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  a.post('/api/admin/field-overrides', createSetFieldOverrideHandler(factory));
  a.post('/api/admin/field-overrides/:id/lift', createLiftFieldOverrideHandler(factory));
  a.get('/api/admin/vendors/:id/field-overrides', createAdminVendorFieldOverridesHandler(factory));
  a.get('/api/admin/vendors/:id/products', createAdminVendorProductsHandler(factory));
  a.get('/api/vendor/me', createVendorMeHandler(factory));
  a.patch('/api/vendor/profile', createUpdateVendorProfileHandler(factory));
  a.patch('/api/vendor/products/:id', createUpdateVendorProductHandler(factory));
  a.patch('/api/vendor/integrations/:id', createUpdateVendorIntegrationHandler(factory));
  a.get('/api/vendor/integrations', createListVendorIntegrationsHandler(factory));
  a.get('/api/vendor/notifications', createListVendorNotificationsHandler(factory));
  a.post('/api/vendor/integrations/:id/contests', createSubmitContestHandler(factory));
  a.post('/api/vendor/contests/:id/decision', createDecideContestHandler(factory));
  return a;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonBody = Record<string, any>;

async function call(
  auth: Auth,
  path: string,
  method: 'GET' | 'POST' | 'PATCH' = 'POST',
  body?: unknown,
): Promise<{ status: number; body: JsonBody; send: ReturnType<typeof vi.fn> }> {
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
  return { status: res.status, body: (await res.json()) as JsonBody, send };
}

const correct = (body: Record<string, unknown>) =>
  call(ADMIN, '/api/admin/field-overrides', 'POST', {
    reason: REASON,
    sourceUrl: SOURCE_URL,
    ...body,
  });
const lift = (id: string, reason = 'The vendor sent the registry extract.') =>
  call(ADMIN, `/api/admin/field-overrides/${id}/lift`, 'POST', { reason });
const auditsFor = (action: string) =>
  t.db.select().from(auditLog).where(eq(auditLog.action, action));
const activeLocks = () => t.db.select().from(fieldOverrides).where(isNull(fieldOverrides.liftedAt));

describe('POST /api/admin/field-overrides', () => {
  it('stores the source and records it on the audit row (AECI-1614)', async () => {
    const res = await correct({
      entityType: 'vendor',
      entityId: VENDOR_A,
      field: 'phone_number',
      value: '+1 555 0100',
    });
    expect(res.status).toBe(201);
    expect(res.body.override.source_url).toBe(SOURCE_URL);
    expect((await activeLocks())[0]!.sourceUrl).toBe(SOURCE_URL);
    const [audit] = await auditsFor('vendor.field_overridden');
    expect(audit!.metadata).toMatchObject({ sourceUrl: SOURCE_URL });
  });

  it.each([
    ['missing', undefined],
    ['http', 'http://example.com/a'],
    ['a script URL', 'javascript:alert(1)'],
    ['too long', `https://example.com/${'a'.repeat(2048)}`],
  ])('refuses a correction whose source is %s, writing nothing', async (_label, sourceUrl) => {
    const res = await correct({
      entityType: 'vendor',
      entityId: VENDOR_A,
      field: 'phone_number',
      value: '+1 555 0100',
      sourceUrl,
    });
    expect(res.status).toBe(400);
    expect(await activeLocks()).toEqual([]);
  });

  it('never stamps an edit date: an AECi write is not a vendor write (AECI-1614)', async () => {
    await correct({
      entityType: 'product',
      entityId: P_REVIT,
      field: 'tool_integrations_url',
      value: 'https://example.com/integrations',
    });
    const product = await t.db.query.products.findFirst({ where: eq(products.id, P_REVIT) });
    expect(product).toMatchObject({
      descriptionEditedAt: null,
      usefulnessEditedAt: null,
      managedEditedAt: null,
    });
  });

  it('writes the column, the lock, the audit row and the notice, and purges', async () => {
    const res = await correct({
      entityType: 'vendor',
      entityId: VENDOR_A,
      field: 'phone_number',
      value: '+1 555 0100',
      internalNote: NOTE,
    });
    expect(res.status).toBe(201);
    expect(() => AdminFieldOverrideResponseSchema.parse(res.body)).not.toThrow();
    expect(res.body.override).toMatchObject({
      entity_type: 'vendor',
      field: 'phone_number',
      value: '+1 555 0100',
      vendor_id: VENDOR_A,
      lifted_at: null,
    });

    const vendor = await t.db.query.vendors.findFirst({ where: eq(vendors.id, VENDOR_A) });
    expect(vendor!.phoneNumber).toBe('+1 555 0100');
    // An AECi write: no maintenance transfer.
    expect(vendor!.maintainedBy).toBe('aeci');

    const [audit] = await auditsFor('vendor.field_overridden');
    expect(audit).toMatchObject({
      actorId: ADMIN.userId,
      entityType: 'vendor',
      entityId: VENDOR_A,
      vendorId: VENDOR_A,
      vendorTier: 'none',
      vendorEntitlementStatus: 'none',
      beforeState: { phone_number: '+1 555 0000' },
      afterState: { phone_number: '+1 555 0100' },
    });
    expect(audit!.metadata).toMatchObject({
      source: 'admin-moderation',
      reason: REASON,
      reasonVisibility: 'vendor',
      internalNote: NOTE,
      overrideId: res.body.override.id,
    });

    const [notice] = await auditsFor(NOTIFICATION_SENT_ACTION);
    expect(notice).toMatchObject({ vendorId: VENDOR_A });
    expect(notice!.metadata).toMatchObject({
      kind: 'aeci_override',
      event: 'field_corrected',
      notificationId: 'portal-field-corrected-by-aeci',
      reason: REASON,
      value: '+1 555 0100',
    });
    expect(JSON.stringify(notice!.metadata)).not.toContain(NOTE);

    const feed = await call(AUTH_A, '/api/vendor/notifications', 'GET');
    expect(() => ListVendorNotificationsResponseSchema.parse(feed.body)).not.toThrow();
    expect(feed.body.notifications[0]).toMatchObject({
      kind: 'aeci_override',
      event: 'field_corrected',
      field: 'phone_number',
      value: '+1 555 0100',
      reason: REASON,
      record_subject: { type: 'vendor', slug: 'autodesk', name: 'Autodesk' },
    });

    expect(res.send).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'moderation', tags: ['vendor:autodesk'] }),
    );
  });

  it('corrects a product link and an integration field, naming the holder', async () => {
    const product = await correct({
      entityType: 'product',
      entityId: P_REVIT,
      field: 'website',
      value: 'https://www.autodesk.com/revit',
    });
    expect(product.status).toBe(201);
    const [productAudit] = await auditsFor('product.field_overridden');
    expect(productAudit).toMatchObject({ vendorId: VENDOR_A, productId: P_REVIT });

    const edge = await correct({
      entityType: 'integration',
      entityId: I_MAIN,
      field: 'direction',
      value: 'b_to_a',
    });
    expect(edge.status).toBe(201);
    const row = await t.db.query.integrations.findFirst({ where: eq(integrations.id, I_MAIN) });
    expect(row!.direction).toBe('b_to_a');
    const [edgeAudit] = await auditsFor('integration.field_overridden');
    expect(edgeAudit).toMatchObject({ vendorId: VENDOR_B, entityType: 'integration' });
    expect(edge.send).toHaveBeenCalledWith(
      expect.objectContaining({
        tags: expect.arrayContaining(['product:revit', 'product:microstation']),
      }),
    );
  });

  it('clears the source and keeps public_private in step on a company fact (AECI-1310)', async () => {
    const res = await correct({
      entityType: 'vendor',
      entityId: VENDOR_A,
      field: 'ownership_type',
      value: 'nonprofit',
    });
    expect(res.status).toBe(201);
    const row = await t.db.query.vendors.findFirst({ where: eq(vendors.id, VENDOR_A) });
    expect(row).toMatchObject({
      ownershipType: 'nonprofit',
      publicPrivate: 'private',
      publicPrivateSourceUrl: null,
    });
    expect(row!.publicPrivateCheckedAt).not.toBeNull();
  });

  it('refuses a record no vendor holds, a field off the list and a bad value', async () => {
    const unheldVendor = await correct({
      entityType: 'vendor',
      entityId: VENDOR_C,
      field: 'phone_number',
      value: '+1 555 0102',
    });
    expect(unheldVendor.status).toBe(409);
    expect(unheldVendor.body.error.code).toBe('FIELD_OVERRIDE_NOT_VENDOR_HELD');
    const unheldEdge = await correct({
      entityType: 'integration',
      entityId: I_UNCLAIMED,
      field: 'name',
      value: 'Renamed',
    });
    expect(unheldEdge.body.error.code).toBe('FIELD_OVERRIDE_NOT_VENDOR_HELD');

    const offList = await correct({
      entityType: 'vendor',
      entityId: VENDOR_A,
      field: 'description',
      value: 'Anything',
    });
    expect(offList.status).toBe(400);
    expect(offList.body.error.field).toBe('field');

    const pairKind = await correct({
      entityType: 'connector_evidenced_pair',
      entityId: PAIR,
      field: 'mechanism_kind',
      value: 'native',
    });
    expect(pairKind.status).toBe(400);

    const badValue = await correct({
      entityType: 'product',
      entityId: P_REVIT,
      field: 'website',
      value: 'not a url',
    });
    expect(badValue.status).toBe(400);
    expect(badValue.body.error.field).toBe('value');

    const noReason = await call(ADMIN, '/api/admin/field-overrides', 'POST', {
      entityType: 'vendor',
      entityId: VENDOR_A,
      field: 'phone_number',
      value: '+1 555 0100',
    });
    expect(noReason.status).toBe(400);
    expect(await activeLocks()).toEqual([]);
    expect(await auditsFor(NOTIFICATION_SENT_ACTION)).toEqual([]);
  });

  it('refuses a second correction while a lock stands', async () => {
    const body = {
      entityType: 'vendor',
      entityId: VENDOR_A,
      field: 'phone_number',
      value: '+1 555 0100',
    };
    expect((await correct(body)).status).toBe(201);
    const again = await correct({ ...body, value: '+1 555 0200' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('FIELD_OVERRIDE_ACTIVE');
    const vendor = await t.db.query.vendors.findFirst({ where: eq(vendors.id, VENDOR_A) });
    expect(vendor!.phoneNumber).toBe('+1 555 0100');
  });

  it('writes nothing when a racing lock lands between the read and the batch', async () => {
    // The column write and the audit row ride the lock insert's batch: when the
    // partial unique index refuses the lock, none of them commit.
    factory = (env) => {
      const handle = t.factory(env);
      const batch = handle.db.batch.bind(handle.db);
      handle.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
        await t.db.insert(fieldOverrides).values({
          entityType: 'vendor',
          entityId: VENDOR_A,
          field: 'phone_number',
          value: '+1 555 0300',
          reason: 'racing',
          setAt: CLAIMED_AT,
        });
        return batch(stmts);
      }) as unknown as typeof handle.db.batch;
      return handle;
    };
    const res = await correct({
      entityType: 'vendor',
      entityId: VENDOR_A,
      field: 'phone_number',
      value: '+1 555 0100',
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('FIELD_OVERRIDE_ACTIVE');
    const vendor = await t.db.query.vendors.findFirst({ where: eq(vendors.id, VENDOR_A) });
    expect(vendor!.phoneNumber).toBe('+1 555 0000');
    expect(await auditsFor('vendor.field_overridden')).toEqual([]);
    expect(await auditsFor(NOTIFICATION_SENT_ACTION)).toEqual([]);
  });
});

describe('the lock on vendor writes', () => {
  it('refuses a profile edit of the locked field, and drops one that resends it', async () => {
    await correct({
      entityType: 'vendor',
      entityId: VENDOR_A,
      field: 'phone_number',
      value: '+1 555 0100',
    });
    const refused = await call(AUTH_A, '/api/vendor/profile', 'PATCH', {
      phone_number: '+1 555 9999',
      headquarters: 'San Francisco',
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('FIELD_LOCKED_BY_AECI');
    expect(refused.body.error.details).toEqual({ fields: ['phone_number'] });
    const unchanged = await t.db.query.vendors.findFirst({ where: eq(vendors.id, VENDOR_A) });
    expect(unchanged!.headquarters).toBeNull();

    const resent = await call(AUTH_A, '/api/vendor/profile', 'PATCH', {
      phone_number: '+1 555 0100',
      headquarters: 'San Francisco',
    });
    expect(resent.status).toBe(200);
    expect(resent.body.vendor.locked_fields).toEqual([
      expect.objectContaining({ field: 'phone_number', reason: REASON }),
    ]);
    const [edit] = await auditsFor('vendor.updated');
    expect((edit!.metadata as { fields: string[] }).fields).toEqual(['headquarters']);
  });

  it('refuses a product edit of a locked link and shows the lock on /me', async () => {
    await correct({
      entityType: 'product',
      entityId: P_REVIT,
      field: 'website',
      value: 'https://www.autodesk.com/revit',
    });
    const refused = await call(AUTH_A, `/api/vendor/products/${P_REVIT}`, 'PATCH', {
      website: 'https://revit.example',
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('FIELD_LOCKED_BY_AECI');

    const me = await call(AUTH_A, '/api/vendor/me', 'GET');
    expect(() => VendorMeResponseSchema.parse(me.body)).not.toThrow();
    expect(me.body.vendor.locked_fields).toEqual([]);
    expect(me.body.products[0].locked_fields).toEqual([
      expect.objectContaining({ field: 'website', reason: REASON }),
    ]);
  });

  it('refuses an owner edit of a locked integration field, on both anchor tables', async () => {
    await correct({
      entityType: 'integration',
      entityId: I_MAIN,
      field: 'docs_url',
      value: 'https://docs.example/new',
    });
    const edge = await call(AUTH_B, `/api/vendor/integrations/${I_MAIN}`, 'PATCH', {
      docs_url: 'https://docs.example/mine',
    });
    expect(edge.status).toBe(409);
    expect(edge.body.error.code).toBe('FIELD_LOCKED_BY_AECI');
    // Another field still saves.
    const other = await call(AUTH_B, `/api/vendor/integrations/${I_MAIN}`, 'PATCH', {
      maturity: 'GA',
    });
    expect(other.status).toBe(200);

    await correct({
      entityType: 'connector_evidenced_pair',
      entityId: PAIR,
      field: 'name',
      value: 'Revit and MicroStation through Agave',
    });
    const pair = await call(AUTH_B, `/api/vendor/integrations/${PAIR}`, 'PATCH', {
      name: 'Something else',
    });
    expect(pair.status).toBe(409);
    expect(pair.body.error.code).toBe('FIELD_LOCKED_BY_AECI');

    const list = await call(AUTH_B, '/api/vendor/integrations', 'GET');
    expect(() => ListVendorIntegrationsResponseSchema.parse(list.body)).not.toThrow();
    const entry = list.body.integrations.find((i: JsonBody) => i.id === I_MAIN);
    expect(entry.locked_fields).toEqual([expect.objectContaining({ field: 'docs_url' })]);
    const owned = list.body.owned.find((i: JsonBody) => i.id === PAIR);
    expect(owned.locked_fields).toEqual([expect.objectContaining({ field: 'name' })]);
  });

  it('aborts a vendor save when the lock lands between its read and its batch', async () => {
    factory = (env) => {
      const handle = t.factory(env);
      const batch = handle.db.batch.bind(handle.db);
      handle.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
        await t.db.insert(fieldOverrides).values({
          entityType: 'vendor',
          entityId: VENDOR_A,
          field: 'phone_number',
          value: '+1 555 0100',
          reason: REASON,
          setAt: CLAIMED_AT,
        });
        return batch(stmts);
      }) as unknown as typeof handle.db.batch;
      return handle;
    };
    const res = await call(AUTH_A, '/api/vendor/profile', 'PATCH', { phone_number: '+1 555 9999' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('FIELD_LOCKED_BY_AECI');
    const vendor = await t.db.query.vendors.findFirst({ where: eq(vendors.id, VENDOR_A) });
    expect(vendor!.phoneNumber).toBe('+1 555 0000');
  });

  it('refuses a contest on a locked field, and an owner accept that would write one', async () => {
    await t.db.insert(integrationFieldChallenges).values({
      id: CONTEST,
      integrationId: I_MAIN,
      field: 'docs_url',
      currentValue: 'https://docs.example/old',
      proposedValue: 'https://docs.example/contested',
      reason: 'The docs moved.',
      submitterVendorId: VENDOR_A,
      routedTo: 'owner',
      ownerVendorId: VENDOR_B,
    });
    await correct({
      entityType: 'integration',
      entityId: I_MAIN,
      field: 'docs_url',
      value: 'https://docs.example/new',
    });

    const accept = await call(AUTH_B, `/api/vendor/contests/${CONTEST}/decision`, 'POST', {
      decision: 'accept',
    });
    expect(accept.status).toBe(409);
    expect(accept.body.error.code).toBe('FIELD_LOCKED_BY_AECI');
    const contest = await t.db.query.integrationFieldChallenges.findFirst({
      where: eq(integrationFieldChallenges.id, CONTEST),
    });
    expect(contest!.status).toBe('open');

    const submit = await call(AUTH_A, `/api/vendor/integrations/${I_MAIN}/contests`, 'POST', {
      field: 'docs_url',
      proposed_value: 'https://docs.example/other',
      reason: 'Still wrong.',
    });
    expect(submit.status).toBe(409);
    expect(submit.body.error.code).toBe('FIELD_LOCKED_BY_AECI');
  });
});

describe('POST /api/admin/field-overrides/:id/lift', () => {
  it('lifts the lock with a reason, tells the vendor, and the vendor can edit again', async () => {
    const set = await correct({
      entityType: 'vendor',
      entityId: VENDOR_A,
      field: 'phone_number',
      value: '+1 555 0100',
    });
    const res = await lift(set.body.override.id);
    expect(res.status).toBe(200);
    expect(res.body.override).toMatchObject({
      lifted_by: ADMIN.userId,
      lift_reason: 'The vendor sent the registry extract.',
    });
    // The column keeps AECi's value.
    const vendor = await t.db.query.vendors.findFirst({ where: eq(vendors.id, VENDOR_A) });
    expect(vendor!.phoneNumber).toBe('+1 555 0100');

    const [audit] = await auditsFor('vendor.override_lifted');
    expect(audit).toMatchObject({ vendorId: VENDOR_A, actorId: ADMIN.userId });
    expect(audit!.metadata).toMatchObject({
      reason: 'The vendor sent the registry extract.',
      reasonVisibility: 'vendor',
    });
    const feed = await call(AUTH_A, '/api/vendor/notifications', 'GET');
    expect(feed.body.notifications[0]).toMatchObject({
      event: 'field_lock_lifted',
      field: 'phone_number',
      value: null,
    });

    const edit = await call(AUTH_A, '/api/vendor/profile', 'PATCH', {
      phone_number: '+1 555 9999',
    });
    expect(edit.status).toBe(200);
    expect(edit.body.vendor.locked_fields).toEqual([]);

    const again = await lift(set.body.override.id);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('FIELD_OVERRIDE_LIFTED');

    // And the field can be locked again, under a new row.
    const relock = await correct({
      entityType: 'vendor',
      entityId: VENDOR_A,
      field: 'phone_number',
      value: '+1 555 0100',
    });
    expect(relock.status).toBe(201);
    const rows = await t.db
      .select()
      .from(fieldOverrides)
      .where(and(eq(fieldOverrides.entityId, VENDOR_A), eq(fieldOverrides.field, 'phone_number')));
    expect(rows).toHaveLength(2);
  });

  it('answers 404 for an unknown lock', async () => {
    const res = await lift(uuid(999));
    expect(res.status).toBe(404);
  });
});

// AECI-1628 (ADR 0039 amendment 2026-11-09): the contest accept and the logo overwrite
// record a correction as a row born lifted. It must caption, never lock.
describe('a record-only correction is not a lock (AECI-1628)', () => {
  const record = (entityType: 'integration' | 'vendor', entityId: string, field: string) =>
    t.db.batch([
      correctionRecordInsert(t.db, {
        id: uuid(500),
        entityType,
        entityId,
        field,
        value: 'https://docs.example/aeci',
        sourceUrl: SOURCE_URL,
        reason: REASON,
        vendorId: VENDOR_B,
        actorId: ADMIN.userId,
        at: '2026-11-09T00:00:00.000Z',
      }),
    ]);

  it('is born lifted, with the record-only marker', async () => {
    await record('integration', I_MAIN, 'docs_url');
    const [row] = await t.db.select().from(fieldOverrides);
    expect(row).toMatchObject({
      setAt: '2026-11-09T00:00:00.000Z',
      liftedAt: '2026-11-09T00:00:00.000Z',
      setBy: ADMIN.userId,
      liftedBy: ADMIN.userId,
      liftReason: RECORD_ONLY_LIFT_REASON,
      sourceUrl: SOURCE_URL,
      vendorId: VENDOR_B,
    });
    expect(await activeLocks()).toEqual([]);
  });

  it('lets the owner edit the field, and lists no locked field', async () => {
    await record('integration', I_MAIN, 'docs_url');
    const edit = await call(AUTH_B, `/api/vendor/integrations/${I_MAIN}`, 'PATCH', {
      docs_url: 'https://docs.example/mine',
    });
    expect(edit.status).toBe(200);
    const list = await call(AUTH_B, '/api/vendor/integrations', 'GET');
    const entry = list.body.integrations.find((i: JsonBody) => i.id === I_MAIN);
    expect(entry.locked_fields).toEqual([]);
  });

  it('cannot be lifted, and does not block a real lock on the same field', async () => {
    await record('integration', I_MAIN, 'docs_url');
    const res = await lift(uuid(500));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('FIELD_OVERRIDE_LIFTED');
    const lock = await correct({
      entityType: 'integration',
      entityId: I_MAIN,
      field: 'docs_url',
      value: 'https://docs.example/new',
    });
    expect(lock.status).toBe(201);
  });
});

describe('GET /api/admin/vendors/:id/field-overrides', () => {
  it("lists the vendor's active locks across its records, with names", async () => {
    await correct({ entityType: 'vendor', entityId: VENDOR_B, field: 'x_url', value: null });
    await correct({
      entityType: 'integration',
      entityId: I_MAIN,
      field: 'maturity',
      value: 'beta',
    });
    const res = await call(ADMIN, `/api/admin/vendors/${VENDOR_B}/field-overrides`, 'GET');
    expect(res.status).toBe(200);
    expect(() => AdminFieldOverridesResponseSchema.parse(res.body)).not.toThrow();
    expect(
      res.body.overrides.map((o: JsonBody) => [o.entity_type, o.entity_name, o.field]).sort(),
    ).toEqual([
      ['integration', 'Revit for MicroStation', 'maturity'],
      ['vendor', 'Bentley', 'x_url'],
    ]);
    // Never another vendor's locks.
    const other = await call(ADMIN, `/api/admin/vendors/${VENDOR_A}/field-overrides`, 'GET');
    expect(other.body.overrides).toEqual([]);
  });
});

describe('a product facet lock (AECI-1382)', () => {
  const CAT_BIM = uuid(60);
  const CAT_STRUCT = uuid(61);
  const TRADE_MEP = uuid(70);
  const TRADE_STEEL = uuid(71);

  beforeEach(async () => {
    await t.db.insert(taxonomyCategories).values([
      { id: CAT_BIM, slug: 'bim', name: 'BIM' },
      { id: CAT_STRUCT, slug: 'structural', name: 'Structural design' },
    ]);
    await t.db.insert(taxonomyTrades).values([
      { id: TRADE_MEP, slug: 'mep', name: 'MEP', description: 'Mechanical, electrical, plumbing' },
      { id: TRADE_STEEL, slug: 'steel', name: 'Steel', description: 'Structural steel' },
    ]);
    await t.db.insert(productCategories).values({ productId: P_REVIT, categoryId: CAT_BIM });
    await t.db.insert(productTrades).values({ productId: P_REVIT, tradeId: TRADE_MEP });
    await t.db.update(products).set({ updatedAt: CLAIMED_AT }).where(eq(products.id, P_REVIT));
  });

  const categoriesOf = async (productId: string) =>
    (
      await t.db
        .select({ id: productCategories.categoryId })
        .from(productCategories)
        .where(eq(productCategories.productId, productId))
    )
      .map((r) => r.id)
      .sort();
  const lockCategories = (value: unknown) =>
    correct({ entityType: 'product', entityId: P_REVIT, field: 'category_slugs', value });

  it('does not stamp when a lock removes a usefulness group: AECi wrote it (AECI-1614)', async () => {
    await t.db
      .update(products)
      .set({
        usefulness: {
          audiences: [{ slug: 'architects', name: 'Architects', points: ['Point.'] }],
          phases: [],
        },
        usefulnessSource: 'vendor',
        usefulnessEditedAt: CLAIMED_AT,
      })
      .where(eq(products.id, P_REVIT));
    const res = await correct({
      entityType: 'product',
      entityId: P_REVIT,
      field: 'audience_slugs',
      value: [],
    });
    expect(res.status).toBe(201);
    const product = await t.db.query.products.findFirst({ where: eq(products.id, P_REVIT) });
    expect(product!.usefulness).toBeNull();
    expect(product!.usefulnessEditedAt).toBe(CLAIMED_AT);
    expect(product!.managedEditedAt).toBeNull();
  });

  it('rewrites the join, audits the sets, names the terms and purges the term pages', async () => {
    const res = await lockCategories(['structural', 'bim', 'bim']);
    expect(res.status).toBe(201);
    expect(() => AdminFieldOverrideResponseSchema.parse(res.body)).not.toThrow();
    expect(res.body.override).toMatchObject({
      field: 'category_slugs',
      value: ['bim', 'structural'],
    });
    expect(await categoriesOf(P_REVIT)).toEqual([CAT_BIM, CAT_STRUCT].sort());
    const product = await t.db.query.products.findFirst({ where: eq(products.id, P_REVIT) });
    // The nightly Algolia watermark reads `updated_at`. No maintenance transfer.
    expect(product!.updatedAt > CLAIMED_AT).toBe(true);
    expect(product!.maintainedBy).toBe('aeci');

    const [audit] = await auditsFor('product.field_overridden');
    expect(audit).toMatchObject({
      productId: P_REVIT,
      vendorId: VENDOR_A,
      beforeState: { category_slugs: ['bim'] },
      afterState: { category_slugs: ['bim', 'structural'] },
    });
    const [notice] = await auditsFor(NOTIFICATION_SENT_ACTION);
    expect(notice!.metadata).toMatchObject({
      field: 'category_slugs',
      value: 'BIM, Structural design',
    });
    const feed = await call(AUTH_A, '/api/vendor/notifications', 'GET');
    expect(() => ListVendorNotificationsResponseSchema.parse(feed.body)).not.toThrow();
    expect(feed.body.notifications[0]).toMatchObject({
      field: 'category_slugs',
      value: 'BIM, Structural design',
    });

    const tags = res.send.mock.calls.flatMap((c) => (c[0] as { tags?: string[] }).tags ?? []);
    expect(tags).toEqual(
      expect.arrayContaining([
        'product:revit',
        'index:products',
        'category:bim',
        'category:structural',
      ]),
    );
    // No trade changed, so the publication-gated surfaces stay cached.
    expect(tags).not.toContain('sitemap');
    expect(tags).not.toContain('index:trades');
  });

  it('clears a facet with [] and a trade change purges the gated surfaces', async () => {
    const res = await correct({
      entityType: 'product',
      entityId: P_REVIT,
      field: 'trade_slugs',
      value: [],
    });
    expect(res.status).toBe(201);
    expect(res.body.override.value).toEqual([]);
    const trades = await t.db
      .select()
      .from(productTrades)
      .where(eq(productTrades.productId, P_REVIT));
    expect(trades).toEqual([]);
    const [audit] = await auditsFor('product.field_overridden');
    expect(audit).toMatchObject({
      beforeState: { trade_slugs: ['mep'] },
      afterState: { trade_slugs: [] },
    });
    const [notice] = await auditsFor(NOTIFICATION_SENT_ACTION);
    expect((notice!.metadata as { value: unknown }).value).toBeNull();
    const tags = res.send.mock.calls.flatMap((c) => (c[0] as { tags?: string[] }).tags ?? []);
    expect(tags).toEqual(expect.arrayContaining(['trade:mep', 'index:trades', 'taxonomy']));
  });

  it('refuses an unknown slug, a scalar on a facet and an array on a link', async () => {
    const unknown = await lockCategories(['bim', 'no-such-term']);
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.field).toBe('value');
    const scalar = await lockCategories('bim');
    expect(scalar.status).toBe(400);
    expect(scalar.body.error.field).toBe('value');
    const arrayOnLink = await correct({
      entityType: 'product',
      entityId: P_REVIT,
      field: 'website',
      value: ['https://revit.example'],
    });
    expect(arrayOnLink.status).toBe(400);
    expect(arrayOnLink.body.error.field).toBe('value');
    expect(await activeLocks()).toEqual([]);
    expect(await categoriesOf(P_REVIT)).toEqual([CAT_BIM]);
  });

  it('refuses a facet lock on a product no vendor holds', async () => {
    const res = await correct({
      entityType: 'product',
      entityId: P_ORPHAN,
      field: 'category_slugs',
      value: ['bim'],
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('FIELD_OVERRIDE_NOT_VENDOR_HELD');
  });

  it('refuses a vendor PATCH that changes the set, and drops one that resends it', async () => {
    await lockCategories(['bim', 'structural']);
    const refused = await call(AUTH_A, `/api/vendor/products/${P_REVIT}`, 'PATCH', {
      category_slugs: ['bim'],
      description: 'A new description.',
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('FIELD_LOCKED_BY_AECI');
    expect(refused.body.error.details).toEqual({ fields: ['category_slugs'] });

    const resent = await call(AUTH_A, `/api/vendor/products/${P_REVIT}`, 'PATCH', {
      category_slugs: ['structural', 'bim'],
      description: 'A new description.',
    });
    expect(resent.status).toBe(200);
    expect(resent.body.product.category_slugs).toEqual(['bim', 'structural']);
    expect(resent.body.product.locked_fields).toEqual([
      expect.objectContaining({ field: 'category_slugs', reason: REASON }),
    ]);
    const [edit] = await auditsFor('product.updated');
    expect((edit!.metadata as { fields: string[] }).fields).toEqual(['description']);
    expect(edit!.afterState).not.toHaveProperty('category_slugs');
  });

  it('aborts a vendor facet save when the lock lands between its read and its batch', async () => {
    factory = (env) => {
      const handle = t.factory(env);
      const batch = handle.db.batch.bind(handle.db);
      // One-shot: the lock lands on the handler's first batch after its lock read. Since
      // AECI-2345 that is the relation read of the pre-write wave, so the write batch's
      // sentinel is what refuses the save.
      let landed = false;
      handle.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
        if (!landed) {
          landed = true;
          await t.db.insert(fieldOverrides).values({
            entityType: 'product',
            entityId: P_REVIT,
            field: 'category_slugs',
            value: ['bim'],
            reason: REASON,
            setAt: CLAIMED_AT,
          });
        }
        return batch(stmts);
      }) as unknown as typeof handle.db.batch;
      return handle;
    };
    const res = await call(AUTH_A, `/api/vendor/products/${P_REVIT}`, 'PATCH', {
      category_slugs: ['structural'],
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('FIELD_LOCKED_BY_AECI');
    expect(res.body.error.details).toEqual({ fields: ['category_slugs'] });
    expect(await categoriesOf(P_REVIT)).toEqual([CAT_BIM]);
  });

  it('keeps the set on a lift, and the vendor edits the facet again', async () => {
    const set = await lockCategories(['structural']);
    const lifted = await lift(set.body.override.id);
    expect(lifted.status).toBe(200);
    // A lift purges nothing and the join keeps AECi's set.
    expect(lifted.send).not.toHaveBeenCalled();
    expect(await categoriesOf(P_REVIT)).toEqual([CAT_STRUCT]);

    const edit = await call(AUTH_A, `/api/vendor/products/${P_REVIT}`, 'PATCH', {
      category_slugs: ['bim'],
    });
    expect(edit.status).toBe(200);
    expect(await categoriesOf(P_REVIT)).toEqual([CAT_BIM]);
  });

  it('drops the "How teams use it" points of a removed audience, and keeps the rest', async () => {
    const AUD_GC = uuid(80);
    const AUD_OWNER = uuid(81);
    await t.db.insert(taxonomyAudiences).values([
      { id: AUD_GC, slug: 'general-contractors', name: 'General contractors' },
      { id: AUD_OWNER, slug: 'owners', name: 'Owners' },
    ]);
    await t.db.insert(productAudiences).values([
      { productId: P_REVIT, audienceId: AUD_GC },
      { productId: P_REVIT, audienceId: AUD_OWNER },
    ]);
    const gc = {
      slug: 'general-contractors',
      name: 'General contractors',
      points: ['Clash checks'],
    };
    const owner = { slug: 'owners', name: 'Owners', points: ['Handover models'] };
    const phase = { slug: 'design', name: 'Design', points: ['Early massing'] };
    await t.db
      .update(products)
      .set({ usefulness: { audiences: [gc, owner], phases: [phase] }, usefulnessSource: 'vendor' })
      .where(eq(products.id, P_REVIT));

    const res = await correct({
      entityType: 'product',
      entityId: P_REVIT,
      field: 'audience_slugs',
      value: ['owners'],
    });
    expect(res.status).toBe(201);
    const product = await t.db.query.products.findFirst({ where: eq(products.id, P_REVIT) });
    expect(product!.usefulness).toEqual({ audiences: [owner], phases: [phase] });
    // What remains is still the vendor's text.
    expect(product!.usefulnessSource).toBe('vendor');
    const [audit] = await auditsFor('product.field_overridden');
    expect(audit).toMatchObject({
      beforeState: { usefulness: { audiences: [gc, owner], phases: [phase] } },
      afterState: { usefulness: { audiences: [owner], phases: [phase] } },
    });
  });

  it('clears "How teams use it" to null when the removal empties it', async () => {
    const AUD_GC = uuid(80);
    await t.db
      .insert(taxonomyAudiences)
      .values({ id: AUD_GC, slug: 'general-contractors', name: 'General contractors' });
    await t.db.insert(productAudiences).values({ productId: P_REVIT, audienceId: AUD_GC });
    const gc = {
      slug: 'general-contractors',
      name: 'General contractors',
      points: ['Clash checks'],
    };
    await t.db
      .update(products)
      .set({ usefulness: { audiences: [gc], phases: [] } })
      .where(eq(products.id, P_REVIT));
    const res = await correct({
      entityType: 'product',
      entityId: P_REVIT,
      field: 'audience_slugs',
      value: [],
    });
    expect(res.status).toBe(201);
    const product = await t.db.query.products.findFirst({ where: eq(products.id, P_REVIT) });
    expect(product!.usefulness).toBeNull();
  });

  it('leaves "How teams use it" alone on a category correction', async () => {
    const stored = {
      audiences: [{ slug: 'owners', name: 'Owners', points: ['Handover models'] }],
      phases: [],
    };
    await t.db.update(products).set({ usefulness: stored }).where(eq(products.id, P_REVIT));
    await lockCategories(['structural']);
    const product = await t.db.query.products.findFirst({ where: eq(products.id, P_REVIT) });
    expect(product!.usefulness).toEqual(stored);
    const [audit] = await auditsFor('product.field_overridden');
    expect(audit!.beforeState).not.toHaveProperty('usefulness');
  });

  it("lists each product's current term slugs on the admin product roster", async () => {
    const res = await call(ADMIN, `/api/admin/vendors/${VENDOR_A}/products`, 'GET');
    expect(res.status).toBe(200);
    expect(() => AdminVendorProductsResponseSchema.parse(res.body)).not.toThrow();
    expect(res.body.data[0]).toMatchObject({
      id: P_REVIT,
      category_slugs: ['bim'],
      audience_slugs: [],
      phase_slugs: [],
      trade_slugs: ['mep'],
    });
  });
});

describe('a product data list lock (AECI-2353)', () => {
  // Revit is a platform: Autodesk's module P_MODULE runs on it.
  const P_MODULE = uuid(14);
  const DO_PROJECTS = uuid(80);
  const DO_RFIS = uuid(81);
  const DO_SUBMITTALS = uuid(82);

  beforeEach(async () => {
    await t.db.insert(products).values({ id: P_MODULE, slug: 'revit-docs', name: 'Revit Docs' });
    await t.db
      .insert(productVendors)
      .values({ productId: P_MODULE, vendorId: VENDOR_A, isPrimary: true });
    await t.db
      .insert(productExtensions)
      .values({ productId: P_MODULE, hostProductId: P_REVIT, kind: 'module' });
    await t.db.insert(taxonomyDataObjects).values([
      { id: DO_PROJECTS, slug: 'projects', name: 'Projects', displayOrder: 1 },
      {
        id: DO_RFIS,
        slug: 'rfis',
        name: 'RFIs',
        displayOrder: 2,
        aliases: ['requests-for-information'],
      },
      { id: DO_SUBMITTALS, slug: 'submittals', name: 'Submittals', displayOrder: 3 },
    ]);
    // The platform's own list: every module shares Projects.
    await t.db.insert(productDataObjects).values({ productId: P_REVIT, dataObjectId: DO_PROJECTS });
    await t.db.insert(productDataObjects).values({ productId: P_MODULE, dataObjectId: DO_RFIS });
  });

  const listOf = async (productId: string) =>
    (
      await t.db
        .select({ id: productDataObjects.dataObjectId })
        .from(productDataObjects)
        .where(eq(productDataObjects.productId, productId))
    )
      .map((r) => r.id)
      .sort();
  const lockList = (entityId: string, value: unknown) =>
    correct({ entityType: 'product', entityId, field: 'data_object_slugs', value });

  it('rewrites the list, fences promote, audits the sets, names the data and purges the page', async () => {
    const res = await lockList(P_MODULE, ['submittals', 'requests-for-information']);
    expect(res.status).toBe(201);
    expect(() => AdminFieldOverrideResponseSchema.parse(res.body)).not.toThrow();
    // An alias resolves to its term, so the lock stores canonical slugs.
    expect(res.body.override).toMatchObject({
      field: 'data_object_slugs',
      value: ['rfis', 'submittals'],
    });
    expect(await listOf(P_MODULE)).toEqual([DO_RFIS, DO_SUBMITTALS].sort());
    const product = await t.db.query.products.findFirst({ where: eq(products.id, P_MODULE) });
    expect(product!.dataObjectsSource).toBe('admin');
    // The vendor edit stamp is the vendor's. The caption for this write is the correction.
    expect(product!.dataObjectsEditedAt).toBeNull();

    const [audit] = await auditsFor('product.field_overridden');
    expect(audit).toMatchObject({
      productId: P_MODULE,
      beforeState: { data_object_slugs: ['rfis'] },
      afterState: { data_object_slugs: ['rfis', 'submittals'] },
    });
    const [notice] = await auditsFor(NOTIFICATION_SENT_ACTION);
    expect(notice!.metadata).toMatchObject({
      field: 'data_object_slugs',
      value: 'RFIs, Submittals',
    });

    const tags = res.send.mock.calls.flatMap((c) => (c[0] as { tags?: string[] }).tags ?? []);
    expect(tags).toEqual(expect.arrayContaining(['product:revit-docs', 'index:products']));
  });

  it('clears the list with []', async () => {
    expect((await lockList(P_MODULE, [])).status).toBe(201);
    expect(await listOf(P_MODULE)).toEqual([]);
  });

  it.each([
    ['a product in no family', P_MICRO, ['rfis'], 'no_family'],
    ['a term the vocabulary does not hold', P_MODULE, ['drawings'], 'unknown'],
    ['a term the platform already shares', P_MODULE, ['projects'], 'platform_wide'],
  ])(
    'refuses %s with a 400 on value, and writes nothing',
    async (_label, entityId, value, reason) => {
      const before = await listOf(entityId);
      const res = await lockList(entityId, value);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({
        code: 'VALIDATION_FAILED',
        field: 'value',
        details: { reason },
      });
      expect(await listOf(entityId)).toEqual(before);
      expect(await activeLocks()).toEqual([]);
    },
  );

  it('refuses a vendor write that changes the locked list, and drops one that restates it', async () => {
    await lockList(P_MODULE, ['rfis', 'submittals']);
    const changed = await call(AUTH_A, `/api/vendor/products/${P_MODULE}`, 'PATCH', {
      data_object_slugs: ['rfis'],
    });
    expect(changed.status).toBe(409);
    expect(changed.body.error).toMatchObject({ code: 'FIELD_LOCKED_BY_AECI' });
    expect(await listOf(P_MODULE)).toEqual([DO_RFIS, DO_SUBMITTALS].sort());

    // The same set in another order changes nothing, so it is not an attempt to undo it.
    const restated = await call(AUTH_A, `/api/vendor/products/${P_MODULE}`, 'PATCH', {
      data_object_slugs: ['submittals', 'rfis'],
    });
    expect(restated.status).toBe(200);
    expect(restated.body.product.locked_fields).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'data_object_slugs' })]),
    );
  });

  it('lets the vendor edit the list again once the lock is lifted', async () => {
    const lock = await lockList(P_MODULE, ['rfis', 'submittals']);
    expect((await lift(lock.body.override.id)).status).toBe(200);
    const res = await call(AUTH_A, `/api/vendor/products/${P_MODULE}`, 'PATCH', {
      data_object_slugs: ['rfis'],
    });
    expect(res.status).toBe(200);
    expect(await listOf(P_MODULE)).toEqual([DO_RFIS]);
  });

  it('gives the admin product rows the list and the family', async () => {
    const res = await call(ADMIN, `/api/admin/vendors/${VENDOR_A}/products`, 'GET');
    const rows = Object.fromEntries(
      (res.body.data as JsonBody[]).map((row) => [row.id, row] as const),
    );
    expect(rows[P_MODULE]).toMatchObject({ data_object_slugs: ['rfis'], in_product_family: true });
    expect(rows[P_REVIT]).toMatchObject({
      data_object_slugs: ['projects'],
      in_product_family: true,
    });
  });
});
