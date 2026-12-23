/**
 * GET /api/products/:slug — the module relation and the "Through {platform}" lane
 * (AECI-2344, `docs/STAGE_1_5_SPEC.md` §14.5, §14.8, §14.9, §14.11, §14.14).
 *
 * Runs the real handler over the in-memory D1 harness, seeded with the same files the
 * local D1 runs: `data-objects.sql`, then `product-relations-fixtures.sql`. That file's
 * header maps each fixture row to its lane outcome, and these tests hold it to that map.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ProductDetailSchema, type ProductDetail } from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  attestations,
  claims,
  connectorEvidencedPairs,
  fieldHides,
  fieldOverrides,
  integrations,
  products,
  taxonomyDataObjects,
} from '../db/schema';
import { apiCacheTags } from '../lib/api-cache';
import { makeTestDb, type TestDb } from '../test/d1';
import { buildAppWithHandler, fakeExecutionContext, TEST_ENV } from '../test/helpers';
import { createProductDetailHandler } from './products';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const KEYSTONE = id(2310);
const QUALITY = id(2311);
const SITECAM_ROW = id(2330);
const LEDGERLINE_ROW = id(2331);
const CLOSEOUT_ROW = id(2332);
const SIBLING_ROW = id(2335);
// Connector endpoint rows (Convention A, AECI-2406), filed on Keystone.
const FLOWBRIDGE = id(2325);
const FLOWBRIDGE_ROW = id(2336);
const SYNCRAIL_ROW = id(2337);
const PIPEWORKS_ROW = id(2338);
const LINKMESH_ROW = id(2339);
// Financials' own connector endpoint row to LinkMesh: a direct row that hides …39.
const FINANCIALS_LINKMESH_ROW = id(2360);
// AECI-2407: the connector-delivered pairs. The seed header maps each to its outcome.
const RELAYSYNC = id(2313);
const TALLYBRIDGE = id(2314);
const QUALITY_FIELDSNAP_ROW = id(2365);
const LEDGERLINE_TALLY_PAIR = id(2400);
const CREWBOOK_PAIR = id(2401);
const DOCUVAULT_PAIR = id(2402);
const PUNCHPRO_PAIR = id(2403);
const QUALITY_PUNCHPRO_PAIR = id(2404);
const FIELDSNAP_PAIR = id(2405);
const COSTLEDGER_PAIR = id(2406);
const FINANCIALS_COSTLEDGER_PAIR = id(2407);
const FINANCIALS_SITECAM_PAIR = id(2408);
const VETOED_PAIR = id(2409);
// The one pair with the family record in canonical slot B: BidBook (…2290) sorts first.
const BIDBOOK_PAIR = id(2450);

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  for (const file of ['data-objects.sql', 'product-relations-fixtures.sql']) {
    await t.exec(readFileSync(join(process.cwd(), 'seed', file), 'utf8'));
  }
});
afterEach(() => t.dispose());

const app = () =>
  buildAppWithHandler({
    method: 'get',
    path: '/api/products/:slug',
    handler: createProductDetailHandler(t.factory),
  });

async function detail(slug: string): Promise<ProductDetail> {
  const res = await app().request(`/api/products/${slug}`, {}, TEST_ENV, fakeExecutionContext());
  expect(res.status).toBe(200);
  return ProductDetailSchema.parse(await res.json());
}

/** The lane's `integrations` rows, in the server's order. AECI-2407's pairs are `pairIds`. */
const laneIds = (p: ProductDetail) =>
  p.integrations_through_platform.filter((r) => r.via === null).map((r) => r.id);
/** The lane's connector-delivered pairs (AECI-2407), in the server's order. */
const pairIds = (p: ProductDetail) =>
  p.integrations_through_platform.filter((r) => r.via !== null).map((r) => r.id);
/** The page's own rows from both tables, sorted for a set comparison. */
const ownIds = (rows: readonly { id: string }[]) => rows.map((r) => r.id).sort();

