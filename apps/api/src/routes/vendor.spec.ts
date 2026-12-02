/**
 * Vendor-portal handler coverage (AECI-520 / `STAGE_2_VENDOR_PORTAL_SPEC.md` §4).
 *
 * Per the repo split: this spec stubs `c.set('auth', …)` and exercises the
 * HANDLERS (payload shape, allow-list enforcement, audit-in-batch, purge tags).
 * The real `requireVendor()` guard and the cross-vendor deny cells live in
 * `vendor.authz-matrix.spec.ts`.
 *
 * The allow-list cases are the security-relevant ones: a field absent from the
 * Zod schema must be *silently stripped and never written*, because that is the
 * only thing standing between a vendor and `verified` / `promotion_status` /
 * `admin_notes`.
 */

import { ListVendorSeatsResponseSchema, VendorMeResponseSchema } from '@aeci/shared';
import type { CachePurgeMessage } from '@aeci/shared/cache-purge';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  auditLog,
  connectorCatalogs,
  productAudiences,
  productCategories,
  productTrades,
  productVendors,
  products,
  profiles,
  taxonomyAudiences,
  taxonomyCategories,
  taxonomyPhases,
  taxonomyTrades,
  vendorLogoUploads,
  vendorRequests,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import { authoredValueHash } from '../lib/vendor-provenance';
import { makeTestDb, type TestDb } from '../test/d1';
import { TEST_ENV, fakeExecutionContext } from '../test/helpers';
import type { AuthzVariables, SessionLicense } from '../lib/authz';
import {
  createUpdateVendorProductHandler,
  createUpdateVendorProfileHandler,
  createVendorMeHandler,
  createVendorSeatsHandler,
} from './vendor';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const VENDOR = uuid(1);
const OTHER_VENDOR = uuid(2);
const PRODUCT = uuid(10);
const OTHER_PRODUCT = uuid(11);
const SEAT = uuid(100);
const SEAT_2 = uuid(101);
const CAT_BIM = uuid(200);
const CAT_COST = uuid(201);
const AUD_ARCH = uuid(210);
const PHASE_DESIGN = uuid(220);
const TRADE_ELECTRICAL = uuid(230);
const TRADE_ROOFING = uuid(231);
const REQUEST = uuid(300);

let t: TestDb;

/** A license as the vendor guard puts it on the session (AECI-1355). */
function live(product_id: string | null, ends_at: string | null = null): SessionLicense {
  return { product_id, source: 'complimentary', ends_at, ended_at: null, end_reason: null };
}

const AUTH: AuthzVariables['auth'] = {
  userId: SEAT,
  email: 'ops@autodesk.test',
  role: 'vendor_admin',
  vendorId: VENDOR,
  entitlementTier: 'verified',
  entitlement: { status: 'active', periodEnd: null },
  // AECI-1355: the session the guard builds from a live license on PRODUCT.
  licensedProductIds: [PRODUCT],
  licenses: [live(PRODUCT)],
};

beforeEach(async () => {
  t = await makeTestDb();

  await t.db.insert(vendors).values([
    { id: VENDOR, slug: 'autodesk', companyName: 'Autodesk', description: 'Old blurb' },
    { id: OTHER_VENDOR, slug: 'bentley', companyName: 'Bentley' },
  ]);
  await t.db.insert(products).values([
    { id: PRODUCT, slug: 'revit', name: 'Revit', description: 'Old product blurb' },
    { id: OTHER_PRODUCT, slug: 'microstation', name: 'MicroStation' },
  ]);
  await t.db.insert(productVendors).values([
    { productId: PRODUCT, vendorId: VENDOR, isPrimary: true },
    { productId: OTHER_PRODUCT, vendorId: OTHER_VENDOR, isPrimary: true },
  ]);
  await t.db.insert(profiles).values([
    { id: SEAT, role: 'vendor_admin', vendorId: VENDOR, displayName: 'Dana Ops' },
    { id: SEAT_2, role: 'vendor_admin', vendorId: VENDOR, bannedAt: '2026-07-01T00:00:00.000Z' },
  ]);
  await t.db.insert(taxonomyCategories).values([
    { id: CAT_BIM, slug: 'bim', name: 'BIM' },
    { id: CAT_COST, slug: 'cost-management', name: 'Cost Management' },
  ]);
  await t.db
    .insert(taxonomyAudiences)
    .values([{ id: AUD_ARCH, slug: 'architects', name: 'Architects' }]);
  await t.db.insert(taxonomyPhases).values([{ id: PHASE_DESIGN, slug: 'design', name: 'Design' }]);
  await t.db.insert(taxonomyTrades).values([
    {
      id: TRADE_ELECTRICAL,
      slug: 'electrical',
      name: 'Electrical',
      description: 'Power, lighting, and electrical distribution.',
      displayOrder: 1,
    },
    {
      id: TRADE_ROOFING,
      slug: 'roofing',
      name: 'Roofing',
      description: 'Low-slope and steep-slope roof systems.',
      displayOrder: 2,
    },
  ]);
  await t.db.insert(productCategories).values([{ productId: PRODUCT, categoryId: CAT_BIM }]);
});
afterEach(() => t.dispose());

/** App with the session stubbed — the guard is exercised in the matrix spec. */
function app(auth: AuthzVariables['auth'] = AUTH) {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  a.get('/api/vendor/me', createVendorMeHandler(t.factory));
  a.get(
    '/api/vendor/seats',
    createVendorSeatsHandler(t.factory, async () => new Map()),
  );
  a.patch('/api/vendor/profile', createUpdateVendorProfileHandler(t.factory));
  a.patch('/api/vendor/products/:id', createUpdateVendorProductHandler(t.factory));
  return a;
}

