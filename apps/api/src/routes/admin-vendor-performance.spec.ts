/**
 * The six admin Insights reads (AECI-940) mounted as handlers over the real-D1
 * harness. The 401/403 matrix behind the real `requireAdmin()` is in
 * `admin-panel.authz-matrix.spec.ts`; this file covers the handlers and the
 * registration: shapes, 404s, 400s, no audit row, no rate limiter.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  PerformancePairsPageSchema,
  PerformanceProductsPageSchema,
  PerformanceSearchPagesSchema,
  VendorPerformanceCompositionResponseSchema,
  VendorPerformanceResponseSchema,
} from '@aeci/shared';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { auditLog, pageViews, products, productVendors, vendors } from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import type { AuthzVariables } from '../lib/authz';
import { makeTestDb, type TestDb } from '../test/d1';
import { fakeExecutionContext, TEST_ENV } from '../test/helpers';
import { parseCsv } from '../test/performance-seed';
import {
  createAdminVendorPerformanceCompositionHandler,
  createAdminVendorPerformanceExportHandler,
  createAdminVendorPerformanceHandler,
  createAdminVendorPerformancePairsHandler,
  createAdminVendorPerformanceProductsHandler,
  createAdminVendorPerformanceSearchPagesHandler,
} from './admin-vendor-performance';

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = new Date('2026-12-15T12:00:00.000Z');
const V = u(1);
const P1 = u(11);
const P2 = u(12);
const OTHER = u(13);

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(vendors).values([
    { id: V, slug: 'vendor-v', companyName: 'Vendor V' },
    { id: u(2), slug: 'vendor-w', companyName: 'Vendor W' },
  ]);
  await t.db.insert(products).values([
    { id: P1, slug: 'alpha', name: 'Alpha', promotionStatus: 'promoted' },
    { id: P2, slug: 'beta', name: 'Beta', promotionStatus: 'promoted' },
    { id: OTHER, slug: 'gamma', name: 'Gamma', promotionStatus: 'promoted' },
  ]);
  await t.db.insert(productVendors).values([
    { productId: P1, vendorId: V },
    { productId: P2, vendorId: V },
    { productId: OTHER, vendorId: u(2) },
  ]);
  await t.db.insert(pageViews).values([
    { path: '/', createdAt: '2026-01-01T00:00:00.000Z' },
    {
      path: '/products/:slug',
      productId: P1,
      isBot: false,
      createdAt: '2026-12-01T10:00:00.000Z',
    },
    {
      path: '/products/:a/integrations/:b',
      pairProductAId: P1,
      pairProductBId: OTHER,
      isBot: false,
      createdAt: '2026-12-02T10:00:00.000Z',
    },
  ]);
});
afterEach(() => t.dispose());

function app() {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  const deps = { now: () => NOW };
  a.get('/api/admin/vendors/:id/performance', createAdminVendorPerformanceHandler(t.factory, deps));
  a.get(
    '/api/admin/vendors/:id/performance/products',
    createAdminVendorPerformanceProductsHandler(t.factory, deps),
  );
  a.get(
    '/api/admin/vendors/:id/performance/pairs',
    createAdminVendorPerformancePairsHandler(t.factory, deps),
  );
  a.get(
    '/api/admin/vendors/:id/performance/search-pages',
    createAdminVendorPerformanceSearchPagesHandler(t.factory, deps),
  );
  a.get(
    '/api/admin/vendors/:id/performance/export',
    createAdminVendorPerformanceExportHandler(t.factory, deps),
  );
  a.get(
    '/api/admin/vendors/:id/performance/composition',
    createAdminVendorPerformanceCompositionHandler(t.factory, deps),
  );
  return a;
}

const get = (url: string) => app().request(url, {}, TEST_ENV, fakeExecutionContext());

describe('GET /api/admin/vendors/:id/performance', () => {
  it('returns the operator payload, parsed by the shared schema', async () => {
    const res = await get(`/api/admin/vendors/${V}/performance`);
    expect(res.status).toBe(200);
    const body = VendorPerformanceResponseSchema.parse(await res.json());
    expect(body.floor_mode).toBe('operator');
    expect(body.other_crawlers).toEqual([]);
    expect(body.totals.product_views.current).toBe(1);
    expect(body.totals.pair_views.current).toBe(1);
  });

  it('takes the product filter and the window', async () => {
    const res = await get(
      `/api/admin/vendors/${V}/performance?product=${P2}&from=2026-12-01&to=2026-12-07`,
    );
    const body = VendorPerformanceResponseSchema.parse(await res.json());
    expect(body.window.days).toBe(7);
    expect(body.scope.product?.id).toBe(P2);
    expect(body.totals.product_views.current).toBe(0);
  });

  it('is 404 for an unknown vendor and for a product the vendor does not own', async () => {
    expect((await get(`/api/admin/vendors/${u(99)}/performance`)).status).toBe(404);
    expect((await get(`/api/admin/vendors/${V}/performance?product=${OTHER}`)).status).toBe(404);
  });

  it('is 400 for an incomplete day, a lone bound, or a window past 400 days', async () => {
    const bad = [
      'from=2026-12-10&to=2026-12-15',
      'from=2026-12-01',
      'from=2025-01-01&to=2026-12-01',
      'product=not-a-uuid',
    ];
    for (const q of bad) {
      const res = await get(`/api/admin/vendors/${V}/performance?${q}`);
      expect(res.status, q).toBe(400);
    }
  });

  it('writes no audit row', async () => {
    await get(`/api/admin/vendors/${V}/performance`);
    await get(`/api/admin/vendors/${V}/performance/products`);
    await get(`/api/admin/vendors/${V}/performance/pairs`);
    await get(`/api/admin/vendors/${V}/performance/search-pages`);
    await get(`/api/admin/vendors/${V}/performance/export`);
    await get(`/api/admin/vendors/${V}/performance/composition`);
    expect(await t.db.select().from(auditLog)).toEqual([]);
  });
});

describe('the table pages', () => {
  it('products: one page, parsed, with its counts', async () => {
    const res = await get(`/api/admin/vendors/${V}/performance/products?sort=name&limit=1`);
    expect(res.status).toBe(200);
    const body = PerformanceProductsPageSchema.parse(await res.json());
    expect(body).toMatchObject({ total: 1, zero_activity: 1, offset: 0, limit: 1 });
    expect(body.rows.map((r) => r.product.name)).toEqual(['Alpha']);
  });

  it('pairs: one page, parsed', async () => {
    const res = await get(`/api/admin/vendors/${V}/performance/pairs?q=gam`);
    expect(res.status).toBe(200);
    const body = PerformancePairsPageSchema.parse(await res.json());
    expect(body.rows.map((r) => r.pair_key)).toEqual([`${P1}:${OTHER}`]);
  });

  it('search pages: parsed, and empty before the first pull', async () => {
    const res = await get(`/api/admin/vendors/${V}/performance/search-pages`);
    expect(res.status).toBe(200);
    const body = PerformanceSearchPagesSchema.parse(await res.json());
    expect(body).toMatchObject({ floor_mode: 'operator', rows: [], total: 0, limit: 25 });
    const base = `/api/admin/vendors/${V}/performance/search-pages`;
    expect((await get(`${base}?sort=views`)).status).toBe(400);
    expect((await get(`${base}?product=${OTHER}`)).status).toBe(404);
  });

  it('rejects a sort key the table does not have', async () => {
    expect((await get(`/api/admin/vendors/${V}/performance/products?sort=crawls`)).status).toBe(
      400,
    );
    expect((await get(`/api/admin/vendors/${V}/performance/pairs?limit=101`)).status).toBe(400);
  });
});

describe('GET /api/admin/vendors/:id/performance/export', () => {
  it('returns the operator CSV as a no-store attachment with a safe name', async () => {
    const res = await get(
      `/api/admin/vendors/${V}/performance/export?from=2026-12-01&to=2026-12-07`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Content-Disposition')).toBe(
      'attachment; filename="aec-integrations-performance-vendor-v-2026-12-01-to-2026-12-07.csv"',
    );
    const rows = parseCsv(await res.text());
    expect(rows[0]![0]).toBe('section');
    const total = (m: string) =>
      rows.find((r) => r[0] === 'total' && r[1] === 'current' && r[3] === m)?.[6];
    const json = VendorPerformanceResponseSchema.parse(
      await (await get(`/api/admin/vendors/${V}/performance?from=2026-12-01&to=2026-12-07`)).json(),
    );
    expect(Number(total('product_views'))).toBe(json.totals.product_views.current);
    expect(Number(total('pair_views'))).toBe(json.totals.pair_views.current);
    expect(rows.find((r) => r[0] === 'about' && r[3] === 'floor_mode')?.[5]).toBe('operator');
  });

  it('is 404 and 400 exactly like the summary', async () => {
    expect((await get(`/api/admin/vendors/${u(99)}/performance/export`)).status).toBe(404);
    expect((await get(`/api/admin/vendors/${V}/performance/export?product=${OTHER}`)).status).toBe(
      404,
    );
    expect((await get(`/api/admin/vendors/${V}/performance/export?from=2026-12-01`)).status).toBe(
      400,
    );
  });
});

describe('GET /api/admin/vendors/:id/performance/composition', () => {
  it('returns the operator-only composition, parsed by the shared schema', async () => {
    const res = await get(`/api/admin/vendors/${V}/performance/composition`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    const body = VendorPerformanceCompositionResponseSchema.parse(await res.json());
    expect(body.floor_mode).toBe('operator');
    expect(body.candidates).toBe(2);
    expect(body.reasons[0]).toEqual({ reason: 'counted', rows: 2, arrival: 2, spa: 0 });
  });

  it('is 404 for an unknown vendor and an unowned product', async () => {
    expect((await get(`/api/admin/vendors/${u(99)}/performance/composition`)).status).toBe(404);
    expect(
      (await get(`/api/admin/vendors/${V}/performance/composition?product=${OTHER}`)).status,
    ).toBe(404);
  });
});

describe('registration in index.ts', () => {
  const INDEX = readFileSync(join(process.cwd(), 'src', 'index.ts'), 'utf8');

  it.each([
    '/api/admin/vendors/:id/performance',
    '/api/admin/vendors/:id/performance/products',
    '/api/admin/vendors/:id/performance/pairs',
    '/api/admin/vendors/:id/performance/search-pages',
    '/api/admin/vendors/:id/performance/export',
    '/api/admin/vendors/:id/performance/composition',
  ])('%s is a GET behind requireAdmin() with no rate limiter', (path) => {
    const at = INDEX.indexOf(`'${path}',`);
    expect(at, path).toBeGreaterThan(-1);
    // The whole registration call: from `authAdmin.get(` to its closing `);`.
    const start = INDEX.lastIndexOf('authAdmin.', at);
    const call = INDEX.slice(start, INDEX.indexOf(');', at) + 2);
    expect(call.startsWith('authAdmin.get(')).toBe(true);
    expect(call).toContain('requireAdmin()');
    expect(call).not.toContain('rateLimit');
  });
});