describe('the fixture family matches the seed header', () => {
  it('Quality & Safety: SiteCam and Closeout Hub, by partner name', async () => {
    const p = await detail('fixture-keystone-quality');
    expect(laneIds(p)).toEqual([CLOSEOUT_ROW, SITECAM_ROW]);
    // The sibling handoff is a direct row (ruling 13), never a shared one. …65 is
    // Quality's own native row to FieldSnap (AECI-2407).
    expect(ownIds(p.integrations_as_source)).toEqual([SIBLING_ROW, QUALITY_FIELDSNAP_ROW]);
  });

  it('Financials: Closeout Hub, FlowBridge and LedgerLine ERP', async () => {
    const p = await detail('fixture-keystone-financials');
    expect(laneIds(p)).toEqual([CLOSEOUT_ROW, FLOWBRIDGE_ROW, LEDGERLINE_ROW]);
    // AECI-2407: Financials' own pairs …2408 (SiteCam to Financials) and …2407.
    expect(ownIds(p.integrations_as_target)).toEqual([SIBLING_ROW, FINANCIALS_SITECAM_PAIR]);
    expect(ownIds(p.integrations_as_source)).toEqual([
      FINANCIALS_LINKMESH_ROW,
      FINANCIALS_COSTLEDGER_PAIR,
    ]);
  });

  it('CrewBook and SyncRail (platform-wide data only), DocuVault and PipeWorks (no claims) match no module', async () => {
    for (const slug of ['fixture-keystone-quality', 'fixture-keystone-financials']) {
      const ids = laneIds(await detail(slug));
      for (const row of [id(2333), id(2334), SYNCRAIL_ROW, PIPEWORKS_ROW]) {
        expect(ids).not.toContain(row);
      }
    }
  });

  it('frames each row relative to the record it is filed on', async () => {
    const p = await detail('fixture-keystone-quality');
    const sitecam = p.integrations_through_platform.find((r) => r.id === SITECAM_ROW)!;
    // SiteCam → Keystone, a_to_b: inbound to Keystone, the record it is filed on.
    expect(sitecam.filed_on.slug).toBe('fixture-keystone');
    expect(sitecam.context_direction).toBe('inbound');
    expect(sitecam.source.slug).toBe('fixture-sitecam');
    expect(sitecam.partner_vendor_name).toBe('Zz Fieldware Labs');
    expect(sitecam.data_objects.map((d) => d.slug)).toEqual(['photos']);
  });

  it('carries the module relation, the effective list and the platform list', async () => {
    const p = await detail('fixture-keystone-quality');
    expect(p.module_of?.slug).toBe('fixture-keystone');
    expect(p.modules).toEqual([]);
    expect(p.sibling_module_slugs).toEqual(['fixture-keystone-financials']);
    expect(p.data_objects_held.map((d) => d.slug).sort()).toEqual(
      ['daily-logs', 'inspections', 'photos', 'punch-lists'].sort(),
    );
    expect(p.platform_shared_data_objects.map((d) => d.slug).sort()).toEqual([
      'directory-contacts',
      'projects',
    ]);
  });

  it('the platform lists its modules A to Z and its own list, and has no lane', async () => {
    const p = await detail('fixture-keystone');
    expect(p.modules.map((m) => m.slug)).toEqual([
      'fixture-keystone-financials',
      'fixture-keystone-quality',
    ]);
    expect(p.module_of).toBeNull();
    expect(p.data_objects_held.map((d) => d.slug).sort()).toEqual([
      'directory-contacts',
      'projects',
    ]);
    expect(p.platform_shared_data_objects).toEqual([]);
    expect(p.integrations_through_platform).toEqual([]);
  });

  it('a partner page reads no family', async () => {
    const p = await detail('fixture-sitecam');
    expect(p.module_of).toBeNull();
    expect(p.modules).toEqual([]);
    expect(p.data_objects_held).toEqual([]);
    expect(p.integrations_through_platform).toEqual([]);
  });
});

