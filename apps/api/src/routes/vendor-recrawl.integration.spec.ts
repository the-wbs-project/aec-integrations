/**
 * Vendor-portal writes actually reach the two re-crawl buffers (AECI-944).
 *
 * `vendor-recrawl.spec.ts` covers the URL derivation as pure functions. This
 * covers the wiring, which is the half that can silently not happen: the
 * buffering rides `ctx.waitUntil` inside `afterVendorWrite`, so a handler that
 * forgets to pass `recrawl` still returns 200 and still purges, and nothing
 * anywhere reports the missing rows.
 *
 * Three INVARIANTS:
 *
 *   1. **A vendor write lands rows in BOTH tables**, tagged `source = 'vendor'`
 *      so a row is attributable per row rather than only per deploy.
 *   2. **The environment gate holds.** With no `INDEXNOW_KEY` nothing is
 *      buffered at all, so a non-indexed tier never accumulates rows that a later
 *      launch would release as a backlog of stale work.
 *   3. **A buffering failure never fails the write.** These are post-commit
 *      hooks on an already-committed edit.
 */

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
  recrawlQueueCauses,
  recrawlSubmissionCauses,
  recrawlSubmissions,
  taxonomyTrades,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import type { AuthzVariables } from '../lib/authz';
import { runIndexNowPipeline as drainIndexNowQueue } from '../test/indexnow-pipeline';
import * as recrawlCauses from '../lib/recrawl-causes';
import { makeTestDb, type TestDb } from '../test/d1';
import { submitCount } from '../posthog';
import { fakeExecutionContext, TEST_ENV } from '../test/helpers';

import { createUpdateVendorIntegrationHandler } from './vendor-integration-edits';
import { createProductVersionHandler } from './vendor-product-versions';
import { createUpdateVendorProductHandler, createUpdateVendorProfileHandler } from './vendor';

vi.mock('../posthog', () => ({
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
  submitDistribution: vi.fn(),
  submitGauge: vi.fn(),
}));

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const VENDOR = u(10);
const PRODUCT = u(20);
const SEAT = u(30);
/** Two counterparts, one per delivered-tier table — `integrations` and
 *  `connector_evidenced_pairs`. Reading only the first is the AECI-721 omission
 *  that dropped 19 real production pairs out of the sitemap. */
const PAIRED = u(21);
const EVIDENCED = u(22);
const CONNECTOR = u(23);
const BASE = 'https://www.aecintegrations.com';

const AUTH: AuthzVariables['auth'] = {
  userId: SEAT,
  email: 'seat@example.com',
  role: 'vendor_admin',
  vendorId: VENDOR,
  entitlementTier: 'verified',
  // AECI-1355: the product writes gate on PRODUCT's own live license.
  licensedProductIds: [PRODUCT],
  entitlement: null,
};
/** A seat with no active entitlement: the Free plan (AECI-1186). */
const FREE_AUTH: AuthzVariables['auth'] = {
  ...AUTH,
  entitlementTier: 'unclaimed',
  licensedProductIds: [],
};
/** A vendor whose one live license is on PAIRED, so PRODUCT is Free (AECI-1355). */
const LICENSED_ELSEWHERE: AuthzVariables['auth'] = {
  ...AUTH,
  licensedProductIds: [PAIRED],
  licenses: [
    { product_id: PAIRED, source: 'invoice', ends_at: null, ended_at: null, end_reason: null },
  ],
};
/** The integration the vendor owns and has claimed, PRODUCT → PAIRED. */
const OWNED_INTEGRATION = u(24);

let auth = AUTH;

/** `INDEXNOW_KEY` is the API Worker's only signal for "this environment is
 *  public and indexable" — there is no `ALLOW_INDEXING` here. See
 *  `bufferVendorRecrawl`. */
const PUBLIC_ENV = {
  ...TEST_ENV,
  PUBLIC_SITE_URL: BASE,
  INDEXNOW_KEY: 'test-key',
} as Env;

