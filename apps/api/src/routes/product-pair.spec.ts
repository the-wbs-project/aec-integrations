/**
 * GET /api/products/:slug/integrations/:otherSlug — the product-PAIR read
 * (Stage 1.5 §7 / AECI-294), against the in-memory D1 harness.
 */

import type { ClaimDirection, ProductPairResponse } from '@aeci/shared';
import {
  PairAlternativesSchema,
  ProductPairResponseSchema,
  countListedIntegrationRows,
} from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  attestations,
  claims,
  connectorEvidencedPairs,
  fieldOverrides,
  integrationEndpointMoves,
  integrations,
  integrationVendorLinks,
  products,
  productVendors,
  productAudiences,
  productCategories,
  productPhases,
  productTrades,
  productVersions,
  taxonomyAudiences,
  taxonomyCategories,
  taxonomyDataObjects,
  taxonomyPhases,
  taxonomyTrades,
  vendors,
} from '../db/schema';
import { resolveMovedPair } from '../lib/pair-redirect';
import { makeTestDb, type TestDb } from '../test/d1';
import { buildAppWithHandler, fakeExecutionContext, TEST_ENV } from '../test/helpers';
import { createPairAlternativesHandler, createProductPairHandler } from './integrations';
import { createProductDetailHandler } from './products';
import { runBatch } from '../db/batch';

// AECI-2627: `runBatch` wrapped in a pass-through spy, so a test can count the
// batches a request runs and the statements each one holds, as it did on `db.batch`.
vi.mock('../db/batch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db/batch')>();
  return { ...actual, runBatch: vi.fn(actual.runBatch) };
});
const batchSpy = vi.mocked(runBatch);
beforeEach(() => {
  batchSpy.mockReset();
});

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

const app = () =>
  buildAppWithHandler({
    method: 'get',
    path: '/api/products/:slug/integrations/:otherSlug',
    handler: createProductPairHandler(t.factory),
  });
const get = (url: string) => app().request(url, {}, TEST_ENV, fakeExecutionContext());

// Procore = u(1)/procore (endpoint A), Revit = u(2)/revit (endpoint B).
async function seedProducts() {
  await t.db.insert(products).values([
    { id: u(1), slug: 'procore', name: 'Procore', promotionStatus: 'promoted' },
    { id: u(2), slug: 'revit', name: 'Revit', promotionStatus: 'promoted' },
  ]);
}

async function integration(
  id: string,
  sourceProductId: string,
  targetProductId: string,
  extra: Partial<typeof integrations.$inferInsert> = {},
) {
  await t.db.insert(integrations).values({
    id,
    sourceProductId,
    targetProductId,
    mechanismKind: 'native',
    direction: 'a_to_b',
    ...extra,
  });
}

async function dataObject(id: string, slug: string, name: string, displayOrder?: number) {
  await t.db.insert(taxonomyDataObjects).values({ id, slug, name, displayOrder });
}

/** Two vendor companies for the §4.2 distinct-identity cases. `ACME` owning both
 *  endpoints of an integration is the case the dedupe exists for. */
const ACME = u(901);
const GLOBEX = u(902);

/**
 * Both companies, each owning one endpoint.
 *
 * `entitled` drives §9.3's version-diff gate, which AECI-304 put on the PAIR'S
 * VENDORS rather than the reader: Acme (Procore's primary vendor) carries
 * `verified`, the denormalized mirror of an `active` entitlement row, so historical
 * depth is open. `entitled: false` leaves both endpoint vendors unentitled, which is
 * the clamped case. Globex stays unverified either way, so the default fixture also
 * proves "either side pays".
 */
async function seedVendors({ entitled = true } = {}) {
  await t.db.insert(vendors).values([
    { id: ACME, companyName: 'Acme Software', slug: 'acme-software', verified: entitled },
    { id: GLOBEX, companyName: 'Globex', slug: 'globex', verified: false },
  ]);
  await t.db.insert(productVendors).values([
    { productId: u(1), vendorId: ACME, isPrimary: true },
    { productId: u(2), vendorId: GLOBEX, isPrimary: true },
  ]);
}

interface SeedAttestation {
  source: string;
  asserted: boolean;
  note?: string;
  /** `attested_by_vendor_id` — the identity `computeAgreement` dedupes by (§4.2). */
  by?: string;
  /** Supersession (AECI-603). A retracted row must neither vote nor render. */
  retractedAt?: string;
  /** The PRECISE version stamps (AECI-303 / §8.2) — `product_versions` ids. */
  introducedVersion?: string;
  deprecatedVersion?: string;
}

/**
 * Seed one release of one product (AECI-607). `sortKey` is passed explicitly rather
 * than derived so a test can build a tie or an out-of-label order on purpose; the
 * defaults below use the same relative order the real derivation produces.
 */
async function version(
  id: string,
  productId: string,
  label: string,
  sortKey: number,
  extra: Partial<typeof productVersions.$inferInsert> = {},
) {
  await t.db.insert(productVersions).values({ id, productId, label, sortKey, ...extra });
}

/** Seed a claim on an integration. Defaults to the Stage 1.5 reality: a single
 *  AECi seed, which resolves `unverified`. `createdBy` makes it a vendor-added
 *  claim (`origin = 'vendor'`), keeping the provenance pair's biconditional. */
async function claim(
  id: string,
  integrationId: string,
  dataObjectId: string,
  direction: ClaimDirection,
  atts: SeedAttestation[] = [{ source: 'aeci', asserted: true, note: 'Curated by AECi.' }],
  { createdBy }: { createdBy?: string } = {},
) {
  await t.db.insert(claims).values({
    id,
    integrationId,
    dataObjectId,
    direction,
    origin: createdBy ? 'vendor' : 'aeci',
    createdByVendorId: createdBy ?? null,
  });
  for (const a of atts) {
    await t.db.insert(attestations).values({
      id: crypto.randomUUID(),
      claimId: id,
      source: a.source,
      asserted: a.asserted,
      note: a.note ?? null,
      attestedByVendorId: a.by ?? null,
      retractedAt: a.retractedAt ?? null,
      introducedVersionId: a.introducedVersion ?? null,
      deprecatedVersionId: a.deprecatedVersion ?? null,
    });
  }
}

describe('GET /api/products/:slug/integrations/:otherSlug', () => {
  it('returns the pair with the context product on the left', async () => {
    await seedProducts();
    await integration(u(10), u(1), u(2), { name: 'Procore ⇄ Revit' });

    const res = await get('/api/products/procore/integrations/revit');
    expect(res.status).toBe(200);
    const body = ProductPairResponseSchema.parse(await res.json());
    expect(body.context_product.slug).toBe('procore');
    expect(body.other_product.slug).toBe('revit');
    expect(body.mechanisms).toHaveLength(1);
    expect(body.sync_headline).toEqual({ total: 0, confirmed: 0, single_source: 0 });
  });

  // AECI-919 (\u00a77.1). `integrations.name` is the PAIR's title and upstream writes
  // it source-first by authorship convention, so it reads "Power BI \u2192 BigQuery" on
  // 56% of rows. This mapper used to prefer it over `mechanism_name`, which put an
  // absolute A\u2192B arrow in the card h2 pointing the opposite way to the
  // context-relative lane beneath it, with nothing saying the frame had switched.
  describe('mechanism_name is the mechanism label, never a directional pair title', () => {
    it('prefers mechanism_name over the arrow-bearing pair name', async () => {
      await seedProducts();
      await integration(u(10), u(1), u(2), {
        name: 'Procore \u21c4 Revit',
        mechanismName: 'Procore + Autodesk Construction Cloud',
      });

      const body = ProductPairResponseSchema.parse(
        await (await get('/api/products/procore/integrations/revit')).json(),
      );
      expect(body.mechanisms[0]!.mechanism_name).toBe('Procore + Autodesk Construction Cloud');
    });

    it('nulls a pair name carrying a directional glyph when there is no mechanism_name', async () => {
      await seedProducts();
      await integration(u(10), u(1), u(2), { name: 'Procore \u21c4 Revit' });

      const body = ProductPairResponseSchema.parse(
        await (await get('/api/products/procore/integrations/revit')).json(),
      );
      // Null, not the arrow title \u2014 the pair template promotes the mechanism KIND
      // label to the h2 rather than rendering a heading that contradicts the lane.
      expect(body.mechanisms[0]!.mechanism_name).toBeNull();
    });

    it('keeps a non-directional pair name when there is no mechanism_name', async () => {
      await seedProducts();
      // 3.5% of upstream rows carry no `mechanism_name`, and their `name` is often
      // a genuinely useful label. Only the arrow-bearing ones are dropped.
      await integration(u(10), u(1), u(2), { name: 'Autodesk Revit export' });

      const body = ProductPairResponseSchema.parse(
        await (await get('/api/products/procore/integrations/revit')).json(),
      );
      expect(body.mechanisms[0]!.mechanism_name).toBe('Autodesk Revit export');
    });
  });

  it('both subjects keep their logos and report their status; a connector link hides its own (AECI-1618)', async () => {
    await seedProducts();
    await seedVendors();
    await t.db.update(products).set({ logoUrl: 'https://cdn.example/x.png' });
    await t.db
      .update(vendors)
      .set({ ownedAt: '2026-01-01T00:00:00.000Z', logoUrl: 'https://cdn.example/v.png' })
      .where(eq(vendors.id, ACME));
    await t.db.insert(products).values({
      id: u(3),
      slug: 'kroo',
      name: 'Kroo',
      logoUrl: 'https://cdn.example/kroo.png',
      promotionStatus: 'promoted',
    });
    await integration(u(10), u(1), u(2), { poweredByProductId: u(3) });

    const res = await get('/api/products/procore/integrations/revit');
    const body = ProductPairResponseSchema.parse(await res.json());
    expect(body.context_product).toMatchObject({
      claim_status: 'claimed',
      logo_url: 'https://cdn.example/x.png',
    });
    expect(body.context_product.vendor?.logo_url).toBe('https://cdn.example/v.png');
    expect(body.other_product).toMatchObject({
      claim_status: 'unclaimed',
      logo_url: 'https://cdn.example/x.png',
    });
    expect(body.other_product.vendor?.logo_url).toBeNull();
    expect(body.mechanisms[0]!.powered_by_product?.logo_url).toBeNull();
  });

  it('each side carries its taxonomy in the product page order, and its two links (AECI-1822)', async () => {
    await seedProducts();
    await t.db.insert(taxonomyCategories).values([
      { id: u(301), slug: 'zeta', name: 'Zeta', displayOrder: 1 },
      { id: u(302), slug: 'alpha', name: 'alpha', displayOrder: 2 },
      { id: u(303), slug: 'beta', name: 'Beta', displayOrder: null },
      { id: u(304), slug: 'beta-two', name: 'Beta', displayOrder: 3 },
    ]);
    await t.db.insert(taxonomyAudiences).values([
      { id: u(311), slug: 'pm', name: 'Project managers', displayOrder: 1 },
      { id: u(312), slug: 'arch', name: 'architects', displayOrder: 2 },
    ]);
    await t.db.insert(taxonomyPhases).values([
      { id: u(321), slug: 'build', name: 'Construction', displayOrder: 2 },
      { id: u(322), slug: 'plan', name: 'Design', displayOrder: 1 },
    ]);
    await t.db
      .insert(taxonomyTrades)
      .values([{ id: u(331), slug: 'elec', name: 'Electrical', description: 'Electrical work' }]);
    await t.db.insert(productCategories).values([
      { productId: u(1), categoryId: u(301) },
      { productId: u(1), categoryId: u(302) },
      { productId: u(1), categoryId: u(304) },
      { productId: u(1), categoryId: u(303) },
      { productId: u(2), categoryId: u(301) },
    ]);
    await t.db.insert(productAudiences).values([
      { productId: u(1), audienceId: u(311) },
      { productId: u(1), audienceId: u(312) },
    ]);
    await t.db.insert(productPhases).values([
      { productId: u(1), phaseId: u(321) },
      { productId: u(1), phaseId: u(322) },
    ]);
    await t.db.insert(productTrades).values([{ productId: u(1), tradeId: u(331) }]);
    await t.db
      .update(products)
      .set({
        apiDocsUrl: 'https://developers.example/procore',
        toolIntegrationsUrl: 'https://marketplace.example/procore',
      })
      .where(eq(products.id, u(1)));

    const res = await get('/api/products/procore/integrations/revit');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const raw: any = await res.json();
    const ctx = raw.context_product;
    // Display order, NULLs last, name breaks a tie; audiences by name, case-blind.
    expect(ctx.categories.map((c: { id: string }) => c.id)).toEqual([
      u(301),
      u(302),
      u(304),
      u(303),
    ]);
    expect(ctx.audiences.map((a: { name: string }) => a.name)).toEqual([
      'architects',
      'Project managers',
    ]);
    expect(ctx.phases.map((p: { name: string }) => p.name)).toEqual(['Design', 'Construction']);
    expect(ctx.trades).toEqual([{ id: u(331), name: 'Electrical', slug: 'elec' }]);
    expect(ctx.api_docs_url).toBe('https://developers.example/procore');
    expect(ctx.tool_integrations_url).toBe('https://marketplace.example/procore');
    // The other side, read from the raw JSON: its own row, empty lists, null links.
    expect(raw.other_product).toMatchObject({
      categories: [{ id: u(301), name: 'Zeta', slug: 'zeta' }],
      audiences: [],
      phases: [],
      trades: [],
      api_docs_url: null,
      tool_integrations_url: null,
    });
    expect(ProductPairResponseSchema.parse(raw)).toBeTruthy();

    // The same order as the product page for the same product, field for field.
    const detailRes = await buildAppWithHandler({
      method: 'get',
      path: '/api/products/:slug',
      handler: createProductDetailHandler(t.factory),
    }).request('/api/products/procore', {}, TEST_ENV, fakeExecutionContext());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const detail: any = await detailRes.json();
    for (const key of ['categories', 'audiences', 'phases', 'trades'] as const) {
      expect(ctx[key]).toEqual(detail[key]);
    }
    expect(ctx.api_docs_url).toBe(detail.api_docs_url);
    expect(ctx.tool_integrations_url).toBe(detail.tool_integrations_url);

    // The mirror page frames the same facts to the other product.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mirror: any = await (await get('/api/products/revit/integrations/procore')).json();
    expect(mirror.other_product.categories).toEqual(ctx.categories);
  });

  it('translates a one-way direction relative to the context product', async () => {
    await seedProducts();
    // Stored source = Procore (A), target = Revit (B), one-way (A → B).
    await integration(u(10), u(1), u(2));

    const fromA = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    expect(fromA.mechanisms[0]!.direction).toBe('outbound'); // data leaves Procore

    const fromB = ProductPairResponseSchema.parse(
      await (await get('/api/products/revit/integrations/procore')).json(),
    );
    expect(fromB.mechanisms[0]!.direction).toBe('inbound'); // Revit receives
    // Same underlying integration row, whichever way the pair is viewed.
    expect(fromB.mechanisms[0]!.id).toBe(fromA.mechanisms[0]!.id);
  });

  it('reports a bidirectional integration as "both" from either side', async () => {
    await seedProducts();
    await integration(u(10), u(1), u(2), { direction: 'both' });

    for (const url of [
      '/api/products/procore/integrations/revit',
      '/api/products/revit/integrations/procore',
    ]) {
      const body = ProductPairResponseSchema.parse(await (await get(url)).json());
      expect(body.mechanisms[0]!.direction).toBe('both');
    }
  });

  it('consolidates every integration between the pair, either orientation', async () => {
    await seedProducts();
    await integration(u(10), u(1), u(2), { name: 'A connector', mechanismKind: 'native' });
    // The second mechanism is stored in the opposite orientation (Revit → Procore).
    await integration(u(11), u(2), u(1), { name: 'B connector', mechanismKind: 'partner' });

    const body = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    expect(body.mechanisms.map((m) => m.id).sort()).toEqual([u(10), u(11)]);
    // Procore is source of #10 (outbound) and target of #11 (inbound).
    const byId = new Map(body.mechanisms.map((m) => [m.id, m.direction]));
    expect(byId.get(u(10))).toBe('outbound');
    expect(byId.get(u(11))).toBe('inbound');
  });

  it('returns 200 with an empty mechanisms list for an unconnected pair', async () => {
    await seedProducts();
    const res = await get('/api/products/procore/integrations/revit');
    expect(res.status).toBe(200);
    const body = ProductPairResponseSchema.parse(await res.json());
    expect(body.mechanisms).toEqual([]);
    expect(body.sync_headline).toEqual({ total: 0, confirmed: 0, single_source: 0 });
  });

  it('404s when either slug is unknown', async () => {
    await seedProducts();
    expect((await get('/api/products/nope/integrations/revit')).status).toBe(404);
    expect((await get('/api/products/procore/integrations/nope')).status).toBe(404);
  });

  it('404s when the two slugs are equal', async () => {
    await seedProducts();
    expect((await get('/api/products/procore/integrations/procore')).status).toBe(404);
  });
});

