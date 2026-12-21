/**
 * Phase 2.8 (AECI-54) integrations endpoints — Drizzle/D1 (ADR 0016 / AECI-253).
 *
 *   GET /api/integrations/:id   — single integration detail with vendor/connector
 *                                 hydration.
 *   GET /api/products/:slug/integrations/:otherSlug (+ /timeline, /alternatives)
 *                               — the product-pair reads.
 *
 * The unfiltered list `GET /api/integrations` was retired by AECI-2394 (ruled
 * 2026-12-07). It read the whole delivered tier on every call and had no
 * first-party caller. The bare path now falls to the `/api/*` catch-all 404.
 */

import {
  IntegrationDetailSchema,
  RetiredIntegrationDetailSchema,
  isClaimPubliclyBacked,
  PairAlternativesSchema,
  PairTimelineResponseSchema,
  type PairAlternatives,
  ProductPairResponseSchema,
  type IntegrationDetail,
  type RetiredIntegrationDetail,
  type PairTimelineResponse,
  type ProductPairResponse,
} from '@aeci/shared';
import { vendorTiersFromMirror } from '@aeci/shared/version-diff';
import { and, asc, eq, inArray, or, sql } from 'drizzle-orm';
import type { Context } from 'hono';

import { getDb } from '../db/client';
import { connectorEvidencedPairs, integrations, products, productVersions } from '../db/schema';
import type { Env } from '../env';
import { ApiError, notFoundError } from '../errors';
import { json } from '../http';
import { textAsc } from '../lib/collation';
import { movedPairCandidatesQuery, pickMovedPair } from '../lib/pair-redirect';
import {
  connectorEvidencedPairPairConfig,
  connectorEvidencedPairTimelineConfig,
  integrationDetailConfig,
  integrationPairConfig,
  integrationTimelineConfig,
  integrationOwnerFlowContext,
  evidencedPairOwnerFlowContext,
  pairAlternativesConfig,
  pickPrimaryVendorRow,
  productPairSubjectConfig,
  productVersionDiffGateConfig,
  toIntegrationDetail,
  toPairAlternatives,
  toPairTimelines,
  type RawPairAlternativesRow,
  toProductPairResponse,
  VERSION_ORDER,
} from '../lib/drizzle-helpers';
import {
  evidencedPairCorrectionsQuery,
  groupCorrections,
  integrationCorrectionsQuery,
  productCorrectionsQuery,
} from '../lib/field-corrections';
import { maskPairResponse } from '../lib/field-hide-mask';
import {
  evidencedPairHidesQuery,
  groupHides,
  integrationHidesQuery,
  maskHiddenFields,
  productHidesQuery,
} from '../lib/field-hides';
import { validateResponseInDev, type DbFactory } from '../lib/handler-utils';
import { liveEvidencedPairWhere, liveIntegrationWhere } from '../lib/live-integration';
import { withOwnerVotes, type OwnerFlowContext } from '../lib/owner-flows';
import { noHiddenEndpointOn, visibleProductWhere } from '../lib/listing-visibility';
import {
  CONTEXT_VERSION_PARAM,
  OTHER_VERSION_PARAM,
  resolveDiffAccess,
  resolveVersionSelection,
} from '../lib/pair-version-diff';
import { resolveIntegrationOrderBy } from '../lib/sort';
import { runBatch } from '../db/batch';
import { scalarMax, scalarMin } from '../db/dialect';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createIntegrationDetailHandler(
  dbFor: DbFactory = getDb,
): (c: Context<{ Bindings: Env }>) => Promise<Response> {
  return async (c) => {
    const id = c.req.param('id');
    if (!id) {
      throw new ApiError(400, 'VALIDATION_FAILED', 'Missing integration id', { field: 'id' });
    }
    if (!UUID_REGEX.test(id)) {
      throw notFoundError('integration', { id });
    }

    const { db } = dbFor(c.env);
    // NOT filtered on `retired_at`, deliberately (AECI-1010 ruling, 2026-09-22). The
    // only caller is the SSR Worker's legacy `/integrations/:id` 301, which needs a
    // retired row's two slugs to keep redirecting to the pair page. The pair page
    // then renders with no live mechanism and falls to its `noindex` branch. A
    // retired row answers ONLY those slugs (`RetiredIntegrationDetailSchema`): it is
    // off the public record, so its name and content are not served.
    const [row, hideRows] = await Promise.all([
      db.query.integrations.findFirst({
        ...integrationDetailConfig,
        // AECI-1238: a row touching a hidden product is unknown here, so the legacy
        // 301 never points at a pair page whose listing AECi took down.
        where: and(
          eq(integrations.id, id),
          noHiddenEndpointOn([
            integrations.sourceProductId,
            integrations.targetProductId,
            integrations.poweredByProductId,
          ]),
        ),
      }),
      // AECi's active value hides on the row (AECI-1238 §11d.7). This detail feeds only
      // the legacy 301, but it is public, so it masks like the pair page.
      integrationHidesQuery(db, eq(integrations.id, id)),
    ]);

    if (!row) throw notFoundError('integration', { id });

    // AECI-2192 (ruling 66, "the public sees nothing"): a row a vendor's removal took
    // off the site answers exactly as a retired row does, the two slugs only. Before
    // this, a vetoed row that was not also retired served its full detail here.
    if (row.retiredAt || row.vetoedAt) {
      const retired: RetiredIntegrationDetail = {
        id: row.id,
        retired: true,
        source: { slug: row.sourceProduct.slug },
        target: { slug: row.targetProduct.slug },
      };
      validateResponseInDev(c.env, () => {
        RetiredIntegrationDetailSchema.parse(retired);
      });
      return json(retired);
    }

    const body: IntegrationDetail = maskHiddenFields(
      toIntegrationDetail(row),
      groupHides(hideRows).get(row.id) ?? [],
    );

    validateResponseInDev(c.env, () => {
      IntegrationDetailSchema.parse(body);
    });

    return json(body);
  };
}