let t: TestDb;
beforeEach(async () => {
  vi.mocked(submitCount).mockClear();
  auth = AUTH;
  t = await makeTestDb();
  await t.db
    .insert(vendors)
    .values({ id: VENDOR, slug: 'procore-inc', companyName: 'Procore', verified: true });
  await t.db.insert(products).values([
    { id: PRODUCT, slug: 'procore', name: 'Procore' },
    { id: PAIRED, slug: 'autodesk-build', name: 'Autodesk Build' },
    { id: EVIDENCED, slug: 'sage-300', name: 'Sage 300' },
    { id: CONNECTOR, slug: 'agave', name: 'Agave' },
  ]);
  await t.db
    .insert(productVendors)
    .values({ productId: PRODUCT, vendorId: VENDOR, isPrimary: true });
  await t.db.insert(profiles).values({ id: SEAT, role: 'vendor_admin', vendorId: VENDOR });
  await t.db.insert(integrations).values({
    id: OWNED_INTEGRATION,
    name: 'Procore for Autodesk Build',
    sourceProductId: PRODUCT,
    targetProductId: PAIRED,
    mechanismKind: 'native',
    builtByVendorId: VENDOR,
    claimedAt: '2026-09-01T00:00:00.000Z',
  });
  await t.db.insert(taxonomyTrades).values({
    id: u(40),
    slug: 'roofing',
    name: 'Roofing',
    description: 'Roofing work.',
    displayOrder: 1,
  });
});
afterEach(() => t.dispose());

function app() {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  a.patch('/api/vendor/profile', createUpdateVendorProfileHandler(t.factory));
  a.patch('/api/vendor/products/:id', createUpdateVendorProductHandler(t.factory));
  a.post('/api/vendor/products/:id/versions', createProductVersionHandler(t.factory));
  a.patch('/api/vendor/integrations/:id', createUpdateVendorIntegrationHandler(t.factory));
  return a;
}

async function patchJson(path: string, body: unknown, env: Env = PUBLIC_ENV) {
  const execCtx = fakeExecutionContext();
  const res = await app().request(
    path,
    {
      method: 'PATCH',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    },
    {
      ...env,
      CACHE_PURGE_QUEUE: {
        send: vi.fn().mockResolvedValue(undefined),
      } as unknown as Env['CACHE_PURGE_QUEUE'],
    },
    execCtx,
  );
  // Drain the post-commit hooks — the buffering rides `waitUntil`.
  await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
  return res;
}

const indexNowRows = () => t.db.select().from(indexnowQueue);
const gscRows = () => t.db.select().from(gscRecrawlQueue);

// ─── The wiring ──────────────────────────────────────────────────────────────