describe('GET /api/products/:slug/integrations/:otherSlug — field captions (AECI-1614)', () => {
  const EDITED = '2026-06-01T00:00:00.000Z';
  const LATER = '2026-07-01T00:00:00.000Z';
  const url = '/api/products/procore/integrations/revit';
  const mechanism = async () => {
    const text = await (await get(url)).text();
    return { text, row: ProductPairResponseSchema.parse(JSON.parse(text)).mechanisms[0]! };
  };

  it('names the holder of a claimed row with its stamp', async () => {
    await seedProducts();
    await seedVendors();
    await integration(u(10), u(1), u(2), {
      builtByVendorId: ACME,
      claimedAt: EDITED,
      vendorEditedAt: EDITED,
    });
    const { row, text } = await mechanism();
    expect(row.caption).toEqual({ form: 'updated', vendor_names: ['Acme Software'], date: EDITED });
    expect(text).not.toMatch(/planEndedAt|plan_ended_at/);
  });

  it('shows nothing on a claimed row with no vendor write', async () => {
    await seedProducts();
    await seedVendors();
    await integration(u(10), u(1), u(2), { builtByVendorId: ACME, claimedAt: EDITED });
    expect((await mechanism()).row.caption).toBeNull();
  });

  it('names both affirming vendors on an unclaimed row, with the latest date', async () => {
    await seedProducts();
    await seedVendors();
    await integration(u(10), u(1), u(2));
    await dataObject(u(20), 'rfis', 'RFIs');
    await t.db.insert(claims).values({
      id: u(30),
      integrationId: u(10),
      dataObjectId: u(20),
      direction: 'a_to_b',
    });
    await t.db.insert(attestations).values([
      {
        id: u(31),
        claimId: u(30),
        source: 'vendor_a',
        asserted: true,
        attestedByVendorId: GLOBEX,
        createdAt: LATER,
      },
      {
        id: u(32),
        claimId: u(30),
        source: 'vendor_b',
        asserted: true,
        attestedByVendorId: ACME,
        createdAt: EDITED,
      },
    ]);
    expect((await mechanism()).row.caption).toEqual({
      form: 'updated',
      vendor_names: ['Acme Software', 'Globex'],
      date: LATER,
    });
  });

  it('shows a correction beside the mechanism, and no private field', async () => {
    await seedProducts();
    await seedVendors();
    await integration(u(10), u(1), u(2), { docsUrl: 'https://docs.example' });
    await t.db.insert(fieldOverrides).values({
      id: u(50),
      entityType: 'integration',
      entityId: u(10),
      field: 'docs_url',
      value: 'https://docs.example',
      sourceUrl: 'https://source.example',
      reason: 'SECRET-REASON',
      internalNote: 'SECRET-NOTE',
      setAt: EDITED,
    });
    const { row, text } = await mechanism();
    expect(text).not.toContain('SECRET');
    expect(row.corrections).toEqual([
      { field: 'docs_url', date: EDITED, source_url: 'https://source.example', cleared: false },
    ]);
  });

  it('marks a removal recorded by a contest accept as cleared (AECI-1628)', async () => {
    await seedProducts();
    await seedVendors();
    await integration(u(10), u(1), u(2), { docsUrl: null, description: null });
    await t.db.insert(fieldOverrides).values(
      ['docs_url', 'description'].map((field, i) => ({
        id: u(50 + i),
        entityType: 'integration',
        entityId: u(10),
        field,
        value: null,
        sourceUrl: 'https://source.example',
        reason: 'R',
        setAt: EDITED,
        liftedAt: EDITED,
        liftReason: 'record-only',
      })),
    );
    const { row } = await mechanism();
    expect(row.corrections).toEqual([
      { field: 'description', date: EDITED, source_url: 'https://source.example', cleared: true },
      { field: 'docs_url', date: EDITED, source_url: 'https://source.example', cleared: true },
    ]);
  });
});

describe('GET /api/products/:slug/integrations/:otherSlug — subject captions (AECI-1827)', () => {
  const EDITED = '2026-06-01T00:00:00.000Z';
  const LATER = '2026-07-01T00:00:00.000Z';

  it('carries each side its Managed caption and its live corrections, a removal as cleared', async () => {
    await seedProducts();
    await seedVendors();
    await t.db
      .update(products)
      .set({ apiDocsUrl: 'https://developers.example/procore', managedEditedAt: EDITED })
      .where(eq(products.id, u(1)));
    await t.db.insert(fieldOverrides).values([
      {
        id: u(70),
        entityType: 'product',
        entityId: u(1),
        field: 'api_docs_url',
        value: 'https://developers.example/procore',
        sourceUrl: 'https://source.example',
        reason: 'SECRET-REASON',
        setAt: EDITED,
      },
      {
        id: u(71),
        entityType: 'product',
        entityId: u(2),
        field: 'tool_integrations_url',
        value: null,
        sourceUrl: null,
        reason: 'R',
        setAt: LATER,
      },
    ]);
    const res = await get('/api/products/procore/integrations/revit');
    const text = await res.text();
    expect(text).not.toContain('SECRET');
    const body = JSON.parse(text) as ProductPairResponse;
    expect(body.mechanisms).toEqual([]);
    expect(body.context_product.captions).toEqual({
      managed: { form: 'updated', vendor_names: ['Acme Software'], date: EDITED },
      corrections: [
        {
          field: 'api_docs_url',
          date: EDITED,
          source_url: 'https://source.example',
          cleared: false,
        },
      ],
    });
    expect(body.other_product.captions).toEqual({
      managed: null,
      corrections: [
        { field: 'tool_integrations_url', date: LATER, source_url: null, cleared: true },
      ],
    });
    // Nothing is hidden, so neither side names a field under review.
    expect(body.context_product.under_review).toBeUndefined();
  });

  it('drops a correction the live value no longer matches', async () => {
    await seedProducts();
    await seedVendors();
    await t.db
      .update(products)
      .set({ apiDocsUrl: 'https://vendor-changed.example' })
      .where(eq(products.id, u(1)));
    await t.db.insert(fieldOverrides).values({
      id: u(70),
      entityType: 'product',
      entityId: u(1),
      field: 'api_docs_url',
      value: 'https://developers.example/procore',
      sourceUrl: null,
      reason: 'R',
      setAt: EDITED,
    });
    const body = (await (
      await get('/api/products/procore/integrations/revit')
    ).json()) as ProductPairResponse;
    expect(body.context_product.captions?.corrections).toEqual([]);
  });
});

describe('GET /api/products/:slug/integrations/:otherSlug — per-side vendor links (AECI-1007)', () => {
  async function seedLinks() {
    await seedProducts();
    await integration(u(10), u(1), u(2));
    await t.db.insert(integrationVendorLinks).values([
      { integrationId: u(10), productId: u(1), kind: 'listing', url: 'https://procore.example/l' },
      { integrationId: u(10), productId: u(2), kind: 'docs', url: 'https://revit.example/d' },
      // Left behind by an endpoint re-point: not an endpoint of the row any more.
      { integrationId: u(10), productId: u(3), kind: 'listing', url: 'https://stale.example/l' },
    ]);
  }

  it('frames each side to the context product, from either page orientation', async () => {
    await seedLinks();
    const fromProcore = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    expect(fromProcore.mechanisms[0]!.vendor_links).toEqual({
      context: { listing_url: 'https://procore.example/l', docs_url: null },
      other: { listing_url: null, docs_url: 'https://revit.example/d' },
    });
    const fromRevit = ProductPairResponseSchema.parse(
      await (await get('/api/products/revit/integrations/procore')).json(),
    );
    expect(fromRevit.mechanisms[0]!.vendor_links).toEqual({
      context: { listing_url: null, docs_url: 'https://revit.example/d' },
      other: { listing_url: 'https://procore.example/l', docs_url: null },
    });
  });

  it('is null on both sides when nobody has set a link, and never reads a stale product', async () => {
    await seedProducts();
    await integration(u(10), u(1), u(2), { listingUrl: 'https://aeci.example/l' });
    const body = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    expect(body.mechanisms[0]!.vendor_links).toEqual({ context: null, other: null });
    // The AECi-curated link is still carried for the fallback.
    expect(body.mechanisms[0]!.listing_url).toBe('https://aeci.example/l');
  });
});

describe('GET /api/products/:slug/integrations/:otherSlug — links stranded on a connector-powered row (AECI-1007)', () => {
  // Promote can turn an unclaimed row connector-powered IN PLACE. The links stored
  // before that stay in the table, and the pair read must not show them.
  async function seedWith(overrides: Partial<typeof integrations.$inferInsert>) {
    await seedProducts();
    await integration(u(10), u(1), u(2), overrides);
    await t.db.insert(integrationVendorLinks).values([
      { integrationId: u(10), productId: u(1), kind: 'listing', url: 'https://procore.example/l' },
      { integrationId: u(10), productId: u(2), kind: 'docs', url: 'https://revit.example/d' },
    ]);
  }

  it('hides both sides when promote retyped the row to a connector kind', async () => {
    await seedWith({ mechanismKind: 'iPaaS' });
    const body = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    expect(body.mechanisms[0]!.vendor_links).toEqual({ context: null, other: null });
  });

  it('hides both sides on a Convention-A self-reference', async () => {
    await seedWith({ poweredByProductId: u(2) });
    const body = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    expect(body.mechanisms[0]!.vendor_links).toEqual({ context: null, other: null });
  });
});

