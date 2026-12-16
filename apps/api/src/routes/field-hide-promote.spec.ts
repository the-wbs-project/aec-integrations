/**
 * The value hide on a record AECi holds, and promote (AECI-2315, §11d.7).
 *
 * Promote writes an AECi-held record and never touches `field_hides`. The hide stores
 * a snapshot of the value it hides (`hidden_value`), and every reader masks only while
 * the live value still equals it. So:
 *
 *   - a promote that resends the same value keeps the hide on the page, in search and
 *     in the admin list;
 *   - a promote that writes a new value ends it on every reader: the page and the
 *     search record show the new value, the admin list marks it ended, and the overdue
 *     check skips it;
 *   - a new hide on that field clears the ended row in its own batch;
 *   - a hide survives a cross-table move of its integration (same id, other table);
 *   - a hide set before AECI-2315 (no snapshot) masks until it is cleared.
 *
 * Real migrations on in-memory SQLite, the real promote ingest, the real public handlers.
 */

import { PromotePayloadSchema } from '@aeci/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  auditLog,
  connectorEvidencedPairs,
  fieldHides,
  integrations,
  productVendors,
  products,
  profiles,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import { indexEntity } from '../lib/algolia-sync';
import type { AuthzVariables } from '../lib/authz';
import { checkFieldHideDecisionOverdue } from '../lib/data-quality';
import { makeTestDb, type TestDb } from '../test/d1';
import { buildAppWithHandler, fakeExecutionContext, TEST_ENV } from '../test/helpers';
import {
  createAdminVendorFieldHidesHandler,
  createRestoreFieldHideHandler,
  createSetFieldHideHandler,
} from './admin-field-hides';
import { createProductPairHandler } from './integrations';
import { createProductDetailHandler } from './products';
import { runPromoteIngest, type PromoteIngestDeps, type PromoteRunCtx } from './promote';
import { createVendorDetailHandler } from './vendors';

vi.mock('./integration-retire-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./integration-retire-write')>();
  return { ...actual, syncOwnerWriteSearch: () => Promise.resolve() };
});

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// Nothing here is owned or claimed: every record is AECi-held.
const V_AECI = u(1);
const P_AECI = u(10);
const P_PARTNER = u(11);
const P_CONNECTOR = u(12);
const I_AECI = u(20);
const OLD_SITE = 'https://old.example';
const OLD_TEXT = 'A tool for site teams.';
const NEW_TEXT = 'A corrected description from the review app.';

type Auth = AuthzVariables['auth'];
const ADMIN: Auth = {
  userId: u(90),
  email: 'admin@aeci.test',
  role: 'admin',
  vendorId: null,
  entitlementTier: 'unclaimed',
  entitlement: null,
};

let t: TestDb;

beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(vendors).values({
    id: V_AECI,
    slug: 'aeci-co',
    companyName: 'AECi Co',
    website: OLD_SITE,
    foundedYear: 1999,
    promotionStatus: 'promoted',
  });
  await t.db.insert(products).values([
    {
      id: P_AECI,
      slug: 'aeci-tool',
      name: 'AECi Tool',
      website: OLD_SITE,
      description: OLD_TEXT,
      promotionStatus: 'promoted',
    },
    { id: P_PARTNER, slug: 'partner-tool', name: 'Partner Tool', promotionStatus: 'promoted' },
    {
      id: P_CONNECTOR,
      slug: 'bridge',
      name: 'Bridge',
      productRole: 'connector',
      promotionStatus: 'promoted',
    },
  ]);
  await t.db
    .insert(productVendors)
    .values({ productId: P_AECI, vendorId: V_AECI, isPrimary: true });
  await t.db.insert(integrations).values({
    id: I_AECI,
    name: 'AECi link',
    sourceProductId: P_AECI,
    targetProductId: P_PARTNER,
    mechanismKind: 'api',
    docsUrl: 'https://docs.example/old',
  });
  await t.db.insert(profiles).values({ id: ADMIN.userId, role: 'admin' });
});
afterEach(() => t.dispose());

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonBody = any;

