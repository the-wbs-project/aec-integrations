/**
 * The admin Insights reads (AECI-940, `docs/VENDOR_PERFORMANCE_SPEC.md` §4.3 "The admin
 * read", `docs/API_CONTRACTS.md` §6.10):
 *
 *   GET /api/admin/vendors/:id/performance           the report, first rows of each table
 *   GET /api/admin/vendors/:id/performance/products  one page of the Products table
 *   GET /api/admin/vendors/:id/performance/pairs     one page of the Integrations table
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
  PerformanceProductsPageSchema,
  VendorPerformancePairsQuerySchema,
  VendorPerformanceProductsQuerySchema,
  VendorPerformanceQuerySchema,
  VendorPerformanceResponseSchema,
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
} from '../lib/vendor-performance';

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