describe('GET /api/products/:slug/integrations/:otherSlug — connector-evidenced pairs (AECI-721)', () => {
  it('renders a pair that exists ONLY in connector_evidenced_pairs', async () => {
    await seedProducts();
    await t.db.insert(products).values({
      id: u(3),
      slug: 'agave-erp-sync',
      name: 'Agave ERP Sync',
      productRole: 'connector',
      promotionStatus: 'promoted',
    });
    // No `integrations` row at all — the post-migration shape for 19 production
    // pairs. A pair read that queried `integrations` alone would answer "no
    // integrations" for a pair with a working, evidence-backed one.
    const [a, b] = [u(1), u(2)].sort();
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(60),
      connectorProductId: u(3),
      productAId: a!,
      productBId: b!,
      direction: 'a_to_b',
      mechanismName: 'Agave ERP Sync',
      listingUrl: 'https://useagave.com/integrations/procore',
    });

    const parsed = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    expect(parsed.mechanisms.map((m) => m.id)).toEqual([u(60)]);
    const [m] = parsed.mechanisms;
    // `via` carries the connector; `powered_by_product` stays null so a renderer
    // cannot print the connector twice.
    expect(m?.via?.slug).toBe('agave-erp-sync');
    expect(m?.powered_by_product).toBeNull();
    // Null by construction — the table has no `mechanism_kind` column.
    expect(m?.mechanism_kind).toBeNull();
    expect(m?.listing_url).toBe('https://useagave.com/integrations/procore');
  });

  it('composes both tables into one mechanism list, in either page orientation', async () => {
    await seedProducts();
    await t.db.insert(products).values({
      id: u(3),
      slug: 'agave-erp-sync',
      name: 'Agave ERP Sync',
      productRole: 'connector',
      promotionStatus: 'promoted',
    });
    await integration(u(11), u(1), u(2));
    const [a, b] = [u(1), u(2)].sort();
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(60),
      connectorProductId: u(3),
      productAId: a!,
      productBId: b!,
      direction: 'both',
    });

    for (const url of [
      '/api/products/procore/integrations/revit',
      '/api/products/revit/integrations/procore',
    ]) {
      const parsed = ProductPairResponseSchema.parse(await (await get(url)).json());
      // The evidenced arm's `where` needs no orientation `or` — the table stores
      // the pair canonically — so the SAME row must surface from either side.
      expect(parsed.mechanisms.map((m) => m.id).sort()).toEqual([u(11), u(60)].sort());
      // `both` is orientation-free, so it reads the same whichever product is context.
      expect(parsed.mechanisms.find((m) => m.id === u(60))?.direction).toBe('both');
    }
  });

  it('lets an evidenced pair speak for the pair maintenance marker (AECI-616)', async () => {
    await seedProducts();
    await t.db.insert(products).values({
      id: u(3),
      slug: 'agave-erp-sync',
      name: 'Agave ERP Sync',
      productRole: 'connector',
      promotionStatus: 'promoted',
    });
    const [a, b] = [u(1), u(2)].sort();
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(60),
      connectorProductId: u(3),
      productAId: a!,
      productBId: b!,
      maintainedBy: 'vendor',
      lastReviewedAt: '2026-08-30T00:00:00.000Z',
    });

    const parsed = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    // The header shows ONE value for the pair, so a vendor-maintained evidenced
    // pair must be able to set it exactly as an `integrations` row can.
    expect(parsed.maintenance.maintained_by).toBe('vendor');
    expect(parsed.maintenance.last_reviewed_at).toBe('2026-08-30T00:00:00.000Z');
  });
});

describe('GET /api/products/:slug/integrations/:otherSlug — Layer B claims (§8)', () => {
  // A pair connected by one mechanism (source = Procore/A, target = Revit/B)
  // carrying three claims: Models a_to_b, RFIs b_to_a, Schedules both.
  async function seedPairWithClaims() {
    await seedProducts();
    await integration(u(10), u(1), u(2), {
      name: 'ACC connector',
      mechanismKind: 'marketplace-app',
    });
    await dataObject(u(101), 'models', 'Models', 1);
    await dataObject(u(102), 'rfis', 'RFIs', 2);
    await dataObject(u(103), 'schedules', 'Schedules', 3);
    await claim(u(201), u(10), u(101), 'a_to_b');
    await claim(u(202), u(10), u(102), 'b_to_a');
    await claim(u(203), u(10), u(103), 'both');
  }

  it('hydrates claims with context-relative direction, unverified agreement, and provenance', async () => {
    await seedPairWithClaims();

    const body = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    const claimsOut = body.mechanisms[0]!.claims;
    expect(claimsOut.map((c) => [c.data_object_slug, c.direction])).toEqual([
      ['models', 'outbound'], // a_to_b, context = source A (Procore) → leaves Procore
      ['rfis', 'inbound'], // b_to_a → arrives at Procore
      ['schedules', 'both'],
    ]);
    // Stage 1.5: every claim is AECi-only, so agreement is always unverified.
    expect(claimsOut.every((c) => c.agreement === 'unverified')).toBe(true);
    // Provenance rides along: the single AECi attestation. The AECi seed is never
    // attributed to an endpoint — it is not a party to the vote — and its `note`
    // is never reader-facing (AECI-779, AECI-1139), so it arrives as `null`
    // however the row was seeded.
    expect(claimsOut[0]!.attestations).toEqual([
      {
        source: 'aeci',
        attestor: 'aeci',
        asserted: true,
        note: null,
        introduced_at: null,
        deprecated_at: null,
      },
    ]);
    // Sync headline: breadth honest, confirmed always 0 in 1.5.
    expect(body.sync_headline).toEqual({ total: 3, confirmed: 0, single_source: 0 });
  });

  it('mirrors claim directions when the pair is viewed from the other product', async () => {
    await seedPairWithClaims();

    const body = ProductPairResponseSchema.parse(
      await (await get('/api/products/revit/integrations/procore')).json(),
    );
    const bySlug = new Map(
      body.mechanisms[0]!.claims.map((c) => [c.data_object_slug, c.direction]),
    );
    expect(bySlug.get('models')).toBe('inbound'); // a_to_b, context = target B (Revit) → arrives
    expect(bySlug.get('rfis')).toBe('outbound');
    expect(bySlug.get('schedules')).toBe('both');
    expect(body.sync_headline).toEqual({ total: 3, confirmed: 0, single_source: 0 });
  });

  it('keeps a data_object moving through two mechanisms as two claims, but counts it ONCE in the headline (AECI-1042)', async () => {
    await seedProducts();
    await integration(u(10), u(1), u(2), { name: 'Marketplace', mechanismKind: 'marketplace-app' });
    await integration(u(11), u(1), u(2), { name: 'Partner', mechanismKind: 'partner' });
    await dataObject(u(102), 'rfis', 'RFIs', 2);
    await claim(u(201), u(10), u(102), 'b_to_a'); // RFIs inbound via marketplace
    await claim(u(202), u(11), u(102), 'a_to_b'); // RFIs outbound via partner

    const body = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    const byMech = new Map(body.mechanisms.map((m) => [m.id, m.claims]));
    expect(byMech.get(u(10))!.map((c) => c.direction)).toEqual(['inbound']);
    expect(byMech.get(u(11))!.map((c) => c.direction)).toEqual(['outbound']);
    // Two claim rows, never de-duplicated (§3.1) — but "N data objects sync"
    // counts objects, and both rows move RFIs.
    expect(body.sync_headline).toEqual({ total: 1, confirmed: 0, single_source: 0 });
  });

  it('counts no data object that only a RETIRED integration moves (AECI-1042 × AECI-1010)', async () => {
    await seedProducts();
    await integration(u(10), u(1), u(2), { name: 'Marketplace', mechanismKind: 'marketplace-app' });
    await integration(u(11), u(1), u(2), {
      name: 'Partner',
      mechanismKind: 'partner',
      retiredAt: '2026-09-20T00:00:00.000Z',
    });
    await dataObject(u(102), 'rfis', 'RFIs', 2);
    await dataObject(u(103), 'schedules', 'Schedules', 3);
    await claim(u(201), u(10), u(102), 'a_to_b');
    await claim(u(202), u(11), u(103), 'a_to_b'); // only the retired row moves Schedules

    const body = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    // The retired row is not a mechanism, so its claims never reach the headline.
    expect(body.mechanisms.map((m) => m.id)).toEqual([u(10)]);
    expect(body.sync_headline).toEqual({ total: 1, confirmed: 0, single_source: 0 });
  });

  it('reports the claims-aware effective_direction beside the stored direction (AECI-711)', async () => {
    // Stored a_to_b, but the claims run both ways: the product row reads `both`
    // for this edge (`context_direction`), so the pair card's chip must too.
    await seedPairWithClaims();
    const body = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    const [m] = body.mechanisms;
    expect(m?.direction).toBe('outbound');
    expect(m?.effective_direction).toBe('both');
  });

  it('falls back to the stored direction for effective_direction when there are no claims (AECI-711)', async () => {
    await seedProducts();
    await integration(u(10), u(1), u(2));
    const fromSource = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    expect(fromSource.mechanisms[0]?.effective_direction).toBe('outbound');
    const fromTarget = ProductPairResponseSchema.parse(
      await (await get('/api/products/revit/integrations/procore')).json(),
    );
    expect(fromTarget.mechanisms[0]?.effective_direction).toBe('inbound');
  });

  it("frames an evidenced pair's effective_direction in the canonical A/B frame (AECI-711)", async () => {
    await seedProducts();
    await t.db.insert(products).values({
      id: u(3),
      slug: 'agave-erp-sync',
      name: 'Agave ERP Sync',
      productRole: 'connector',
      promotionStatus: 'promoted',
    });
    // u(1) = Procore sorts first, so Procore is A.
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(60),
      connectorProductId: u(3),
      productAId: u(1),
      productBId: u(2),
      direction: 'a_to_b',
      mechanismName: 'Agave ERP Sync',
    });
    await dataObject(u(101), 'models', 'Models', 1);
    // The only claim runs B to A, so it overrides the stored a_to_b.
    await t.db.insert(claims).values({
      id: u(201),
      connectorEvidencedPairId: u(60),
      dataObjectId: u(101),
      direction: 'b_to_a',
    });
    const fromA = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    expect(fromA.mechanisms[0]?.direction).toBe('outbound');
    expect(fromA.mechanisms[0]?.effective_direction).toBe('inbound');
    const fromB = ProductPairResponseSchema.parse(
      await (await get('/api/products/revit/integrations/procore')).json(),
    );
    expect(fromB.mechanisms[0]?.effective_direction).toBe('outbound');
  });

  it('orders claims by the data_object display_order', async () => {
    await seedProducts();
    await integration(u(10), u(1), u(2), { mechanismKind: 'native' });
    await dataObject(u(101), 'schedules', 'Schedules', 3);
    await dataObject(u(102), 'models', 'Models', 1);
    await dataObject(u(103), 'rfis', 'RFIs', 2);
    // Insert claims out of display order; the mapper must sort them.
    await claim(u(201), u(10), u(101), 'a_to_b');
    await claim(u(202), u(10), u(102), 'a_to_b');
    await claim(u(203), u(10), u(103), 'a_to_b');

    const body = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    expect(body.mechanisms[0]!.claims.map((c) => c.data_object_slug)).toEqual([
      'models',
      'rfis',
      'schedules',
    ]);
  });
});