function adminApp() {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', ADMIN);
    await next();
  });
  a.post('/api/admin/field-hides', createSetFieldHideHandler(t.factory));
  a.post('/api/admin/field-hides/:id/restore', createRestoreFieldHideHandler(t.factory));
  a.get('/api/admin/vendors/:id/field-hides', createAdminVendorFieldHidesHandler(t.factory));
  return a;
}

async function admin(path: string, method: 'GET' | 'POST', body?: unknown) {
  const env: Env = {
    ...TEST_ENV,
    CACHE_PURGE_QUEUE: { send: vi.fn() } as unknown as Env['CACHE_PURGE_QUEUE'],
  };
  const execCtx = fakeExecutionContext();
  const init: RequestInit =
    body === undefined
      ? { method }
      : { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
  const res = await adminApp().request(path, init, env, execCtx);
  await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
  return { status: res.status, body: (await res.json()) as JsonBody };
}

const hide = (entityType: string, entityId: string, field: string) =>
  admin('/api/admin/field-hides', 'POST', {
    entityType,
    entityId,
    field,
    reason: 'A reader sent a public source saying this is wrong.',
    sourceUrl: 'https://source.example/a',
    receivedAt: '2026-11-06',
  });
const adminList = async () =>
  (await admin(`/api/admin/vendors/${V_AECI}/field-hides`, 'GET')).body.hides as JsonBody[];

async function get(
  path: string,
  url: string,
  handler: Parameters<typeof buildAppWithHandler>[0]['handler'],
) {
  const res = await buildAppWithHandler({ method: 'get', path, handler }).request(
    url,
    {},
    TEST_ENV,
    fakeExecutionContext(),
  );
  return (await res.json()) as JsonBody;
}
const productPage = () =>
  get('/api/products/:slug', '/api/products/aeci-tool', createProductDetailHandler(t.factory));
const vendorPage = () =>
  get('/api/vendors/:slug', '/api/vendors/aeci-co', createVendorDetailHandler(t.factory));
const pairPage = () =>
  get(
    '/api/products/:slug/integrations/:otherSlug',
    '/api/products/aeci-tool/integrations/partner-tool',
    createProductPairHandler(t.factory),
  );

async function searchRecord(entity: 'products' | 'vendors', id: string): Promise<JsonBody> {
  const bodies: JsonBody[] = [];
  const fetchImpl = (async (_url: string | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ taskID: 1 }), { status: 200 });
  }) as unknown as typeof fetch;
  await indexEntity(t.db, fetchImpl, { appId: 'APP', apiKey: 'k' }, 'staging', entity, {
    type: 'ids',
    ids: [id],
  });
  return bodies.flatMap((b) => b.requests).find((r: JsonBody) => r.body.objectID === id)?.body;
}

const rc = (): PromoteRunCtx => ({
  env: { ENV: 'staging' } as Env,
  request: new Request('http://localhost:8787/api/promote'),
  waitUntil: () => {},
  bookmark: () => null,
});
const deps = (): PromoteIngestDeps => ({
  dbFor: t.factory,
  syncAlgolia: async () => {},
  notifyIndexNow: async () => {},
  refreshHomeStats: async () => {},
});
const promoteProduct = (description: string, jobId: string) =>
  runPromoteIngest(
    rc(),
    PromotePayloadSchema.parse({
      vendors: [{ ref: 'v1', supabaseId: V_AECI, companyName: 'AECi Co' }],
      product: { ref: 'p:recAeci', supabaseId: P_AECI, name: 'AECi Tool', description },
    }),
    deps(),
    { jobId },
  );

