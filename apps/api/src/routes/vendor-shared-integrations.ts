/**
 * `GET /api/vendor/products/:id/shared-integrations` (AECI-2345, `STAGE_1_5_SPEC.md`
 * §14.7b): the "Through {platform}" lane of a module the vendor owns, as the public page
 * shows it, plus the rows the module's own rows hid (§14.8 step 7), each with the own
 * row that hid it. Since AECI-2407 the lane includes connector-delivered pairs, and a
 * row names its connector (`via`). With `?data_object_slugs=a,b` it also previews a
 * staged list: the rows that list would add to the lane and the rows it would drop.
 *
 * ── ONE MATCH, NOT TWO ──────────────────────────────────────────────────────
 * The candidates come from the lane's own SQL (`platformSharedCandidateQueries` in
 * `lib/product-module-read.ts`) and the decision from the lane's own function
 * (`matchPlatformSharedRows` in `lib/platform-shared-rows.ts`). The public-claim and
 * refuted rules run once, inside `toShared`. So the portal and the public page cannot
 * disagree about which rows match, which show and which hide.
 *
 * ── WHAT IT MAY NAME ────────────────────────────────────────────────────────
 * The lane SQL keeps only live rows with no hidden endpoint, and a hidden platform is no
 * family. So every product named here is one the public page shows (the AECI-2345
 * security review's rule). The direct row that hides a shared row is the module's own,
 * to the same partner, so it names nothing new.
 *
 * ── DISPLAY ONLY ────────────────────────────────────────────────────────────
 * Computed on read. No stored state, no notification and no email, and the
 * `/api/vendor/updates` cursor is not widened (§14.7b), as it was not for `/connectors`.
 * A read, so never rate-limited (`docs/waf-rate-limits.md` §6). Ownership first, and a
 * miss is the usual 404.
 */
import {
  VendorSharedIntegrationsResponseSchema,
  type SharedIntegrationItem,
  type VendorSharedIntegrationsResponse,
  type VendorSharedRow,
} from '@aeci/shared';
import { and, eq, or } from 'drizzle-orm';

import { getDb } from '../db/client';
import { connectorEvidencedPairs, integrations } from '../db/schema';
import { ApiError } from '../errors';
import { json } from '../http';
import { loadDataObjectResolver } from '../lib/data-object-vocabulary';
import { validateResponseInDev, type DbFactory } from '../lib/handler-utils';
import { liveEvidencedPairWhere, liveIntegrationWhere } from '../lib/live-integration';
import {
  matchPlatformSharedRows,
  rowConnectorId,
  sharedRowPartner,
  type DirectRowEnds,
} from '../lib/platform-shared-rows';
import {
  platformSharedCandidateQueries,
  productModuleQueries,
  toShared,
  toSharedPair,
} from '../lib/product-module-read';
import { requireOwnedProduct, sessionVendorId, type VendorContext } from './vendor-shared';
import { runBatch } from '../db/batch';

const EMPTY: VendorSharedIntegrationsResponse = {
  platform: null,
  shown: [],
  hidden: [],
  preview: null,
};

/** `[a-z0-9-]+`, the vendor PATCH's term slug rule. */
const SLUG = /^[a-z0-9-]{1,100}$/;

/**
 * The staged list from `?data_object_slugs=`, or `undefined` when the parameter is
 * absent. An empty value is the empty list, the preview of clearing the list.
 */
function stagedSlugs(c: VendorContext): string[] | undefined {
  const raw = c.req.query('data_object_slugs');
  if (raw === undefined) return undefined;
  const slugs = raw === '' ? [] : raw.split(',').map((s) => s.trim());
  if (slugs.length > 100 || slugs.some((s) => !SLUG.test(s))) {
    throw new ApiError(
      400,
      'VALIDATION_FAILED',
      'data_object_slugs must be a comma list of slugs',
      {
        field: 'data_object_slugs',
      },
    );
  }
  return [...new Set(slugs)];
}

/**
 * The connector a shared row runs through, as the page names it in its "Via {connector}"
 * group, or `null` for a plain row. Decided by `rowConnectorId`, the step 7 rule.
 */
function connectorOf(row: SharedIntegrationItem): VendorSharedRow['via'] {
  const connectorId = rowConnectorId(row);
  if (connectorId === null) return null;
  const connector = row.via?.id === connectorId ? row.via : row.powered_by_product;
  return connector ? { id: connector.id, slug: connector.slug, name: connector.name } : null;
}

export function createVendorSharedIntegrationsHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const vendorId = sessionVendorId(c);
    const productId = c.req.param('id');
    if (!productId) {
      throw new ApiError(400, 'VALIDATION_FAILED', 'Missing product id', { field: 'id' });
    }
    const { db } = dbFor(c.env);
    // Ownership settles first: a non-owner gets a flat 404, never a 400 on the slugs.
    await requireOwnedProduct(db, vendorId, productId);
    const staged = stagedSlugs(c);

    // Wave 1: the family, the two lists and the module's direct rows (both tables).
    const module = productModuleQueries(db, productId);
    const [[moduleOfRows, siblingRows, listRows, directRows, directPairs], resolve] =
      await Promise.all([
        runBatch(db, [
          module.moduleOf,
          module.siblings,
          module.dataObjects,
          db
            .select({
              id: integrations.id,
              sourceId: integrations.sourceProductId,
              targetId: integrations.targetProductId,
              // AECI-2407: the connector the page groups this row under, for step 7.
              poweredById: integrations.poweredByProductId,
            })
            .from(integrations)
            .where(
              and(
                liveIntegrationWhere,
                or(
                  eq(integrations.sourceProductId, productId),
                  eq(integrations.targetProductId, productId),
                ),
              ),
            ),
          db
            .select({
              id: connectorEvidencedPairs.id,
              sourceId: connectorEvidencedPairs.productAId,
              targetId: connectorEvidencedPairs.productBId,
              connectorId: connectorEvidencedPairs.connectorProductId,
            })
            .from(connectorEvidencedPairs)
            .where(
              and(
                liveEvidencedPairWhere,
                or(
                  eq(connectorEvidencedPairs.productAId, productId),
                  eq(connectorEvidencedPairs.productBId, productId),
                ),
              ),
            ),
        ]),
        loadDataObjectResolver(db),
      ]);

    const platform = moduleOfRows[0] ?? null;
    if (!platform) {
      const body = EMPTY;
      validateResponseInDev(c.env, () => VendorSharedIntegrationsResponseSchema.parse(body));
      return json(body);
    }

    // §14.5: a module's effective list is its own minus its platform's. A staged list
    // is read the same way, so the preview never counts a platform-wide term.
    const platformSlugs = new Set(
      listRows.filter((r) => r.productId === platform.id).map((r) => r.slug),
    );
    const storedHeld = listRows
      .filter((r) => r.productId === productId && !platformSlugs.has(r.slug))
      .map((r) => r.slug);
    let stagedHeld: string[] | null = null;
    if (staged) {
      const unknown = staged.filter((slug) => !resolve(slug));
      if (unknown.length > 0) {
        throw new ApiError(
          400,
          'VALIDATION_FAILED',
          `Unknown data object(s): ${[...unknown].sort().join(', ')}`,
          {
            field: 'data_object_slugs',
            details: { reason: 'unknown', slugs: [...unknown].sort() },
          },
        );
      }
      stagedHeld = [
        ...new Set(staged.map((slug) => resolve(slug)!.slug).filter((s) => !platformSlugs.has(s))),
      ];
    }

    // Wave 2: the lane's superset, on every term either list could match.
    const heldIds = [...new Set([...storedHeld, ...(stagedHeld ?? [])])].map(
      (slug) => resolve(slug)!.id,
    );
    const candidateQueries = platformSharedCandidateQueries(db, productId, heldIds);
    const [asSource, asTarget, pairsAsA, pairsAsB] = await runBatch(db, [
      candidateQueries.sharedAsSource,
      candidateQueries.sharedAsTarget,
      candidateQueries.sharedPairsAsA,
      candidateQueries.sharedPairsAsB,
    ]);
    // No corrections map: corrections set captions only, and this read names rows.
    const candidates = [
      ...asSource.map((raw) => toShared(raw, true, new Map())),
      ...asTarget.map((raw) => toShared(raw, false, new Map())),
      ...pairsAsA.map((raw) => toSharedPair(raw, true, new Map())),
      ...pairsAsB.map((raw) => toSharedPair(raw, false, new Map())),
    ];
    // Step 7 reads each own row's connector as the page groups it (`rowConnectorId`):
    // a pair's connector, or a powering product that is not an endpoint.
    const direct: DirectRowEnds[] = [
      ...directRows.map((r) => ({
        id: r.id,
        source: { id: r.sourceId },
        target: { id: r.targetId },
        powered_by_product: r.poweredById ? { id: r.poweredById } : null,
      })),
      ...directPairs.map((r) => ({
        id: r.id,
        source: { id: r.sourceId },
        target: { id: r.targetId },
        via: { id: r.connectorId },
      })),
    ];
    const familyProductIds = [platform.id, ...siblingRows.map((r) => r.id)];
    const match = (held: readonly string[]) =>
      matchPlatformSharedRows({
        pageProductId: productId,
        familyProductIds,
        heldDataObjectSlugs: held,
        candidates,
        directRows: direct,
      });

    const current = match(storedHeld);
    const toRow = (row: SharedIntegrationItem, held: readonly string[]): VendorSharedRow => {
      const partner = sharedRowPartner(row);
      const heldSet = new Set(held);
      return {
        id: row.id,
        name: row.name,
        filed_on: { id: row.filed_on.id, slug: row.filed_on.slug, name: row.filed_on.name },
        partner: { id: partner.id, slug: partner.slug, name: partner.name },
        // AECI-2407: the connector the row runs through, so a warning or a preview line
        // can name it. `null` on a plain row.
        via: connectorOf(row),
        data_objects: row.data_objects
          .filter((d) => heldSet.has(d.slug))
          .map(({ slug, name }) => ({ slug, name })),
      };
    };

    let preview: VendorSharedIntegrationsResponse['preview'] = null;
    if (stagedHeld) {
      const next = match(stagedHeld);
      const before = new Set(current.shown.map((r) => r.id));
      const after = new Set(next.shown.map((r) => r.id));
      preview = {
        data_object_slugs: [...stagedHeld].sort(),
        added: next.shown.filter((r) => !before.has(r.id)).map((r) => toRow(r, stagedHeld!)),
        removed: current.shown.filter((r) => !after.has(r.id)).map((r) => toRow(r, storedHeld)),
      };
    }

    const body: VendorSharedIntegrationsResponse = {
      platform: { id: platform.id, slug: platform.slug, name: platform.name },
      shown: current.shown.map((r) => toRow(r, storedHeld)),
      hidden: current.hidden.map(({ row, hiddenByIntegrationId }) => ({
        ...toRow(row, storedHeld),
        hidden_by_integration_id: hiddenByIntegrationId,
      })),
      preview,
    };
    validateResponseInDev(c.env, () => VendorSharedIntegrationsResponseSchema.parse(body));
    return json(body);
  };
}