/** Responses here are heterogeneous (four success payloads plus the error
 *  envelope), so assertions index the body loosely. The real shapes are pinned
 *  by the `*ResponseSchema.parse()` calls in the read tests. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonBody = Record<string, any>;

type Call = { status: number; body: JsonBody; send: ReturnType<typeof vi.fn> };

async function call(
  path: string,
  init: RequestInit = {},
  auth: AuthzVariables['auth'] = AUTH,
  extraEnv: Partial<Env> = {},
): Promise<Call> {
  const send = vi.fn().mockResolvedValue(undefined);
  const env: Env = {
    ...TEST_ENV,
    ...extraEnv,
    CACHE_PURGE_QUEUE: { send } as unknown as Env['CACHE_PURGE_QUEUE'],
  };
  const execCtx = fakeExecutionContext();
  const res = await app(auth).request(path, init, env, execCtx);
  await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
  return { status: res.status, body: await res.json(), send };
}

const patchJson = (path: string, body: unknown, auth?: AuthzVariables['auth']) =>
  call(
    path,
    {
      method: 'PATCH',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    },
    auth,
  );

const auditRows = () => t.db.select().from(auditLog);

// ─── GET /api/vendor/me ──────────────────────────────────────────────────────

describe('GET /api/vendor/me', () => {
  it('returns the vendor, its owned products, and the seat count', async () => {
    const { status, body } = await call('/api/vendor/me');
    expect(status).toBe(200);
    expect(() => VendorMeResponseSchema.parse(body)).not.toThrow();

    expect(body.vendor.slug).toBe('autodesk');
    expect(body.vendor.verified).toBe(false);
    expect(body.products).toHaveLength(1);
    expect(body.products[0]).toMatchObject({
      slug: 'revit',
      is_primary: true,
      category_slugs: ['bim'],
      audience_slugs: [],
      phase_slugs: [],
      trade_slugs: [],
    });
    // Both seats on this vendor, banned included.
    expect(body.seat_count).toBe(2);
    // SEAT is a member seat: `profiles.seat_owner` defaults to false.
    expect(body.seat_owner).toBe(false);
  });

  // AECI-2036: AECi's connector kind rides each product, read-only, null on an application.
  it('carries connector_kind on each product', async () => {
    expect((await call('/api/vendor/me')).body.products[0].connector_kind).toBeNull();
    await t.db
      .update(products)
      .set({ productRole: 'connector', connectorKind: 'sync_service' })
      .where(eq(products.id, PRODUCT));
    const { body } = await call('/api/vendor/me');
    expect(() => VendorMeResponseSchema.parse(body)).not.toThrow();
    expect(body.products[0].connector_kind).toBe('sync_service');
  });

  // AECI-2044: the plan panel's catalogue state reads this, so it is true only for a
  // connector AECi holds a catalogue for.
  it('carries has_connector_catalog, true only on a connector with a catalogue', async () => {
    expect((await call('/api/vendor/me')).body.products[0].has_connector_catalog).toBe(false);
    await t.db.insert(connectorCatalogs).values({ id: 'recCatalog1', connectorProductId: PRODUCT });
    // An application with a catalogue row is not the seat's product.
    expect((await call('/api/vendor/me')).body.products[0].has_connector_catalog).toBe(false);
    await t.db.update(products).set({ productRole: 'connector' }).where(eq(products.id, PRODUCT));
    const { body } = await call('/api/vendor/me');
    expect(() => VendorMeResponseSchema.parse(body)).not.toThrow();
    expect(body.products[0].has_connector_catalog).toBe(true);
  });

  // AECI-2206: the Catalog tab shows only once the catalogue is handed to the vendor,
  // so the product carries who maintains it.
  it('carries connector_catalog_managed_by: null with no catalogue, then review, then vendor', async () => {
    await t.db.update(products).set({ productRole: 'connector' }).where(eq(products.id, PRODUCT));
    expect((await call('/api/vendor/me')).body.products[0].connector_catalog_managed_by).toBeNull();
    await t.db.insert(connectorCatalogs).values({ id: 'recCatalog1', connectorProductId: PRODUCT });
    expect((await call('/api/vendor/me')).body.products[0].connector_catalog_managed_by).toBe(
      'review',
    );
    await t.db
      .update(connectorCatalogs)
      .set({ managedBy: 'vendor' })
      .where(eq(connectorCatalogs.id, 'recCatalog1'));
    const { body } = await call('/api/vendor/me');
    expect(() => VendorMeResponseSchema.parse(body)).not.toThrow();
    expect(body.products[0].connector_catalog_managed_by).toBe('vendor');
    // An application holding the same catalogue row reads null: it has no tab.
    await t.db.update(products).set({ productRole: 'application' }).where(eq(products.id, PRODUCT));
    expect((await call('/api/vendor/me')).body.products[0].connector_catalog_managed_by).toBeNull();
  });

  it('reports seat_owner from the caller’s own profile (AECI-1387)', async () => {
    await t.db.update(profiles).set({ seatOwner: true }).where(eq(profiles.id, SEAT));
    const { body } = await call('/api/vendor/me');
    expect(body.seat_owner).toBe(true);

    // Another seat's owner bit says nothing about the caller.
    await t.db.update(profiles).set({ seatOwner: false }).where(eq(profiles.id, SEAT));
    await t.db.update(profiles).set({ seatOwner: true }).where(eq(profiles.id, SEAT_2));
    expect((await call('/api/vendor/me')).body.seat_owner).toBe(false);
  });

  // AECI-1553 (§15.16): the portal learns the threads switch from this payload.
  it.each([
    { label: '"true"', value: 'true', expected: true },
    { label: '"false"', value: 'false', expected: false },
    { label: 'absent', value: undefined, expected: false },
    { label: '"yes"', value: 'yes', expected: false },
  ])(
    'reports threads_enabled $expected when THREADS_ENABLED is $label',
    async ({ value, expected }) => {
      const { status, body } = await call('/api/vendor/me', {}, AUTH, { THREADS_ENABLED: value });
      expect(status).toBe(200);
      expect(() => VendorMeResponseSchema.parse(body)).not.toThrow();
      expect(body.threads_enabled).toBe(expected);
    },
  );

  it('never includes another vendor’s products', async () => {
    const { body } = await call('/api/vendor/me');
    expect(body.products.map((p: { slug: string }) => p.slug)).toEqual(['revit']);
  });

  it('surfaces requests targeting the vendor and its products, and nothing else', async () => {
    await t.db.insert(vendorRequests).values([
      {
        id: REQUEST,
        kind: 'claim',
        targetType: 'vendor',
        targetId: VENDOR,
        submitterEmail: 'ops@autodesk.test',
        body: 'We would like to claim this vendor profile.',
      },
      {
        id: uuid(301),
        kind: 'correction',
        targetType: 'product',
        targetId: PRODUCT,
        submitterEmail: 'someone@example.com',
        body: 'The description is out of date and should be refreshed.',
      },
      // Another vendor's request — must not leak.
      {
        id: uuid(302),
        kind: 'correction',
        targetType: 'product',
        targetId: OTHER_PRODUCT,
        submitterEmail: 'someone@example.com',
        body: 'Unrelated correction against a product we do not own.',
      },
    ]);

    const { body } = await call('/api/vendor/me');
    expect(body.requests.map((r: { id: string }) => r.id).sort()).toEqual(
      [REQUEST, uuid(301)].sort(),
    );
    // The submitter's identity and free text are deliberately not exposed.
    expect(body.requests[0]).not.toHaveProperty('submitter_email');
    expect(body.requests[0]).not.toHaveProperty('body');
  });

  it('lists requests newest first, id breaking a tie (AECI-1243)', async () => {
    const correction = (id: string, createdAt: string) => ({
      id,
      kind: 'correction',
      targetType: 'product',
      targetId: PRODUCT,
      submitterEmail: 'someone@example.com',
      body: 'The description is out of date and should be refreshed.',
      createdAt,
    });
    await t.db
      .insert(vendorRequests)
      .values([
        correction(uuid(310), '2026-07-01T00:00:00.000Z'),
        correction(uuid(311), '2026-09-01T00:00:00.000Z'),
        correction(uuid(312), '2026-09-01T00:00:00.000Z'),
      ]);
    const { body } = await call('/api/vendor/me');
    expect(body.requests.map((r: { id: string }) => r.id)).toEqual([
      uuid(312),
      uuid(311),
      uuid(310),
    ]);
  });

  it('counts only real seats — a reviewer carrying a vendor_id is not one', async () => {
    // seat_count and GET /seats must use the same predicate, or the dashboard
    // claims a seat the roster can't account for.
    await t.db.insert(profiles).values({ id: uuid(102), role: 'reviewer', vendorId: VENDOR });

    const me = await call('/api/vendor/me');
    const seats = await call('/api/vendor/seats');
    expect(me.body.seat_count).toBe(2);
    expect(seats.body.seats).toHaveLength(2);
    expect(me.body.seat_count).toBe(seats.body.seats.length);
  });

  it('handles a vendor that owns nothing', async () => {
    const lonely: AuthzVariables['auth'] = { ...AUTH, vendorId: OTHER_VENDOR };
    await t.db.delete(productVendors).where(eq(productVendors.vendorId, OTHER_VENDOR));
    const { status, body } = await call('/api/vendor/me', {}, lonely);
    expect(status).toBe(200);
    expect(body.products).toEqual([]);
    // The caller is a seat even when no profiles row points at this vendor.
    expect(body.seat_count).toBe(1);
  });
});

// ─── GET /api/vendor/seats ───────────────────────────────────────────────────

describe('GET /api/vendor/seats', () => {
  it('lists only this vendor’s vendor_admin seats, banned flag included', async () => {
    // A reviewer pointed at the vendor is not a seat; another vendor's seat must
    // not leak.
    await t.db.insert(profiles).values([
      { id: uuid(102), role: 'reviewer', vendorId: VENDOR },
      { id: uuid(103), role: 'vendor_admin', vendorId: OTHER_VENDOR },
    ]);

    const { status, body } = await call('/api/vendor/seats');
    expect(status).toBe(200);
    expect(() => ListVendorSeatsResponseSchema.parse(body)).not.toThrow();
    expect(body.seats.map((s: { user_id: string }) => s.user_id).sort()).toEqual(
      [SEAT, SEAT_2].sort(),
    );
    expect(body.seats.find((s: { user_id: string }) => s.user_id === SEAT_2)?.banned).toBe(true);
  });

  it('orders the roster A to Z by display name, unnamed seats last (AECI-1243)', async () => {
    // SEAT is "Dana Ops", SEAT_2 has no name.
    await t.db.insert(profiles).values([
      { id: uuid(104), role: 'vendor_admin', vendorId: VENDOR, displayName: 'zoe' },
      { id: uuid(105), role: 'vendor_admin', vendorId: VENDOR, displayName: 'Adam' },
      { id: uuid(106), role: 'vendor_admin', vendorId: VENDOR, displayName: '' },
    ]);
    const { body } = await call('/api/vendor/seats');
    expect(body.seats.map((s: { user_id: string }) => s.user_id)).toEqual([
      uuid(105),
      SEAT,
      uuid(104),
      SEAT_2,
      uuid(106),
    ]);
  });

  it('degrades to email: null when the Supabase admin seam returns nothing', async () => {
    const { body } = await call('/api/vendor/seats');
    expect(body.seats.every((s: { email: string | null }) => s.email === null)).toBe(true);
  });

  it('threads resolved emails through when the seam supplies them', async () => {
    const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    a.onError(errorHandler());
    a.use('*', async (c, next) => {
      c.set('auth', AUTH);
      await next();
    });
    a.get(
      '/api/vendor/seats',
      createVendorSeatsHandler(t.factory, async () => new Map([[SEAT, 'dana@autodesk.test']])),
    );
    const res = await a.request('/api/vendor/seats', {}, TEST_ENV, fakeExecutionContext());
    const body = (await res.json()) as { seats: { user_id: string; email: string | null }[] };
    expect(body.seats.find((s) => s.user_id === SEAT)?.email).toBe('dana@autodesk.test');
  });
});

// ─── PATCH /api/vendor/profile ───────────────────────────────────────────────

describe('PATCH /api/vendor/profile', () => {
  it('updates allow-listed fields and echoes the new state', async () => {
    const { status, body } = await patchJson('/api/vendor/profile', {
      description: 'We build design software.',
      website: 'https://autodesk.com',
      founded_year: 1982,
    });
    expect(status).toBe(200);
    expect(body.vendor).toMatchObject({
      description: 'We build design software.',
      website: 'https://autodesk.com',
      founded_year: 1982,
    });

    const [row] = await t.db.select().from(vendors).where(eq(vendors.id, VENDOR));
    expect(row?.description).toBe('We build design software.');
  });

  it('leaves absent fields alone and clears explicit nulls', async () => {
    await patchJson('/api/vendor/profile', { website: 'https://autodesk.com' });
    let [row] = await t.db.select().from(vendors).where(eq(vendors.id, VENDOR));
    expect(row?.description).toBe('Old blurb'); // untouched

    await patchJson('/api/vendor/profile', { description: null });
    [row] = await t.db.select().from(vendors).where(eq(vendors.id, VENDOR));
    expect(row?.description).toBeNull();
    expect(row?.website).toBe('https://autodesk.com'); // still untouched
  });

  it('strips AECi-owned fields instead of writing them', async () => {
    const { status } = await patchJson('/api/vendor/profile', {
      description: 'New blurb',
      verified: true,
      promotion_status: 'promoted',
      admin_notes: 'give us a discount',
      slug: 'autodesk-official',
      company_name: 'Autodesk Inc.',
      vqs_total: 99,
    });
    expect(status).toBe(200);

    const [row] = await t.db.select().from(vendors).where(eq(vendors.id, VENDOR));
    expect(row?.description).toBe('New blurb');
    expect(row?.verified).toBe(false);
    expect(row?.promotionStatus).toBe('pending');
    expect(row?.slug).toBe('autodesk');
    expect(row?.companyName).toBe('Autodesk');
    // `admin_notes` and `vqs_total` are no longer declared columns (AECI-533), so the
    // row has no property to assert on. Sending them still proves the PATCH ignores
    // them and succeeds.
  });

  // The Zod schema is the allow-list on the PARSE side; VENDOR_COLUMN_MAP is the
  // allow-list on the WRITE side. If a field is added to one and not the other,
  // the request either silently no-ops or 500s on `set({})`. Driving every field
  // end-to-end is what keeps the two honest.
  const VENDOR_FIELDS: ReadonlyArray<[string, unknown, keyof typeof vendors.$inferSelect]> = [
    ['description', 'A description', 'description'],
    ['website', 'https://autodesk.com', 'website'],
    ['headquarters', 'San Francisco, CA', 'headquarters'],
    ['founded_year', 1982, 'foundedYear'],
    ['ownership_type', 'public', 'ownershipType'],
    ['parent_company', 'Autodesk Holdings', 'parentCompany'],
    ['company_size', '1001+', 'companySize'],
    ['funding_stage', 'Public', 'fundingStage'],
    ['contact_email', 'ops@autodesk.com', 'contactEmail'],
    ['phone_number', '+1 415 555 0100', 'phoneNumber'],
    ['logo_url', 'https://cdn.autodesk.com/logo.png', 'logoUrl'],
    ['linkedin_url', 'https://linkedin.com/company/autodesk', 'linkedinUrl'],
    ['x_url', 'https://x.com/autodesk', 'xUrl'],
    ['facebook_url', 'https://facebook.com/autodesk', 'facebookUrl'],
    ['instagram_url', 'https://instagram.com/autodesk', 'instagramUrl'],
    ['youtube_url', 'https://youtube.com/@autodesk', 'youtubeUrl'],
    ['crunchbase_url', 'https://crunchbase.com/organization/autodesk', 'crunchbaseUrl'],
    ['wiki_url', 'https://en.wikipedia.org/wiki/Autodesk', 'wikiUrl'],
    ['github_org', 'autodesk', 'githubOrg'],
  ];

  it.each(VENDOR_FIELDS)('writes %s through to the column', async (field, value, column) => {
    const { status } = await patchJson('/api/vendor/profile', { [field]: value });
    expect(status).toBe(200);
    const [row] = await t.db.select().from(vendors).where(eq(vendors.id, VENDOR));
    expect(row?.[column]).toBe(value);
  });

  it('derives public_private from ownership_type and audits both (AECI-1310)', async () => {
    const { status } = await patchJson('/api/vendor/profile', { ownership_type: 'subsidiary' });
    expect(status).toBe(200);
    const [row] = await t.db.select().from(vendors).where(eq(vendors.id, VENDOR));
    expect(row).toMatchObject({ ownershipType: 'subsidiary', publicPrivate: 'private' });
    const [audit] = await auditRows();
    expect(JSON.stringify(audit)).toContain('publicPrivate');
  });

  it('ignores a stale public_private key, because the column is derived (AECI-1310)', async () => {
    const { status } = await patchJson('/api/vendor/profile', {
      public_private: 'public',
      headquarters: 'Oslo',
    });
    expect(status).toBe(200);
    const [row] = await t.db.select().from(vendors).where(eq(vendors.id, VENDOR));
    expect(row?.publicPrivate).not.toBe('public');
  });

  it("clears AECi's source on a changed fact and leaves it on a re-save (AECI-1310)", async () => {
    await t.db
      .update(vendors)
      .set({
        headquarters: 'Oslo',
        headquartersSourceUrl: 'https://acme.example/about',
        headquartersCheckedAt: '2026-11-01T00:00:00.000Z',
      })
      .where(eq(vendors.id, VENDOR));

    await patchJson('/api/vendor/profile', { headquarters: 'Oslo' });
    let [row] = await t.db.select().from(vendors).where(eq(vendors.id, VENDOR));
    expect(row?.headquartersSourceUrl).toBe('https://acme.example/about');

    await patchJson('/api/vendor/profile', { headquarters: 'Bergen' });
    [row] = await t.db.select().from(vendors).where(eq(vendors.id, VENDOR));
    expect(row?.headquartersSourceUrl).toBeNull();
    expect(row?.headquartersCheckedAt).not.toBe('2026-11-01T00:00:00.000Z');
  });

  it('rejects an empty body with 400 VALIDATION_FAILED', async () => {
    const { status, body } = await patchJson('/api/vendor/profile', {});
    expect(status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_FAILED');
  });

  it('rejects a body whose only keys are non-allow-listed', async () => {
    // Zod strips them, so the object is empty by the time superRefine runs —
    // the vendor gets a clear 400 rather than a silent no-op 200.
    const { status } = await patchJson('/api/vendor/profile', { verified: true });
    expect(status).toBe(400);
  });

  it('rejects a non-http URL (no javascript: in an href)', async () => {
    const { status, body } = await patchJson('/api/vendor/profile', {
      website: 'javascript:alert(1)',
    });
    expect(status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_FAILED');
  });

  it('rejects malformed JSON with 400 MALFORMED_REQUEST', async () => {
    const { status, body } = await call('/api/vendor/profile', {
      method: 'PATCH',
      body: '{not json',
      headers: { 'content-type': 'application/json' },
    });
    expect(status).toBe(400);
    expect(body.error.code).toBe('MALFORMED_REQUEST');
  });

  it('emits its audit row in the same batch, tagged vendor-portal', async () => {
    await patchJson('/api/vendor/profile', { description: 'New blurb' });
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: SEAT,
      actorType: 'user',
      action: 'vendor.updated',
      entityType: 'vendor',
      entityId: VENDOR,
    });
    expect(rows[0]?.metadata).toMatchObject({ source: 'vendor-portal', vendorId: VENDOR });
    expect(rows[0]?.beforeState).toEqual({ description: 'Old blurb' });
    expect(rows[0]?.afterState).toEqual({ description: 'New blurb' });
  });

  // AECI-1192 / AECI-1193: who and which plan, read from the session with no D1 read.
  describe('the vendor and plan columns', () => {
    const expired: AuthzVariables['auth'] = {
      ...AUTH,
      // The session flattens a lapsed `verified` row to `unclaimed`; the raw tier
      // rides beside it for exactly this snapshot.
      entitlementTier: 'unclaimed',
      entitlement: {
        status: 'expired',
        tier: 'verified',
        periodEnd: '2026-09-01T00:00:00.000Z',
        endedAt: '2026-09-02T00:00:00.000Z',
      },
      licensedProductIds: [],
      licenses: [
        {
          product_id: PRODUCT,
          source: 'complimentary',
          ends_at: '2026-09-01T00:00:00.000Z',
          ended_at: '2026-09-02T00:00:00.000Z',
          end_reason: 'lapsed',
        },
      ],
    };

    it('stamps a profile edit with the acting vendor and its active plan', async () => {
      await patchJson(
        '/api/vendor/profile',
        { description: 'New blurb' },
        {
          ...AUTH,
          entitlement: { status: 'active', tier: 'verified', periodEnd: null },
        },
      );
      const [row] = await auditRows();
      expect(row).toMatchObject({
        vendorId: VENDOR,
        productId: null,
        vendorTier: 'verified',
        vendorEntitlementStatus: 'active',
      });
    });

    it('stamps a product edit with the vendor AND the product', async () => {
      const { status } = await patchJson(`/api/vendor/products/${PRODUCT}`, {
        description: 'New product blurb',
      });
      expect(status).toBe(200);
      const [row] = await auditRows();
      expect(row).toMatchObject({
        action: 'product.updated',
        vendorId: VENDOR,
        productId: PRODUCT,
        // AECI-1355: `licensePlanSnapshot` over the session's licenses.
        vendorTier: 'verified',
        vendorEntitlementStatus: 'active',
      });
    });

    it('records `expired` for a write after the Managed plan lapsed', async () => {
      // `profile.edit` is a Free capability (AECI-1214), so the write still lands.
      const { status } = await patchJson('/api/vendor/profile', { description: 'Late' }, expired);
      expect(status).toBe(200);
      const [row] = await auditRows();
      expect(row).toMatchObject({
        vendorId: VENDOR,
        vendorTier: 'verified',
        vendorEntitlementStatus: 'expired',
      });
    });

    // Ruling 2026-10-05: nothing auto-lapses the row, so a stored `active` past
    // its `period_end` still authorizes as before. Only the audit row says `expired`.
    it('records `expired` for a write after period_end on a still-active row', async () => {
      const { status } = await patchJson(
        '/api/vendor/profile',
        { description: 'After the term' },
        {
          ...AUTH,
          entitlementTier: 'verified',
          entitlement: {
            status: 'active',
            tier: 'verified',
            periodEnd: '2020-01-01T00:00:00.000Z',
          },
          licenses: [live(PRODUCT, '2020-01-01T00:00:00.000Z')],
        },
      );
      expect(status).toBe(200);
      const [row] = await auditRows();
      expect(row).toMatchObject({
        vendorId: VENDOR,
        vendorTier: 'verified',
        vendorEntitlementStatus: 'expired',
      });
    });

    it('records `active` for a write before period_end', async () => {
      await patchJson(
        '/api/vendor/profile',
        { description: 'Inside the term' },
        {
          ...AUTH,
          entitlementTier: 'verified',
          entitlement: {
            status: 'active',
            tier: 'verified',
            periodEnd: '2999-01-01T00:00:00.000Z',
          },
          licenses: [live(PRODUCT, '2999-01-01T00:00:00.000Z')],
        },
      );
      const [row] = await auditRows();
      expect(row).toMatchObject({ vendorTier: 'verified', vendorEntitlementStatus: 'active' });
    });

    it('records `none`, not NULL, for a vendor with no entitlement row', async () => {
      await patchJson(
        '/api/vendor/profile',
        { description: 'Free' },
        {
          ...AUTH,
          entitlementTier: 'unclaimed',
          entitlement: null,
          licensedProductIds: [],
          licenses: [],
        },
      );
      const [row] = await auditRows();
      expect(row).toMatchObject({ vendorTier: 'none', vendorEntitlementStatus: 'none' });
    });
  });

  it('enqueues a vendor:<slug> purge with source:vendor', async () => {
    const { send } = await patchJson('/api/vendor/profile', { description: 'New blurb' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0] as CachePurgeMessage).toEqual({
      tags: ['vendor:autodesk'],
      source: 'vendor',
    });
  });

  // ── Maintenance transfer (AECI-981 / STAGE_2_ATTESTATIONS_SPEC.md §13.9) ───
  //
  // The defect this closes: a vendor could save its profile and the public
  // listing still read `AEC Integrations maintained`, because NOTHING wrote
  // `vendors.maintained_by` — the §13.4 flip only ever touched `integrations`.

  it('puts the record on the vendor’s name and stamps the review date', async () => {
    const before = Date.now();
    await patchJson('/api/vendor/profile', { description: 'New blurb' });
    const [row] = await t.db.select().from(vendors).where(eq(vendors.id, VENDOR));
    expect(row?.maintainedBy).toBe('vendor');
    expect(Date.parse(String(row?.lastReviewedAt))).toBeGreaterThanOrEqual(before);
  });

  it('advances the date on EVERY save — a repeat assertion is still a review', async () => {
    await patchJson('/api/vendor/profile', { description: 'First' });
    const [first] = await t.db.select().from(vendors).where(eq(vendors.id, VENDOR));
    await new Promise((r) => setTimeout(r, 2));
    await patchJson('/api/vendor/profile', { description: 'Second' });
    const [second] = await t.db.select().from(vendors).where(eq(vendors.id, VENDOR));
    expect(String(second?.lastReviewedAt) > String(first?.lastReviewedAt)).toBe(true);
    expect(second?.maintainedBy).toBe('vendor');
  });

  it('flags only the save that CHANGED HANDS, not every later one', async () => {
    await patchJson('/api/vendor/profile', { description: 'First' });
    await patchJson('/api/vendor/profile', { description: 'Second' });
    const rows = await auditRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]?.metadata).toMatchObject({ maintenanceTransfer: true });
    expect(rows[1]?.metadata).not.toHaveProperty('maintenanceTransfer');
  });

  it('keeps the transfer OUT of the audit diff — it is not a field the vendor sent', async () => {
    await patchJson('/api/vendor/profile', { description: 'New blurb' });
    const rows = await auditRows();
    expect(rows[0]?.beforeState).toEqual({ description: 'Old blurb' });
    expect(rows[0]?.afterState).toEqual({ description: 'New blurb' });
  });

  it('still 200s when the purge queue binding is absent', async () => {
    const execCtx = fakeExecutionContext();
    const res = await app().request(
      '/api/vendor/profile',
      {
        method: 'PATCH',
        body: JSON.stringify({ description: 'New blurb' }),
        headers: { 'content-type': 'application/json' },
      },
      TEST_ENV, // no CACHE_PURGE_QUEUE
      execCtx,
    );
    await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
    expect(res.status).toBe(200);
  });
});

// ─── PATCH /api/vendor/products/:id ──────────────────────────────────────────

describe('PATCH /api/vendor/products/:id — the edit stamps (AECI-1614)', () => {
  const stamps = async () => {
    const [row] = await t.db.select().from(products).where(eq(products.id, PRODUCT));
    return {
      description: row!.descriptionEditedAt,
      usefulness: row!.usefulnessEditedAt,
      managed: row!.managedEditedAt,
      lastReviewed: row!.lastReviewedAt,
    };
  };
  const send = (body: unknown) => patchJson(`/api/vendor/products/${PRODUCT}`, body);

  it('stamps the description group alone, and keeps stamps out of the audit diff', async () => {
    expect((await send({ description: 'New blurb' })).status).toBe(200);
    const after = await stamps();
    expect(after.description).toBe(after.lastReviewed);
    expect(after.usefulness).toBeNull();
    expect(after.managed).toBeNull();
    const [audit] = await auditRows();
    expect(JSON.stringify(audit!.afterState)).not.toMatch(/EditedAt|edited_at/);
    expect(JSON.stringify(audit!.beforeState)).not.toMatch(/EditedAt|edited_at/);
  });

  // AECI-2206: both PATCH answers carry the catalogue's maintainer, as `/me` does, so a
  // product edit never drops the Catalog tab from the row.
  it('echoes connector_catalog_managed_by on a changed and an unchanged save', async () => {
    await t.db.update(products).set({ productRole: 'connector' }).where(eq(products.id, PRODUCT));
    await t.db
      .insert(connectorCatalogs)
      .values({ id: 'recCatalog1', connectorProductId: PRODUCT, managedBy: 'vendor' });
    const changed = await send({ description: 'New blurb' });
    expect(changed.status).toBe(200);
    expect(changed.body.product.connector_catalog_managed_by).toBe('vendor');
    const unchanged = await send({ description: 'New blurb' });
    expect(unchanged.status).toBe(200);
    expect(unchanged.body.product.connector_catalog_managed_by).toBe('vendor');
  });

  it('does not stamp an unchanged resend, though the review date moves', async () => {
    expect((await send({ description: 'Old product blurb' })).status).toBe(200);
    const after = await stamps();
    expect(after.description).toBeNull();
    expect(after.lastReviewed).not.toBeNull();
  });

  it('stamps Managed for a doc URL and for a facet, and not for a resent facet', async () => {
    expect((await send({ api_docs_url: 'https://aps.autodesk.com/revit' })).status).toBe(200);
    const first = (await stamps()).managed;
    expect(first).not.toBeNull();
    await t.db.update(products).set({ managedEditedAt: null }).where(eq(products.id, PRODUCT));
    expect((await send({ trade_slugs: ['roofing', 'electrical'] })).status).toBe(200);
    const second = (await stamps()).managed;
    expect(second).not.toBeNull();
    await t.db.update(products).set({ managedEditedAt: null }).where(eq(products.id, PRODUCT));
    expect((await send({ trade_slugs: ['electrical', 'roofing'] })).status).toBe(200);
    expect((await stamps()).managed).toBeNull();
  });

  it('stamps usefulness when it changes, and not when the same text comes back', async () => {
    const usefulness = {
      audiences: [{ slug: 'architects', points: ['Point.'] }],
      phases: [],
    };
    expect((await send({ usefulness })).status).toBe(200);
    expect((await stamps()).usefulness).not.toBeNull();
    await t.db.update(products).set({ usefulnessEditedAt: null }).where(eq(products.id, PRODUCT));
    expect((await send({ usefulness })).status).toBe(200);
    expect((await stamps()).usefulness).toBeNull();
  });

  // AECI-2198: the summary is in the description group, on Free.
  it('saves a summary normalized to one line, stamps the description group, echoes it', async () => {
    const res = await send({ summary: '  BIM authoring\nfor teams.  ' });
    expect(res.status).toBe(200);
    expect((res.body as { product: { summary: string } }).product.summary).toBe(
      'BIM authoring for teams.',
    );
    const [row] = await t.db.select().from(products).where(eq(products.id, PRODUCT));
    expect(row!.summary).toBe('BIM authoring for teams.');
    expect((await stamps()).description).not.toBeNull();
    const [audit] = await auditRows();
    expect(audit!.afterState).toEqual({ summary: 'BIM authoring for teams.' });
  });

  it('refuses a summary over 155 characters with 400 and writes nothing', async () => {
    const res = await send({ summary: 'a'.repeat(156) });
    expect(res.status).toBe(400);
    const [row] = await t.db.select().from(products).where(eq(products.id, PRODUCT));
    expect(row!.summary).toBeNull();
    expect(await auditRows()).toHaveLength(0);
  });

  it('clears a summary with an empty string', async () => {
    await t.db.update(products).set({ summary: 'One line.' }).where(eq(products.id, PRODUCT));
    expect((await send({ summary: '' })).status).toBe(200);
    const [row] = await t.db.select().from(products).where(eq(products.id, PRODUCT));
    expect(row!.summary).toBeNull();
  });

  it('stamps nothing for a field outside every group: the website and a category', async () => {
    expect(
      (await send({ website: 'https://autodesk.com/revit', category_slugs: ['cost-management'] }))
        .status,
    ).toBe(200);
    const after = await stamps();
    expect(after.description).toBeNull();
    expect(after.managed).toBeNull();
  });
});

describe('PATCH /api/vendor/products/:id', () => {
  it('updates an owned product and echoes the new state', async () => {
    const { status, body } = await patchJson(`/api/vendor/products/${PRODUCT}`, {
      description: 'Revit is a BIM authoring tool.',
      api_docs_url: 'https://aps.autodesk.com/revit',
    });
    expect(status).toBe(200);
    expect(body.product).toMatchObject({
      slug: 'revit',
      description: 'Revit is a BIM authoring tool.',
      api_docs_url: 'https://aps.autodesk.com/revit',
      is_primary: true,
    });
  });

  // Same drift guard as the vendor allow-list above.
  const PRODUCT_FIELDS: ReadonlyArray<[string, string, keyof typeof products.$inferSelect]> = [
    ['description', 'A product description', 'description'],
    ['website', 'https://autodesk.com/revit', 'website'],
    ['tool_integrations_url', 'https://autodesk.com/revit/integrations', 'toolIntegrationsUrl'],
    ['api_docs_url', 'https://aps.autodesk.com/revit', 'apiDocsUrl'],
    ['logo_url', 'https://cdn.autodesk.com/revit.png', 'logoUrl'],
  ];

  it.each(PRODUCT_FIELDS)('writes %s through to the column', async (field, value, column) => {
    const { status } = await patchJson(`/api/vendor/products/${PRODUCT}`, { [field]: value });
    expect(status).toBe(200);
    const [row] = await t.db.select().from(products).where(eq(products.id, PRODUCT));
    expect(row?.[column]).toBe(value);
  });

  it('404s a product owned by another vendor without mutating it', async () => {
    const { status, body } = await patchJson(`/api/vendor/products/${OTHER_PRODUCT}`, {
      description: 'hijacked',
    });
    // 404, not 403 — a non-owner must not learn the product exists.
    expect(status).toBe(404);
    expect(body.error.code).toBe('NOT_FOUND');

    const [row] = await t.db.select().from(products).where(eq(products.id, OTHER_PRODUCT));
    expect(row?.description).toBeNull();
    expect(await auditRows()).toHaveLength(0);
  });

  it('404s a foreign product even when the body would also fail validation', async () => {
    // Ownership must settle BEFORE anything else runs. If the term lookup were
    // raced against it, the 400 would win and the response would distinguish
    // "bad slug" from "no such product" — leaking that the product exists.
    const { status, body } = await patchJson(`/api/vendor/products/${OTHER_PRODUCT}`, {
      category_slugs: ['not-a-real-term'],
    });
    expect(status).toBe(404);
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('404s an unknown product id', async () => {
    expect(
      (await patchJson(`/api/vendor/products/${uuid(999)}`, { description: 'x' })).status,
    ).toBe(404);
  });

  it('strips AECi-owned product fields', async () => {
    await patchJson(`/api/vendor/products/${PRODUCT}`, {
      description: 'New blurb',
      name: 'Revit Pro',
      slug: 'revit-pro',
      promotion_status: 'promoted',
      research_status: 'done',
      priority_tier: 'tier_1',
      integration_count: 9999,
      admin_notes: 'bump us',
    });

    const [row] = await t.db.select().from(products).where(eq(products.id, PRODUCT));
    expect(row?.description).toBe('New blurb');
    expect(row?.name).toBe('Revit');
    expect(row?.slug).toBe('revit');
    expect(row?.promotionStatus).toBe('pending');
    expect(row?.researchStatus).toBe('pending');
    expect(row?.priorityTier).toBeNull();
    expect(row?.integrationCount).toBe(0);
    // `admin_notes` is no longer a declared column (AECI-533); sending it still proves
    // the PATCH ignores it.
  });

  // ── AECI-963: the "how teams use it" narrative ────────────────────────────
  describe('usefulness', () => {
    const block = {
      audiences: [{ slug: 'architects', points: ['Coordinate the model.'] }],
      phases: [{ slug: 'design', points: ['Set up sheets.'] }],
    };
    const readRow = async () =>
      (await t.db.select().from(products).where(eq(products.id, PRODUCT)))[0];

    it('writes the block and claims ownership from promote', async () => {
      const { status, body } = await patchJson(`/api/vendor/products/${PRODUCT}`, {
        usefulness: block,
      });
      expect(status).toBe(200);
      const row = await readRow();
      expect(row?.usefulness).toEqual({
        audiences: [{ slug: 'architects', name: 'Architects', points: ['Coordinate the model.'] }],
        phases: [{ slug: 'design', name: 'Design', points: ['Set up sheets.'] }],
      });
      // The fence. Without this the next promote of this product overwrites it.
      expect(row?.usefulnessSource).toBe('vendor');
      // And the echo carries the resolved value, or the form settles clean on
      // something that never reached the database (see `splitPatch`'s doc).
      expect(body.product.usefulness).toEqual(row?.usefulness);
    });

    it('resolves each name from the taxonomy row and ignores a caller-supplied one', async () => {
      // `name` renders verbatim on the public page, so it must never be vendor
      // text. Zod strips the key; this asserts the strip end to end.
      const { status } = await patchJson(`/api/vendor/products/${PRODUCT}`, {
        usefulness: {
          audiences: [{ slug: 'architects', name: 'BUY OUR THING', points: ['x'] }],
          phases: [],
        },
      });
      expect(status).toBe(200);
      expect((await readRow())?.usefulness).toEqual({
        audiences: [{ slug: 'architects', name: 'Architects', points: ['x'] }],
        phases: [],
      });
    });

    it('merges two groups that resolve to the same term, preserving point order', async () => {
      // Matches promote's `resolveUsefulnessFacet`. The editor cannot produce a
      // duplicate, so this is about the two writers agreeing on the stored shape.
      const { status } = await patchJson(`/api/vendor/products/${PRODUCT}`, {
        usefulness: {
          audiences: [
            { slug: 'architects', points: ['first'] },
            { slug: 'architects', points: ['second'] },
          ],
          phases: [],
        },
      });
      expect(status).toBe(200);
      expect((await readRow())?.usefulness).toEqual({
        audiences: [{ slug: 'architects', name: 'Architects', points: ['first', 'second'] }],
        phases: [],
      });
    });

    it('400s an unknown term and writes nothing at all', async () => {
      const before = await readRow();
      const { status, body } = await patchJson(`/api/vendor/products/${PRODUCT}`, {
        usefulness: { audiences: [{ slug: 'not-a-real-term', points: ['x'] }], phases: [] },
      });
      expect(status).toBe(400);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.field).toBe('usefulness.audiences');
      // Resolution runs BEFORE the batch opens, so nothing is half-applied —
      // including `updated_at`, which a later failure would already have moved.
      const after = await readRow();
      expect(after?.usefulness).toEqual(before?.usefulness ?? null);
      expect(after?.updatedAt).toBe(before?.updatedAt);
      expect(await auditRows()).toHaveLength(0);
    });

    it('clears the section on an explicit null and STILL claims ownership', async () => {
      await patchJson(`/api/vendor/products/${PRODUCT}`, { usefulness: block });
      const { status } = await patchJson(`/api/vendor/products/${PRODUCT}`, { usefulness: null });
      expect(status).toBe(200);
      const row = await readRow();
      expect(row?.usefulness).toBeNull();
      // A clear that did not claim ownership would be undone by the next promote,
      // which is the whole point of clearing.
      expect(row?.usefulnessSource).toBe('vendor');
    });

    it('normalises an all-empty block to NULL rather than an empty object', async () => {
      const { status } = await patchJson(`/api/vendor/products/${PRODUCT}`, {
        usefulness: { audiences: [], phases: [] },
      });
      expect(status).toBe(200);
      expect((await readRow())?.usefulness).toBeNull();
    });

    it('leaves the column and its provenance alone on an unrelated edit', async () => {
      const { status } = await patchJson(`/api/vendor/products/${PRODUCT}`, {
        description: 'Something else entirely',
      });
      expect(status).toBe(200);
      const row = await readRow();
      expect(row?.usefulness).toBeNull();
      // The trap this guards: stamping the fence on every product edit would
      // silently take the field away from the review app for free.
      expect(row?.usefulnessSource).toBeNull();
    });

    it('audits the change with both the value and the provenance', async () => {
      await patchJson(`/api/vendor/products/${PRODUCT}`, { usefulness: block });
      const [entry] = await auditRows();
      expect(entry?.action).toBe('product.updated');
      expect(entry?.afterState).toMatchObject({ usefulnessSource: 'vendor' });
      expect((entry?.metadata as { fields: string[] }).fields).toContain('usefulness');
    });

    it('404s a foreign product before it ever validates the term', async () => {
      // Ownership settles in its own wave; the 400 above must be unreachable for
      // a non-owner or it leaks that the product exists.
      const { status, body } = await patchJson(`/api/vendor/products/${OTHER_PRODUCT}`, {
        usefulness: { audiences: [{ slug: 'not-a-real-term', points: ['x'] }], phases: [] },
      });
      expect(status).toBe(404);
      expect(body.error.code).toBe('NOT_FOUND');
    });

    it.each([
      ['a group with no points', { audiences: [{ slug: 'architects', points: [] }], phases: [] }],
      [
        'a ninth point',
        {
          audiences: [{ slug: 'architects', points: Array.from({ length: 9 }, () => 'x') }],
          phases: [],
        },
      ],
      [
        'an over-long point',
        { audiences: [{ slug: 'architects', points: ['x'.repeat(201)] }], phases: [] },
      ],
      [
        'an eleventh group',
        {
          audiences: Array.from({ length: 11 }, () => ({ slug: 'architects', points: ['x'] })),
          phases: [],
        },
      ],
    ])('rejects %s', async (_label, usefulness) => {
      const { status } = await patchJson(`/api/vendor/products/${PRODUCT}`, { usefulness });
      expect(status).toBe(400);
    });
  });

  it('replaces a taxonomy facet as a set', async () => {
    const { status, body } = await patchJson(`/api/vendor/products/${PRODUCT}`, {
      category_slugs: ['cost-management'],
      audience_slugs: ['architects'],
    });
    expect(status).toBe(200);
    expect(body.product.category_slugs).toEqual(['cost-management']);
    expect(body.product.audience_slugs).toEqual(['architects']);
    // The phases facet was not sent, so it stays untouched (empty here).
    expect(body.product.phase_slugs).toEqual([]);

    const cats = await t.db
      .select()
      .from(productCategories)
      .where(eq(productCategories.productId, PRODUCT));
    expect(cats.map((r) => r.categoryId)).toEqual([CAT_COST]);
  });

  it('clears a facet when sent an empty array', async () => {
    const { body } = await patchJson(`/api/vendor/products/${PRODUCT}`, { category_slugs: [] });
    expect(body.product.category_slugs).toEqual([]);
    expect(
      await t.db.select().from(productCategories).where(eq(productCategories.productId, PRODUCT)),
    ).toHaveLength(0);
  });

  it('rejects an unknown taxonomy slug and writes nothing', async () => {
    const { status, body } = await patchJson(`/api/vendor/products/${PRODUCT}`, {
      description: 'New blurb',
      category_slugs: ['bim', 'not-a-real-category'],
    });
    expect(status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.field).toBe('category_slugs');

    // Nothing partially applied — vendors assign taxonomy, they never mint it.
    const [row] = await t.db.select().from(products).where(eq(products.id, PRODUCT));
    expect(row?.description).toBe('Old product blurb');
    expect(await t.db.select().from(taxonomyCategories)).toHaveLength(2);
    expect(await auditRows()).toHaveLength(0);
  });

  it('rejects a slug that is not slug-shaped before it reaches the DB', async () => {
    const { status } = await patchJson(`/api/vendor/products/${PRODUCT}`, {
      category_slugs: ['Not A Slug'],
    });
    expect(status).toBe(400);
  });

  it('emits one audit row covering columns and taxonomy', async () => {
    await patchJson(`/api/vendor/products/${PRODUCT}`, {
      description: 'New blurb',
      category_slugs: ['cost-management'],
    });
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: SEAT,
      actorType: 'user',
      action: 'product.updated',
      entityType: 'product',
      entityId: PRODUCT,
    });
    expect(rows[0]?.beforeState).toEqual({
      description: 'Old product blurb',
      category_slugs: ['bim'],
    });
    expect(rows[0]?.afterState).toEqual({
      description: 'New blurb',
      category_slugs: ['cost-management'],
    });
    expect(rows[0]?.metadata).toMatchObject({ source: 'vendor-portal', vendorId: VENDOR });
  });

  it('enqueues a product:<slug> purge with source:vendor', async () => {
    const { send } = await patchJson(`/api/vendor/products/${PRODUCT}`, { description: 'New' });
    const msg = send.mock.calls[0][0] as CachePurgeMessage;
    expect(msg.source).toBe('vendor');
    // `index:products` is NOT covered by `product:revit` — the /products catalog
    // has no resolver pushing embedded product tags, so its only handle is its
    // own index tag. The product's current facet pages repaint too.
    expect(msg.tags?.sort()).toEqual(['category:bim', 'index:products', 'product:revit']);
  });

  it('purges the browse page a product JOINS, not just the one it leaves', async () => {
    // `product:{slug}` only covers pages that already list the product
    // (CACHE_STRATEGY.md §3 rule 2) — the page it was just added to never
    // carried that tag, so without the union it stays stale for a full TTL and
    // the vendor sees their product missing from its new category.
    const { send } = await patchJson(`/api/vendor/products/${PRODUCT}`, {
      category_slugs: ['cost-management'],
      audience_slugs: ['architects'],
    });
    const msg = send.mock.calls[0][0] as CachePurgeMessage;
    expect(msg.tags?.sort()).toEqual([
      'audience:architects', // joined
      'category:bim', // left
      'category:cost-management', // joined
      'index:products',
      'product:revit',
    ]);
  });

  it('assigns trades, the fourth facet, and echoes them back', async () => {
    const { status, body } = await patchJson(`/api/vendor/products/${PRODUCT}`, {
      trade_slugs: ['roofing', 'electrical'],
    });
    expect(status).toBe(200);
    // Stored sorted, like every other facet, so the echo is stable.
    expect(body.product.trade_slugs).toEqual(['electrical', 'roofing']);

    const { body: reread } = await call('/api/vendor/me');
    expect(reread.products[0].trade_slugs).toEqual(['electrical', 'roofing']);
  });

  it('rejects a trade slug outside the closed vocabulary', async () => {
    // The `trade` vocabulary is governed and closed (TRADES_VOCABULARY.md §3):
    // vendors ASSIGN trades, they never mint one. A typo minting
    // `paving-contractors` alongside `paving-asphalt` would permanently split a
    // trade page's products across two URLs, so it is a 400, never a silent drop.
    const { status, body } = await patchJson(`/api/vendor/products/${PRODUCT}`, {
      trade_slugs: ['electrical', 'paving-contractors'],
    });
    expect(status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.field).toBe('trade_slugs');
    // Nothing partially applied.
    expect(await t.db.select().from(productTrades)).toHaveLength(0);
  });

  it('clears trades when sent an empty array', async () => {
    await patchJson(`/api/vendor/products/${PRODUCT}`, { trade_slugs: ['electrical'] });
    const { body } = await patchJson(`/api/vendor/products/${PRODUCT}`, { trade_slugs: [] });
    expect(body.product.trade_slugs).toEqual([]);
    expect(await t.db.select().from(productTrades)).toHaveLength(0);
  });

  it('purges the publication-gated trade surfaces when the trade set changes', async () => {
    // Trades are NOT symmetric with category/audience/phase. The facet is
    // publication-gated (TRADE_PUBLISH_MIN_PRODUCTS = 1), so tagging a trade
    // that had no products flips /trades/electrical from noindex to indexable
    // and adds it to the /trades grid, the taxonomy nav, and sitemap.xml — none
    // of which carry `product:revit`. This must match `cacheTagsForPromote`.
    const { send } = await patchJson(`/api/vendor/products/${PRODUCT}`, {
      trade_slugs: ['electrical'],
    });
    const msg = send.mock.calls[0][0] as CachePurgeMessage;
    expect(msg.tags?.sort()).toEqual([
      'category:bim',
      'index:products',
      'index:trades',
      'product:revit',
      'taxonomy',
      'trade:electrical',
    ]);
  });

  it('purges both the trade a product leaves and the one it joins', async () => {
    await patchJson(`/api/vendor/products/${PRODUCT}`, { trade_slugs: ['electrical'] });
    const { send } = await patchJson(`/api/vendor/products/${PRODUCT}`, {
      trade_slugs: ['roofing'],
    });
    const msg = send.mock.calls[0][0] as CachePurgeMessage;
    // A removal crosses the floor DOWNWARD, which changes the same three
    // surfaces as a crossing upward.
    expect(msg.tags).toContain('trade:electrical');
    expect(msg.tags).toContain('trade:roofing');
    expect(msg.tags).not.toContain('sitemap'); // AECI-1505: `sitemap` is never queued; the sender marks `sitemap:dirty`.
  });

  it('does not purge the trade surfaces when the trade set is unchanged', async () => {
    await patchJson(`/api/vendor/products/${PRODUCT}`, { trade_slugs: ['electrical'] });
    // Re-sending the SAME set changes no page, so it must not purge the sitemap
    // or the trades index. Guarded on a real difference, not on "the key was
    // sent" — otherwise every save of an unrelated field would purge globally.
    const { send } = await patchJson(`/api/vendor/products/${PRODUCT}`, {
      description: 'New blurb',
      trade_slugs: ['electrical'],
    });
    const msg = send.mock.calls[0][0] as CachePurgeMessage;
    expect(msg.tags).not.toContain('sitemap');
    expect(msg.tags).not.toContain('index:trades');
    expect(msg.tags).not.toContain('trade:electrical');
  });

  it('records the trade change in the audit row before/after state', async () => {
    await patchJson(`/api/vendor/products/${PRODUCT}`, { trade_slugs: ['electrical'] });
    const rows = await auditRows();
    expect(rows[0]?.beforeState).toEqual({ trade_slugs: [] });
    expect(rows[0]?.afterState).toEqual({ trade_slugs: ['electrical'] });
  });

  it('bumps updated_at even for a taxonomy-only edit (or it never reaches search)', async () => {
    // The nightly Algolia sync selects by `updated_at`, and the product record
    // embeds facet names. A taxonomy-only edit that skipped the UPDATE would
    // never be picked up — permanently, not just for 24h.
    const [seed] = await t.db.select().from(products).where(eq(products.id, PRODUCT));
    const { status, body } = await patchJson(`/api/vendor/products/${PRODUCT}`, {
      category_slugs: ['cost-management'],
    });
    expect(status).toBe(200);

    const [row] = await t.db.select().from(products).where(eq(products.id, PRODUCT));
    expect(row?.updatedAt).not.toBe(seed?.updatedAt);
    // …and the response reports the value that was actually written.
    expect(body.product.updated_at).toBe(row?.updatedAt);
  });

  // ── Maintenance transfer (AECI-981 / STAGE_2_ATTESTATIONS_SPEC.md §13.9) ───

  it('puts the product on the vendor’s name and stamps the review date', async () => {
    const before = Date.now();
    await patchJson(`/api/vendor/products/${PRODUCT}`, { description: 'New blurb' });
    const [row] = await t.db.select().from(products).where(eq(products.id, PRODUCT));
    expect(row?.maintainedBy).toBe('vendor');
    expect(Date.parse(String(row?.lastReviewedAt))).toBeGreaterThanOrEqual(before);
  });

  it('transfers on a taxonomy-only edit, which touches no products column', async () => {
    // The whole point of routing the transfer through `writeColumns`: this edit's
    // own change is four join tables, so a fold into `columns` would have missed it.
    await patchJson(`/api/vendor/products/${PRODUCT}`, { category_slugs: ['cost-management'] });
    const [row] = await t.db.select().from(products).where(eq(products.id, PRODUCT));
    expect(row?.maintainedBy).toBe('vendor');
    expect(row?.lastReviewedAt).not.toBeNull();
  });

  it('flags only the save that CHANGED HANDS, not every later one', async () => {
    await patchJson(`/api/vendor/products/${PRODUCT}`, { description: 'First' });
    await patchJson(`/api/vendor/products/${PRODUCT}`, { description: 'Second' });
    const rows = await auditRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]?.metadata).toMatchObject({ maintenanceTransfer: true });
    expect(rows[1]?.metadata).not.toHaveProperty('maintenanceTransfer');
  });

  it('keeps the transfer OUT of the audit diff — it is not a field the vendor sent', async () => {
    await patchJson(`/api/vendor/products/${PRODUCT}`, { description: 'New blurb' });
    const rows = await auditRows();
    expect(rows[0]?.afterState).toEqual({ description: 'New blurb' });
    expect(rows[0]?.afterState).not.toHaveProperty('maintainedBy');
  });

  it('does not flip the VENDOR row — the transfer is per record, never transitive', async () => {
    await patchJson(`/api/vendor/products/${PRODUCT}`, { description: 'New blurb' });
    const [vendor] = await t.db.select().from(vendors).where(eq(vendors.id, VENDOR));
    expect(vendor?.maintainedBy).toBe('aeci');
    expect(vendor?.lastReviewedAt).toBeNull();
  });

  it('rolls the whole edit back when the audit row cannot be written (§26.1)', async () => {
    // `audit_log.actor_id` FKs `profiles.id`, so a session whose seat has been
    // deleted mid-request makes `auditInsert` throw INSIDE the batch. The point
    // of putting the audit row in the same batch is that the content edit and
    // the taxonomy rewrite die with it — "failure to log is a transactional
    // failure". Without the batch this would silently commit an unaudited edit.
    const ghost: AuthzVariables['auth'] = { ...AUTH, userId: uuid(998) };

    const { status } = await patchJson(
      `/api/vendor/products/${PRODUCT}`,
      { description: 'should not persist', category_slugs: ['cost-management'] },
      ghost,
    );
    expect(status).toBe(500);

    const [row] = await t.db.select().from(products).where(eq(products.id, PRODUCT));
    expect(row?.description).toBe('Old product blurb');
    const cats = await t.db
      .select()
      .from(productCategories)
      .where(eq(productCategories.productId, PRODUCT));
    expect(cats.map((r) => r.categoryId)).toEqual([CAT_BIM]); // the original assignment
    expect(await auditRows()).toHaveLength(0);
  });

  it('rejects a body with no recognized field', async () => {
    expect((await patchJson(`/api/vendor/products/${PRODUCT}`, { name: 'Nope' })).status).toBe(400);
  });

  it('leaves the audience facet alone when only categories are sent', async () => {
    await t.db.insert(productAudiences).values({ productId: PRODUCT, audienceId: AUD_ARCH });
    const { body } = await patchJson(`/api/vendor/products/${PRODUCT}`, {
      category_slugs: ['bim'],
    });
    expect(body.product.audience_slugs).toEqual(['architects']);
  });
});

// ─── AECI-1912: durable vendor provenance ────────────────────────────────────

describe('PATCH saves keep the vendor provenance on the record (AECI-1912)', () => {
  const logo = new Uint8Array(readFileSync(join(__dirname, '../test/fixtures/logos/valid.png')));
  const LOGO_PATH = `/api/logos/${'d'.repeat(64)}`;
  const uploads = {
    UPLOADS: {
      get: vi.fn(async (key: string) =>
        key === 'd'.repeat(64)
          ? {
              size: logo.length,
              arrayBuffer: async () => Uint8Array.from(logo).buffer,
              body: new Blob([Uint8Array.from(logo)]).stream(),
            }
          : null,
      ),
    } as unknown as R2Bucket,
  };
  const patchWith = (path: string, body: unknown) =>
    call(
      path,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      },
      AUTH,
      uploads,
    );
  const hashes = async () =>
    (await t.db.select().from(products).where(eq(products.id, PRODUCT)))[0]!.vendorAuthoredHashes;
  const uploadList = () => t.db.select().from(vendorLogoUploads);

  it('hashes each authored text a product save writes, and keeps the earlier keys', async () => {
    const url = `/api/vendor/products/${PRODUCT}`;
    expect((await patchJson(url, { description: 'New blurb' })).status).toBe(200);
    expect((await patchJson(url, { api_docs_url: 'https://aps.autodesk.com/revit' })).status).toBe(
      200,
    );
    expect(await hashes()).toEqual({
      description: await authoredValueHash('New blurb'),
      api_docs_url: await authoredValueHash('https://aps.autodesk.com/revit'),
    });
    // The hash stays out of the audit diff, which records what the vendor sent.
    expect(JSON.stringify((await auditRows()).map((row) => row.afterState))).not.toMatch(
      /authored|hash/i,
    );
  });

  it('drops the key of a text the vendor clears, and touches no key for an untouched field', async () => {
    const url = `/api/vendor/products/${PRODUCT}`;
    await patchJson(url, { description: 'New blurb', api_docs_url: 'https://aps.autodesk.com' });
    await patchJson(url, { description: null });
    expect(await hashes()).toEqual({
      api_docs_url: await authoredValueHash('https://aps.autodesk.com'),
    });
    await patchJson(url, { website: 'https://autodesk.example/revit' });
    expect(Object.keys((await hashes()) ?? {})).toEqual(['api_docs_url']);
  });

  it('lists a stored logo saved on a product, once, under the saving vendor', async () => {
    const url = `/api/vendor/products/${PRODUCT}`;
    expect((await patchWith(url, { logo_url: LOGO_PATH })).status).toBe(200);
    expect((await patchWith(url, { logo_url: LOGO_PATH })).status).toBe(200);
    expect(await uploadList()).toEqual([{ vendorId: VENDOR, path: LOGO_PATH }]);
  });

  it('lists a stored logo saved on the profile, and not a cleared or linked one', async () => {
    expect((await patchWith('/api/vendor/profile', { logo_url: LOGO_PATH })).status).toBe(200);
    expect((await patchWith('/api/vendor/profile', { logo_url: null })).status).toBe(200);
    expect(
      (await patchWith('/api/vendor/profile', { logo_url: 'https://cdn.autodesk.com/a.png' }))
        .status,
    ).toBe(200);
    expect(await uploadList()).toEqual([{ vendorId: VENDOR, path: LOGO_PATH }]);
  });
});