describe('the lane rules (§14.8)', () => {
  it('hides a shared row when the module has a direct row to the same partner (ruling 10)', async () => {
    await t.db.insert(integrations).values({
      id: id(2390),
      sourceProductId: QUALITY,
      targetProductId: id(2320),
      mechanismKind: 'api',
    });
    expect(laneIds(await detail('fixture-keystone-quality'))).toEqual([CLOSEOUT_ROW]);
    // The sibling's page is worked out on its own and is unaffected.
    expect(laneIds(await detail('fixture-keystone-financials'))).toEqual([
      CLOSEOUT_ROW,
      FLOWBRIDGE_ROW,
      LEDGERLINE_ROW,
    ]);
  });

  it('never matches on an unbacked vendor-added claim (step 6)', async () => {
    const [inspections] = await t.db
      .select({ id: taxonomyDataObjects.id })
      .from(taxonomyDataObjects)
      .where(eq(taxonomyDataObjects.slug, 'inspections'));
    await t.db.insert(claims).values({
      id: id(2391),
      integrationId: id(2334),
      dataObjectId: inspections!.id,
      direction: 'a_to_b',
      origin: 'vendor',
    });
    expect(laneIds(await detail('fixture-keystone-quality'))).not.toContain(id(2334));
    // Backed by AECi, the same claim qualifies.
    await t.db
      .update(claims)
      .set({ origin: 'aeci' })
      .where(eq(claims.id, id(2391)));
    await t.db.insert(attestations).values({
      id: id(2392),
      claimId: id(2391),
      source: 'aeci',
      asserted: true,
    });
    expect(laneIds(await detail('fixture-keystone-quality'))).toContain(id(2334));
  });

  it('keeps a row powered by one of its own endpoints (step 3, AECI-2406)', async () => {
    // Either endpoint as the powering product: the platform end, then the partner end.
    for (const poweredBy of [KEYSTONE, id(2320)]) {
      await t.db
        .update(integrations)
        .set({ poweredByProductId: poweredBy, mechanismKind: 'iPaaS' })
        .where(eq(integrations.id, SITECAM_ROW));
      expect(laneIds(await detail('fixture-keystone-quality'))).toEqual([
        CLOSEOUT_ROW,
        SITECAM_ROW,
      ]);
    }
  });

  it('leaves out a retired row (step 1), a connector endpoint row included', async () => {
    await t.db
      .update(integrations)
      .set({ retiredAt: '2026-12-01T00:00:00.000Z' })
      .where(eq(integrations.id, CLOSEOUT_ROW));
    await t.db
      .update(integrations)
      .set({ retiredAt: '2026-12-01T00:00:00.000Z' })
      .where(eq(integrations.id, FLOWBRIDGE_ROW));
    expect(laneIds(await detail('fixture-keystone-quality'))).toEqual([SITECAM_ROW]);
    expect(laneIds(await detail('fixture-keystone-financials'))).toEqual([LEDGERLINE_ROW]);
  });

  it('a hidden platform is no family: no "Part of", no lane, no list', async () => {
    await t.db
      .update(products)
      .set({ hiddenAt: '2026-12-01T00:00:00.000Z' })
      .where(eq(products.id, KEYSTONE));
    const p = await detail('fixture-keystone-quality');
    expect(p.module_of).toBeNull();
    expect(p.sibling_module_slugs).toEqual([]);
    expect(p.data_objects_held).toEqual([]);
    expect(p.integrations_through_platform).toEqual([]);
  });

  it('masks a shared row under an AECi value hide, as a direct row is masked', async () => {
    await t.db.insert(fieldHides).values({
      id: id(2393),
      entityType: 'integration',
      entityId: SITECAM_ROW,
      field: 'mechanism_name',
      reason: 'Checking it.',
      sourceUrl: 'https://example.com/source',
      receivedAt: '2026-12-01',
      setAt: '2026-12-01T00:00:00.000Z',
    });
    const p = await detail('fixture-keystone-quality');
    const row = p.integrations_through_platform.find((r) => r.id === SITECAM_ROW)!;
    expect(row.mechanism_name).toBeNull();
    expect(row.under_review).toEqual(['mechanism_name']);
  });
});