describe('PATCH /api/vendor/products/:id — re-crawl buffering', () => {
  it('buffers into BOTH queues, tagged as a vendor write', async () => {
    const res = await patchJson(`/api/vendor/products/${PRODUCT}`, {
      description: 'A rewritten description.',
    });
    expect(res.status).toBe(200);

    const indexNow = await indexNowRows();
    expect(indexNow.map((r) => r.url)).toContain(`${BASE}/products/procore`);
    expect(indexNow.every((r) => r.source === 'vendor')).toBe(true);

    const gsc = await gscRows();
    expect(gsc).toHaveLength(1);
    expect(gsc[0]!.url).toBe(`${BASE}/products/procore`);
    expect(gsc[0]!.source).toBe('vendor');
    // A description rewrite is material, so tier 2 rather than the tier-4
    // bucket a logo swap lands in.
    expect(gsc[0]!.reason).toBe('product.updated');
    expect(gsc[0]!.priority).toBe(2);
  });

  it('emits a vendor-tagged count for each queue, so the series splits by arm', async () => {
    // Without the tag the metric would measure the promote arm alone while the
    // tables filled from two writers. A rate that under-reports by an unknown
    // factor is worse than no rate at all.
    await patchJson(`/api/vendor/products/${PRODUCT}`, { description: 'x' });

    const counts = vi
      .mocked(submitCount)
      .mock.calls.map((call) => [call[3], call[5]] as [string, string[] | undefined]);

    expect(counts).toContainEqual(['aeci.indexnow.queued', ['source:vendor']]);
    expect(counts).toContainEqual(['aeci.gsc_recrawl.queued', ['source:vendor']]);
  });

  it('tiers a link-only edit into the bottom bucket', async () => {
    await patchJson(`/api/vendor/products/${PRODUCT}`, { logo_url: `${BASE}/logo.png` });
    const gsc = await gscRows();
    expect(gsc[0]!.reason).toBe('product.minor');
    expect(gsc[0]!.priority).toBe(4);
  });

  it('announces a trade page once the vendor tagging clears the publication floor', async () => {
    await patchJson(`/api/vendor/products/${PRODUCT}`, { trade_slugs: ['roofing'] });

    // The floor is resolved AFTER the commit, against the post-write count — so
    // the product that just joined is what makes the term publishable.
    const gsc = await gscRows();
    expect(gsc.map((r) => r.url)).toContain(`${BASE}/trades/roofing`);
    const trade = gsc.find((r) => r.url === `${BASE}/trades/roofing`);
    expect(trade!.reason).toBe('trade.published');

    const indexNow = await indexNowRows();
    expect(indexNow.map((r) => r.url)).toContain(`${BASE}/trades/roofing`);
    // The index moves too: its tiles are floor-filtered.
    expect(indexNow.map((r) => r.url)).toContain(`${BASE}/trades`);
  });

  it('keeps hub pages off the Google list while announcing them to IndexNow', async () => {
    // The trade set changed, so the `/trades` index lists different tiles.
    await patchJson(`/api/vendor/products/${PRODUCT}`, { trade_slugs: ['roofing'] });
    expect((await indexNowRows()).map((r) => r.url)).toContain(`${BASE}/trades`);
    expect((await gscRows()).map((r) => r.url)).not.toContain(`${BASE}/trades`);
  });

  it('does not announce the products index for a content edit (AECI-1130)', async () => {
    // A vendor edit cannot add a product, so `/products` lists the same entries.
    await patchJson(`/api/vendor/products/${PRODUCT}`, { description: 'x' });
    expect((await indexNowRows()).map((r) => r.url)).toEqual([`${BASE}/products/procore`]);
    expect((await gscRows()).map((r) => r.url)).not.toContain(`${BASE}/products`);
  });
});