/**
 * `GET /api/products/:contextSlug/integrations/:otherSlug` — the product-PAIR
 * read (Stage 1.5 §7 — AECI-294). Resolves the two products by slug and returns
 * every integration between them (either source/target orientation) as
 * mechanisms, with each mechanism's direction translated into the context
 * product's frame. 404 when either slug is missing/unknown or the two are equal;
 * a valid-but-unconnected pair is a 200 with `mechanisms: []`.
 *
 * **AECI-303 (§9)** adds the two version selectors:
 * `?context_version=<label>&other_version=<label>`, defaulting to latest × latest.
 * Selection resolves in `resolveVersionSelection`, which also makes the single API
 * consult of the `canViewVersionDiff` seam. An unknown/renamed/over-long label
 * **degrades to latest and never 404s** — the pair exists, only the selection is
 * stale, and the resolved values are echoed in `version_diff.selected` so the UI
 * shows what was actually served. `version_diff` is `null` (and the response is the
 * pre-AECI-303 shape) whenever the diff does not apply, which is the ordinary case
 * for the whole catalog today.
 */
export function createProductPairHandler(
  dbFor: DbFactory = getDb,
): (c: Context<{ Bindings: Env }>) => Promise<Response> {
  return async (c) => {
    // The first path segment reuses the `:slug` param name shared by the other
    // `/api/products/:slug…` routes (Hono rejects differing param names at the
    // same position); it carries the *context* product slug for the pair.
    const contextSlug = c.req.param('slug');
    const otherSlug = c.req.param('otherSlug');
    if (!contextSlug || !otherSlug) {
      throw new ApiError(400, 'VALIDATION_FAILED', 'Missing product slug', { field: 'slug' });
    }
    // The two endpoints of a pair are always distinct (the integrations table's
    // distinct-endpoints check guarantees no self-integration), so equal slugs
    // can never yield a pair — 404 without touching the DB.
    if (contextSlug === otherSlug) {
      throw notFoundError('product', { slug: otherSlug });
    }

    const { db } = dbFor(c.env);

    // AECI-1506: ONE D1 round trip for the whole read. The pair page is the busiest
    // public route and each statement is a millisecond or two, so the cost was the
    // serial trips from the visitor's colo to the replica, never the SQL.
    //
    // The two product lookups stay their own statements, so a missing slug is still
    // told apart from a pair with no edge (404 vs 200 + `noindex`). Everything else
    // keys on the slugs through `(SELECT id FROM products WHERE slug = ?)` rather
    // than on ids it would need a first trip to learn. A missing product makes those
    // subselects NULL, the reads match nothing, and the 404 below wins.
    // AECI-1238: a hidden endpoint 404s the pair, exactly like an unknown slug.
    const productIdBySlug = (slug: string) =>
      db
        .select({ id: products.id })
        .from(products)
        .where(and(eq(products.slug, slug), visibleProductWhere));
    const contextId = sql`(${productIdBySlug(contextSlug)})`;
    const otherId = sql`(${productIdBySlug(otherSlug)})`;

    //
    // The product lookups are `findMany` + `limit: 1`, never `findFirst`: in a D1
    // batch, drizzle 0.45 maps a `findFirst` that matched nothing through the row
    // mapper and throws, which turned every unknown slug into a 500.
    const [
      contextRows,
      otherRows,
      rows,
      evidencedRows,
      versionRows,
      moveCandidates,
      integrationCorrections,
      evidencedCorrections,
      integrationHideRows,
      evidencedHideRows,
      productHideRows,
      productCorrections,
    ] = await runBatch(db, [
      db.query.products.findMany({
        ...productPairSubjectConfig,
        where: and(eq(products.slug, contextSlug), visibleProductWhere),
        limit: 1,
      }),
      db.query.products.findMany({
        ...productPairSubjectConfig,
        where: and(eq(products.slug, otherSlug), visibleProductWhere),
        limit: 1,
      }),
      db.query.integrations.findMany({
        ...integrationPairConfig,
        // Live rows only (AECI-1010). With no live mechanism left the pair page
        // falls to its existing `noindex` branch.
        where: and(
          or(
            and(
              eq(integrations.sourceProductId, contextId),
              eq(integrations.targetProductId, otherId),
            ),
            and(
              eq(integrations.sourceProductId, otherId),
              eq(integrations.targetProductId, contextId),
            ),
          ),
          liveIntegrationWhere,
        ),
        orderBy: resolveIntegrationOrderBy('name'),
      }),
      // The evidenced-pair read is the AECI-721 second source (§13.1's delivered
      // tier). It is NOT an optimisation to fold away: after the migration, 19
      // production pairs live only in `connector_evidenced_pairs`, and querying
      // `integrations` alone would render "no integrations" for a pair that has a
      // working one. Its `where` needs no orientation `or` — the table stores the
      // pair canonically (`product_a_id < product_b_id`, a CHECK), so the two ids
      // sorted is the only key that can match. SQLite's scalar `min()` / `max()`
      // sort them with the same BINARY comparison the CHECK uses.
      db.query.connectorEvidencedPairs.findMany({
        ...connectorEvidencedPairPairConfig,
        where: and(
          eq(connectorEvidencedPairs.productAId, scalarMin(contextId, otherId)),
          eq(connectorEvidencedPairs.productBId, scalarMax(contextId, otherId)),
          liveEvidencedPairWhere,
        ),
        orderBy: [textAsc(connectorEvidencedPairs.name), asc(connectorEvidencedPairs.id)],
      }),
      db.query.productVersions.findMany({
        columns: {
          id: true,
          productId: true,
          label: true,
          releasedAt: true,
          sortKey: true,
          createdAt: true,
        },
        where: inArray(
          productVersions.productId,
          db
            .select({ id: products.id })
            .from(products)
            .where(inArray(products.slug, [contextSlug, otherSlug])),
        ),
        orderBy: VERSION_ORDER,
      }),
      // AECI-953: read on every request, applied only to an empty pair (below).
      movedPairCandidatesQuery(db, contextSlug, otherSlug),
      // AECi's corrections on this pair's rows (AECI-1614). Two statements on the same
      // keys as the reads above: no round trip added, no query per row.
      integrationCorrectionsQuery(
        db,
        or(
          and(
            eq(integrations.sourceProductId, contextId),
            eq(integrations.targetProductId, otherId),
          ),
          and(
            eq(integrations.sourceProductId, otherId),
            eq(integrations.targetProductId, contextId),
          ),
        ),
      ),
      evidencedPairCorrectionsQuery(
        db,
        and(
          eq(connectorEvidencedPairs.productAId, scalarMin(contextId, otherId)),
          eq(connectorEvidencedPairs.productBId, scalarMax(contextId, otherId)),
        ),
      ),
      // AECi's active value hides on the same rows (AECI-1238 §11d.7), masked below.
      integrationHidesQuery(
        db,
        or(
          and(
            eq(integrations.sourceProductId, contextId),
            eq(integrations.targetProductId, otherId),
          ),
          and(
            eq(integrations.sourceProductId, otherId),
            eq(integrations.targetProductId, contextId),
          ),
        ),
      ),
      evidencedPairHidesQuery(
        db,
        and(
          eq(connectorEvidencedPairs.productAId, scalarMin(contextId, otherId)),
          eq(connectorEvidencedPairs.productBId, scalarMax(contextId, otherId)),
        ),
      ),
      // AECI-1822: the two subjects now carry `tool_integrations_url` and `api_docs_url`,
      // both hideable on a product. Keyed on the same slug subselects, so still one trip.
      productHidesQuery(db, or(eq(products.id, contextId), eq(products.id, otherId))),
      // AECI-1827: AECi's corrections on the two products, so the empty pair page captions a
      // corrected or removed link or term as the product page does. Same keys, same trip.
      productCorrectionsQuery(db, or(eq(products.id, contextId), eq(products.id, otherId))),
    ]);
    const [contextProduct] = contextRows;
    const [otherProduct] = otherRows;
    if (!contextProduct) throw notFoundError('product', { slug: contextSlug });
    if (!otherProduct) throw notFoundError('product', { slug: otherSlug });

    // Whether ANY live attestation on this pair is version-stamped. Both products
    // can have releases while nothing on this pair varies by them, and selectors
    // that cannot change anything are worse than none — so this decides, with the
    // claims in hand, whether §9 applies at all.
    // Both arms, since AECI-1035 gave evidenced pairs their claims. Public claims
    // only (AECI-1314): a withheld claim's stamps must not open selectors that
    // change nothing a reader can see.
    // AECI-2039: after the owner's answers join, as in the mappers, so a flow the owner
    // of a Sync Service pair removed cannot open selectors either.
    const stamped = (claims: (typeof rows)[number]['claims'], ctx: OwnerFlowContext) =>
      withOwnerVotes(claims, ctx).some(
        (claim) =>
          isClaimPubliclyBacked(claim) &&
          claim.attestations.some(
            (a) => a.introducedVersionId !== null || a.deprecatedVersionId !== null,
          ),
      );
    const hasVersionStamps =
      rows.some((row) => stamped(row.claims, integrationOwnerFlowContext(row))) ||
      evidencedRows.some((row) => stamped(row.claims, evidencedPairOwnerFlowContext(row)));

    const versions = resolveVersionSelection({
      versionRows,
      contextProductId: contextProduct.id,
      otherProductId: otherProduct.id,
      contextParam: c.req.query(CONTEXT_VERSION_PARAM),
      otherParam: c.req.query(OTHER_VERSION_PARAM),
      // AECI-304: the gate reads the PAIR'S vendors, never the reader — so it stays
      // a pure function of the two slugs in the URL and the page stays edge-cacheable.
      // `verified` is the mirror of an `active` entitlement row; the entitlement
      // table is never queried on a read path (`STAGE_2_PAID_TIERS_SPEC.md` §2.5).
      // It is read off the RAW vendor row: the public `vendor` link no longer
      // carries it (AECI-1266).
      pairVendorTiers: vendorTiersFromMirror([
        pickPrimaryVendorRow(contextProduct.productVendors),
        pickPrimaryVendorRow(otherProduct.productVendors),
      ]),
      hasVersionStamps,
    });

    const body: ProductPairResponse = maskPairResponse(
      toProductPairResponse(
        contextProduct,
        otherProduct,
        rows,
        evidencedRows,
        versions ?? undefined,
        groupCorrections(integrationCorrections, evidencedCorrections, productCorrections),
      ),
      groupHides(integrationHideRows, evidencedHideRows, productHideRows),
    );

    // AECI-953 — an empty pair may be an empty pair, or it may be a page whose content
    // moved. Applied ONLY when both anchor tables came back empty: a pair that still
    // has one mechanism is not a moved page, it is a smaller one, and redirecting it
    // would hide live content. The move read itself already ran in the batch above.
    if (!body.mechanisms.length) {
      body.moved_to = pickMovedPair(moveCandidates, contextSlug, otherSlug);
    }

    validateResponseInDev(c.env, () => {
      ProductPairResponseSchema.parse(body);
    });

    return json(body);
  };
}