describe('promote and the hide on an AECi-held record (AECI-2315)', () => {
  it('a promote of the same value keeps the hide on the page, in search and in the list', async () => {
    expect((await hide('product', P_AECI, 'description')).status).toBe(201);
    expect((await productPage()).description).toBeNull();
    expect(JSON.stringify(await searchRecord('products', P_AECI))).not.toContain(OLD_TEXT);

    const { response } = await promoteProduct(OLD_TEXT, 'job-same');
    expect(response.product?.operation).toBe('updated');

    const page = await productPage();
    expect(page.description).toBeNull();
    expect(page.under_review).toEqual(['description']);
    expect(JSON.stringify(await searchRecord('products', P_AECI))).not.toContain(OLD_TEXT);
    const [row] = await adminList();
    expect(row).toMatchObject({
      field: 'description',
      ended_by_new_value: false,
      cleared_at: null,
    });
    // Promote wrote nothing to the hide table.
    const [stored] = await t.db.select().from(fieldHides);
    expect(stored!.clearedAt).toBeNull();
  });

  it('a promote of a new value ends the hide on every reader, and promote writes no hide row', async () => {
    await hide('product', P_AECI, 'description');
    await promoteProduct(NEW_TEXT, 'job-new');

    const page = await productPage();
    expect(page.description).toBe(NEW_TEXT);
    expect(page.under_review ?? []).toEqual([]);
    expect(JSON.stringify(await searchRecord('products', P_AECI))).toContain(NEW_TEXT);

    const [row] = await adminList();
    expect(row).toMatchObject({ ended_by_new_value: true, cleared_at: null });
    // A new value is not a recorded decision: the five-day check still lists the request,
    // and says the value changed, until an admin records what AECi decided.
    const late = new Date('2027-01-01T00:00:00Z');
    expect((await checkFieldHideDecisionOverdue(t.db, late)).lines).toEqual([
      expect.stringContaining('(the value has since changed: record the decision)'),
    ]);
    // Promote never touches the table: the row is still uncleared, with no new audit.
    const [stored] = await t.db.select().from(fieldHides);
    expect(stored!.clearedAt).toBeNull();
    expect(
      await t.db.select().from(auditLog).where(eq(auditLog.action, 'product.field_hide_cleared')),
    ).toEqual([]);
  });

  it('recording the decision on an ended hide closes it as corrected, with its audit row', async () => {
    const set = await hide('product', P_AECI, 'description');
    await promoteProduct(NEW_TEXT, 'job-decide');
    const res = await admin(`/api/admin/field-hides/${set.body.hide.id}/restore`, 'POST', {
      reason: 'The review app corrected the description from the source. Request closed.',
    });
    expect(res.status).toBe(200);
    expect(res.body.hide).toMatchObject({
      clear_kind: 'corrected',
      clear_reason: 'The review app corrected the description from the source. Request closed.',
      ended_by_new_value: false,
    });
    const [audit] = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, 'product.field_hide_cleared'));
    expect(audit).toMatchObject({ actorId: ADMIN.userId, entityId: P_AECI });
    expect(audit!.metadata).toMatchObject({
      fieldHideId: set.body.hide.id,
      clearKind: 'corrected',
      cause: 'value_changed',
      reason: 'The review app corrected the description from the source. Request closed.',
    });
    // Decided: off the list and off the overdue check. The page keeps the new value.
    expect(await adminList()).toEqual([]);
    expect(await checkFieldHideDecisionOverdue(t.db, new Date('2027-01-01T00:00:00Z'))).toEqual({
      lines: [],
      links: [],
    });
    expect((await productPage()).description).toBe(NEW_TEXT);
  });

  it('a new hide after a new value clears the ended row in its own batch', async () => {
    const first = await hide('product', P_AECI, 'description');
    await promoteProduct(NEW_TEXT, 'job-new-2');
    const second = await hide('product', P_AECI, 'description');
    expect(second.status).toBe(201);

    const old = await t.db.query.fieldHides.findFirst({
      where: eq(fieldHides.id, first.body.hide.id),
    });
    expect(old).toMatchObject({ clearKind: 'corrected', clearedBy: ADMIN.userId });
    const [cleared] = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, 'product.field_hide_cleared'));
    expect(cleared!.metadata).toMatchObject({
      fieldHideId: first.body.hide.id,
      clearKind: 'corrected',
      cause: 'value_changed',
      replacedBy: second.body.hide.id,
    });
    // The new hide snapshots the new value and masks it.
    expect((await productPage()).description).toBeNull();
    const active = await t.db.select().from(fieldHides).where(isNull(fieldHides.clearedAt));
    expect(active.map((h) => h.hiddenValue)).toEqual([JSON.stringify(NEW_TEXT)]);
  });

  it('a second hide while the first still masks is still refused', async () => {
    await hide('product', P_AECI, 'description');
    await promoteProduct(OLD_TEXT, 'job-same-2');
    const again = await hide('product', P_AECI, 'description');
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('FIELD_HIDE_ACTIVE');
  });

  it('restore puts the value back', async () => {
    const set = await hide('vendor', V_AECI, 'website');
    expect((await vendorPage()).website).toBeNull();
    const res = await admin(`/api/admin/field-hides/${set.body.hide.id}/restore`, 'POST', {
      reason: 'The value stands.',
    });
    expect(res.status).toBe(200);
    expect((await vendorPage()).website).toBe(OLD_SITE);
  });

  it('an integer fact snapshots as its stored integer, and a changed value ends the hide', async () => {
    const set = await hide('vendor', V_AECI, 'founded_year');
    const [row] = await t.db.select().from(fieldHides);
    expect(row!.hiddenValue).toBe('1999');
    await t.db.update(vendors).set({ foundedYear: 2001 }).where(eq(vendors.id, V_AECI));
    const [listed] = await adminList();
    expect(listed).toMatchObject({ id: set.body.hide.id, ended_by_new_value: true });
  });

  it('a hide survives a cross-table move of its integration (same id, other table)', async () => {
    await hide('integration', I_AECI, 'docs_url');
    expect((await pairPage()).integrations?.[0]?.docs_url ?? null).toBeNull();
    // What promote's move does: insert the row under the same id in the other table,
    // then drop the source. The hide keeps entity_type 'integration'.
    await t.db.delete(integrations).where(eq(integrations.id, I_AECI));
    await t.db.insert(connectorEvidencedPairs).values({
      id: I_AECI,
      connectorProductId: P_CONNECTOR,
      productAId: P_AECI,
      productBId: P_PARTNER,
      direction: 'a_to_b',
      docsUrl: 'https://docs.example/old',
    });
    const body = JSON.stringify(await pairPage());
    expect(body).not.toContain('https://docs.example/old');
    const [listed] = await adminList();
    expect(listed).toMatchObject({ entity_id: I_AECI, ended_by_new_value: false });
  });

  it('a hide set before AECI-2315 (no snapshot) masks until it is cleared', async () => {
    await t.db.insert(fieldHides).values({
      id: u(70),
      entityType: 'product',
      entityId: P_AECI,
      field: 'description',
      reason: 'Legacy.',
      sourceUrl: 'https://source.example/legacy',
      receivedAt: '2026-11-02',
      setAt: '2026-11-03T00:00:00.000Z',
    });
    await t.db
      .update(products)
      .set({ description: 'A different description.' })
      .where(and(eq(products.id, P_AECI)));
    // Every reader still treats it as a live hide: the page, search, the admin list and
    // the overdue check. Only a clear ends it.
    const page = await productPage();
    expect(page.description).toBeNull();
    expect(page.under_review).toEqual(['description']);
    expect(JSON.stringify(await searchRecord('products', P_AECI))).not.toContain(
      'A different description.',
    );
    const [listed] = await adminList();
    expect(listed).toMatchObject({ id: u(70), ended_by_new_value: false, cleared_at: null });
    expect(
      (await checkFieldHideDecisionOverdue(t.db, new Date('2027-01-01T00:00:00Z'))).lines,
    ).toEqual([`product ${P_AECI} field description: decision was due 2026-11-10T05:00:00.000Z`]);
  });
});