describe('GET /api/products/:slug/integrations/:otherSlug — agreement states (§4)', () => {
  /** One mechanism (Procore/A → Revit/B) with one RFIs claim carrying `atts`. */
  async function seedClaimWith(atts: SeedAttestation[]) {
    await seedProducts();
    await seedVendors();
    await integration(u(10), u(1), u(2), { mechanismKind: 'native' });
    await dataObject(u(102), 'rfis', 'RFIs', 2);
    await claim(u(201), u(10), u(102), 'a_to_b', atts);
  }

  const readClaim = async (url = '/api/products/procore/integrations/revit') => {
    const body = ProductPairResponseSchema.parse(await (await get(url)).json());
    return { claim: body.mechanisms[0]!.claims[0]!, headline: body.sync_headline };
  };

  it('resolves single_source when one vendor affirms and the counterparty is silent', async () => {
    await seedClaimWith([
      { source: 'aeci', asserted: true },
      { source: 'vendor_a', asserted: true, by: ACME },
    ]);
    const { claim: c, headline } = await readClaim();
    expect(c.agreement).toBe('single_source');
    expect(headline).toEqual({ total: 1, confirmed: 0, single_source: 1 });
  });

  it('resolves confirmed only for two DISTINCT vendor identities', async () => {
    await seedClaimWith([
      { source: 'vendor_a', asserted: true, by: ACME },
      { source: 'vendor_b', asserted: true, by: GLOBEX },
    ]);
    const { claim: c, headline } = await readClaim();
    expect(c.agreement).toBe('confirmed');
    expect(headline).toEqual({ total: 1, confirmed: 1, single_source: 0 });
  });

  // The reason the dedupe exists: `product_vendors` is many-to-many, so one
  // company can own both endpoints, fill both slots, and would otherwise
  // manufacture "Vendor-confirmed" on its own intra-portfolio integration.
  it('resolves single_source when ONE vendor owns both endpoints and affirms both slots', async () => {
    await seedClaimWith([
      { source: 'vendor_a', asserted: true, by: ACME },
      { source: 'vendor_b', asserted: true, by: ACME },
    ]);
    const { claim: c, headline } = await readClaim();
    expect(c.agreement).toBe('single_source');
    expect(headline).toEqual({ total: 1, confirmed: 0, single_source: 1 });
  });

  it('resolves conflict when two distinct vendors disagree', async () => {
    await seedClaimWith([
      { source: 'vendor_a', asserted: true, by: ACME },
      { source: 'vendor_b', asserted: false, by: GLOBEX },
    ]);
    const { claim: c, headline } = await readClaim();
    expect(c.agreement).toBe('conflict');
    // A disputed claim counts in neither verified bucket.
    expect(headline).toEqual({ total: 1, confirmed: 0, single_source: 0 });
  });

  it('keeps a denied-only claim at unverified, never conflict', async () => {
    await seedClaimWith([
      { source: 'aeci', asserted: true },
      { source: 'vendor_a', asserted: false, by: ACME },
    ]);
    const { claim: c, headline } = await readClaim();
    expect(c.agreement).toBe('unverified');
    // AECI-1140: the claim still renders, flagged refuted, and leaves the count.
    expect(c.refuted).toBe(true);
    expect(headline).toEqual({ total: 0, confirmed: 0, single_source: 0 });
  });

  it('does not flag a claim nobody voted on as refuted', async () => {
    await seedClaimWith([{ source: 'aeci', asserted: true }]);
    const { claim: c, headline } = await readClaim();
    expect(c.refuted).toBe(false);
    expect(headline.total).toBe(1);
  });

  it('keeps an object in the headline when only one of its claims is refuted', async () => {
    await seedClaimWith([
      { source: 'aeci', asserted: true },
      { source: 'vendor_a', asserted: false, by: ACME },
    ]);
    // The same object the other way, which nobody has denied.
    await claim(u(202), u(10), u(102), 'b_to_a', [{ source: 'aeci', asserted: true }]);
    const body = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    expect(body.mechanisms[0]!.claims.map((c) => c.refuted).sort()).toEqual([false, true]);
    expect(body.sync_headline.total).toBe(1);
  });

  // The AECI-603 §2.5 handoff: the read path must filter `retracted_at IS NULL`,
  // or a withdrawn assertion keeps voting once AECI-301 ships the retract endpoint.
  it('excludes a retracted attestation from both the vote and the payload', async () => {
    await seedClaimWith([
      { source: 'vendor_a', asserted: true, by: ACME },
      { source: 'vendor_b', asserted: true, by: GLOBEX, retractedAt: '2026-08-14T00:00:00.000Z' },
    ]);
    const { claim: c, headline } = await readClaim();
    // Two affirmations on the row, but only one live → not bilateral.
    expect(c.agreement).toBe('single_source');
    expect(headline).toEqual({ total: 1, confirmed: 0, single_source: 1 });
    expect(c.attestations.map((a) => a.source)).toEqual(['vendor_a']);
  });

  // `deprecated_at` is a version stamp (§3.3), NOT retraction — gating the read
  // on it would silence a vendor the moment it recorded that a flow ended.
  it('does not treat a deprecated_at version stamp as retraction', async () => {
    await seedProducts();
    await seedVendors();
    await integration(u(10), u(1), u(2), { mechanismKind: 'native' });
    await dataObject(u(102), 'rfis', 'RFIs', 2);
    await t.db.insert(claims).values({
      id: u(201),
      integrationId: u(10),
      dataObjectId: u(102),
      direction: 'a_to_b',
    });
    for (const [source, by] of [
      ['vendor_a', ACME],
      ['vendor_b', GLOBEX],
    ] as const) {
      await t.db.insert(attestations).values({
        id: crypto.randomUUID(),
        claimId: u(201),
        source,
        asserted: true,
        attestedByVendorId: by,
        deprecatedAt: '2026-01-01T00:00:00.000Z',
      });
    }
    const { claim: c } = await readClaim();
    expect(c.agreement).toBe('confirmed');
    expect(c.attestations).toHaveLength(2);
  });

  // `attestor` is what lets the pair page render "Confirmed by {vendor}" from
  // the two hydrated `ProductListItem.vendor` links, with no vendors join.
  // AECI-779, widened by AECI-1139 (ruling 2026-09-28: "No notes at all"). No
  // attestation note is reader-facing: not the AECi seed note, and not a vendor's,
  // affirm or deny. This is the FIRST half of the lockstep; the second is
  // `routes/pair-timeline.spec.ts`, because the timeline read serves the same rows
  // from a DIFFERENT route and mapper. That the vendor portal and the audit row
  // still carry the note is pinned in `routes/vendor-attestations.spec.ts`.
  it('carries NO note from any source — AECi seed, vendor affirm, vendor deny', async () => {
    await seedClaimWith([
      {
        source: 'aeci',
        asserted: true,
        note: 'ai_seed: scraped from zapier.com — edge marked bidirectional',
      },
      { source: 'vendor_a', asserted: true, by: ACME, note: 'Only RFIs created after 2025.' },
      {
        source: 'vendor_b',
        asserted: false,
        by: GLOBEX,
        note: 'We receive RFIs, but nothing is sent back.',
      },
    ]);

    const res = await get('/api/products/procore/integrations/revit');
    const raw = await res.text();
    const body = ProductPairResponseSchema.parse(JSON.parse(raw));
    const out = body.mechanisms[0]!.claims[0]!;
    // Every attestation still renders and still VOTES — the rule drops the note,
    // never the assertion. (Affirm + deny from two vendors ⇒ conflict, per §4.2.)
    expect(out.attestations.map((a) => [a.source, a.asserted, a.note])).toEqual([
      ['aeci', true, null],
      ['vendor_a', true, null],
      ['vendor_b', false, null],
    ]);
    expect(out.agreement).toBe('conflict');
    // Checked on the RAW response text, not a field: this is the blob the pair
    // resolver puts into TransferState on an indexable, cacheable page, and any
    // browser can call `GET /api/*` directly.
    expect(raw).not.toContain('ai_seed');
    expect(raw).not.toContain('Only RFIs created after 2025.');
    expect(raw).not.toContain('nothing is sent back');
  });

  it('translates the attestation slot into the context frame, both orientations', async () => {
    await seedClaimWith([
      { source: 'vendor_a', asserted: true, by: ACME },
      { source: 'vendor_b', asserted: false, by: GLOBEX },
    ]);

    // Viewed from Procore (endpoint A): vendor_a is the context's own vendor.
    const fromA = await readClaim();
    expect(new Map(fromA.claim.attestations.map((a) => [a.source, a.attestor]))).toEqual(
      new Map([
        ['vendor_a', 'context'],
        ['vendor_b', 'other'],
      ]),
    );

    // Viewed from Revit (endpoint B): the mirror.
    const fromB = await readClaim('/api/products/revit/integrations/procore');
    expect(new Map(fromB.claim.attestations.map((a) => [a.source, a.attestor]))).toEqual(
      new Map([
        ['vendor_a', 'other'],
        ['vendor_b', 'context'],
      ]),
    );
  });
});

// ─── The card's "At a glance" facts (AECI-1142) ──────────────────────────────
//
// Price, release stage and the row's own review date, from BOTH delivered-tier
// tables. Additive: an unset column serialises as `null`, never a guess.

describe('GET /api/products/:slug/integrations/:otherSlug — unbacked vendor-added claims (AECI-1314)', () => {
  const RETRACTED = '2026-10-14T00:00:00.000Z';
  // Acme added Submittals from Procore (endpoint A) and then cancelled.
  const cancelledYes: SeedAttestation = {
    source: 'vendor_a',
    asserted: true,
    by: ACME,
    retractedAt: RETRACTED,
  };

  /** One outbound mechanism with an AECi-seeded RFIs claim and a vendor-added,
   *  inbound Submittals claim carrying `atts`. */
  async function seedOrphan(atts: SeedAttestation[]) {
    await seedProducts();
    await seedVendors();
    await integration(u(10), u(1), u(2), { mechanismKind: 'native', direction: 'a_to_b' });
    await dataObject(u(101), 'submittals', 'Submittals', 1);
    await dataObject(u(102), 'rfis', 'RFIs', 2);
    await claim(u(201), u(10), u(102), 'a_to_b');
    await claim(u(202), u(10), u(101), 'b_to_a', atts, { createdBy: ACME });
  }

  const read = async () =>
    ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );

  it('withholds a vendor-added claim whose only Yes was cancelled', async () => {
    await seedOrphan([cancelledYes]);
    const body = await read();
    const [m] = body.mechanisms;
    // Without the filter it reads `unverified`, which the page labels "Listed by
    // AEC Integrations". AECi never listed it.
    expect(m!.claims.map((c) => c.id)).toEqual([u(201)]);
    expect(body.sync_headline).toEqual({ total: 1, confirmed: 0, single_source: 0 });
    // The withdrawn inbound claim no longer steers the arrow either.
    expect(m!.effective_direction).toBe('outbound');
  });

  it('withholds it when only the other company’s No is left', async () => {
    await seedOrphan([cancelledYes, { source: 'vendor_b', asserted: false, by: GLOBEX }]);
    const body = await read();
    expect(body.mechanisms[0]!.claims.map((c) => c.id)).toEqual([u(201)]);
    expect(body.sync_headline.total).toBe(1);
  });

  it('brings it back as single_source when the other company answers Yes', async () => {
    await seedOrphan([cancelledYes, { source: 'vendor_b', asserted: true, by: GLOBEX }]);
    const body = await read();
    const orphan = body.mechanisms[0]!.claims.find((c) => c.id === u(202));
    expect(orphan?.agreement).toBe('single_source');
    expect(body.sync_headline).toEqual({ total: 2, confirmed: 0, single_source: 1 });
  });

  it('brings it back when AECi lists it', async () => {
    await seedOrphan([cancelledYes, { source: 'aeci', asserted: true }]);
    const body = await read();
    expect(body.mechanisms[0]!.claims.find((c) => c.id === u(202))?.agreement).toBe('unverified');
    expect(body.sync_headline.total).toBe(2);
  });

  it('keeps an AECi-seeded claim with no attestation rows at all', async () => {
    await seedOrphan([cancelledYes]);
    await claim(u(203), u(10), u(101), 'a_to_b', []);
    const body = await read();
    expect(body.mechanisms[0]!.claims.map((c) => c.id).sort()).toEqual([u(201), u(203)]);
  });

  it('applies the same rule on a connector-evidenced pair', async () => {
    await seedProducts();
    await seedVendors();
    await t.db.insert(products).values({
      id: u(3),
      slug: 'agave-erp-sync',
      name: 'Agave ERP Sync',
      productRole: 'connector',
      promotionStatus: 'promoted',
    });
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(60),
      connectorProductId: u(3),
      productAId: u(1),
      productBId: u(2),
      direction: 'a_to_b',
    });
    await dataObject(u(20), 'employees', 'Employees');
    await t.db.insert(claims).values({
      id: u(61),
      connectorEvidencedPairId: u(60),
      dataObjectId: u(20),
      direction: 'b_to_a',
      origin: 'vendor',
      createdByVendorId: ACME,
    });
    await t.db.insert(attestations).values({
      id: u(62),
      claimId: u(61),
      source: 'vendor_a',
      asserted: true,
      attestedByVendorId: ACME,
      retractedAt: RETRACTED,
    });
    const body = await read();
    expect(body.mechanisms[0]!.claims).toEqual([]);
    expect(body.mechanisms[0]!.effective_direction).toBe('outbound');
    expect(body.sync_headline.total).toBe(0);
  });
});

describe('GET /api/products/:slug/integrations/:otherSlug: At a glance facts (AECI-1142)', () => {
  it('returns pricing_model, maturity and last_reviewed_at per integrations row', async () => {
    await seedProducts();
    await integration(u(10), u(1), u(2), {
      pricingModel: 'Free with a Procore subscription',
      maturity: 'Generally available',
      lastReviewedAt: '2026-09-20T10:00:00.000Z',
    });
    await integration(u(11), u(1), u(2));

    const body = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    const byId = new Map(body.mechanisms.map((m) => [m.id, m]));
    expect(byId.get(u(10))).toMatchObject({
      pricing_model: 'Free with a Procore subscription',
      maturity: 'Generally available',
      last_reviewed_at: '2026-09-20T10:00:00.000Z',
    });
    // Unset columns are null, so the card hides the fact rather than inventing one.
    expect(byId.get(u(11))).toMatchObject({
      pricing_model: null,
      maturity: null,
      last_reviewed_at: null,
    });
  });

  it('returns the same facts on a connector-evidenced pair', async () => {
    await seedProducts();
    await t.db.insert(products).values({
      id: u(3),
      slug: 'agave-erp-sync',
      name: 'Agave ERP Sync',
      productRole: 'connector',
      promotionStatus: 'promoted',
    });
    const [a, b] = [u(1), u(2)].sort();
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(60),
      connectorProductId: u(3),
      productAId: a!,
      productBId: b!,
      pricingModel: 'Paid add-on',
      maturity: 'Beta',
      lastReviewedAt: '2026-08-30T00:00:00.000Z',
    });

    const body = ProductPairResponseSchema.parse(
      await (await get('/api/products/revit/integrations/procore')).json(),
    );
    expect(body.mechanisms[0]).toMatchObject({
      id: u(60),
      pricing_model: 'Paid add-on',
      maturity: 'Beta',
      last_reviewed_at: '2026-08-30T00:00:00.000Z',
    });
  });
});

describe('GET /api/products/:slug/integrations/:otherSlug: connector_vendor_id (AECI-933)', () => {
  // The pair page's outbound-click analytics owns a curated-link click by the
  // connector's vendor when no vendor built the row. The id must come from the
  // connector product's PRIMARY vendor, on both delivered-tier tables.
  const ZAPIER_INC = u(903);
  const ZAPIER_RESELLER = u(904);

  async function seedConnector({ withVendors = true } = {}) {
    await t.db.insert(products).values({
      id: u(3),
      slug: 'zapier',
      name: 'Zapier',
      productRole: 'connector',
      promotionStatus: 'promoted',
    });
    if (!withVendors) return;
    await t.db.insert(vendors).values([
      { id: ZAPIER_INC, companyName: 'Zapier Inc', slug: 'zapier-inc' },
      { id: ZAPIER_RESELLER, companyName: 'Reseller', slug: 'reseller' },
    ]);
    // The non-primary row is inserted first, so a "first row wins" read would fail.
    await t.db.insert(productVendors).values([
      { productId: u(3), vendorId: ZAPIER_RESELLER, isPrimary: false },
      { productId: u(3), vendorId: ZAPIER_INC, isPrimary: true },
    ]);
  }

  async function mechanismById(url: string, id: string) {
    const body = ProductPairResponseSchema.parse(await (await get(url)).json());
    return body.mechanisms.find((m) => m.id === id);
  }

  it("is the powered_by connector's primary vendor on an integrations row", async () => {
    await seedProducts();
    await seedConnector();
    await integration(u(10), u(1), u(2), { mechanismKind: 'iPaaS', poweredByProductId: u(3) });

    const m = await mechanismById('/api/products/procore/integrations/revit', u(10));
    expect(m?.connector_vendor_id).toBe(ZAPIER_INC);
    // The byline's ProductLink stays the bare shape: no vendor rows leak into it.
    expect(m?.powered_by_product).toEqual({
      id: u(3),
      name: 'Zapier',
      slug: 'zapier',
      logo_url: null,
    });
  });

  it("is the via connector's primary vendor on a connector-evidenced pair", async () => {
    await seedProducts();
    await seedConnector();
    const [a, b] = [u(1), u(2)].sort();
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(60),
      connectorProductId: u(3),
      productAId: a!,
      productBId: b!,
    });

    for (const url of [
      '/api/products/procore/integrations/revit',
      '/api/products/revit/integrations/procore',
    ]) {
      const m = await mechanismById(url, u(60));
      expect(m?.connector_vendor_id).toBe(ZAPIER_INC);
      expect(m?.via).toEqual({ id: u(3), name: 'Zapier', slug: 'zapier', logo_url: null });
    }
  });

  it('is null on a row with no connector', async () => {
    await seedProducts();
    await integration(u(10), u(1), u(2));

    const m = await mechanismById('/api/products/procore/integrations/revit', u(10));
    expect(m?.connector_vendor_id).toBeNull();
  });

  it('is null when the connector product has no vendor', async () => {
    await seedProducts();
    await seedConnector({ withVendors: false });
    await integration(u(10), u(1), u(2), { mechanismKind: 'iPaaS', poweredByProductId: u(3) });
    const [a, b] = [u(1), u(2)].sort();
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(60),
      connectorProductId: u(3),
      productAId: a!,
      productBId: b!,
    });

    const url = '/api/products/procore/integrations/revit';
    expect((await mechanismById(url, u(10)))?.connector_vendor_id).toBeNull();
    expect((await mechanismById(url, u(60)))?.connector_vendor_id).toBeNull();
  });
});