/**
 * `GET /api/products/:slug/integrations/:otherSlug/timeline` — the per-claim
 * attestation **history** for a pair (AECI-303 / §9.1).
 *
 * Pair-scoped rather than claim-scoped so one browser fetch serves every provenance
 * popover on the page. Deliberately a **separate, lazy** read rather than inline on
 * the pair response, for one decisive reason: history is the gateable depth (§9.3),
 * and the pair page is stored in a shared, URL-keyed edge cache. AECI-304 put that
 * gate on the PAIR'S vendors rather than the reader, so it stayed URL-derived and
 * `STAGE_1_SPEC.md` §9.1a holds — but the separation still earns its keep: `/api/*`
 * responses are `private, no-store`, and this is the only unbounded payload in the
 * system, since the append-only log grows forever.
 *
 * 404 rules mirror the pair read exactly (unknown slug, equal slugs), so a reader
 * who can see the pair can ask for its history and no more.
 */
export function createPairTimelineHandler(
  dbFor: DbFactory = getDb,
): (c: Context<{ Bindings: Env }>) => Promise<Response> {
  return async (c) => {
    const contextSlug = c.req.param('slug');
    const otherSlug = c.req.param('otherSlug');
    if (!contextSlug || !otherSlug) {
      throw new ApiError(400, 'VALIDATION_FAILED', 'Missing product slug', { field: 'slug' });
    }
    if (contextSlug === otherSlug) {
      throw notFoundError('product', { slug: otherSlug });
    }

    const { db } = dbFor(c.env);
    // `productVersionDiffGateConfig` widens the old `{ id: true }` by exactly the
    // vendor links the §9.3 gate reads (AECI-304). Same config + same
    // `pickPrimaryVendorRow` as the pair read, so the two endpoints cannot disagree
    // about which vendor of a multi-vendor product decides the gate.
    const [contextProduct, otherProduct] = await Promise.all([
      db.query.products.findFirst({
        ...productVersionDiffGateConfig,
        where: and(eq(products.slug, contextSlug), visibleProductWhere),
      }),
      db.query.products.findFirst({
        ...productVersionDiffGateConfig,
        where: and(eq(products.slug, otherSlug), visibleProductWhere),
      }),
    ]);
    if (!contextProduct) throw notFoundError('product', { slug: contextSlug });
    if (!otherProduct) throw notFoundError('product', { slug: otherSlug });

    // The timeline IS history, so `historical` is unconditionally true. Routed
    // through `resolveDiffAccess` rather than calling `canViewVersionDiff` directly,
    // which is what keeps the seam at exactly one consult site repo-wide (§9.3).
    // The tiers are the PAIR'S, never the reader's (AECI-304).
    const access = resolveDiffAccess(
      true,
      vendorTiersFromMirror([
        pickPrimaryVendorRow(contextProduct.productVendors),
        pickPrimaryVendorRow(otherProduct.productVendors),
      ]),
    );
    if (access === 'latest_only') {
      const gated: PairTimelineResponse = { claims: [], diff_access: access };
      validateResponseInDev(c.env, () => {
        PairTimelineResponseSchema.parse(gated);
      });
      return json(gated);
    }

    // Canonical order for the evidenced arm, exactly as the pair read computes it.
    const [pairA, pairB] =
      contextProduct.id < otherProduct.id
        ? [contextProduct.id, otherProduct.id]
        : [otherProduct.id, contextProduct.id];

    // The evidenced arm is AECI-1035: without it every claim on a connector-powered
    // pair had no history, and its provenance popover rendered blank.
    const [rows, evidencedRows, versionRows] = await Promise.all([
      db.query.integrations.findMany({
        ...integrationTimelineConfig,
        // Live rows only (AECI-1010). With no live mechanism left the pair page
        // falls to its existing `noindex` branch.
        where: and(
          or(
            and(
              eq(integrations.sourceProductId, contextProduct.id),
              eq(integrations.targetProductId, otherProduct.id),
            ),
            and(
              eq(integrations.sourceProductId, otherProduct.id),
              eq(integrations.targetProductId, contextProduct.id),
            ),
          ),
          liveIntegrationWhere,
        ),
      }),
      db.query.connectorEvidencedPairs.findMany({
        ...connectorEvidencedPairTimelineConfig,
        where: and(
          eq(connectorEvidencedPairs.productAId, pairA),
          eq(connectorEvidencedPairs.productBId, pairB),
          liveEvidencedPairWhere,
        ),
      }),
      db.query.productVersions.findMany({
        columns: { id: true, label: true },
        where: inArray(productVersions.productId, [contextProduct.id, otherProduct.id]),
      }),
    ]);

    // Only the label lookup is needed here — presence and ordering are the pair
    // read's job, and a history row is rendered, never compared.
    const labelById = new Map(versionRows.map((row) => [row.id, row.label]));
    const body: PairTimelineResponse = {
      claims: toPairTimelines(rows, evidencedRows, contextProduct.id, {
        versionLabel: (versionId) => (versionId === null ? undefined : labelById.get(versionId)),
      }),
      diff_access: access,
    };

    validateResponseInDev(c.env, () => {
      PairTimelineResponseSchema.parse(body);
    });

    return json(body);
  };
}

