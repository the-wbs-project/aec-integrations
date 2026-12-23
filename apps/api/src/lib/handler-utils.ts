/**
 * Shared boilerplate for Phase 2.8 route-handler factories (AECI-111).
 *
 * Both helpers below were previously copy-pasted across the `routes/` files —
 * the DB factory in 9 of them and `validateResponseInDev` in 7. Hoisting them
 * here makes a policy change (e.g. "also skip response validation in staging")
 * a one-file edit instead of a shotgun edit.
 */

import { isPublicSite } from '@aeci/shared/deploy-env';
import type { Context, Env as HonoEnv } from 'hono';

import { getDb, type DbContext } from '../db/client';
import { logBatchToPosthog, submitCount } from '../posthog';
import type { Env } from '../env';

/**
 * Builds the invocation's Drizzle client context from the Worker env (ADR 0065,
 * AECI-2620). Injected into route-handler factories (defaulting to `getDb`) so tests
 * pass a client over the test database (`test/d1.ts`).
 */
export type DbFactory = (env: Env) => DbContext;

/**
 * The write path's DbContext. Since the Postgres flip it is the same client as a read's:
 * one connection per invocation, reading and writing the primary, so a pre-write read
 * always sees the latest committed state. The D1 Sessions API anchor (`'first-primary'`)
 * and the `x-d1-bookmark` header it used went with D1. An inbound `x-d1-bookmark` is
 * ignored. Kept as a named helper so write handlers still read as writes.
 */
export function writeDb<E extends HonoEnv & { Bindings: Env }>(
  c: Context<E>,
  dbFor: DbFactory = getDb,
): DbContext {
  return dbFor(c.env);
}

/**
 * Inline response-shape validation. Phase 2.8 acceptance criterion requires
 * the response to be Zod-validated in dev/preview/staging so mapper drift
 * fails loudly, but stripped on the public tiers (production + demo, which run
 * the real build at audience traffic) to avoid the per-request cost.
 */
export function validateResponseInDev(env: Env, validate: () => void): void {
  if (!isPublicSite(env.ENV)) validate();
}

/** Shape needed to detect + report a product with no primary vendor. */
type VendorBearingProduct = { id: string; slug: string; vendor: unknown };

/**
 * Data-gap observability for missing primary vendors (AECI-115). A product with
 * no `ProductVendor` row is rendered as an empty state instead of a fabricated
 * `/vendors/unknown` link — but that gap would otherwise be invisible to
 * operators. For every product whose `vendor` is `null` we emit a `warn` log
 * (naming the slug) and bump the `aeci.api.data_gap` count metric so the gap is
 * visible in Datadog. Best-effort: both helpers are fire-and-forget and no-op
 * without `POSTHOG_PROJECT_KEY` (see `posthog.ts`), so a curated, gap-free DB pays
 * nothing. The emit is wrapped in try/catch — like `metricsMiddleware` — so a
 * missing `ExecutionContext` (non-Worker test harness) can never turn a
 * legitimately vendorless product into a 500; observability MUST NOT break the
 * request path. Cataloged in `docs/OBSERVABILITY.md` §14.
 */
export function reportMissingVendors(
  c: Context<{ Bindings: Env }>,
  products: ReadonlyArray<VendorBearingProduct>,
): void {
  const missing = products.filter((p) => p.vendor === null);
  if (missing.length === 0) return;

  try {
    // One request for every gap on the page, never one per product (AECI-1112). A
    // public read page can list many vendorless products, and a Worker invocation
    // holds only about six open connections (AECI-666).
    logBatchToPosthog(
      c.executionCtx,
      c.env,
      c.req.raw,
      missing.map((p) => ({
        level: 'warn' as const,
        message: `Data gap: product ${p.slug} has no primary vendor`,
        data_gap: 'missing_vendor',
        product_id: p.id,
        product_slug: p.slug,
      })),
    );
    submitCount(c.executionCtx, c.env, c.req.raw, 'aeci.api.data_gap', missing.length, [
      'gap_type:missing_vendor',
    ]);
  } catch (error) {
    // Observability MUST NOT break the request path — including a missing
    // ExecutionContext in non-Worker test harnesses (mirrors metricsMiddleware).
    console.warn('reportMissingVendors: emit failed', error);
  }
}