describe('GET /api/products/:slug/integrations/:otherSlug: connector_kind and card order (AECI-2043)', () => {
  // The pair page's "Not offered or endorsed by" line reads the connector's kind on
  // both delivered-tier tables, and Sync Service cards order last, A to Z by the
  // offering vendor (ruling 14 on AECI-2035).
  async function connector(
    n: number,
    name: string,
    connectorKind: 'sync_service' | 'integration_platform' | null,
    productRole: 'connector' | 'hybrid' | 'application' = 'connector',
  ) {
    await t.db.insert(products).values({
      id: u(n),
      slug: `connector-${n}`,
      name,
      productRole,
      connectorKind,
      promotionStatus: 'promoted',
    });
  }
  async function evidenced(n: number, connectorProductId: string, builtByVendorId?: string) {
    const [a, b] = [u(1), u(2)].sort();
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(n),
      connectorProductId,
      productAId: a!,
      productBId: b!,
      ...(builtByVendorId ? { builtByVendorId } : {}),
    });
  }
  async function pair(url = '/api/products/procore/integrations/revit') {
    return ProductPairResponseSchema.parse(await (await get(url)).json());
  }

  it('carries the powered_by connector kind on an integrations row', async () => {
    await seedProducts();
    await connector(3, 'Rivets Sync', 'sync_service');
    await integration(u(10), u(1), u(2), { mechanismKind: 'iPaaS', poweredByProductId: u(3) });
    const m = (await pair()).mechanisms.find((x) => x.id === u(10));
    expect(m?.connector_kind).toBe('sync_service');
    // The byline's ProductLink stays the bare shape: no role or kind leaks into it.
    expect(m?.powered_by_product).toEqual({
      id: u(3),
      name: 'Rivets Sync',
      slug: 'connector-3',
      logo_url: null,
    });
  });

  it('carries the via connector kind on a connector-evidenced pair, from either side', async () => {
    await seedProducts();
    await connector(3, 'Zapier', 'integration_platform');
    await evidenced(60, u(3));
    for (const url of [
      '/api/products/procore/integrations/revit',
      '/api/products/revit/integrations/procore',
    ]) {
      const m = (await pair(url)).mechanisms.find((x) => x.id === u(60));
      expect(m?.connector_kind, url).toBe('integration_platform');
      expect(m?.via).toEqual({ id: u(3), name: 'Zapier', slug: 'connector-3', logo_url: null });
    }
  });

  it('is null on a native row, an unclassified connector and an application that kept a stale kind', async () => {
    await seedProducts();
    await connector(3, 'Unclassified', null);
    await connector(4, 'Was a connector', 'sync_service', 'application');
    await integration(u(10), u(1), u(2));
    await evidenced(60, u(3));
    await evidenced(61, u(4));
    const body = await pair();
    for (const id of [u(10), u(60), u(61)]) {
      expect(body.mechanisms.find((m) => m.id === id)?.connector_kind, id).toBeNull();
    }
  });

  it('reads a hybrid Sync Service as a Sync Service', async () => {
    await seedProducts();
    await connector(3, 'Hybrid Sync', 'sync_service', 'hybrid');
    await evidenced(60, u(3));
    expect((await pair()).mechanisms[0]?.connector_kind).toBe('sync_service');
  });

  it('orders Sync Service cards last, A to Z by the offering vendor, case folded, id on a tie', async () => {
    await seedProducts();
    await t.db.insert(vendors).values([
      { id: u(901), companyName: 'Rivets', slug: 'rivets' },
      { id: u(902), companyName: 'agave', slug: 'agave' },
      { id: u(903), companyName: 'rivets', slug: 'rivets-2' },
    ]);
    await connector(3, 'Rivets Sync', 'sync_service');
    await connector(4, 'Agave Sync', 'sync_service');
    await connector(5, 'Second Rivets', 'sync_service');
    await connector(6, 'Unowned Sync', 'sync_service');
    await connector(7, 'Zapier', 'integration_platform');
    // A native row and a Sync Service row on the integrations arm.
    await integration(u(10), u(1), u(2), { name: 'Native link' });
    await integration(u(11), u(1), u(2), {
      name: 'AAA first by name',
      mechanismKind: 'iPaaS',
      poweredByProductId: u(4),
      builtByVendorId: u(902),
    });
    // The evidenced arm: an Integration platform, and three Sync Services, two of whose
    // vendors differ only in case, and one with no offering vendor on record.
    await evidenced(64, u(5), u(903));
    await evidenced(63, u(3), u(901));
    await evidenced(62, u(6));
    await evidenced(61, u(7));
    const ids = (await pair()).mechanisms.map((m) => m.id);
    // Native, then the platform card, then agave, Rivets (u63) and rivets (u64), then
    // the Sync Service with no offering vendor.
    expect(ids).toEqual([u(10), u(61), u(11), u(63), u(64), u(62)]);
  });
});

// ─── The page-header maintenance marker (AECI-616 / §13) ─────────────────────
//
// A pair has N mechanisms but ONE header marker, so `computePairMaintenance` folds
// them. The branch-scoped date is the part worth pinning: a global max would let an
// AECi review date sit inside a sentence that reads "Vendor maintained"

describe('GET /api/products/:slug/integrations/:otherSlug — maintenance marker (AECI-616)', () => {
  const AECI_DATE = '2026-02-01T00:00:00.000Z';
  const OLD_VENDOR_DATE = '2026-01-01T00:00:00.000Z';
  const NEW_AECI_DATE = '2026-07-01T00:00:00.000Z';

  it('reports the unreviewed AECi baseline for a pair nobody has re-checked', async () => {
    await seedProducts();
    await integration(u(10), u(1), u(2));

    const res = await get('/api/products/procore/integrations/revit');
    const body = ProductPairResponseSchema.parse(await res.json());
    expect(body.maintenance).toEqual({ maintained_by: 'aeci', last_reviewed_at: null });
  });

  it('is AECi-maintained with no date for an empty pair', async () => {
    await seedProducts();

    const res = await get('/api/products/procore/integrations/revit');
    const body = ProductPairResponseSchema.parse(await res.json());
    expect(body.maintenance).toEqual({ maintained_by: 'aeci', last_reviewed_at: null });
  });

  it('takes the MOST RECENT date across mechanisms in the same branch', async () => {
    await seedProducts();
    await integration(u(10), u(1), u(2), { lastReviewedAt: OLD_VENDOR_DATE });
    await integration(u(11), u(1), u(2), { lastReviewedAt: NEW_AECI_DATE });
    await integration(u(12), u(1), u(2)); // never reviewed — contributes nothing

    const res = await get('/api/products/procore/integrations/revit');
    const body = ProductPairResponseSchema.parse(await res.json());
    expect(body.maintenance).toEqual({
      maintained_by: 'aeci',
      last_reviewed_at: NEW_AECI_DATE,
    });
  });

  it('is vendor-maintained when ANY mechanism is, and dates it from the VENDOR mechanisms only', async () => {
    await seedProducts();
    // The vendor's mechanism was reviewed in January; AECi re-checked a different
    // mechanism in July. The header says "Vendor maintained", so the date must be
    // the vendor's — attributing AECi's July review to the vendor would be a lie,
    // and it is exactly what an unscoped max() would produce.
    await integration(u(10), u(1), u(2), {
      maintainedBy: 'vendor',
      lastReviewedAt: OLD_VENDOR_DATE,
    });
    await integration(u(11), u(1), u(2), { lastReviewedAt: NEW_AECI_DATE });

    const res = await get('/api/products/procore/integrations/revit');
    const body = ProductPairResponseSchema.parse(await res.json());
    expect(body.maintenance).toEqual({
      maintained_by: 'vendor',
      last_reviewed_at: OLD_VENDOR_DATE,
    });
  });

  it('renders no date when the winning branch has none, even if the other branch does', async () => {
    await seedProducts();
    await integration(u(10), u(1), u(2), { maintainedBy: 'vendor' }); // vendor, unreviewed
    await integration(u(11), u(1), u(2), { lastReviewedAt: AECI_DATE }); // aeci, reviewed

    const res = await get('/api/products/procore/integrations/revit');
    const body = ProductPairResponseSchema.parse(await res.json());
    expect(body.maintenance).toEqual({ maintained_by: 'vendor', last_reviewed_at: null });
  });
});

// ─── The version selectors + diff (AECI-303 / §9) ────────────────────────────
//
// The invariant every case here orbits: `version_diff` is `null` — and the response
// is the pre-AECI-303 shape — unless BOTH a release exists AND a live attestation
// carries a version stamp. That null is the browser's entire suppression rule, so
// it is what makes "latest × latest renders identically to today" structural.