describe('POST /api/vendor/products/:id/versions — re-crawl buffering', () => {
  /** Two pair pages for Procore, one per delivered-tier table. */
  beforeEach(async () => {
    await t.db.insert(integrations).values({
      id: u(50),
      sourceProductId: PRODUCT,
      targetProductId: PAIRED,
      name: 'Procore ↔ Autodesk Build',
    });
    // Canonical ordering is a CHECK on this table: PRODUCT (…20) < EVIDENCED (…22).
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(51),
      connectorProductId: CONNECTOR,
      productAId: PRODUCT,
      productBId: EVIDENCED,
      name: 'Procore ↔ Sage 300 via Agave',
    });
  });

  async function postVersion(env: Env = PUBLIC_ENV) {
    const execCtx = fakeExecutionContext();
    const res = await app().request(
      `/api/vendor/products/${PRODUCT}/versions`,
      {
        method: 'POST',
        body: JSON.stringify({ label: '2026.1' }),
        headers: { 'content-type': 'application/json' },
      },
      {
        ...env,
        CACHE_PURGE_QUEUE: {
          send: vi.fn().mockResolvedValue(undefined),
        } as unknown as Env['CACHE_PURGE_QUEUE'],
      },
      execCtx,
    );
    await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
    return res;
  }

  it('announces every pair page the product appears on, from BOTH tables', async () => {
    // The half that can silently not happen: a version write purges
    // `product:{slug}`, which repaints every pair page through the embedded tag —
    // but a crawler has no tag graph, so the pages have to be named.
    const res = await postVersion();
    expect(res.status).toBe(201);

    const urls = (await gscRows()).map((r) => r.url).sort();
    // Both orientations of each pair: each is an indexed page (AECI-340).
    expect(urls).toEqual([
      `${BASE}/products/autodesk-build/integrations/procore`,
      `${BASE}/products/procore/integrations/autodesk-build`,
      `${BASE}/products/procore/integrations/sage-300`,
      `${BASE}/products/sage-300/integrations/procore`,
    ]);
    expect((await indexNowRows()).map((r) => r.url).sort()).toEqual(urls);
  });

  it('tiers them at 4 and tags the rows as a vendor write', async () => {
    await postVersion();
    const gsc = await gscRows();
    expect(gsc.every((r) => r.reason === 'pair.updated' && r.priority === 4)).toBe(true);
    expect(gsc.every((r) => r.source === 'vendor')).toBe(true);
  });

  it('records the versioned product on every cause (AECI-1184)', async () => {
    await postVersion();
    const causes = await t.db.select().from(recrawlQueueCauses);
    // Four pair pages (two pairs, both orientations), one cause per engine each.
    expect(causes.length).toBe(8);
    expect(causes.every((r) => r.productId === PRODUCT && r.vendorId === VENDOR)).toBe(true);
  });

  it('never announces the product page, because versions do not render on it', async () => {
    await postVersion();
    const urls = (await gscRows()).map((r) => r.url);
    expect(urls).not.toContain(`${BASE}/products/procore`);
  });

  it('buffers nothing on a gated environment', async () => {
    const res = await postVersion({ ...TEST_ENV, PUBLIC_SITE_URL: BASE } as Env);
    expect(res.status).toBe(201);
    expect(await gscRows()).toHaveLength(0);
    expect(await indexNowRows()).toHaveLength(0);
  });
});

describe('PATCH /api/vendor/profile — re-crawl buffering', () => {
  it('buffers the vendor page and tiers a facts change as material', async () => {
    const res = await patchJson('/api/vendor/profile', { headquarters: 'Carpinteria, CA' });
    expect(res.status).toBe(200);

    const gsc = await gscRows();
    expect(gsc).toHaveLength(1);
    expect(gsc[0]!.url).toBe(`${BASE}/vendors/procore-inc`);
    expect(gsc[0]!.reason).toBe('vendor.updated');
    // One tier below the same event on a product page, which is the rule.
    expect(gsc[0]!.priority).toBe(3);
  });

  it('tiers a social-link change into the bottom bucket', async () => {
    await patchJson('/api/vendor/profile', { linkedin_url: 'https://linkedin.com/company/x' });
    const gsc = await gscRows();
    expect(gsc[0]!.reason).toBe('vendor.minor');
  });
});

// ─── The environment gate ────────────────────────────────────────────────────