/**
 * `GET /api/products/:slug/integrations/:otherSlug/alternatives` (AECI-341, AECI-1829,
 * AECI-1830; `STAGE_1_5_SPEC.md` §11.3 and §11.4). The empty pair page's "What you would
 * be moving" and closest matches, for both kept products, in one D1 round trip: one
 * statement per product, through the product page's own relations and live filters.
 *
 * 404 rules mirror the pair read (unknown or hidden slug, equal slugs). The SSR resolver
 * calls it only for an empty pair. The response reads no visitor, plan or license, so the
 * page that embeds it stays in the shared, URL-keyed edge cache.
 */
export function createPairAlternativesHandler(
  dbFor: DbFactory = getDb,
): (c: Context<{ Bindings: Env }>) => Promise<Response> {
  return async (c) => {
    const contextSlug = c.req.param('slug');
    const otherSlug = c.req.param('otherSlug');
    if (!contextSlug || !otherSlug) {
      throw new ApiError(400, 'VALIDATION_FAILED', 'Missing product slug', { field: 'slug' });
    }
    if (contextSlug === otherSlug) {
      throw notFoundError('product', { slug: otherSlug });
    }
    const { db } = dbFor(c.env);
    // `findMany` + `limit: 1`, never `findFirst`, for the reason the pair read gives.
    const [contextRows, otherRows] = await runBatch(db, [
      db.query.products.findMany({
        ...pairAlternativesConfig,
        where: and(eq(products.slug, contextSlug), visibleProductWhere),
        limit: 1,
      }),
      db.query.products.findMany({
        ...pairAlternativesConfig,
        where: and(eq(products.slug, otherSlug), visibleProductWhere),
        limit: 1,
      }),
    ]);
    const [context] = contextRows;
    const [other] = otherRows;
    if (!context) throw notFoundError('product', { slug: contextSlug });
    if (!other) throw notFoundError('product', { slug: otherSlug });

    const body: PairAlternatives = toPairAlternatives(
      context as unknown as RawPairAlternativesRow,
      other as unknown as RawPairAlternativesRow,
    );
    validateResponseInDev(c.env, () => {
      PairAlternativesSchema.parse(body);
    });
    return json(body);
  };
}
