/**
 * The admin Insights reads (AECI-940, `docs/VENDOR_PERFORMANCE_SPEC.md` §4.3 "The admin
 * read", `docs/API_CONTRACTS.md` §6.10):
 *
 *   GET /api/admin/vendors/:id/performance           the report, first rows of each table
 *   GET /api/admin/vendors/:id/performance/products  one page of the Products table
 *   GET /api/admin/vendors/:id/performance/pairs     one page of the Integrations table
 *   GET /api/admin/vendors/:id/performance/search-pages  one page of the Google pages table
 *   GET /api/admin/vendors/:id/performance/export    the report as CSV (§4.2)
 *   GET /api/admin/vendors/:id/performance/composition  operator only, what the counted
 *                                                    views are made of (ruled 2026-12-16)
 *
 * `requireAdmin()` only (registered in `index.ts`). No `analytics.view` check: the
 * operator checks the data whatever plan the vendor holds. Reads: no audit row, never
 * rate-limited. An unknown vendor is 404, and so is a `product` the vendor does not own.
 *
 * Every handler calls the one reader in `lib/vendor-performance.ts` with floor mode
 * `operator`. The vendor twins at the handoff (AECI-2499) call it with `vendor`.
 */

import {
  ApiErrorCode,
  PerformancePairsPageSchema,
  VendorPerformanceCompositionResponseSchema,
  VendorPerformanceExportQuerySchema,
  PerformanceProductsPageSchema,
  PerformanceSearchPagesSchema,
  VendorPerformancePairsQuerySchema,
  VendorPerformanceProductsQuerySchema,
  VendorPerformanceQuerySchema,
  VendorPerformanceResponseSchema,
  VendorPerformanceSearchPagesQuerySchema,
} from '@aeci/shared';
import type { Context } from 'hono';

import { getDb } from '../db/client';
import type { Env } from '../env';
import { ApiError } from '../errors';
import { json } from '../http';
import type { AuthzVariables } from '../lib/authz';
import { validateResponseInDev, type DbFactory } from '../lib/handler-utils';
import {
  readVendorPerformance,
  readVendorPerformancePairs,
  readVendorPerformanceProducts,
  readVendorPerformanceSearchPages,
} from '../lib/vendor-performance';
import { readVendorPerformanceComposition } from '../lib/vendor-performance-composition';
import { exportVendorPerformanceCsv } from '../lib/vendor-performance-export';

type AdminContext = Context<{ Bindings: Env; Variables: AuthzVariables }>;

export interface AdminVendorPerformanceDeps {
  now?: () => Date;
}

function vendorIdOf(c: AdminContext): string {
  const id = c.req.param('id');
  if (!id) throw new ApiError(400, ApiErrorCode.VALIDATION_FAILED, 'Missing id', { field: 'id' });
  return id;
}

function searchParams(c: AdminContext): Record<string, string> {
  return Object.fromEntries(new URL(c.req.url).searchParams);
}

/** `GET /api/admin/vendors/:id/performance`. */
export function createAdminVendorPerformanceHandler(
  dbFor: DbFactory = getDb,
  deps: AdminVendorPerformanceDeps = {},
): (c: AdminContext) => Promise<Response> {
  const clock = deps.now ?? (() => new Date());
  return async (c) => {
    const vendorId = vendorIdOf(c);
    const query = VendorPerformanceQuerySchema.parse(searchParams(c));
    const { db } = dbFor(c.env);
    const body = await readVendorPerformance(db, {
      vendorId,
      mode: 'operator',
      query,
      now: clock(),
    });
    validateResponseInDev(c.env, () => VendorPerformanceResponseSchema.parse(body));
    return json(body);
  };
}