describe('connector endpoint rows (Convention A, AECI-2406)', () => {
  it('a matched row shows with the connector as the partner, framed on the platform', async () => {
    const p = await detail('fixture-keystone-financials');
    const row = p.integrations_through_platform.find((r) => r.id === FLOWBRIDGE_ROW)!;
    expect(row.filed_on.slug).toBe('fixture-keystone');
    expect(row.source.slug).toBe('fixture-keystone');
    expect(row.target.slug).toBe('fixture-flowbridge');
    // The connector is both the partner and the powering product.
    expect(row.powered_by_product?.id).toBe(FLOWBRIDGE);
    expect(row.via).toBeNull();
    expect(row.mechanism_kind).toBe('iPaaS');
    expect(row.context_direction).toBe('outbound');
    expect(row.partner_vendor_name).toBe('Zz Conduit Software');
    expect(row.data_objects.map((d) => d.slug)).toEqual(['budgets']);
  });

  it('a module with no held data on the row never shows it', async () => {
    const ids = laneIds(await detail('fixture-keystone-quality'));
    expect(ids).not.toContain(FLOWBRIDGE_ROW);
    expect(ids).not.toContain(LINKMESH_ROW);
  });

  it("is hidden by the module's own connector endpoint row to the same connector (ruling 10)", async () => {
    expect(laneIds(await detail('fixture-keystone-financials'))).not.toContain(LINKMESH_ROW);
    // Retire the module's own row and the platform's row shows.
    await t.db
      .update(integrations)
      .set({ retiredAt: '2026-12-01T00:00:00.000Z' })
      .where(eq(integrations.id, FINANCIALS_LINKMESH_ROW));
    expect(laneIds(await detail('fixture-keystone-financials'))).toEqual([
      CLOSEOUT_ROW,
      FLOWBRIDGE_ROW,
      LEDGERLINE_ROW,
      LINKMESH_ROW,
    ]);
  });

  it('a connector endpoint row filed on a sibling reaches the module too', async () => {
    // Quality & Safety → FlowBridge, powered by FlowBridge, moving change orders.
    const [changeOrders] = await t.db
      .select({ id: taxonomyDataObjects.id })
      .from(taxonomyDataObjects)
      .where(eq(taxonomyDataObjects.slug, 'change-orders'));
    await t.db.insert(integrations).values({
      id: id(2396),
      name: 'Zz Keystone Quality & Safety → Zz FlowBridge',
      sourceProductId: QUALITY,
      targetProductId: FLOWBRIDGE,
      poweredByProductId: FLOWBRIDGE,
      mechanismKind: 'iPaaS',
    });
    await t.db.insert(claims).values({
      id: id(2397),
      integrationId: id(2396),
      dataObjectId: changeOrders!.id,
      direction: 'a_to_b',
      origin: 'aeci',
    });
    await t.db
      .insert(attestations)
      .values({ id: id(2398), claimId: id(2397), source: 'aeci', asserted: true });
    const p = await detail('fixture-keystone-financials');
    // Two rows to FlowBridge, one per record (§14.17 ruling 2), by partner name then id.
    expect(laneIds(p)).toEqual([CLOSEOUT_ROW, FLOWBRIDGE_ROW, id(2396), LEDGERLINE_ROW]);
    const sibling = p.integrations_through_platform.find((r) => r.id === id(2396))!;
    expect(sibling.filed_on.slug).toBe('fixture-keystone-quality');
  });

  it('the counts do not move (§14.11)', async () => {
    const p = await detail('fixture-keystone-financials');
    // Financials' own rows: the sibling handoff, its LinkMesh row and its two pairs
    // (AECI-2407). Nothing from the lane.
    expect(p.integration_count).toBe(4);
    expect(p.integrations_as_source.length + p.integrations_as_target.length).toBe(4);
  });
});

describe('corrections on a shared row (§14.10)', () => {
  it('carries an AECi correction on a lane row, as a direct row does', async () => {
    await t.db.insert(fieldOverrides).values({
      id: id(2394),
      entityType: 'integration',
      entityId: SITECAM_ROW,
      field: 'mechanism_name',
      value: 'Keystone App Marketplace',
      sourceUrl: 'https://example.com/correction',
      reason: 'Fixed the name.',
      setAt: '2026-12-01T00:00:00.000Z',
    });
    const p = await detail('fixture-keystone-quality');
    const row = p.integrations_through_platform.find((r) => r.id === SITECAM_ROW)!;
    expect(row.corrections).toEqual([
      {
        field: 'mechanism_name',
        date: '2026-12-01T00:00:00.000Z',
        source_url: 'https://example.com/correction',
        cleared: false,
      },
    ]);
    const other = p.integrations_through_platform.find((r) => r.id === CLOSEOUT_ROW)!;
    expect(other.corrections).toEqual([]);
  });
});

describe('counts do not move (§14.11)', () => {
  it('integration_count and the direct rows ignore shared rows', async () => {
    const p = await detail('fixture-keystone-quality');
    // Quality's own rows: the sibling handoff, its FieldSnap row and its PunchPro pair.
    expect(p.integration_count).toBe(3);
    expect(p.integrations_as_source.length + p.integrations_as_target.length).toBe(3);
    expect(p.reachable_pair_count).toBe(0);
    // Two plain rows and two connector-delivered pairs (AECI-2407).
    expect(p.integrations_through_platform).toHaveLength(4);
  });
});