describe('GET /api/products/:slug/integrations/:otherSlug — version diff (AECI-303)', () => {
  // Procore's releases. `2026.9` before `2026.10` — the case a lexical sort gets
  // wrong, kept here so the pair read inherits the AECI-607 guarantee.
  const P1 = u(700); // 2026.1
  const P9 = u(701); // 2026.9
  const P10 = u(702); // 2026.10
  // Revit's releases. A different label scheme on purpose: `sort_key` is
  // per-product and comparing across the two would be meaningless.
  const R4 = u(710); // v4
  const R5 = u(711); // v5

  async function seedVersions() {
    await version(P1, u(1), '2026.1', 20_260_000_100_000);
    await version(P9, u(1), '2026.9', 20_260_000_900_000);
    await version(P10, u(1), '2026.10', 20_260_001_000_000);
    await version(R4, u(2), 'v4', 40_000_000_000, { releasedAt: '2026-01-15' });
    await version(R5, u(2), 'v5', 50_000_000_000);
  }

  /** One stamped claim on one mechanism, plus an unstamped sibling. `entitled`
   *  drives §9.3's gate — see `seedVendors`. */
  async function seedStampedPair(atts: SeedAttestation[], { entitled = true } = {}) {
    await seedProducts();
    await seedVendors({ entitled });
    await seedVersions();
    await integration(u(10), u(1), u(2));
    await dataObject(u(20), 'rfis', 'RFIs', 1);
    await dataObject(u(21), 'submittals', 'Submittals', 2);
    await claim(u(30), u(10), u(20), 'a_to_b', atts);
    // The Stage 1.5 baseline: unstamped, so it must be present at every selection.
    await claim(u(31), u(10), u(21), 'a_to_b');
  }

  it('is null when neither product has a release — the whole catalog today', async () => {
    await seedProducts();
    await integration(u(10), u(1), u(2));
    await dataObject(u(20), 'rfis', 'RFIs', 1);
    await claim(u(30), u(10), u(20), 'a_to_b');

    const res = await get('/api/products/procore/integrations/revit');
    const raw = (await res.json()) as Record<string, unknown>;
    expect(raw['version_diff']).toBeNull();
    // …and no claim carries a version_status, so the claim rows are byte-identical
    // to the pre-AECI-303 shape.
    const body = ProductPairResponseSchema.parse(raw);
    expect(body.mechanisms[0]!.claims[0]!.version_status).toBeUndefined();
  });

  it('is null when releases exist but NO attestation is stamped — no dead selectors', async () => {
    await seedProducts();
    await seedVersions();
    await integration(u(10), u(1), u(2));
    await dataObject(u(20), 'rfis', 'RFIs', 1);
    await claim(u(30), u(10), u(20), 'a_to_b'); // unstamped AECi seed

    const res = await get('/api/products/procore/integrations/revit');
    const body = ProductPairResponseSchema.parse(await res.json());
    expect(body.version_diff).toBeNull();
  });

  // AECI-1314: a withheld claim's stamps cannot open selectors that change nothing.
  it('is null when the only stamp is on an unbacked vendor-added claim', async () => {
    await seedProducts();
    await seedVendors();
    await seedVersions();
    await integration(u(10), u(1), u(2));
    await dataObject(u(20), 'rfis', 'RFIs', 1);
    await claim(u(30), u(10), u(20), 'a_to_b'); // unstamped AECi seed
    await dataObject(u(21), 'submittals', 'Submittals', 2);
    await claim(
      u(31),
      u(10),
      u(21),
      'a_to_b',
      [
        { source: 'vendor_a', asserted: true, by: ACME, retractedAt: '2026-10-14T00:00:00.000Z' },
        { source: 'vendor_b', asserted: false, by: GLOBEX, introducedVersion: R4 },
      ],
      { createdBy: ACME },
    );

    const body = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    expect(body.mechanisms[0]!.claims.map((c) => c.id)).toEqual([u(30)]);
    expect(body.version_diff).toBeNull();
  });

  it('defaults to latest × latest and lists both products ascending', async () => {
    await seedStampedPair([{ source: 'aeci', asserted: true, introducedVersion: P1 }]);

    const res = await get('/api/products/procore/integrations/revit');
    const body = ProductPairResponseSchema.parse(await res.json());
    const diff = body.version_diff!;
    expect(diff.context_versions.map((v) => v.label)).toEqual(['2026.1', '2026.9', '2026.10']);
    expect(diff.other_versions.map((v) => v.label)).toEqual(['v4', 'v5']);
    expect(diff.selected).toEqual({ context: '2026.10', other: 'v5' });
    expect(diff.is_default).toBe(true);
    expect(diff.diff_access).toBe('full');
    // Each side steps back one release, independently.
    expect(diff.previous).toEqual({ context: '2026.9', other: 'v4' });
  });

  it('surfaces released_at for display but never an id or sort_key', async () => {
    await seedStampedPair([{ source: 'aeci', asserted: true, introducedVersion: P1 }]);

    const res = await get('/api/products/procore/integrations/revit');
    const raw = (await res.json()) as {
      version_diff: { other_versions: Record<string, unknown>[] };
    };
    const v4 = raw.version_diff.other_versions[0]!;
    expect(v4).toEqual({ label: 'v4', released_at: '2026-01-15' });
  });

  it('honours an explicit label and marks the selection non-default', async () => {
    await seedStampedPair([{ source: 'aeci', asserted: true, introducedVersion: P1 }]);

    const res = await get('/api/products/procore/integrations/revit?context_version=2026.9');
    const body = ProductPairResponseSchema.parse(await res.json());
    expect(body.version_diff!.selected).toEqual({ context: '2026.9', other: 'v5' });
    expect(body.version_diff!.is_default).toBe(false);
    expect(body.version_diff!.previous).toEqual({ context: '2026.1', other: 'v4' });
  });

  it('degrades an unknown label to latest and reports is_default — never a 404', async () => {
    await seedStampedPair([{ source: 'aeci', asserted: true, introducedVersion: P1 }]);

    // The pair exists; only the selection is stale (a renamed or hand-typed label).
    // A 404 here would render the NotFound shell for a valid page.
    const res = await get('/api/products/procore/integrations/revit?context_version=nope');
    expect(res.status).toBe(200);
    const body = ProductPairResponseSchema.parse(await res.json());
    expect(body.version_diff!.selected.context).toBe('2026.10');
    // is_default follows the RESOLVED selection, which is what the resolver's
    // noindex reads — a degraded URL serves canonical content and stays indexable.
    expect(body.version_diff!.is_default).toBe(true);
  });

  it('degrades an over-long label to latest', async () => {
    await seedStampedPair([{ source: 'aeci', asserted: true, introducedVersion: P1 }]);

    const res = await get(
      `/api/products/procore/integrations/revit?context_version=${'x'.repeat(200)}`,
    );
    const body = ProductPairResponseSchema.parse(await res.json());
    expect(body.version_diff!.selected.context).toBe('2026.10');
  });

  it('selects 2026.10 as latest, not 2026.9 — the lexical trap', async () => {
    await seedStampedPair([{ source: 'aeci', asserted: true, introducedVersion: P1 }]);

    const res = await get('/api/products/procore/integrations/revit');
    const body = ProductPairResponseSchema.parse(await res.json());
    expect(body.version_diff!.selected.context).toBe('2026.10');
  });

  it('exposes the version stamps as labels on the attestation', async () => {
    await seedStampedPair([
      { source: 'aeci', asserted: true, introducedVersion: P1, deprecatedVersion: P10 },
    ]);

    const res = await get('/api/products/procore/integrations/revit?context_version=2026.9');
    const body = ProductPairResponseSchema.parse(await res.json());
    const claimRow = body.mechanisms[0]!.claims.find((c) => c.data_object_slug === 'rfis')!;
    expect(claimRow.attestations[0]!.introduced_version).toBe('2026.1');
    expect(claimRow.attestations[0]!.deprecated_version).toBe('2026.10');
    // The unstamped sibling omits the keys entirely rather than sending null.
    const sibling = body.mechanisms[0]!.claims.find((c) => c.data_object_slug === 'submittals')!;
    expect(sibling.attestations[0]).not.toHaveProperty('introduced_version');
  });

  it('keeps an UNSTAMPED claim present at every selection', async () => {
    await seedStampedPair([{ source: 'aeci', asserted: true, introducedVersion: P10 }]);

    for (const query of ['', '?context_version=2026.1', '?context_version=2026.9']) {
      const res = await get(`/api/products/procore/integrations/revit${query}`);
      const body = ProductPairResponseSchema.parse(await res.json());
      const slugs = body.mechanisms[0]!.claims.map((c) => c.data_object_slug);
      expect(slugs).toContain('submittals');
    }
  });

  it('marks a claim introduced in the selected version as `added`', async () => {
    await seedStampedPair([{ source: 'aeci', asserted: true, introducedVersion: P10 }]);

    const res = await get('/api/products/procore/integrations/revit');
    const body = ProductPairResponseSchema.parse(await res.json());
    const claimRow = body.mechanisms[0]!.claims.find((c) => c.data_object_slug === 'rfis')!;
    expect(claimRow.version_status).toBe('added');
    expect(body.version_diff!.counts).toEqual({ added: 1, removed: 0 });
  });

  it('renders a `removed` claim but EXCLUDES it from sync_headline', async () => {
    // Deprecated in 2026.10 (the latest), so gone from it but present in 2026.9.
    await seedStampedPair([{ source: 'aeci', asserted: true, deprecatedVersion: P10 }]);

    const res = await get('/api/products/procore/integrations/revit');
    const body = ProductPairResponseSchema.parse(await res.json());
    const claimRow = body.mechanisms[0]!.claims.find((c) => c.data_object_slug === 'rfis')!;
    expect(claimRow.version_status).toBe('removed');
    expect(body.version_diff!.counts).toEqual({ added: 0, removed: 1 });
    // Two claims render, but "N data objects sync" counts only the one that does.
    expect(body.mechanisms[0]!.claims).toHaveLength(2);
    expect(body.sync_headline.total).toBe(1);
  });

  it('DROPS a claim absent at both the selected and the previous pair', async () => {
    // Deprecated in 2026.9: absent at the 2026.10 selection AND at the 2026.9
    // previous pair, so it belongs to an earlier era. Without the drop, a long
    // release history renders every flow the pair ever had.
    await seedStampedPair([{ source: 'aeci', asserted: true, deprecatedVersion: P9 }]);

    const res = await get('/api/products/procore/integrations/revit');
    const body = ProductPairResponseSchema.parse(await res.json());
    expect(body.mechanisms[0]!.claims.map((c) => c.data_object_slug)).toEqual(['submittals']);
    // …and it returns when the reader walks back to a version where it existed.
    const older = await get('/api/products/procore/integrations/revit?context_version=2026.1');
    const olderBody = ProductPairResponseSchema.parse(await older.json());
    expect(olderBody.mechanisms[0]!.claims.map((c) => c.data_object_slug)).toContain('rfis');
  });

  it('conjoins the two sides — the OTHER product can exclude a claim on its own', async () => {
    await seedProducts();
    await seedVersions();
    await seedVendors();
    await integration(u(10), u(1), u(2));
    await dataObject(u(20), 'rfis', 'RFIs', 1);
    // vendor_a stamps Procore 2026.1 (long present); vendor_b stamps Revit v5.
    // Present only where BOTH sides admit the selection, so the Revit axis alone
    // decides — which is what "for each attesting side" means.
    await claim(u(30), u(10), u(20), 'a_to_b', [
      { source: 'vendor_a', asserted: true, by: ACME, introducedVersion: P1 },
      { source: 'vendor_b', asserted: true, by: GLOBEX, introducedVersion: R5 },
    ]);

    // At latest × latest the Revit side has just introduced it: `added`.
    const atLatest = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    expect(atLatest.mechanisms[0]!.claims.map((c) => c.version_status)).toEqual(['added']);

    // Pin the Revit selector to v4 — before vendor_b introduced it. Absent at v4
    // AND at v4's own previous (there is none, so v4 is held), so it drops.
    const atV4 = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit?other_version=v4')).json(),
    );
    expect(atV4.mechanisms[0]!.claims).toHaveLength(0);
  });

  it('reports `removed` when the OTHER side deprecated the flow', async () => {
    await seedProducts();
    await seedVersions();
    await seedVendors();
    await integration(u(10), u(1), u(2));
    await dataObject(u(20), 'rfis', 'RFIs', 1);
    // Deprecated in Revit v5 (the latest), so present at v4 and gone at v5.
    await claim(u(30), u(10), u(20), 'a_to_b', [
      { source: 'vendor_b', asserted: true, by: GLOBEX, deprecatedVersion: R5 },
    ]);

    const res = await get('/api/products/procore/integrations/revit');
    const body = ProductPairResponseSchema.parse(await res.json());
    expect(body.mechanisms[0]!.claims.map((c) => c.version_status)).toEqual(['removed']);
    expect(body.version_diff!.counts).toEqual({ added: 0, removed: 1 });
    // The free, default view now reports zero syncing flows — correct, and the
    // point of applying presence uniformly rather than only to historical picks.
    expect(body.sync_headline.total).toBe(0);
  });

  it('resolves a stamp against the product it belongs to, whatever the orientation', async () => {
    // The same pair from the other URL. `vendor_a` is still Procore's slot, so the
    // Procore stamp must still be evaluated against the Procore selector — which is
    // now the `other_version` axis.
    await seedProducts();
    await seedVersions();
    await seedVendors();
    await integration(u(10), u(1), u(2));
    await dataObject(u(20), 'rfis', 'RFIs', 1);
    await claim(u(30), u(10), u(20), 'a_to_b', [
      { source: 'vendor_a', asserted: true, by: ACME, introducedVersion: P10 },
    ]);

    // From revit: Procore is the OTHER product, so its axis is other_version.
    const fromRevit = ProductPairResponseSchema.parse(
      await (await get('/api/products/revit/integrations/procore?other_version=2026.9')).json(),
    );
    expect(fromRevit.mechanisms[0]!.claims).toHaveLength(0);
    // From procore: the same exclusion, on the context axis.
    const fromProcore = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit?context_version=2026.9')).json(),
    );
    expect(fromProcore.mechanisms[0]!.claims).toHaveLength(0);
  });

  it('treats a claim whose stamped version was DELETED as always present', async () => {
    // `ON DELETE SET NULL` degrades the stamp rather than deleting the assertion
    // (§8.2), which lands the claim back on the "no version data" baseline.
    await seedStampedPair([{ source: 'aeci', asserted: true, introducedVersion: P10 }]);
    await t.run('DELETE FROM product_versions WHERE id = ?', P10);

    const res = await get('/api/products/procore/integrations/revit?context_version=2026.1');
    const body = ProductPairResponseSchema.parse(await res.json());
    // Present, and — with no stamps left anywhere on the pair — the diff no longer
    // applies at all.
    expect(body.mechanisms[0]!.claims.map((c) => c.data_object_slug)).toContain('rfis');
    expect(body.version_diff).toBeNull();
  });

  it('has no previous pair at the earliest selection, so everything is `unchanged`', async () => {
    await seedStampedPair([{ source: 'aeci', asserted: true, introducedVersion: P1 }]);

    const res = await get(
      '/api/products/procore/integrations/revit?context_version=2026.1&other_version=v4',
    );
    const body = ProductPairResponseSchema.parse(await res.json());
    expect(body.version_diff!.previous).toBeNull();
    for (const claimRow of body.mechanisms[0]!.claims) {
      expect(claimRow.version_status).toBe('unchanged');
    }
  });

  it('exposes the claim id so the timeline read can join on it', async () => {
    await seedStampedPair([{ source: 'aeci', asserted: true, introducedVersion: P1 }]);

    const res = await get('/api/products/procore/integrations/revit');
    const body = ProductPairResponseSchema.parse(await res.json());
    expect(body.mechanisms[0]!.claims.map((c) => c.id)).toEqual(
      expect.arrayContaining([u(30), u(31)]),
    );
  });

  it('orders claims by display_order regardless of the version selection', async () => {
    // Ordering is the mapper's job and independent of the diff, so walking the
    // selectors never reshuffles a lane.
    await seedStampedPair([{ source: 'aeci', asserted: true, introducedVersion: P1 }]);

    for (const query of ['', '?context_version=2026.9']) {
      const res = await get(`/api/products/procore/integrations/revit${query}`);
      const body = ProductPairResponseSchema.parse(await res.json());
      expect(body.mechanisms[0]!.claims.map((c) => c.data_object_slug)).toEqual([
        'rfis',
        'submittals',
      ]);
    }
  });

  // ── AECI-304: the paywall is on the PAIR'S VENDORS, never the reader ───────
  describe('the entitlement gate (§9.3)', () => {
    const HISTORICAL = '/api/products/procore/integrations/revit?context_version=2026.1';
    const LATEST = '/api/products/procore/integrations/revit';

    it('serves the LATEST view in full to an unentitled pair', async () => {
      // §8.1(4) / §11, asserted directly: the latest-version view is always free and
      // full-fidelity. Byte-for-byte what an entitled pair gets.
      await seedStampedPair([{ source: 'aeci', asserted: true, introducedVersion: P1 }], {
        entitled: false,
      });

      const body = ProductPairResponseSchema.parse(await (await get(LATEST)).json());
      const diff = body.version_diff!;
      expect(diff.diff_access).toBe('full');
      expect(diff.selected).toEqual({ context: '2026.10', other: 'v5' });
      expect(diff.previous).toEqual({ context: '2026.9', other: 'v4' });
      expect(body.mechanisms[0]!.claims.map((c) => c.data_object_slug)).toEqual([
        'rfis',
        'submittals',
      ]);
    });

    it('serves the latest DISPUTE in full to an unentitled pair — paywall the diff, never the dispute', async () => {
      // Agreement is computed from the live attestations and is deliberately
      // independent of the version selection, so a conflict / single_source state
      // renders identically on a gated pair.
      await seedStampedPair(
        [
          { source: 'vendor_a', asserted: true, by: ACME, introducedVersion: P1 },
          { source: 'vendor_b', asserted: false, by: GLOBEX },
        ],
        { entitled: false },
      );

      const body = ProductPairResponseSchema.parse(await (await get(LATEST)).json());
      expect(body.mechanisms[0]!.claims[0]!.agreement).toBe('conflict');
      // Both sides' attestations still render, so a one-sided state stays visibly
      // labeled rather than reading as agreement.
      expect(body.mechanisms[0]!.claims[0]!.attestations.map((a) => a.attestor)).toEqual([
        'context',
        'other',
      ]);
      expect(body.sync_headline).toEqual({ total: 2, confirmed: 0, single_source: 0 });
    });

    it('clamps a HISTORICAL ask on an unentitled pair — 200, latest × latest, never 404', async () => {
      await seedStampedPair([{ source: 'aeci', asserted: true, introducedVersion: P9 }], {
        entitled: false,
      });

      const res = await get(HISTORICAL);
      expect(res.status).toBe(200);
      const diff = ProductPairResponseSchema.parse(await res.json()).version_diff!;
      expect(diff.diff_access).toBe('latest_only');
      expect(diff.selected).toEqual({ context: '2026.10', other: 'v5' });
      expect(diff.is_default).toBe(true);
      // The withheld depth: no previous pair, so no claim carries a marker and the
      // change summary is empty.
      expect(diff.previous).toBeNull();
      expect(diff.counts).toEqual({ added: 0, removed: 0 });
    });

    it('honours the same ask when ONE endpoint vendor is entitled', async () => {
      // Acme (Procore) is verified; Globex (Revit) is not. Either side opens it.
      await seedStampedPair([{ source: 'aeci', asserted: true, introducedVersion: P9 }]);

      const body = (await (await get(HISTORICAL)).json()) as ProductPairResponse;
      // AECI-1266: the gate reads the mirror off the internal vendor row. The public
      // vendor links never carry it, even on the side that opened the diff.
      expect(body.context_product.vendor).not.toHaveProperty('verified');
      expect(body.other_product.vendor).not.toHaveProperty('verified');
      const diff = ProductPairResponseSchema.parse(body).version_diff!;
      expect(diff.diff_access).toBe('full');
      expect(diff.selected.context).toBe('2026.1');
      expect(diff.is_default).toBe(false);
    });

    it('gives every reader of the same URL the same answer — the gate is URL-derived', async () => {
      // What keeps a gated pair page storable in the shared, URL-keyed edge cache
      // (`STAGE_1_SPEC.md` §9.1a): no cookie, no session, no viewer axis.
      await seedStampedPair([{ source: 'aeci', asserted: true, introducedVersion: P9 }], {
        entitled: false,
      });

      const anonymous = await (await get(HISTORICAL)).json();
      const authenticated = await (
        await app().request(
          HISTORICAL,
          { headers: { authorization: 'Bearer whoever', cookie: 'sb-access-token=whatever' } },
          TEST_ENV,
          fakeExecutionContext(),
        )
      ).json();
      expect(authenticated).toEqual(anonymous);
    });
  });
});