describe('the environment gate', () => {
  it('buffers nothing at all without INDEXNOW_KEY', async () => {
    // A non-indexed tier renders `noindex`, so accumulating rows there would build a
    // backlog of stale work that a later launch would release in one go.
    const res = await patchJson(`/api/vendor/products/${PRODUCT}`, { description: 'x' }, {
      ...TEST_ENV,
      PUBLIC_SITE_URL: BASE,
    } as Env);
    expect(res.status).toBe(200);
    expect(await indexNowRows()).toHaveLength(0);
    expect(await gscRows()).toHaveLength(0);
  });

  it('buffers nothing without PUBLIC_SITE_URL', async () => {
    const res = await patchJson(`/api/vendor/products/${PRODUCT}`, { description: 'x' }, {
      ...TEST_ENV,
      INDEXNOW_KEY: 'test-key',
    } as Env);
    expect(res.status).toBe(200);
    expect(await gscRows()).toHaveLength(0);
  });

  it('does not even run the trade-floor read on a gated environment', async () => {
    // `resolvePublishedTradeSlugs` is a grouped D1 count. Running it to feed a
    // buffer that will not be written is pure waste on every gated tier and every
    // local request, so `recrawlEnabled` is checked BEFORE the derivation rather
    // than only inside the buffer.
    const spy = vi.fn<(sql: string, params: unknown[]) => void>();
    const stopSpy = t.onStatement(spy);
    await patchJson(`/api/vendor/products/${PRODUCT}`, { trade_slugs: ['roofing'] }, {
      ...TEST_ENV,
      PUBLIC_SITE_URL: BASE,
    } as Env);

    const grouped = spy.mock.calls
      .map((c) => String(c[0]))
      .filter((sql) => /taxonomy_trades/i.test(sql) && /group by/i.test(sql));
    expect(grouped).toHaveLength(0);
    stopSpy();
  });

  it('buffers nothing when PUBLIC_SITE_URL is unparseable', async () => {
    // Malformed URLs are caught at the producer rather than left for a consumer
    // to discard later.
    const res = await patchJson(`/api/vendor/products/${PRODUCT}`, { description: 'x' }, {
      ...TEST_ENV,
      INDEXNOW_KEY: 'test-key',
      PUBLIC_SITE_URL: 'not a url',
    } as Env);
    expect(res.status).toBe(200);
    expect(await gscRows()).toHaveLength(0);
  });
});

// ─── The plan gate (AECI-1186) ───────────────────────────────────────────────
//
// Search-engine submission is a Managed-only benefit: IndexNow by the 2026-09-29
// ruling (AECI-1160), the Google worklist by decision 4 of AECI-1182. A Free
// seat's write still commits and purges; it buffers nothing into either queue.

describe('the plan gate', () => {
  it("leaves no row in either queue after a Free seat's integration edit", async () => {
    auth = FREE_AUTH;
    const res = await patchJson(`/api/vendor/integrations/${OWNED_INTEGRATION}`, {
      name: 'Procore Build Sync',
    });
    expect(res.status).toBe(200);
    expect(await indexNowRows()).toHaveLength(0);
    expect(await gscRows()).toHaveLength(0);
  });

  it("buffers a Managed seat's integration edit into both queues", async () => {
    const res = await patchJson(`/api/vendor/integrations/${OWNED_INTEGRATION}`, {
      name: 'Procore Build Sync',
    });
    expect(res.status).toBe(200);
    const indexNow = await indexNowRows();
    expect(indexNow.length).toBeGreaterThan(0);
    expect(indexNow.every((r) => r.source === 'vendor')).toBe(true);
    expect((await gscRows()).length).toBeGreaterThan(0);
  });

  it("leaves no row after a Free seat's profile edit", async () => {
    auth = FREE_AUTH;
    const res = await patchJson('/api/vendor/profile', { headquarters: 'Carpinteria, CA' });
    expect(res.status).toBe(200);
    expect(await indexNowRows()).toHaveLength(0);
    expect(await gscRows()).toHaveLength(0);
  });

  it("leaves no row after a Free seat's product listing edit", async () => {
    auth = FREE_AUTH;
    const res = await patchJson(`/api/vendor/products/${PRODUCT}`, { description: 'x' });
    expect(res.status).toBe(200);
    expect(await indexNowRows()).toHaveLength(0);
    expect(await gscRows()).toHaveLength(0);
  });

  // Ruled 2026-10-14: resubmission is per product. The vendor holds a live license,
  // but not on PRODUCT, so PRODUCT's edit asks no search engine to re-fetch.
  it('leaves no row after a product edit when the license is on another product', async () => {
    auth = LICENSED_ELSEWHERE;
    const res = await patchJson(`/api/vendor/products/${PRODUCT}`, { description: 'x' });
    expect(res.status).toBe(200);
    expect(await indexNowRows()).toHaveLength(0);
    expect(await gscRows()).toHaveLength(0);
    // AECI-1376: the audit row records PRODUCT as Free, so the history page shows
    // "No expedited search submission", though the vendor-level plan is Managed.
    expect(await auditPlans('product.updated')).toEqual([
      { vendorTier: 'verified', productTier: 'none', productEntitlementStatus: 'none' },
    ]);
  });

  it("records the product as Managed on a licensed product's edit (AECI-1376)", async () => {
    const res = await patchJson(`/api/vendor/products/${PRODUCT}`, { description: 'x' });
    expect(res.status).toBe(200);
    expect(await auditPlans('product.updated')).toEqual([
      {
        vendorTier: expect.any(String),
        productTier: 'verified',
        productEntitlementStatus: 'active',
      },
    ]);
  });

  it('still buffers a profile edit for that vendor: the profile is a vendor-level write', async () => {
    auth = { ...AUTH, licensedProductIds: [PAIRED] };
    const res = await patchJson('/api/vendor/profile', { headquarters: 'Carpinteria, CA' });
    expect(res.status).toBe(200);
    expect((await indexNowRows()).length).toBeGreaterThan(0);
  });

  it('leaves no row after an integration edit whose owned endpoint is not licensed', async () => {
    auth = LICENSED_ELSEWHERE;
    const res = await patchJson(`/api/vendor/integrations/${OWNED_INTEGRATION}`, {
      name: 'Procore Build Sync',
    });
    expect(res.status).toBe(200);
    expect(await indexNowRows()).toHaveLength(0);
    // AECI-1376: an integration row has no `product_id`, but it records the cause
    // product's plan: PRODUCT, the owned endpoint, Free here.
    expect(await auditPlans('integration.updated')).toEqual([
      { vendorTier: 'verified', productTier: 'none', productEntitlementStatus: 'none' },
    ]);
  });
});