describe('connector-delivered pairs (AECI-2407, §14.8)', () => {
  it('Quality & Safety: FieldSnap and SiteCam by RelaySync, by partner name', async () => {
    const p = await detail('fixture-keystone-quality');
    expect(pairIds(p)).toEqual([FIELDSNAP_PAIR, FINANCIALS_SITECAM_PAIR]);
    // The whole lane is one order: partner name, then id, across both tables.
    expect(p.integrations_through_platform.map((r) => r.id)).toEqual([
      CLOSEOUT_ROW,
      FIELDSNAP_PAIR,
      SITECAM_ROW,
      FINANCIALS_SITECAM_PAIR,
    ]);
  });

  it('Financials: BidBook and CostLedger by RelaySync, LedgerLine ERP by TallyBridge', async () => {
    const p = await detail('fixture-keystone-financials');
    expect(pairIds(p)).toEqual([BIDBOOK_PAIR, COSTLEDGER_PAIR, LEDGERLINE_TALLY_PAIR]);
    const viaOf = (rowId: string) =>
      p.integrations_through_platform.find((r) => r.id === rowId)!.via?.id;
    expect(viaOf(BIDBOOK_PAIR)).toBe(RELAYSYNC);
    expect(viaOf(COSTLEDGER_PAIR)).toBe(RELAYSYNC);
    expect(viaOf(LEDGERLINE_TALLY_PAIR)).toBe(TALLYBRIDGE);
  });

  it('reads a pair filed in canonical slot B, framed on the platform', async () => {
    // …2450 is stored BidBook (A, …2290) ↔ Keystone (B), a_to_b: BidBook to Keystone.
    const p = await detail('fixture-keystone-financials');
    const row = p.integrations_through_platform.find((r) => r.id === BIDBOOK_PAIR)!;
    expect(row.filed_on.slug).toBe('fixture-keystone');
    expect(row.via?.slug).toBe('fixture-relaysync');
    expect(row.source.slug).toBe('fixture-bidbook');
    expect(row.target.slug).toBe('fixture-keystone');
    expect(row.context_direction).toBe('inbound');
    expect(row.partner_vendor_name).toBe('Zz Fieldware Labs');
    expect(row.data_objects.map((d) => d.slug)).toEqual(['budgets']);
    // Reversed in the A/B frame, the same pair reads outbound from Keystone.
    await t.db
      .update(connectorEvidencedPairs)
      .set({ direction: 'b_to_a' })
      .where(eq(connectorEvidencedPairs.id, BIDBOOK_PAIR));
    await t.db
      .update(claims)
      .set({ direction: 'b_to_a' })
      .where(eq(claims.connectorEvidencedPairId, BIDBOOK_PAIR));
    const flipped = (
      await detail('fixture-keystone-financials')
    ).integrations_through_platform.find((r) => r.id === BIDBOOK_PAIR)!;
    expect(flipped.context_direction).toBe('outbound');
  });

  it('drops a pair whose connector is hidden', async () => {
    await t.db
      .update(products)
      .set({ hiddenAt: '2026-12-01T00:00:00.000Z' })
      .where(eq(products.id, TALLYBRIDGE));
    expect(pairIds(await detail('fixture-keystone-financials'))).toEqual([
      BIDBOOK_PAIR,
      COSTLEDGER_PAIR,
    ]);
  });

  it('drops a pair whose partner is hidden', async () => {
    await t.db
      .update(products)
      .set({ hiddenAt: '2026-12-01T00:00:00.000Z' })
      .where(eq(products.id, id(2316)));
    expect(pairIds(await detail('fixture-keystone-quality'))).toEqual([FINANCIALS_SITECAM_PAIR]);
  });

  it('never matches a pair on an unbacked vendor-added claim (step 6, the pair builder)', async () => {
    // DocuVault's pair has no claims. A vendor-added punch-lists claim with no backing
    // passes the SQL superset, and TypeScript must reject it.
    const [punch] = await t.db
      .select({ id: taxonomyDataObjects.id })
      .from(taxonomyDataObjects)
      .where(eq(taxonomyDataObjects.slug, 'punch-lists'));
    await t.db.insert(claims).values({
      id: id(2443),
      connectorEvidencedPairId: DOCUVAULT_PAIR,
      dataObjectId: punch!.id,
      direction: 'a_to_b',
      origin: 'vendor',
    });
    expect(pairIds(await detail('fixture-keystone-quality'))).not.toContain(DOCUVAULT_PAIR);
    // Backed by AECi, the same claim qualifies.
    await t.db
      .update(claims)
      .set({ origin: 'aeci' })
      .where(eq(claims.id, id(2443)));
    await t.db
      .insert(attestations)
      .values({ id: id(2444), claimId: id(2443), source: 'aeci', asserted: true });
    expect(pairIds(await detail('fixture-keystone-quality'))).toContain(DOCUVAULT_PAIR);
  });

  it('frames a pair on the record it is filed on, through the evidenced-pair builder', async () => {
    const p = await detail('fixture-keystone-quality');
    // …2405 is stored Keystone (A) ↔ FieldSnap (B), b_to_a: FieldSnap to Keystone.
    const fieldsnap = p.integrations_through_platform.find((r) => r.id === FIELDSNAP_PAIR)!;
    expect(fieldsnap.filed_on.slug).toBe('fixture-keystone');
    expect(fieldsnap.source.slug).toBe('fixture-fieldsnap');
    expect(fieldsnap.target.slug).toBe('fixture-keystone');
    expect(fieldsnap.context_direction).toBe('inbound');
    expect(fieldsnap.powered_by_product).toBeNull();
    expect(fieldsnap.via?.slug).toBe('fixture-relaysync');
    expect(fieldsnap.partner_vendor_name).toBe('Zz Fieldware Labs');
    expect(fieldsnap.data_objects.map((d) => d.slug)).toEqual(['photos']);
    // …2408 is filed on the sibling: SiteCam to Financials, inbound to Financials.
    const sibling = p.integrations_through_platform.find((r) => r.id === FINANCIALS_SITECAM_PAIR)!;
    expect(sibling.filed_on.slug).toBe('fixture-keystone-financials');
    expect(sibling.context_direction).toBe('inbound');
  });

  it('a pair with only platform-wide data, with no claims, or vetoed matches no module', async () => {
    for (const slug of ['fixture-keystone-quality', 'fixture-keystone-financials']) {
      const ids = pairIds(await detail(slug));
      for (const pair of [CREWBOOK_PAIR, DOCUVAULT_PAIR, VETOED_PAIR]) {
        expect(ids).not.toContain(pair);
      }
    }
  });

  it('a vetoed Sync Service pair shows on no page of the family (§11e)', async () => {
    // The veto is the only thing keeping it out: lift it and Financials shows it.
    for (const slug of [
      'fixture-keystone',
      'fixture-keystone-quality',
      'fixture-keystone-financials',
    ]) {
      const p = await detail(slug);
      const all = [
        ...p.integrations_through_platform,
        ...p.integrations_as_source,
        ...p.integrations_as_target,
      ].map((r) => r.id);
      expect(all).not.toContain(VETOED_PAIR);
    }
    await t.db
      .update(connectorEvidencedPairs)
      .set({ vetoedAt: null })
      .where(eq(connectorEvidencedPairs.id, VETOED_PAIR));
    expect(pairIds(await detail('fixture-keystone-financials'))).toContain(VETOED_PAIR);
  });

  it("is hidden by the module's own pair to the same partner through the same connector", async () => {
    expect(pairIds(await detail('fixture-keystone-quality'))).not.toContain(PUNCHPRO_PAIR);
    // Retire Quality's own TallyBridge pair, and the platform's shows.
    await t.db
      .update(connectorEvidencedPairs)
      .set({ retiredAt: '2026-12-01T00:00:00.000Z' })
      .where(eq(connectorEvidencedPairs.id, QUALITY_PUNCHPRO_PAIR));
    expect(pairIds(await detail('fixture-keystone-quality'))).toContain(PUNCHPRO_PAIR);
  });

  it("is not hidden by the module's native row to the same partner", async () => {
    const p = await detail('fixture-keystone-quality');
    expect(p.integrations_as_source.map((r) => r.id)).toContain(QUALITY_FIELDSNAP_ROW);
    expect(pairIds(p)).toContain(FIELDSNAP_PAIR);
  });

  it("is not hidden by the module's pair to the same partner through another connector", async () => {
    const p = await detail('fixture-keystone-financials');
    const own = [...p.integrations_as_source, ...p.integrations_as_target];
    expect(own.find((r) => r.id === FINANCIALS_COSTLEDGER_PAIR)?.via?.id).toBe(TALLYBRIDGE);
    expect(pairIds(p)).toContain(COSTLEDGER_PAIR);
  });

  it("a module's own pair hides a plain shared row to the same partner (ruling 10 unchanged)", async () => {
    // Quality & Safety gains its own TallyBridge pair to Closeout Hub. The plain row
    // …32 to Closeout Hub hides, as it would for any own row to that partner.
    await t.db.insert(connectorEvidencedPairs).values({
      id: id(2440),
      connectorProductId: TALLYBRIDGE,
      productAId: QUALITY,
      productBId: id(2322),
      direction: 'both',
    });
    expect(laneIds(await detail('fixture-keystone-quality'))).toEqual([SITECAM_ROW]);
  });

  it('masks a pair under an AECi value hide filed on the platform', async () => {
    await t.db.insert(fieldHides).values({
      id: id(2441),
      entityType: 'connector_evidenced_pair',
      entityId: FIELDSNAP_PAIR,
      field: 'mechanism_name',
      reason: 'Checking it.',
      sourceUrl: 'https://example.com/source',
      receivedAt: '2026-12-01',
      setAt: '2026-12-01T00:00:00.000Z',
    });
    const p = await detail('fixture-keystone-quality');
    const row = p.integrations_through_platform.find((r) => r.id === FIELDSNAP_PAIR)!;
    expect(row.mechanism_name).toBeNull();
    expect(row.under_review).toEqual(['mechanism_name']);
  });

  it('carries an AECi correction on a pair filed on a sibling', async () => {
    await t.db.insert(fieldOverrides).values({
      id: id(2442),
      entityType: 'connector_evidenced_pair',
      entityId: FINANCIALS_SITECAM_PAIR,
      field: 'mechanism_name',
      value: 'RelaySync sync',
      sourceUrl: 'https://example.com/correction',
      reason: 'Fixed the name.',
      setAt: '2026-12-01T00:00:00.000Z',
    });
    const p = await detail('fixture-keystone-quality');
    const row = p.integrations_through_platform.find((r) => r.id === FINANCIALS_SITECAM_PAIR)!;
    expect(row.corrections).toEqual([
      {
        field: 'mechanism_name',
        date: '2026-12-01T00:00:00.000Z',
        source_url: 'https://example.com/correction',
        cleared: false,
      },
    ]);
  });
});

