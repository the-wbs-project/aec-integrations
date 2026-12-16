/**
 * Phase 2.8 (AECI-54) taxonomy detail endpoint factory — Drizzle/D1 (ADR 0016 /
 * AECI-253).
 *
 *   GET /api/categories/:slug | /api/audiences/:slug | /api/phases/:slug
 *   | /api/trades/:slug
 *
 * The four handlers differ only by facet, so this factory parameterises on
 * `resource` (called 4× from `index.ts`). Each loads the term row with its stored
 * `product_count` and `integration_count` (AECI-2257), and nothing else.
 *
 * **No product list (AECI-2334).** The detail used to embed every product carrying
 * the term, unbounded: 307 rows for the Construction phase, read from D1 and
 * serialized into the browse page's TransferState on every SSR render. The browse
 * page has drawn its grid from `GET /api/products?{kind}_slug=` since AECI-1508 and
 * tagged only that page since AECI-2056, so nothing read the list. A caller that
 * needs a term's products pages them from `/api/products`, which applies the same
 * hidden-listing rule (AECI-1238).
 *
 * `trade` (§5.5a / AECI-541) resolves like its siblings and is **not**
 * publication-gated: a term below `TRADE_PUBLISH_MIN_PRODUCTS` still returns 200
 * with its real (possibly zero) `product_count`, so crossing the floor later needs
 * no redirect. The `noindex` decision belongs to the rendering surface.
 */

import { eq } from 'drizzle-orm';
import type { Context } from 'hono';

import { getDb } from '../db/client';
import {
  taxonomyAudiences,
  taxonomyCategories,
  taxonomyPhases,
  taxonomyTrades,
} from '../db/schema';
import type { Env } from '../env';
import { ApiError, notFoundError } from '../errors';
import { json } from '../http';
import {
  audienceTermConfig,
  categoryTermConfig,
  phaseTermConfig,
  toTaxonomyTermWithCount,
  tradeTermConfig,
  type RawTaxonomyTermRow,
} from '../lib/drizzle-helpers';
import { validateResponseInDev, type DbFactory } from '../lib/handler-utils';

/** Taxonomy resources that expose a detail endpoint. */
type TaxonomyResource = 'category' | 'audience' | 'phase' | 'trade';

export interface TaxonomyDetailConfig {
  /** Resource label for the 400 (`Missing <resource> slug`) + 404 `details.resource`. */
  resource: TaxonomyResource;
  /** Response schema, parsed in non-production via `validateResponseInDev`. */
  schema: { parse(value: unknown): unknown };
}

export function createTaxonomyDetailHandler(
  config: TaxonomyDetailConfig,
  dbFor: DbFactory = getDb,
): (c: Context<{ Bindings: Env }>) => Promise<Response> {
  return async (c) => {
    const slug = c.req.param('slug');
    if (!slug) {
      throw new ApiError(400, 'VALIDATION_FAILED', `Missing ${config.resource} slug`, {
        field: 'slug',
      });
    }

    const { db } = dbFor(c.env);
    let row: RawTaxonomyTermRow | undefined;

    // The term row only (AECI-2334): one read by the unique slug, whatever the term's size.
    switch (config.resource) {
      case 'category':
        row = await db.query.taxonomyCategories.findFirst({
          ...categoryTermConfig,
          where: eq(taxonomyCategories.slug, slug),
        });
        break;
      case 'audience':
        row = await db.query.taxonomyAudiences.findFirst({
          ...audienceTermConfig,
          where: eq(taxonomyAudiences.slug, slug),
        });
        break;
      case 'phase':
        row = await db.query.taxonomyPhases.findFirst({
          ...phaseTermConfig,
          where: eq(taxonomyPhases.slug, slug),
        });
        break;
      case 'trade':
        row = await db.query.taxonomyTrades.findFirst({
          ...tradeTermConfig,
          where: eq(taxonomyTrades.slug, slug),
        });
        break;
    }

    if (!row) throw notFoundError(config.resource, { slug });

    const body = toTaxonomyTermWithCount(row);

    validateResponseInDev(c.env, () => {
      config.schema.parse(body);
    });

    return json(body);
  };
}