/** The plan columns of the audit rows written for `action`. */
async function auditPlans(action: string) {
  return t.db
    .select({
      vendorTier: auditLog.vendorTier,
      productTier: auditLog.productTier,
      productEntitlementStatus: auditLog.productEntitlementStatus,
    })
    .from(auditLog)
    .where(eq(auditLog.action, action));
}

// ─── Cause linkage (AECI-1184) ───────────────────────────────────────────────

describe('recrawl causes', () => {
  const causes = () => t.db.select().from(recrawlQueueCauses).orderBy(recrawlQueueCauses.id);

  /** A second vendor that co-owns PRODUCT, with its own seat. */
  const VENDOR_2 = u(11);
  const SEAT_2 = u(31);
  const AUTH_2: AuthzVariables['auth'] = { ...AUTH, userId: SEAT_2, vendorId: VENDOR_2 };
  async function seedCoOwner() {
    await t.db
      .insert(vendors)
      .values({ id: VENDOR_2, slug: 'reseller', companyName: 'Reseller', verified: true });
    await t.db
      .insert(productVendors)
      .values({ productId: PRODUCT, vendorId: VENDOR_2, isPrimary: false });
    await t.db.insert(profiles).values({ id: SEAT_2, role: 'vendor_admin', vendorId: VENDOR_2 });
  }

  it('a product edit records a vendor cause on every queued URL, naming its audit row', async () => {
    const res = await patchJson(`/api/vendor/products/${PRODUCT}`, { description: 'New.' });
    expect(res.status).toBe(200);

    const [audit] = await t.db.select({ id: auditLog.id }).from(auditLog);
    const rows = await causes();
    const indexNowUrls = (await indexNowRows()).map((r) => r.url).sort();
    const gscUrls = (await gscRows()).map((r) => r.url).sort();
    expect(
      rows
        .filter((r) => r.channel === 'indexnow')
        .map((r) => r.url)
        .sort(),
    ).toEqual(indexNowUrls);
    expect(
      rows
        .filter((r) => r.channel === 'gsc')
        .map((r) => r.url)
        .sort(),
    ).toEqual(gscUrls);
    for (const row of rows) {
      expect(row).toMatchObject({
        source: 'vendor',
        auditLogId: audit!.id,
        vendorId: VENDOR,
        productId: PRODUCT,
        promoteJobId: null,
      });
    }
  });

  it('a profile edit names the vendor and no product', async () => {
    await patchJson('/api/vendor/profile', { headquarters: 'Carpinteria, CA' });
    const rows = await causes();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.vendorId === VENDOR && r.productId === null)).toBe(true);
  });

  it('an integration edit names the owned endpoint', async () => {
    await patchJson(`/api/vendor/integrations/${OWNED_INTEGRATION}`, { name: 'Procore Sync' });
    const rows = await causes();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.productId === PRODUCT)).toBe(true);
  });

  it('an evidenced-pair edit names the owned endpoint, A first', async () => {
    // The owner sells endpoint A of the pair, never the connector product.
    const PAIR = u(52);
    await t.db.insert(connectorEvidencedPairs).values({
      id: PAIR,
      connectorProductId: CONNECTOR,
      productAId: PRODUCT,
      productBId: EVIDENCED,
      name: 'Procore ↔ Sage 300 via Agave',
      builtByVendorId: VENDOR,
      claimedAt: '2026-09-01T00:00:00.000Z',
    });
    const res = await patchJson(`/api/vendor/integrations/${PAIR}`, { name: 'Procore Sage' });
    expect(res.status).toBe(200);
    const rows = await causes();
    expect(new Set(rows.map((r) => r.channel))).toEqual(new Set(['indexnow', 'gsc']));
    expect(rows.every((r) => r.productId === PRODUCT && r.vendorId === VENDOR)).toBe(true);
  });

  it('a Free seat writes no cause, as it writes no queue row', async () => {
    auth = FREE_AUTH;
    await patchJson(`/api/vendor/products/${PRODUCT}`, { description: 'x' });
    expect(await causes()).toEqual([]);
  });

  it('two vendors editing one product: one submission per URL, two causes, an empty cause table', async () => {
    await seedCoOwner();
    await patchJson(`/api/vendor/products/${PRODUCT}`, { description: 'First.' });
    auth = AUTH_2;
    await patchJson(`/api/vendor/products/${PRODUCT}`, { description: 'Second.' });

    const productUrl = `${BASE}/products/procore`;
    expect(
      (await causes()).filter((r) => r.channel === 'indexnow' && r.url === productUrl),
    ).toHaveLength(2);

    await drainIndexNowQueue({
      db: t.db,
      env: PUBLIC_ENV,
      metrics: { count: () => {}, gauge: () => {} },
      log: () => {},
      fetchImpl: vi
        .fn()
        .mockResolvedValue(new Response('', { status: 200 })) as unknown as typeof fetch,
    });

    const subs = (await t.db.select().from(recrawlSubmissions)).filter((s) => s.url === productUrl);
    expect(subs).toHaveLength(1);
    const copied = await t.db.select().from(recrawlSubmissionCauses);
    expect(
      copied
        .filter((c) => c.submissionId === subs[0]!.id)
        .map((c) => c.vendorId)
        .sort(),
    ).toEqual([VENDOR, VENDOR_2].sort());
    // Only the Google worklist's causes remain: that queue is cleared by hand.
    expect((await causes()).every((r) => r.channel === 'gsc')).toBe(true);
  });

  it('a throwing cause write never fails the vendor write or its queue rows', async () => {
    const spy = vi
      .spyOn(recrawlCauses, 'enqueueRecrawlCauses')
      .mockRejectedValue(new Error('D1 down'));
    try {
      const res = await patchJson(`/api/vendor/products/${PRODUCT}`, { description: 'x' });
      expect(res.status).toBe(200);
      expect(spy).toHaveBeenCalled();
      expect((await indexNowRows()).length).toBeGreaterThan(0);
      expect((await gscRows()).length).toBeGreaterThan(0);
    } finally {
      spy.mockRestore();
    }
  });
});