describe('the "Data it holds" caption (§14.14)', () => {
  const EDITED = '2026-11-30T00:00:00.000Z';

  it('names the vendor and the stamp while the list shows', async () => {
    await t.db
      .update(products)
      .set({ dataObjectsEditedAt: EDITED, dataObjectsSource: 'vendor' })
      .where(eq(products.id, QUALITY));
    const p = await detail('fixture-keystone-quality');
    expect(p.captions?.data_objects).toEqual({
      form: 'updated',
      vendor_names: ['Zz Keystone Software'],
      date: EDITED,
    });
  });

  it('is null without a vendor write, and on a product whose list is not shown', async () => {
    expect((await detail('fixture-keystone-quality')).captions?.data_objects).toBeNull();
    await t.db
      .update(products)
      .set({ dataObjectsEditedAt: EDITED })
      .where(eq(products.id, id(2320)));
    expect((await detail('fixture-sitecam')).captions?.data_objects).toBeNull();
  });
});

describe('an AECi data list correction (AECI-2353)', () => {
  const SET_AT = '2026-12-04T00:00:00.000Z';
  const QUALITY_LIST = ['daily-logs', 'inspections', 'photos', 'punch-lists'];
  const lockList = (entityId: string, value: string[]) =>
    t.db.insert(fieldOverrides).values({
      id: id(2395),
      entityType: 'product',
      entityId,
      field: 'data_object_slugs',
      value,
      sourceUrl: 'https://example.com/data-list',
      reason: 'Matched the vendor documentation.',
      setAt: SET_AT,
    });
  const listCorrection = (p: ProductDetail) =>
    p.captions?.corrections.find((c) => c.field === 'data_object_slugs');

  it('shows "Corrected by" while the stored list is the corrected set', async () => {
    await lockList(QUALITY, [...QUALITY_LIST].reverse());
    expect(listCorrection(await detail('fixture-keystone-quality'))).toEqual({
      field: 'data_object_slugs',
      date: SET_AT,
      source_url: 'https://example.com/data-list',
      cleared: false,
    });
  });

  it('shows nothing once the stored list has moved on', async () => {
    await lockList(QUALITY, ['photos']);
    expect(listCorrection(await detail('fixture-keystone-quality'))).toBeUndefined();
  });

  it('shows nothing on a product in no family', async () => {
    await lockList(id(2320), []);
    expect(listCorrection(await detail('fixture-sitecam'))).toBeUndefined();
  });
});