// ── AECI-953: an empty pair may be a MOVED pair ────────────────────────────────
//
// A promote that re-points an endpoint keeps the edge's id and updates its row in
// place, but the pair page is keyed by two product SLUGS — so the URL moves and the
// old one answered 200 with `mechanisms: []`. `integration_endpoint_moves` records
// the pair the edge left; this read turns it back into a destination.
describe('GET …/integrations/:otherSlug — moved_to (AECI-953)', () => {
  const PM = u(1); // procore-project-management, in this block
  const OKTA = u(2); // revit, renamed in the assertions' minds only
  const PLATFORM = u(3);

  const seedThreeProducts = async () => {
    await t.db.insert(products).values([
      { id: PM, slug: 'procore-project-management', name: 'PM', promotionStatus: 'promoted' },
      { id: OKTA, slug: 'okta', name: 'Okta', promotionStatus: 'promoted' },
      { id: PLATFORM, slug: 'procore', name: 'Procore', promotionStatus: 'promoted' },
    ]);
  };

  /**
   * The move row is keyed on the two pair SLUGS since AECI-991, so this helper takes
   * slugs — and nothing here has to resolve a product id, which is the point: the row
   * has to stay readable after either endpoint is deleted.
   */
  const recordMove = async (edgeId: string, from: [string, string]) => {
    const [a, b] = [...from].sort();
    await t.db
      .insert(integrationEndpointMoves)
      .values({ integrationId: edgeId, fromProductASlug: a, fromProductBSlug: b });
  };

  const body = async (url: string) =>
    ProductPairResponseSchema.parse(await (await get(url)).json());

  it('points an emptied pair at the pair that now holds the edge', async () => {
    await seedThreeProducts();
    await integration(u(10), PLATFORM, OKTA);
    await recordMove(u(10), ['procore-project-management', 'okta']);

    const res = await body('/api/products/procore-project-management/integrations/okta');
    expect(res.mechanisms).toEqual([]);
    // Orientation is preserved: Okta stays where the reader put it.
    expect(res.moved_to).toEqual({ context_slug: 'procore', other_slug: 'okta' });
  });

  it('keeps the reader frame when the CONTEXT endpoint is the survivor', async () => {
    await seedThreeProducts();
    await integration(u(10), PM, PLATFORM);
    await recordMove(u(10), ['procore-project-management', 'okta']);

    const res = await body('/api/products/procore-project-management/integrations/okta');
    expect(res.moved_to).toEqual({
      context_slug: 'procore-project-management',
      other_slug: 'procore',
    });
  });

  it('is null when the pair still has a mechanism — smaller is not moved', async () => {
    // The AECI-726 Smartsheet case. One of two edges moved, so the old URL still has
    // content and redirecting it would hide live rows. The move row stays inert.
    await seedThreeProducts();
    await integration(u(10), PLATFORM, OKTA);
    await integration(u(11), PM, OKTA);
    await recordMove(u(10), ['procore-project-management', 'okta']);

    const res = await body('/api/products/procore-project-management/integrations/okta');
    expect(res.mechanisms).toHaveLength(1);
    expect(res.moved_to).toBeNull();
  });

  it('is null when the moved edge has since been deleted', async () => {
    // A retraction leaves a noindexed empty pair, not a redirect — the destination is
    // read live, so there is nothing to point at.
    await seedThreeProducts();
    await recordMove(u(10), ['procore-project-management', 'okta']);

    const res = await body('/api/products/procore-project-management/integrations/okta');
    expect(res.moved_to).toBeNull();
  });

  it('follows a chain — the live row is the answer, however many hops it took', async () => {
    await seedThreeProducts();
    await t.db.insert(products).values({
      id: u(4),
      slug: 'procore-project-financials',
      name: 'PF',
      promotionStatus: 'promoted',
    });
    await integration(u(10), u(4), OKTA);
    await recordMove(u(10), ['procore-project-management', 'okta']); // hop 1, recorded
    await recordMove(u(10), ['procore', 'okta']); // hop 2, recorded

    // Either old URL lands on the CURRENT pair, with no chain-walking code.
    expect(
      (await body('/api/products/procore-project-management/integrations/okta')).moved_to,
    ).toEqual({ context_slug: 'procore-project-financials', other_slug: 'okta' });
    expect((await body('/api/products/procore/integrations/okta')).moved_to).toEqual({
      context_slug: 'procore-project-financials',
      other_slug: 'okta',
    });
  });

  it('resolves an edge that crossed into connector_evidenced_pairs', async () => {
    // The delivered tier spans both anchor tables (§13.1) and AECI-888 lets an edge
    // cross between them keeping its id. A single-table read would report no move.
    await seedThreeProducts();
    const [a, b] = [PLATFORM, OKTA].sort();
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(10),
      productAId: a,
      productBId: b,
      connectorProductId: u(1) === a ? u(1) : PM,
    });
    await recordMove(u(10), ['procore-project-management', 'okta']);

    // PM is the connector here, which is legal — it is neither endpoint of the pair.
    const res = await body('/api/products/procore-project-management/integrations/okta');
    expect(res.moved_to).toEqual({ context_slug: 'procore', other_slug: 'okta' });
  });

  it('never redirects a pair to itself', async () => {
    // An edge that moved away and came back. The empty-pair gate already makes this
    // unreachable through the handler, so the guard is exercised directly — a redirect
    // loop is the one failure worth being certain about rather than arguing about.
    await seedThreeProducts();
    await integration(u(10), PM, OKTA);
    await recordMove(u(10), ['procore-project-management', 'okta']);

    const target = await resolveMovedPair(t.db, 'procore-project-management', 'okta');
    expect(target).toBeNull();
  });

  it('survives the old endpoint being retracted — the AECI-991 cascade case', async () => {
    // The defect this re-key exists for. The row used to carry two FKs to `products`
    // with ON DELETE CASCADE, so retracting the product the edge moved AWAY from
    // deleted the redirect that pointed away from it. A merge-then-retire does exactly
    // that, and it took all 44 Autodesk Construction Cloud pair URLs from "about to
    // 301" to 404 with nothing logged.
    await seedThreeProducts();
    await integration(u(10), PLATFORM, OKTA);
    await recordMove(u(10), ['procore-project-management', 'okta']);

    // Retract the endpoint the edge left, exactly as `ops:retract-product` would.
    await t.db.delete(products).where(eq(products.id, PM));

    // The row is still there …
    expect(await t.db.select().from(integrationEndpointMoves)).toHaveLength(1);
    // … and still answers, with no product row to resolve the slug through.
    expect(await resolveMovedPair(t.db, 'procore-project-management', 'okta')).toEqual({
      context_slug: 'procore',
      other_slug: 'okta',
    });
  });

  it('is null when a destination endpoint has no product row left', async () => {
    // The mirror case: the edge is live but one of the products it now sits on is
    // gone, so the destination cannot be named as a URL. Half a pair is not a
    // redirect target — serve the ordinary empty page instead of guessing.
    await seedThreeProducts();
    await integration(u(10), PLATFORM, OKTA);
    await recordMove(u(10), ['procore-project-management', 'okta']);
    await t.db.delete(products).where(eq(products.id, PLATFORM));

    expect(await resolveMovedPair(t.db, 'procore-project-management', 'okta')).toBeNull();
  });

  it('is null on a pair with no move record at all — the ordinary empty pair', async () => {
    await seedThreeProducts();
    const res = await body('/api/products/procore-project-management/integrations/okta');
    expect(res.mechanisms).toEqual([]);
    expect(res.moved_to).toBeNull();
  });

  it('stays a 404 when the missing endpoint still has a move row (AECI-1506)', async () => {
    // The move read now runs on every request, so it must never turn a missing
    // product into a 200 that carries `moved_to`. The SSR resolver's AECI-991
    // `slug_redirects` rewrite runs on exactly this 404.
    await seedThreeProducts();
    await integration(u(10), PLATFORM, OKTA);
    await recordMove(u(10), ['procore-project-management', 'okta']);
    await t.db.delete(products).where(eq(products.id, PM));

    const res = await get('/api/products/procore-project-management/integrations/okta');
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');
  });
});

// AECI-1506. The pair read is the busiest public route, and its cost was serial D1
// round trips, not SQL. Every statement the handler runs must ride ONE batch, on
// every outcome: a pair with edges, an empty pair that 301s, and a missing slug.
// Ten statements since AECI-1238 (§11d.7) added the two value-hide reads: still one batch.
describe('GET …/integrations/:otherSlug — one D1 round trip (AECI-1506)', () => {
  /** Requests `url` and reports how many batches ran and whether any statement was
   *  prepared outside one. better-sqlite3 prepares once per executed statement. */
  async function roundTrips(url: string) {
    const prepare = vi.fn<(sql: string, params: unknown[]) => void>();
    const stopPrepare = t.onStatement(prepare);
    const { runBatch: realRunBatch } =
      await vi.importActual<typeof import('../db/batch')>('../db/batch');
    let insideBatch = 0;
    batchSpy.mockClear();
    batchSpy.mockImplementation((async (db: never, stmts: never) => {
      const before = prepare.mock.calls.length;
      const out = await realRunBatch(db, stmts);
      insideBatch += prepare.mock.calls.length - before;
      return out;
    }) as never);
    const res = await get(url);
    const result = {
      status: res.status,
      batches: batchSpy.mock.calls.length,
      statements: (batchSpy.mock.calls[0]?.[1] as readonly unknown[] | undefined)?.length,
      outsideBatch: prepare.mock.calls.length - insideBatch,
    };
    batchSpy.mockReset();
    stopPrepare();
    return result;
  }

  it('a pair with edges', async () => {
    await seedProducts();
    await integration(u(10), u(1), u(2));
    expect(await roundTrips('/api/products/procore/integrations/revit')).toEqual({
      status: 200,
      batches: 1,
      statements: 12,
      outsideBatch: 0,
    });
  });

  it('an empty pair whose edge moved', async () => {
    await seedProducts();
    await t.db.insert(products).values({
      id: u(3),
      slug: 'okta',
      name: 'Okta',
      promotionStatus: 'promoted',
    });
    await integration(u(10), u(1), u(3));
    await t.db
      .insert(integrationEndpointMoves)
      .values({ integrationId: u(10), fromProductASlug: 'procore', fromProductBSlug: 'revit' });

    const trips = await roundTrips('/api/products/revit/integrations/procore');
    expect(trips).toEqual({ status: 200, batches: 1, statements: 12, outsideBatch: 0 });
  });

  it('an unknown slug', async () => {
    await seedProducts();
    expect(await roundTrips('/api/products/procore/integrations/nope')).toEqual({
      status: 404,
      batches: 1,
      statements: 12,
      outsideBatch: 0,
    });
  });
});