/** `GET /api/admin/vendors/:id/performance/products`. */
export function createAdminVendorPerformanceProductsHandler(
  dbFor: DbFactory = getDb,
  deps: AdminVendorPerformanceDeps = {},
): (c: AdminContext) => Promise<Response> {
  const clock = deps.now ?? (() => new Date());
  return async (c) => {
    const vendorId = vendorIdOf(c);
    const query = VendorPerformanceProductsQuerySchema.parse(searchParams(c));
    const { db } = dbFor(c.env);
    const body = await readVendorPerformanceProducts(db, {
      vendorId,
      mode: 'operator',
      query,
      now: clock(),
    });
    validateResponseInDev(c.env, () => PerformanceProductsPageSchema.parse(body));
    return json(body);
  };
}

/** `GET /api/admin/vendors/:id/performance/pairs`. */
export function createAdminVendorPerformancePairsHandler(
  dbFor: DbFactory = getDb,
  deps: AdminVendorPerformanceDeps = {},
): (c: AdminContext) => Promise<Response> {
  const clock = deps.now ?? (() => new Date());
  return async (c) => {
    const vendorId = vendorIdOf(c);
    const query = VendorPerformancePairsQuerySchema.parse(searchParams(c));
    const { db } = dbFor(c.env);
    const body = await readVendorPerformancePairs(db, {
      vendorId,
      mode: 'operator',
      query,
      now: clock(),
    });
    validateResponseInDev(c.env, () => PerformancePairsPageSchema.parse(body));
    return json(body);
  };
}

/** `GET /api/admin/vendors/:id/performance/search-pages`. */
export function createAdminVendorPerformanceSearchPagesHandler(
  dbFor: DbFactory = getDb,
  deps: AdminVendorPerformanceDeps = {},
): (c: AdminContext) => Promise<Response> {
  const clock = deps.now ?? (() => new Date());
  return async (c) => {
    const vendorId = vendorIdOf(c);
    const query = VendorPerformanceSearchPagesQuerySchema.parse(searchParams(c));
    const { db } = dbFor(c.env);
    const body = await readVendorPerformanceSearchPages(db, {
      vendorId,
      mode: 'operator',
      query,
      now: clock(),
    });
    validateResponseInDev(c.env, () => PerformanceSearchPagesSchema.parse(body));
    return json(body);
  };
}

/**
 * `GET /api/admin/vendors/:id/performance/export`: the report as CSV, from the same read
 * as the summary (`lib/vendor-performance-export.ts`). Operator floor mode: exact counts
 * with the floor markers, the totals and the "What is in Other" rows (§4.2, amended
 * 2026-12-15). `no-store`, like every API read: the file holds one vendor's figures.
 */
export function createAdminVendorPerformanceExportHandler(
  dbFor: DbFactory = getDb,
  deps: AdminVendorPerformanceDeps = {},
): (c: AdminContext) => Promise<Response> {
  const clock = deps.now ?? (() => new Date());
  return async (c) => {
    const vendorId = vendorIdOf(c);
    const query = VendorPerformanceExportQuerySchema.parse(searchParams(c));
    const { db } = dbFor(c.env);
    const { filename, csv, report } = await exportVendorPerformanceCsv(db, {
      vendorId,
      mode: 'operator',
      query,
      now: clock(),
    });
    validateResponseInDev(c.env, () => VendorPerformanceResponseSchema.parse(report.body));
    return new Response(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        // `performanceCsvFilename` emits only [a-z0-9.-], so no quoting is needed inside.
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  };
}

/**
 * `GET /api/admin/vendors/:id/performance/composition`. Operator only. Ruled 2026-12-16
 * (ruling H): kept (`lib/vendor-performance-composition.ts`). There is no vendor twin.
 */
export function createAdminVendorPerformanceCompositionHandler(
  dbFor: DbFactory = getDb,
  deps: AdminVendorPerformanceDeps = {},
): (c: AdminContext) => Promise<Response> {
  const clock = deps.now ?? (() => new Date());
  return async (c) => {
    const vendorId = vendorIdOf(c);
    const query = VendorPerformanceQuerySchema.parse(searchParams(c));
    const { db } = dbFor(c.env);
    const body = await readVendorPerformanceComposition(db, { vendorId, query, now: clock() });
    validateResponseInDev(c.env, () => VendorPerformanceCompositionResponseSchema.parse(body));
    return json(body);
  };
}