describe('cache tags (§14.12(a))', () => {
  it('the API response cache tags the family, every partner and every shared row partner', async () => {
    const p = await detail('fixture-keystone-quality');
    const tags = apiCacheTags(new URL('http://x/api/products/fixture-keystone-quality'), p)!;
    expect(tags).toEqual(
      expect.arrayContaining([
        'product:fixture-keystone',
        'product:fixture-keystone-financials',
        'product:fixture-sitecam',
        'product:fixture-closeout-hub',
      ]),
    );
  });

  it('tags the connector of a connector endpoint row, so its promote purge reaches the page (AECI-2406)', async () => {
    const p = await detail('fixture-keystone-financials');
    const tags = apiCacheTags(new URL('http://x/api/products/fixture-keystone-financials'), p)!;
    // A promote of the row purges both endpoints (`edgeProductSlugs`): the platform and
    // the connector. A promote of the connector purges its own tag. Both are here.
    expect(tags).toEqual(
      expect.arrayContaining(['product:fixture-keystone', 'product:fixture-flowbridge']),
    );
  });
});

describe('cache tags for connector-delivered pairs (§14.12(a), AECI-2407)', () => {
  it('tags each pair, its filed-on record, its partner and its connector', async () => {
    const p = await detail('fixture-keystone-quality');
    const tags = apiCacheTags(new URL('http://x/api/products/fixture-keystone-quality'), p)!;
    expect(tags).toEqual(
      expect.arrayContaining([
        'product:fixture-keystone',
        'product:fixture-keystone-financials',
        'product:fixture-fieldsnap',
        'product:fixture-relaysync',
      ]),
    );
  });
});