// AECI-1035. The evidenced-pair arm returned a hardcoded `claims: []`, so every
// connector-powered pair page read "We haven't catalogued what syncs yet". The
// fixture is chosen to catch the frame trap as well as the omission: the edge is
// stored `b_to_a`, so the ORIENTED source is B (Revit), while the claim and its
// `vendor_a` slot are framed against canonical A (Procore). A mapper that framed
// the claim against the oriented source would reverse it on both pages.
describe('GET /api/products/:slug/integrations/:otherSlug — claims on a connector-evidenced pair (AECI-1035)', () => {
  async function seedEvidencedPairWithClaim() {
    await seedProducts();
    await seedVendors();
    await t.db.insert(products).values({
      id: u(3),
      slug: 'agave-erp-sync',
      name: 'Agave ERP Sync',
      productRole: 'connector',
      promotionStatus: 'promoted',
    });
    // u(1) Procore sorts first, so it is canonical A.
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(60),
      connectorProductId: u(3),
      productAId: u(1),
      productBId: u(2),
      direction: 'b_to_a',
    });
    await dataObject(u(20), 'employees', 'Employees');
    // Revit → Procore, physically: `b_to_a` in the canonical frame.
    await t.db.insert(claims).values({
      id: u(61),
      connectorEvidencedPairId: u(60),
      dataObjectId: u(20),
      direction: 'b_to_a',
    });
    await t.db.insert(attestations).values({
      id: u(62),
      claimId: u(61),
      source: 'vendor_a',
      asserted: true,
      attestedByVendorId: ACME,
    });
  }

  it('renders the claim and counts it in the sync headline', async () => {
    await seedEvidencedPairWithClaim();
    const parsed = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    const [m] = parsed.mechanisms;
    expect(m?.claims.map((c) => c.id)).toEqual([u(61)]);
    expect(m?.claims[0]?.data_object_slug).toBe('employees');
    expect(parsed.sync_headline.total).toBe(1);
  });

  // AECI-1042: the headline counts distinct data objects ACROSS both delivered
  // anchors. An `integrations` row and an evidenced pair that both move Employees
  // are two mechanisms and two claims, but one data object.
  it('counts a data_object shared by an integration and an evidenced pair once', async () => {
    await seedEvidencedPairWithClaim();
    await integration(u(10), u(1), u(2), { name: 'Native', mechanismKind: 'native' });
    await dataObject(u(21), 'rfis', 'RFIs');
    await claim(u(70), u(10), u(20), 'a_to_b');
    await claim(u(71), u(10), u(21), 'both');

    const parsed = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    expect(parsed.mechanisms.flatMap((m) => m.claims)).toHaveLength(3);
    // Employees stays single_source: the evidenced claim carries Acme's lone
    // affirmation, and the AECi-only claim on the integration does not dilute it.
    expect(parsed.sync_headline).toEqual({ total: 2, confirmed: 0, single_source: 1 });
  });

  it('reads a one-way claim the same physical way from both sides of the pair URL', async () => {
    await seedEvidencedPairWithClaim();
    const fromProcore = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    const fromRevit = ProductPairResponseSchema.parse(
      await (await get('/api/products/revit/integrations/procore')).json(),
    );
    // Revit → Procore: inbound to Procore, outbound from Revit. The mechanism's own
    // direction agrees, which is what makes the lane and its claims coherent.
    expect(fromProcore.mechanisms[0]?.direction).toBe('inbound');
    expect(fromProcore.mechanisms[0]?.claims[0]?.direction).toBe('inbound');
    expect(fromRevit.mechanisms[0]?.direction).toBe('outbound');
    expect(fromRevit.mechanisms[0]?.claims[0]?.direction).toBe('outbound');
    // `vendor_a` is Procore's slot, whichever product is the oriented source.
    expect(fromProcore.mechanisms[0]?.claims[0]?.attestations[0]?.attestor).toBe('context');
    expect(fromRevit.mechanisms[0]?.claims[0]?.attestations[0]?.attestor).toBe('other');
  });
});

describe('GET /api/products/:slug/integrations/:otherSlug — pricing_url (AECI-1154)', () => {
  it('carries the owner’s pricing link from integrations, and null when unset', async () => {
    await seedProducts();
    await integration(u(70), u(1), u(2), { pricingUrl: 'https://procore.example/pricing' });
    await integration(u(71), u(2), u(1), { mechanismKind: 'api' });
    const parsed = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    const byId = new Map(parsed.mechanisms.map((m) => [m.id, m]));
    expect(byId.get(u(70))?.pricing_url).toBe('https://procore.example/pricing');
    expect(byId.get(u(71))?.pricing_url).toBeNull();
  });

  it('carries it from connector_evidenced_pairs too', async () => {
    await seedProducts();
    await t.db.insert(products).values({
      id: u(3),
      slug: 'agave-erp-sync',
      name: 'Agave ERP Sync',
      productRole: 'connector',
      promotionStatus: 'promoted',
    });
    const [a, b] = [u(1), u(2)].sort();
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(61),
      connectorProductId: u(3),
      productAId: a!,
      productBId: b!,
      direction: 'a_to_b',
      pricingUrl: 'https://useagave.com/pricing',
    });
    const parsed = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    expect(parsed.mechanisms[0]?.pricing_url).toBe('https://useagave.com/pricing');
  });
});

describe('GET /api/products/:slug/integrations/:otherSlug — pricing_url is http(s) only (AECI-1154)', () => {
  it('reads a stored value that is not an http(s) URL as unset', async () => {
    await seedProducts();
    // No writer stores this (every one runs `integrationEditValueProblem`); the read
    // must not hand it to a public href if one ever did.
    await integration(u(72), u(1), u(2), { pricingUrl: 'javascript:alert(1)' });
    const parsed = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    expect(parsed.mechanisms[0]?.pricing_url).toBeNull();
  });
});

describe('GET /api/products/:slug/integrations/:otherSlug — listed_integration_count (AECI-1827)', () => {
  /** Products, slugs chosen so canonical A/B order is easy to read. */
  async function seedListed() {
    await seedProducts();
    await t.db.insert(products).values([
      { id: u(3), slug: 'autocad', name: 'AutoCAD', promotionStatus: 'promoted' },
      {
        id: u(4),
        slug: 'zapier',
        name: 'Zapier',
        productRole: 'connector',
        promotionStatus: 'promoted',
      },
      { id: u(5), slug: 'sage', name: 'Sage', promotionStatus: 'promoted' },
      { id: u(6), slug: 'bim360', name: 'BIM 360', promotionStatus: 'promoted' },
    ]);
    // Procore's own rows. The stored integration_count stays 0 throughout.
    await integration(u(10), u(1), u(3)); // direct
    await integration(u(11), u(1), u(3)); // a second direct edge, its own row
    await integration(u(12), u(1), u(5), { poweredByProductId: u(4) }); // via Zapier
    await integration(u(13), u(5), u(1), { poweredByProductId: u(4) }); // collapses
    await integration(u(14), u(1), u(6), { mechanismKind: 'iPaaS' }); // unnamed via
    await integration(u(15), u(1), u(6), { poweredByProductId: u(1) }); // self, direct
    await integration(u(16), u(3), u(5), { poweredByProductId: u(1) }); // Procore powers
    await integration(u(17), u(5), u(3), { poweredByProductId: u(1) }); // the same pair
    await integration(u(18), u(1), u(3), { retiredAt: '2026-01-01T00:00:00.000Z' }); // not live
    // The evidenced arm: Procore and AutoCAD via Zapier, a Via row of its own.
    const [a, b] = [u(1), u(3)].sort();
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(60),
      connectorProductId: u(4),
      productAId: a!,
      productBId: b!,
      direction: 'a_to_b',
      mechanismName: 'Zapier',
    });
  }

  /** The detail payload's two sections, counted by the same shared rule. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function countFromDetail(detail: any): number {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const edge = (i: any) => ({
      partnerSlug: i.source.slug === detail.slug ? i.target.slug : i.source.slug,
      sourceSlug: i.source.slug,
      targetSlug: i.target.slug,
      connectorSlug: i.via?.slug ?? i.powered_by_product?.slug ?? null,
      evidenced: i.via !== null && i.via !== undefined,
      mechanismKind: i.mechanism_kind,
    });
    return countListedIntegrationRows(
      detail.slug,
      [...detail.integrations_as_source, ...detail.integrations_as_target].map(edge),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      detail.integrations_as_connector.map((i: any) => ({
        sourceSlug: i.source.slug,
        targetSlug: i.target.slug,
      })),
    );
  }

  it('counts the rows the product page lists, with the stored count at 0', async () => {
    await seedListed();
    const pair = ProductPairResponseSchema.parse(
      await (await get('/api/products/procore/integrations/revit')).json(),
    );
    expect(pair.mechanisms).toEqual([]);
    expect(pair.context_product.integration_count).toBe(0);
    // 2 direct + Zapier/Sage + unnamed/BIM 360 + the self-powered edge + Zapier/AutoCAD
    // (evidenced) + 1 powered pair = 7. The retired edge is not listed.
    expect(pair.context_product.listed_integration_count).toBe(7);
    expect(pair.other_product.listed_integration_count).toBe(0);

    const detailRes = await buildAppWithHandler({
      method: 'get',
      path: '/api/products/:slug',
      handler: createProductDetailHandler(t.factory),
    }).request('/api/products/procore', {}, TEST_ENV, fakeExecutionContext());
    const detail: unknown = await detailRes.json();
    expect(countFromDetail(detail)).toBe(pair.context_product.listed_integration_count);
  });

  it('adds no statement to the one-trip batch', async () => {
    await seedListed();
    batchSpy.mockClear();
    const batch = batchSpy;
    await get('/api/products/procore/integrations/revit');
    expect((batch.mock.calls[0]?.[1] as readonly unknown[]).length).toBe(12);
    batch.mockReset();
  });
});

// AECI-341 / AECI-1829 / AECI-1830: the empty pair page's alternatives read.
describe('GET /api/products/:slug/integrations/:otherSlug/alternatives', () => {
  const alternatives = (url: string) =>
    buildAppWithHandler({
      method: 'get',
      path: '/api/products/:slug/integrations/:otherSlug/alternatives',
      handler: createPairAlternativesHandler(t.factory),
    }).request(url, {}, TEST_ENV, fakeExecutionContext());

  /** Procore and Revit share no edge. Procore connects to three partners. */
  async function seedAlternatives() {
    await seedProducts();
    await t.db.insert(products).values([
      { id: u(3), slug: 'zeta-pm', name: 'zeta PM', promotionStatus: 'promoted' },
      { id: u(4), slug: 'alpha-pm', name: 'Alpha PM', promotionStatus: 'promoted' },
      {
        id: u(5),
        slug: 'beta-erp',
        name: 'Beta ERP',
        promotionStatus: 'promoted',
        reviewCount: 7,
        ratingOverallAvg: 4.2,
        ratingOnboardingAvg: 3.9,
      },
    ]);
    await t.db.insert(taxonomyCategories).values([
      { id: u(301), slug: 'pm', name: 'Project management', displayOrder: 1 },
      { id: u(302), slug: 'erp', name: 'ERP', displayOrder: 2 },
      { id: u(303), slug: 'cad', name: 'CAD', displayOrder: 3 },
    ]);
    await t.db.insert(productCategories).values([
      // Revit (the other product) carries pm and erp: the anchors of Procore's lane.
      { productId: u(2), categoryId: u(301) },
      { productId: u(2), categoryId: u(302) },
      { productId: u(3), categoryId: u(301) },
      { productId: u(4), categoryId: u(301) },
      { productId: u(5), categoryId: u(303) },
    ]);
    await dataObject(u(20), 'rfis', 'RFIs', 2);
    await dataObject(u(21), 'drawings', 'Drawings', 1);
    await integration(u(10), u(1), u(3));
    await integration(u(11), u(4), u(1));
    await integration(u(12), u(1), u(5));
    await integration(u(13), u(2), u(5));
    await claim(u(30), u(10), u(20), 'a_to_b');
    await claim(u(31), u(11), u(21), 'a_to_b');
    await claim(u(32), u(13), u(20), 'a_to_b');
  }

  it('lists the kept product matches A to Z that share a category with the other product', async () => {
    await seedAlternatives();
    const res = await alternatives('/api/products/procore/integrations/revit/alternatives');
    expect(res.status).toBe(200);
    const body = PairAlternativesSchema.parse(await res.json());
    expect(body.lanes.context.anchors.map((a) => a.slug)).toEqual(['pm', 'erp']);
    // Beta ERP is a partner of Procore but shares no category with Revit: not a match.
    // Case never decides the order: "Alpha PM" before "zeta PM".
    expect(body.lanes.context.matches.map((m) => m.product.slug)).toEqual(['alpha-pm', 'zeta-pm']);
    const zeta = body.lanes.context.matches[1]!;
    expect(zeta.shared_categories.map((c) => c.slug)).toEqual(['pm']);
    expect(zeta.data_objects.map((d) => d.slug)).toEqual(['rfis']);
    expect(zeta.direction).toBe('outbound');
    expect(zeta.confirmed).toBe(false);
    // Keep Revit: its only partner, Beta ERP, carries no Procore category (Procore has none).
    expect(body.lanes.other.anchors).toEqual([]);
    expect(body.lanes.other.matches).toEqual([]);
  });

  it('groups the data objects each product exchanges, in the vocabulary order', async () => {
    await seedAlternatives();
    const body = PairAlternativesSchema.parse(
      await (await alternatives('/api/products/procore/integrations/revit/alternatives')).json(),
    );
    expect(body.moving.context_only.map((d) => d.slug)).toEqual(['drawings']);
    expect(body.moving.both.map((d) => d.slug)).toEqual(['rfis']);
    expect(body.moving.other_only).toEqual([]);
  });

  it('withholds a match rating under five reviews and reads one statement per product', async () => {
    await seedAlternatives();
    await t.db.insert(productCategories).values({ productId: u(5), categoryId: u(302) });
    batchSpy.mockClear();
    const batch = batchSpy;
    const body = PairAlternativesSchema.parse(
      await (await alternatives('/api/products/procore/integrations/revit/alternatives')).json(),
    );
    expect((batch.mock.calls[0]?.[1] as readonly unknown[]).length).toBe(2);
    batch.mockReset();
    const beta = body.lanes.context.matches.find((m) => m.product.slug === 'beta-erp')!;
    expect(beta.review_count).toBe(7);
    expect(beta.rating_overall_avg).toBe(4.2);
    const alpha = body.lanes.context.matches.find((m) => m.product.slug === 'alpha-pm')!;
    expect(alpha.rating_overall_avg).toBeNull();
  });

  it('404s an unknown slug and equal slugs', async () => {
    await seedProducts();
    expect(
      (await alternatives('/api/products/procore/integrations/nope/alternatives')).status,
    ).toBe(404);
    expect(
      (await alternatives('/api/products/procore/integrations/procore/alternatives')).status,
    ).toBe(404);
  });
});