/** The number of parameters a statement binds: its highest `$n` placeholder. */
const boundParams = (source: string) =>
  Math.max(0, ...[...source.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));

describe('query shape on D1 (§14.8 "Respect D1\'s limits")', () => {
  // The harness is better-sqlite3, which allows 32,766 bound parameters and 500
  // compound terms. D1 allows 100 and 5. A result-level test cannot fail on either, so
  // these read the emitted SQL (`docs/TESTING_STRATEGY.md` §6.3).
  it('every statement binds fewer than 100 parameters and uses no compound SELECT', async () => {
    const prepared: string[] = [];
    const stop = t.onStatement((source) => {
      prepared.push(source);
    });
    const batch = vi.spyOn(t.db.$client, 'exclusive');
    await detail('fixture-keystone-quality');
    stop();
    expect(batch).toHaveBeenCalledTimes(1);
    const lane = prepared.filter((s) => s.includes('"product_data_objects"'));
    // The data-list read, the two lane sides, and the widened hide key's siblings.
    expect(lane.length).toBeGreaterThanOrEqual(3);
    const compound = /\b(union|intersect|except)\b/gi;
    for (const source of prepared) {
      expect(boundParams(source)).toBeLessThan(100);
      // D1's SQLITE_MAX_COMPOUND_SELECT is 5 terms on every statement of the batch.
      expect((source.match(compound) ?? []).length + 1).toBeLessThanOrEqual(5);
    }
    // The family is `= ANY (ARRAY(subquery))`, never a compound SELECT (§14.8).
    for (const source of lane) expect(source).not.toMatch(compound);
    // AECI-2407: the two connector-delivered pair statements are in the same batch, key
    // on the slug subquery (one bound slug per use, never a parameter per family member
    // or per held term) and correlate the claim test on the root alias.
    const pairs = [...new Set(prepared.filter((s) => s.includes('"lane_claims"')))];
    expect(pairs).toHaveLength(2);
    for (const source of pairs) {
      expect(source).toContain(
        '"lane_claims"."connector_evidenced_pair_id" = "connectorEvidencedPairs"."id"',
      );
      expect(source).not.toMatch(compound);
      expect(boundParams(source)).toBeLessThan(100);
    }
  });
});
