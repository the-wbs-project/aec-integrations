/**
 * Unit tests for the §23.1 daily data-quality suite (AECI-241 / Phase 7.6) on the
 * Drizzle/D1 path. The in-memory harness (`makeTestDb`) seeds real rows and each
 * check runs its actual query against them — a positive fixture that must flag and
 * a negative fixture that must not. The logo probe injects a fake `fetch`; the
 * Algolia-drift reuse injects a fake `runDrift`. The orchestrator test covers the
 * best-effort capture (a throwing check becomes an `error` result).
 */

import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LEGAL_IN_FORCE_MAPS, type LegalInForceMaps } from '@aeci/shared';
import { WORKER_CONNECTION_LIMIT } from '@aeci/shared/concurrency';

import type { AlgoliaIndexDrift } from './algolia-drift';
import type { AlgoliaLogoReader, IndexedLogo, LogoEntity } from './algolia-unclaimed-logo';
import {
  agreementAcceptances,
  auditLog,
  billingAccounts,
  connectorEvidencedPairs,
  dmcaNotices,
  integrations,
  legalVersions,
  licenses,
  mailingList,
  ownershipSyncDeliveries,
  pageViews,
  planChangeSnapshots,
  products,
  productVendors,
  profiles,
  reviews,
  jobRuns,
  searchConsolePulls,
  statsCache,
  taxonomyAudiences,
  taxonomyCategories,
  taxonomyDataObjects,
  taxonomyPhases,
  taxonomyTrades,
  termsAcceptances,
  licenseGrants,
  vendorRequests,
  vendors,
  vendorSuspensions,
  vendorTerminationRefunds,
} from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { ARRIVAL_CF_COVERAGE_MIN } from './arrival-coverage';
import {
  AI_CRAWLER_QUIET_DAYS,
  BROWSER_EVIDENCE_COVERAGE_MIN,
  BROWSER_EVIDENCE_COVERAGE_MIN_ROWS,
  browserEvidenceCaptureEnabled,
  CHECKS,
  checkAiCrawlerRowsAbsent,
  checkAlgoliaDrift,
  checkAcceptanceWithoutRetentionDate,
  checkAlgoliaUnclaimedLogo,
  checkMaintainedByWithoutOwner,
  checkArrivalCfCoverage,
  checkBrowserEvidenceCoverage,
  checkDefaultMetaDescription,
  checkDuplicatePageTitles,
  checkDuplicateProducts,
  checkDuplicateVendors,
  checkLandingCfCoverage,
  checkLegalAgreementDateMoved,
  checkLegalAgreementUnpublished,
  checkLicenseMirrorDrift,
  checkLogo404Sample,
  checkOwnershipSyncUnknownVendor,
  checkDmcaRestoreDue,
  checkPlanSnapshotOverdue,
  checkProductsWithoutVendor,
  checkReviewMirrorDrift,
  checkReviewsMissingAnonymizedAt,
  checkPromotionStatusInvariant,
  checkStaleStatsCache,
  checkTaxonomyMissingDescription,
  checkVendorsWithoutProducts,
  hasErrors,
  hasFindings,
  LANDING_CF_COVERAGE_MIN,
  LANDING_CF_COVERAGE_MIN_ROWS,
  runDataQualityChecks,
  checkTerminationRefundUnsettled,
  checkVendorSuspensionPastWindow,
} from './data-quality';
import { HOME_STATS_WATERMARK_KEYS } from './home-stats';

// AECI-2479: the build carries the six first in-force versions as upcoming. These cases use
// their own fixture versions, so the shared upcoming maps are emptied here.
vi.mock('@aeci/shared/api/agreements', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aeci/shared/api/agreements')>()),
  LEGAL_AGREEMENT_UPCOMING_VERSIONS: {},
  LEGAL_POLICY_UPCOMING_VERSIONS: {},
  LEGAL_READER_UPCOMING_VERSIONS: {},
}));

const NOW = new Date('2026-06-24T04:00:00.000Z');
const OLD = '2026-01-01T00:00:00.000Z'; // >30d and >48h before NOW
const RECENT = '2026-06-23T20:00:00.000Z'; // <48h before NOW

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

// ── Seed helpers (defaults fill the non-null columns the schema requires) ──────

async function seedProduct(over: {
  id: string;
  name?: string;
  slug?: string;
  promotionStatus?: string;
  logoUrl?: string | null;
  updatedAt?: string;
}): Promise<void> {
  await t.db.insert(products).values({
    id: over.id,
    slug: over.slug ?? over.id,
    name: over.name ?? over.id,
    promotionStatus: over.promotionStatus ?? 'promoted',
    logoUrl: over.logoUrl ?? null,
    createdAt: over.updatedAt ?? RECENT,
    updatedAt: over.updatedAt ?? RECENT,
  });
}

async function seedVendor(over: {
  id: string;
  companyName?: string;
  slug?: string;
  promotionStatus?: string;
  logoUrl?: string | null;
  updatedAt?: string;
  ownedAt?: string | null;
}): Promise<void> {
  await t.db.insert(vendors).values({
    id: over.id,
    slug: over.slug ?? over.id,
    companyName: over.companyName ?? over.id,
    // Defaults to the production shape, not the schema default `'pending'` — every
    // other check's fixtures would otherwise trip `promotion_status_invariant`.
    promotionStatus: over.promotionStatus ?? 'promoted',
    logoUrl: over.logoUrl ?? null,
    ownedAt: over.ownedAt ?? null,
    createdAt: over.updatedAt ?? RECENT,
    updatedAt: over.updatedAt ?? RECENT,
  });
}

async function linkProductVendor(productId: string, vendorId: string): Promise<void> {
  await t.db.insert(productVendors).values({ productId, vendorId });
}

async function seedReview(over: {
  id: string;
  productId: string;
  reviewerId?: string | null;
  anonymizedAt?: string | null;
}): Promise<void> {
  await t.db.insert(reviews).values({
    id: over.id,
    productId: over.productId,
    reviewerId: over.reviewerId ?? null,
    anonymizedAt: over.anonymizedAt ?? null,
    ratingOverall: 4,
    ratingOnboarding: 4,
    title: 'T',
    body: 'B',
    status: 'approved',
  });
}

// ── #1 products without vendor ─────────────────────────────────────────────────

describe('checkProductsWithoutVendor', () => {
  it('flags only products with no product_vendors row', async () => {
    await seedProduct({ id: 'p1', name: 'Linked' });
    await seedProduct({ id: 'p2', name: 'Orphan' });
    await seedVendor({ id: 'v1' });
    await linkProductVendor('p1', 'v1');

    const { lines } = await checkProductsWithoutVendor(t.db);
    expect(lines).toEqual(['Orphan (p2)']);
  });

  it('is clean when every product has a vendor', async () => {
    await seedProduct({ id: 'p1' });
    await seedVendor({ id: 'v1' });
    await linkProductVendor('p1', 'v1');
    expect((await checkProductsWithoutVendor(t.db)).lines).toEqual([]);
  });
});

// ── #13 taxonomy terms with no description (AECI-962 / AECI-926) ──────────────

describe('checkTaxonomyMissingDescription', () => {
  const stamp = { createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() };

  it('flags a term with no description and leaves the seeded ones alone', async () => {
    // The shape `resolveTaxonomy` minted before AECI-1048, and a hand insert's: id, slug and name,
    // with description and display_order left NULL.
    await t.db.insert(taxonomyCategories).values([
      {
        id: 'c1',
        slug: 'reality-capture',
        name: 'Reality Capture',
        description: 'Laser scanning, photogrammetry, and point clouds converted into models.',
        displayOrder: 250,
        ...stamp,
      },
      {
        id: 'c2',
        slug: 'reality-capture-scan-to-bim',
        name: 'Reality Capture (Scan-to-BIM)',
        ...stamp,
      },
    ]);

    const { lines } = await checkTaxonomyMissingDescription(t.db);
    expect(lines).toEqual(['Reality Capture (Scan-to-BIM) (category/reality-capture-scan-to-bim)']);
  });

  it('treats a whitespace-only description as missing', async () => {
    // A blank string is not NULL, so `IS NULL` alone reads it as populated — and it
    // renders as an empty paragraph and an empty meta description just the same.
    await t.db
      .insert(taxonomyPhases)
      .values({ id: 'ph1', slug: 'design', name: 'Design', description: '   ', ...stamp });

    expect((await checkTaxonomyMissingDescription(t.db)).lines).toEqual(['Design (phase/design)']);
  });

  it('covers all five taxonomy tables, not just the original three', async () => {
    await t.db
      .insert(taxonomyCategories)
      .values({ id: 'c1', slug: 'robotics', name: 'Robotics', ...stamp });
    await t.db
      .insert(taxonomyAudiences)
      .values({ id: 'a1', slug: 'estimator', name: 'Estimator', ...stamp });
    await t.db
      .insert(taxonomyPhases)
      .values({ id: 'ph1', slug: 'design', name: 'Design', ...stamp });
    await t.db
      .insert(taxonomyTrades)
      // `taxonomy_trades.description` is NOT NULL (schema.ts), so the only shape a
      // trade can fail in is the blank string. That is why the check tests `trim() = ''`
      // and not just `IS NULL`.
      .values({ id: 'tr1', slug: 'roofing', name: 'Roofing', description: '', ...stamp });
    await t.db
      .insert(taxonomyDataObjects)
      .values({ id: 'do1', slug: 'rfis', name: 'RFIs', ...stamp });

    const { lines } = await checkTaxonomyMissingDescription(t.db);
    expect(lines.sort()).toEqual([
      'Design (phase/design)',
      'Estimator (audience/estimator)',
      'RFIs (data_object/rfis)',
      'Robotics (category/robotics)',
      'Roofing (trade/roofing)',
    ]);
  });

  it('is clean when every term carries a description', async () => {
    await t.db.insert(taxonomyCategories).values({
      id: 'c1',
      slug: 'robotics',
      name: 'Robotics',
      description: 'Physical robots.',
      ...stamp,
    });
    expect((await checkTaxonomyMissingDescription(t.db)).lines).toEqual([]);
  });

  it('is registered at error severity — a null description ships a default meta tag', async () => {
    const spec = CHECKS.find((c) => c.id === 'taxonomy_missing_description');
    expect(spec?.severity).toBe('error');
  });
});

// ── #2 promotion-status invariant (AECI-592) ──────────────────────────────────

describe('checkPromotionStatusInvariant', () => {
  it('passes against the production shape — every product and vendor promoted', async () => {
    await seedProduct({ id: 'p1', name: 'Revit' });
    await seedProduct({ id: 'p2', name: 'Procore' });
    await seedVendor({ id: 'v1', companyName: 'Autodesk' });
    await linkProductVendor('p1', 'v1');

    const { lines } = await checkPromotionStatusInvariant(t.db);
    expect(lines).toEqual([]);
  });

  it('flags a product that is not promoted, naming its status', async () => {
    await seedProduct({ id: 'p1', name: 'Live' });
    await seedProduct({ id: 'p2', name: 'Pulled', promotionStatus: 'retracted' });

    const { lines } = await checkPromotionStatusInvariant(t.db);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('product "Pulled" (p2)');
    expect(lines[0]).toContain('retracted');
  });

  it('flags a vendor left on the schema default `pending`', async () => {
    await seedVendor({ id: 'v1', companyName: 'Autodesk' });
    await seedVendor({ id: 'v2', companyName: 'Unpromoted Co', promotionStatus: 'pending' });

    const { lines } = await checkPromotionStatusInvariant(t.db);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('vendor "Unpromoted Co" (v2)');
    expect(lines[0]).toContain('pending');
  });

  it('reports products and vendors together, products first', async () => {
    await seedProduct({ id: 'p1', name: 'Pulled', promotionStatus: 'rejected' });
    await seedVendor({ id: 'v1', companyName: 'Stalled Co', promotionStatus: 'ready' });

    const { lines } = await checkPromotionStatusInvariant(t.db);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('product "Pulled"');
    expect(lines[1]).toContain('vendor "Stalled Co"');
  });

  it('is registered at `error` severity — a silent violation breaks the catalog series', () => {
    const spec = CHECKS.find((c) => c.id === 'promotion_status_invariant');
    expect(spec?.severity).toBe('error');
  });
});

// ── #4 vendors without products ────────────────────────────────────────────────

describe('checkVendorsWithoutProducts', () => {
  it('flags only vendors with no product_vendors row', async () => {
    await seedVendor({ id: 'v1', companyName: 'Linked' });
    await seedVendor({ id: 'v2', companyName: 'Orphan' });
    await seedProduct({ id: 'p1' });
    await linkProductVendor('p1', 'v1');

    expect((await checkVendorsWithoutProducts(t.db)).lines).toEqual(['Orphan (v2)']);
  });

  it('links each sample line to its vendor admin page (AECI-1951)', async () => {
    await seedVendor({ id: 'v2', companyName: 'Orphan' });
    expect((await checkVendorsWithoutProducts(t.db)).links).toEqual(['/admin/vendors/v2']);
  });

  it('carries the links into the result, capped like the sample (AECI-1951)', async () => {
    for (let i = 0; i < 12; i++) {
      await seedVendor({ id: `v${String(i).padStart(2, '0')}`, companyName: `Orphan ${i}` });
    }
    const results = await runDataQualityChecks({ db: t.db, now: NOW });
    const check = results.find((r) => r.id === 'vendors_without_products')!;
    expect(check.sample).toHaveLength(10);
    expect(check.sample_links).toHaveLength(10);
    // Each link is the vendor its line names.
    expect(check.sample_links![0]).toBe('/admin/vendors/v00');
    expect(check.sample[0]).toBe('Orphan 0 (v00)');
    // A check that links nothing carries no field at all.
    expect(results.find((r) => r.id === 'taxonomy_missing_description')).not.toHaveProperty(
      'sample_links',
    );
  });
});

// ── #5 anonymized reviews missing anonymized_at ────────────────────────────────

describe('checkReviewsMissingAnonymizedAt', () => {
  it('flags reviewer_id NULL with anonymized_at NULL only', async () => {
    await seedProduct({ id: 'p1' });
    // r3 keeps a reviewer, so its FK needs a real profile (the harness enforces FKs).
    await t.db.insert(profiles).values({ id: 'u1' });
    await seedReview({ id: 'r1', productId: 'p1', reviewerId: null, anonymizedAt: null }); // defect
    await seedReview({ id: 'r2', productId: 'p1', reviewerId: null, anonymizedAt: OLD }); // ok (stamped)
    await seedReview({ id: 'r3', productId: 'p1', reviewerId: 'u1', anonymizedAt: null }); // ok (has reviewer)

    const { lines } = await checkReviewsMissingAnonymizedAt(t.db);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('r1');
  });
});

// ── #6 stale stats_cache ───────────────────────────────────────────────────────

describe('checkStaleStatsCache', () => {
  it('flags rows older than 48h', async () => {
    await t.db.insert(statsCache).values({ key: 'home.fresh', value: 1, computedAt: RECENT });
    await t.db.insert(statsCache).values({ key: 'home.stale', value: 2, computedAt: OLD });

    const { lines } = await checkStaleStatsCache(t.db, NOW);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('home.stale');
  });

  it('skips the AECI-1509 debounce watermarks, which only move when a promote does', async () => {
    for (const key of HOME_STATS_WATERMARK_KEYS) {
      await t.db.insert(statsCache).values({ key, value: { at: OLD }, computedAt: OLD });
    }

    expect((await checkStaleStatsCache(t.db, NOW)).lines).toEqual([]);
  });
});

// ── #7 duplicate vendors ───────────────────────────────────────────────────────

describe('checkDuplicateVendors', () => {
  it('groups case/whitespace-insensitive company-name collisions', async () => {
    await seedVendor({ id: 'v1', companyName: 'Acme Co', slug: 'acme-1' });
    await seedVendor({ id: 'v2', companyName: 'acme  co', slug: 'acme-2' });
    await seedVendor({ id: 'v3', companyName: 'Distinct Inc', slug: 'distinct' });

    const { lines } = await checkDuplicateVendors(t.db);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('2×');
    expect(lines[0]).toContain('Acme Co');
  });
});

// ── #8 duplicate products per vendor ───────────────────────────────────────────

describe('checkDuplicateProducts', () => {
  it('flags same product name within one vendor, not across vendors', async () => {
    await seedVendor({ id: 'v1', companyName: 'VendorOne' });
    await seedVendor({ id: 'v2', companyName: 'VendorTwo' });
    await seedProduct({ id: 'p1', name: 'Revit', slug: 'revit-1' });
    await seedProduct({ id: 'p2', name: 'revit', slug: 'revit-2' });
    await seedProduct({ id: 'p3', name: 'Revit', slug: 'revit-3' });
    await linkProductVendor('p1', 'v1');
    await linkProductVendor('p2', 'v1'); // dup within v1
    await linkProductVendor('p3', 'v2'); // same name but other vendor → not a dup

    const { lines } = await checkDuplicateProducts(t.db);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('VendorOne');
    expect(lines[0]).toContain('2×');
  });
});

// ── AECI-1056 duplicate page titles ────────────────────────────────────────────

describe('checkDuplicatePageTitles', () => {
  it('flags products sharing a name across vendors, ignoring case and outer spaces', async () => {
    await seedVendor({ id: 'v1', companyName: 'VendorOne' });
    await seedVendor({ id: 'v2', companyName: 'VendorTwo' });
    await seedProduct({ id: 'p1', name: 'Foo', slug: 'foo-a' });
    await seedProduct({ id: 'p2', name: 'foo ', slug: 'foo-b' });
    await seedProduct({ id: 'p3', name: 'Bar', slug: 'bar' });
    await linkProductVendor('p1', 'v1');
    await linkProductVendor('p2', 'v2'); // other vendor: `duplicate_products` misses this

    const { lines } = await checkDuplicatePageTitles(t.db);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('integrations"');
    expect(lines[0]).toContain('foo-a');
    expect(lines[0]).toContain('foo-b');
    expect(lines[0]).toContain('2×');
  });

  it('flags vendors whose names differ only in case, not by inner spaces', async () => {
    await seedVendor({ id: 'v1', companyName: 'Acme', slug: 'acme' });
    await seedVendor({ id: 'v2', companyName: 'ACME', slug: 'acme-2' });
    await seedVendor({ id: 'v3', companyName: 'Beta Co', slug: 'beta-co' });
    await seedVendor({ id: 'v4', companyName: 'BetaCo', slug: 'betaco' }); // different title

    const { lines } = await checkDuplicatePageTitles(t.db);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^vendor title ".+ products and integrations": /);
    expect(lines[0]).toContain('acme');
    expect(lines[0]).toContain('acme-2');
  });

  it('is clean when every name is distinct', async () => {
    await seedVendor({ id: 'v1', companyName: 'Acme' });
    await seedProduct({ id: 'p1', name: 'Acme' }); // a product and a vendor never collide
    const { lines } = await checkDuplicatePageTitles(t.db);
    expect(lines).toEqual([]);
  });
});

// ── AECI-1056 default meta description ─────────────────────────────────────────

describe('checkDefaultMetaDescription', () => {
  const pid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

  async function seedMetaProduct(over: {
    id: string;
    name: string;
    description?: string | null;
    summary?: string | null;
    integrationCount?: number;
    productRole?: string;
  }): Promise<void> {
    await t.db.insert(products).values({
      id: over.id,
      slug: over.name.toLowerCase(),
      name: over.name,
      description: over.description ?? null,
      summary: over.summary ?? null,
      integrationCount: over.integrationCount ?? 0,
      productRole: over.productRole ?? 'application',
      promotionStatus: 'promoted',
      createdAt: RECENT,
      updatedAt: RECENT,
    });
  }

  it('flags a product with no description, no integrations and no connector reach', async () => {
    await seedMetaProduct({ id: pid(1), name: 'Bare' });
    await seedMetaProduct({ id: pid(2), name: 'Blank', description: '   ' });
    await seedMetaProduct({ id: pid(3), name: 'Described', description: 'Has a blurb.' });
    await seedMetaProduct({ id: pid(4), name: 'Integrated', integrationCount: 2 });
    // AECI-2198: rung 3 is `summary ?? description`, so a short one spares it.
    await seedMetaProduct({ id: pid(5), name: 'Summarised', summary: 'One line.' });

    const { lines } = await checkDefaultMetaDescription(t.db);
    expect(lines).toEqual([
      'product Bare (bare): default meta description',
      'product Blank (blank): default meta description',
    ]);
  });

  it('spares a connector that powers a live edge, but not one whose only edge is retired', async () => {
    await seedMetaProduct({ id: pid(10), name: 'Alpha' });
    await seedMetaProduct({ id: pid(11), name: 'Beta' });
    await seedMetaProduct({ id: pid(12), name: 'LiveHub', productRole: 'connector' });
    await seedMetaProduct({ id: pid(13), name: 'DeadHub', productRole: 'connector' });
    await t.db.insert(integrations).values([
      {
        id: pid(20),
        sourceProductId: pid(10),
        targetProductId: pid(11),
        poweredByProductId: pid(12),
      },
      {
        id: pid(21),
        sourceProductId: pid(10),
        targetProductId: pid(11),
        poweredByProductId: pid(13),
        retiredAt: RECENT,
      },
    ]);

    const { lines } = await checkDefaultMetaDescription(t.db);
    expect(lines).toContain('product DeadHub (deadhub): default meta description');
    expect(lines.some((l) => l.includes('LiveHub'))).toBe(false);
  });

  it('spares a connector whose only live edge is an evidenced pair', async () => {
    await seedMetaProduct({ id: pid(40), name: 'Left' });
    await seedMetaProduct({ id: pid(41), name: 'Right' });
    await seedMetaProduct({ id: pid(42), name: 'PairHub', productRole: 'connector' });
    await t.db.insert(connectorEvidencedPairs).values({
      id: pid(43),
      connectorProductId: pid(42),
      productAId: pid(40),
      productBId: pid(41),
    });

    const { lines } = await checkDefaultMetaDescription(t.db);
    expect(lines.some((l) => l.includes('PairHub'))).toBe(false);
    expect(lines).toContain('product Left (left): default meta description');
  });

  it('flags a vendor with no products and a whitespace-only description, not one with a product', async () => {
    await seedVendor({ id: 'v1', companyName: 'Empty', slug: 'empty' });
    await t.db.update(vendors).set({ description: ' \n ' }).where(eq(vendors.id, 'v1'));
    await seedVendor({ id: 'v2', companyName: 'Publisher', slug: 'publisher' });
    await seedMetaProduct({ id: pid(30), name: 'Thing', description: 'Blurb.' });
    await linkProductVendor(pid(30), 'v2');

    const { lines } = await checkDefaultMetaDescription(t.db);
    expect(lines).toEqual(['vendor Empty (empty): default meta description']);
  });
});

// ── #9 logo 404 sample ─────────────────────────────────────────────────────────

describe('checkLogo404Sample', () => {
  it('flags only logo URLs that return HTTP 404', async () => {
    await seedProduct({ id: 'p1', name: 'Good', logoUrl: 'https://logo/ok.png' });
    await seedProduct({ id: 'p2', name: 'Gone', logoUrl: 'https://logo/404.png' });
    await seedVendor({ id: 'v1', companyName: 'NoLogo', logoUrl: null });

    const fakeFetch = (async (url: string | URL) =>
      new Response(null, {
        status: String(url).includes('404') ? 404 : 200,
      })) as unknown as typeof fetch;

    const { lines, note } = await checkLogo404Sample(t.db, fakeFetch, 20);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Gone');
    expect(note).toContain('sampled');
  });

  it('does not flag network errors (only definitive 404s)', async () => {
    await seedProduct({ id: 'p1', name: 'Flaky', logoUrl: 'https://logo/boom.png' });
    const throwingFetch = (async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch;
    expect((await checkLogo404Sample(t.db, throwingFetch, 20)).lines).toEqual([]);
  });

  // ── AECI-666: connection hygiene ────────────────────────────────────────────

  it('probes in bounded waves, never all at once', async () => {
    // `DEFAULT_LOGO_SAMPLE` is 20, more than three times what a Worker
    // invocation may hold open at once. A bare `Promise.all` over the sample
    // opened all of them; past the limit the runtime cancels the stalled
    // responses into `fetch` promises that never settle.
    // The sample is split evenly between products and vendors (`half`), so seed
    // both to reach a full 20-URL candidate set.
    for (let i = 0; i < 10; i++) {
      await seedProduct({ id: `p${i}`, name: `P${i}`, logoUrl: `https://logo/p${i}.png` });
      await seedVendor({ id: `v${i}`, companyName: `V${i}`, logoUrl: `https://logo/v${i}.png` });
    }

    let inFlight = 0;
    let peak = 0;
    const slowFetch = (async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight -= 1;
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;

    const { note } = await checkLogo404Sample(t.db, slowFetch, 20);
    expect(note).toContain('sampled 20');
    expect(peak).toBeLessThanOrEqual(WORKER_CONNECTION_LIMIT);
  });

  it('releases the probe response body', async () => {
    await seedProduct({ id: 'p1', name: 'Logo', logoUrl: 'https://logo/x.png' });
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start: (c) => c.enqueue(new TextEncoder().encode('x')),
      cancel: () => {
        cancelled = true;
      },
    });
    const bodyFetch = (async () =>
      new Response(stream, { status: 200 })) as unknown as typeof fetch;

    await checkLogo404Sample(t.db, bodyFetch, 20);
    await new Promise((r) => setTimeout(r, 0));
    // Only `res.status` is inspected, so nothing reads this body — an unread
    // body keeps holding its connection (AECI-666).
    expect(cancelled).toBe(true);
  });
});

// ── #10 algolia drift (reuse) ──────────────────────────────────────────────────

describe('checkAlgoliaDrift', () => {
  it('flags drifted indexes from the injected count', async () => {
    const rows: AlgoliaIndexDrift[] = [
      { entity: 'products', indexName: 'prod_products', database: 43, algolia: 43, drift: 0 },
      { entity: 'vendors', indexName: 'prod_vendors', database: 30, algolia: 28, drift: 2 },
    ];
    const { lines, skipped } = await checkAlgoliaDrift(async () => rows);
    expect(skipped).toBeFalsy();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('prod_vendors');
    expect(lines[0]).toContain('+2');
  });

  it('skips when no drift closure is provided (no creds)', async () => {
    const finding = await checkAlgoliaDrift(undefined);
    expect(finding.skipped).toBe(true);
    expect(finding.lines).toEqual([]);
  });
});

// ── algolia_unclaimed_logo (AECI-1867) ────────────────────────────────────────

describe('checkAlgoliaUnclaimedLogo', () => {
  /** A fake index: `records[entity][id]` is the stored `logo_url`; absent = no record. */
  function fakeReader(records: Record<LogoEntity, Record<string, string | null>>) {
    const asked: Record<LogoEntity, string[]> = { products: [], vendors: [] };
    const reader: AlgoliaLogoReader = {
      indexName: (entity) => `production_${entity}`,
      async logos(entity, ids) {
        asked[entity].push(...ids);
        return ids
          .filter((id) => id in records[entity])
          .map((id): IndexedLogo => ({ objectID: id, logoUrl: records[entity][id] ?? null }));
      },
    };
    return { reader, asked };
  }

  it('flags an unclaimed product and an unclaimed vendor whose record carries a logo', async () => {
    await seedVendor({ id: 'v-open', slug: 'open-co' });
    await seedProduct({ id: 'p-open', slug: 'open-tool' });
    await linkProductVendor('p-open', 'v-open');
    const { reader } = fakeReader({
      products: { 'p-open': 'https://cdn.example/p.png' },
      vendors: { 'v-open': 'https://cdn.example/v.png' },
    });

    const { lines, skipped } = await checkAlgoliaUnclaimedLogo(t.db, reader);
    expect(skipped).toBeFalsy();
    expect(lines).toEqual([
      'production_products: open-tool carries a logo',
      'production_vendors: open-co carries a logo',
    ]);
  });

  it('never reads a claimed listing, and treats a product claimed through a second vendor as claimed', async () => {
    await seedVendor({ id: 'v-claimed', ownedAt: OLD });
    await seedVendor({ id: 'v-open' });
    await seedProduct({ id: 'p-shared' });
    await linkProductVendor('p-shared', 'v-open');
    await linkProductVendor('p-shared', 'v-claimed');
    const { reader, asked } = fakeReader({
      products: { 'p-shared': 'https://cdn.example/p.png' },
      vendors: { 'v-claimed': 'https://cdn.example/c.png', 'v-open': null },
    });

    const { lines } = await checkAlgoliaUnclaimedLogo(t.db, reader);
    expect(lines).toEqual([]);
    expect(asked.products).toEqual([]);
    expect(asked.vendors).toEqual(['v-open']);
  });

  it('counts a vendor whose claim ended as unclaimed', async () => {
    await seedVendor({ id: 'v-ended', slug: 'ended-co', ownedAt: OLD });
    await t.db.update(vendors).set({ claimEndedAt: RECENT }).where(eq(vendors.id, 'v-ended'));
    const { reader } = fakeReader({
      products: {},
      vendors: { 'v-ended': 'https://cdn.example/e.png' },
    });

    const { lines } = await checkAlgoliaUnclaimedLogo(t.db, reader);
    expect(lines).toEqual(['production_vendors: ended-co carries a logo']);
  });

  it('is clean when the records hold no logo or do not exist', async () => {
    await seedVendor({ id: 'v-open', logoUrl: 'https://cdn.example/stored.png' });
    await seedProduct({ id: 'p-unindexed' });
    await linkProductVendor('p-unindexed', 'v-open');
    const { reader } = fakeReader({ products: {}, vendors: { 'v-open': null } });

    expect((await checkAlgoliaUnclaimedLogo(t.db, reader)).lines).toEqual([]);
  });

  it('skips when no reader is provided (no creds)', async () => {
    const finding = await checkAlgoliaUnclaimedLogo(t.db, undefined);
    expect(finding.skipped).toBe(true);
    expect(finding.lines).toEqual([]);
  });
});

// ── maintained_by_without_owner (AECI-1908) ──────────────────────────────────

describe('checkMaintainedByWithoutOwner', () => {
  async function markVendorMaintained(table: 'products' | 'vendors', id: string): Promise<void> {
    if (table === 'products') {
      await t.db.update(products).set({ maintainedBy: 'vendor' }).where(eq(products.id, id));
    } else {
      await t.db.update(vendors).set({ maintainedBy: 'vendor' }).where(eq(vendors.id, id));
    }
  }

  it('flags a never-owned vendor and a product whose only vendor is never-owned', async () => {
    await seedVendor({ id: 'v-open', slug: 'open-co', companyName: 'Open Co' });
    await seedProduct({ id: 'p-open', slug: 'open-tool', name: 'Open Tool' });
    await linkProductVendor('p-open', 'v-open');
    await markVendorMaintained('vendors', 'v-open');
    await markVendorMaintained('products', 'p-open');

    const { lines, note } = await checkMaintainedByWithoutOwner(t.db);
    expect(lines).toEqual([
      'vendor Open Co (open-co) is vendor-maintained but not owned',
      'product Open Tool (open-tool) is vendor-maintained but no vendor owns it',
    ]);
    expect(note).toBe('0 vendor(s) and 0 product(s) frozen by a claim end (by design, ADR 0051)');
  });

  it('flags a product with no vendor link at all', async () => {
    await seedProduct({ id: 'p-orphan', slug: 'orphan', name: 'Orphan' });
    await markVendorMaintained('products', 'p-orphan');

    expect((await checkMaintainedByWithoutOwner(t.db)).lines).toEqual([
      'product Orphan (orphan) is vendor-maintained but no vendor owns it',
    ]);
  });

  it('treats a product owned through a second vendor as owned', async () => {
    await seedVendor({ id: 'v-owned', ownedAt: OLD });
    await seedVendor({ id: 'v-open' });
    await seedProduct({ id: 'p-shared' });
    await linkProductVendor('p-shared', 'v-open');
    await linkProductVendor('p-shared', 'v-owned');
    await markVendorMaintained('products', 'p-shared');
    await markVendorMaintained('vendors', 'v-owned');

    expect((await checkMaintainedByWithoutOwner(t.db)).lines).toEqual([]);
  });

  it('counts a claim-ended owner in the note and never flags it', async () => {
    await seedVendor({ id: 'v-lapsed', ownedAt: OLD });
    await t.db.update(vendors).set({ claimEndedAt: RECENT }).where(eq(vendors.id, 'v-lapsed'));
    await seedProduct({ id: 'p-lapsed' });
    await linkProductVendor('p-lapsed', 'v-lapsed');
    await markVendorMaintained('vendors', 'v-lapsed');
    await markVendorMaintained('products', 'p-lapsed');

    const { lines, note } = await checkMaintainedByWithoutOwner(t.db);
    expect(lines).toEqual([]);
    expect(note).toBe('1 vendor(s) and 1 product(s) frozen by a claim end (by design, ADR 0051)');
  });

  it('ignores AECi-maintained rows whatever their ownership', async () => {
    await seedVendor({ id: 'v-open' });
    await seedVendor({ id: 'v-lapsed', ownedAt: OLD });
    await t.db.update(vendors).set({ claimEndedAt: RECENT }).where(eq(vendors.id, 'v-lapsed'));
    await seedProduct({ id: 'p-open' });
    await linkProductVendor('p-open', 'v-open');

    const { lines, note } = await checkMaintainedByWithoutOwner(t.db);
    expect(lines).toEqual([]);
    expect(note).toBe('0 vendor(s) and 0 product(s) frozen by a claim end (by design, ADR 0051)');
  });
});

// ── acceptance_without_retention_date (AECI-1914) ────────────────────────────

describe('checkAcceptanceWithoutRetentionDate', () => {
  async function seedAcceptance(
    id: string,
    over: { vendorId?: string | null; vendorRequestId?: string | null } = {},
  ): Promise<void> {
    await t.db.insert(agreementAcceptances).values({
      id,
      document: 'vendor_terms',
      version: '1.0',
      source: 'claim',
      email: 'signer@example.test',
      vendorId: over.vendorId ?? null,
      vendorRequestId: over.vendorRequestId ?? null,
      acceptedAt: OLD,
    });
  }
  async function seedClaim(id: string, status: string): Promise<void> {
    await t.db.insert(vendorRequests).values({
      id,
      kind: 'claim',
      targetType: 'vendor',
      targetId: 'v-any',
      submitterEmail: 'claimant@example.test',
      body: 'Claim',
      status,
      resolvedAt: status === 'resolved' || status === 'rejected' ? OLD : null,
    });
  }

  it('is clean on an empty database', async () => {
    expect(await checkAcceptanceWithoutRetentionDate(t.db)).toEqual({
      lines: [],
      count: 0,
      note: '0 acceptance(s) of an approved claim with no vendor linked (kept until linked)',
    });
  });

  it('flags a gone vendor with no vendor.deleted row, and counts an approved claim with no vendor in the note', async () => {
    // Gone, no record: flagged, with its acceptance and its grant.
    await seedVendor({ id: 'v-host' });
    await t.db.insert(billingAccounts).values({ id: 'ba-host', vendorId: 'v-host', name: 'Host' });
    await seedAcceptance('acc-gone', { vendorId: 'v-gone' });
    await t.db.insert(licenseGrants).values({
      id: 'g-gone',
      billingAccountId: 'ba-host',
      vendorId: 'v-gone',
      kind: 'grant',
      source: 'complimentary',
      quantity: 1,
      endsAt: OLD,
      termsVersion: '1.0',
      status: 'withdrawn',
    });
    // Gone, with its record: the prune dates it, not a finding.
    await seedAcceptance('acc-dated', { vendorId: 'v-dated' });
    await t.db.insert(auditLog).values({
      actorType: 'system',
      action: 'vendor.deleted',
      entityType: 'vendor',
      entityId: 'v-dated',
      createdAt: OLD,
    });
    // A live vendor: not a finding.
    await seedAcceptance('acc-live', { vendorId: 'v-host' });
    // NULL-vendor claim acceptances: only the approved one is a linking defect.
    await seedClaim('claim-resolved', 'resolved');
    await seedClaim('claim-rejected', 'rejected');
    await seedClaim('claim-open', 'open');
    await seedAcceptance('acc-resolved', { vendorRequestId: 'claim-resolved' });
    await seedAcceptance('acc-rejected', { vendorRequestId: 'claim-rejected' });
    await seedAcceptance('acc-open', { vendorRequestId: 'claim-open' });

    // A second undated acceptance of the same vendor counts as a second row.
    await seedAcceptance('acc-gone-2', { vendorId: 'v-gone' });

    const finding = await checkAcceptanceWithoutRetentionDate(t.db);
    expect(finding).toEqual({
      lines: [
        '2 acceptance(s) and 1 grant(s) name a vendor with no vendor row and no vendor.deleted record, so they can never be pruned',
      ],
      count: 3,
      note: '1 acceptance(s) of an approved claim with no vendor linked (kept until linked)',
    });
    // Ruling 50: a count only. No vendor id reaches the digest.
    expect(finding.lines.join(' ')).not.toContain('v-gone');
  });

  it('flags a Terms acceptance whose profile is gone with no account.deleted row (AECI-1718)', async () => {
    const seedTerms = (id: string, profileId: string) =>
      t.db.insert(termsAcceptances).values({
        id,
        document: 'terms',
        version: id,
        profileId,
        email: 'reader@example.test',
        acceptedAt: OLD,
        checkboxLabel: 'line',
        checkboxLabelSha256: 'hash',
        checkboxDefaultUnticked: false,
      });
    // Gone, no record: flagged.
    await seedTerms('t-undated', 'p-gone');
    // Gone, with its record: the prune dates it.
    await seedTerms('t-dated', 'p-dated');
    await t.db.insert(auditLog).values({
      actorType: 'user',
      action: 'account.deleted',
      entityType: 'profile',
      entityId: 'p-dated',
      createdAt: OLD,
    });
    // A live account: not a finding.
    await t.db.insert(profiles).values({ id: 'p-live' });
    await seedTerms('t-live', 'p-live');

    const finding = await checkAcceptanceWithoutRetentionDate(t.db);
    expect(finding.lines).toEqual([
      '1 Terms acceptance(s) name a profile with no profile row and no account.deleted record, so they can never be pruned',
    ]);
    expect(finding.count).toBe(1);
    expect(finding.lines.join(' ')).not.toContain('p-gone');
  });

  it('puts the row count, not the line count, on the gauge', async () => {
    await seedAcceptance('acc-gone-a', { vendorId: 'v-gone' });
    await seedAcceptance('acc-gone-b', { vendorId: 'v-gone' });
    const results = await runDataQualityChecks({ db: t.db, now: NOW });
    expect(results.find((r) => r.id === 'acceptance_without_retention_date')).toMatchObject({
      count: 2,
      severity: 'warn',
    });
  });

  it('is registered as a warn check', () => {
    expect(CHECKS.find((c) => c.id === 'acceptance_without_retention_date')?.severity).toBe('warn');
  });
});

// ── license_mirror_drift (AECI-1354) ─────────────────────────────────────────

describe('checkLicenseMirrorDrift', () => {
  /** Seed a vendor, its billing account, and one license per entry of `ended`
   *  (`null` = live, a timestamp = ended). */
  async function seedVendor(
    id: string,
    slug: string,
    verified: boolean,
    ended: (string | null)[],
  ): Promise<void> {
    await t.db.insert(vendors).values({ id, slug, companyName: slug, verified });
    if (ended.length === 0) return;
    await t.db.insert(billingAccounts).values({ id: `ba-${id}`, vendorId: id, name: slug });
    await t.db.insert(licenses).values(
      ended.map((endedAt, i) => ({
        id: `l-${id}-${i}`,
        billingAccountId: `ba-${id}`,
        source: 'complimentary',
        startsAt: OLD,
        endsAt: null,
        endedAt,
        endReason: endedAt ? 'revoked' : null,
      })),
    );
  }

  it('flags a verified vendor with no license at all', async () => {
    await seedVendor('v1', 'autodesk', true, []);
    const { lines, links } = await checkLicenseMirrorDrift(t.db);
    expect(lines).toEqual(['autodesk (autodesk) — verified=1, no live license']);
    // AECI-1951: the vendor's Billing tab, where its licenses are.
    expect(links).toEqual(['/admin/vendors/v1?tab=billing']);
  });

  it('flags a verified vendor whose every license has ended', async () => {
    // Live is stored state: an ended license does not back the mirror.
    await seedVendor('v1', 'bluebeam', true, [RECENT]);
    const { lines } = await checkLicenseMirrorDrift(t.db);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('no live license');
  });

  it('flags the reverse half: a live license on an unverified vendor', async () => {
    await seedVendor('v1', 'procore', false, [null, null, RECENT]);
    const { lines } = await checkLicenseMirrorDrift(t.db);
    expect(lines).toEqual(['procore (procore) — verified=0, 2 live license(s)']);
  });

  it('is clean for every in-sync shape', async () => {
    await seedVendor('v1', 'autodesk', true, [null, RECENT]); // live license backs verified
    await seedVendor('v2', 'free-co', false, []); // Free, no account
    await seedVendor('v3', 'gone-co', false, [RECENT]); // ended history only
    expect((await checkLicenseMirrorDrift(t.db)).lines).toEqual([]);
  });

  // `error` since AECI-1355. It is Guard 2 of the mirror now that AECI-1375
  // retired `entitlement_mirror_drift`, which must not come back.
  it('is registered at `error` severity, and the entitlement check is retired', () => {
    const ids = CHECKS.map((c) => c.id);
    expect(ids).not.toContain('entitlement_mirror_drift');
    expect(CHECKS.find((c) => c.id === 'license_mirror_drift')?.severity).toBe('error');
  });
});

// ── legal_agreement_unpublished (AECI-1689) ─────────────────────────────────

describe('checkLegalAgreementUnpublished', () => {
  const ADMIN = '00000000-0000-4000-8000-000000000b01';
  const NOW = new Date('2027-03-10T00:00:00.000Z');
  const maps = (effectiveOn: string): LegalInForceMaps => ({
    ...LEGAL_IN_FORCE_MAPS,
    agreementUpcoming: { vendor_terms: { version: '1.4', effectiveOn } },
  });

  it('is clean with an empty upcoming map, and reads nothing', async () => {
    const noDb = new Proxy({} as typeof t.db, {
      get() {
        throw new Error('read D1');
      },
    });
    expect((await checkLegalAgreementUnpublished(noDb, NOW)).lines).toEqual([]);
  });

  it('lists an unpublished version due within 30 days, or already past', async () => {
    const soon = await checkLegalAgreementUnpublished(t.db, NOW, maps('2027-03-31'));
    expect(soon.lines).toHaveLength(1);
    expect(soon.lines[0]).toMatch(/^vendor_terms 1\.4 \(2027-03-31\) takes effect in 22 days/);
    const past = await checkLegalAgreementUnpublished(t.db, NOW, maps('2027-03-01'));
    expect(past.lines[0]).toMatch(/its moment has passed and is not published/);
  });

  it('is clean outside the window, and once the version is published', async () => {
    expect((await checkLegalAgreementUnpublished(t.db, NOW, maps('2027-05-31'))).lines).toEqual([]);
    await t.db.insert(profiles).values({ id: ADMIN, role: 'admin' });
    await t.db.insert(legalVersions).values({
      document: 'vendor_terms',
      version: '1.4',
      effectiveAt: Date.UTC(2027, 2, 31, 12),
      summaryJson: '[]',
      material: true,
      requiresAcceptance: false,
      pdfKey: 'legal/vendor-terms/v1.4.pdf',
      pdfSha256: 'a'.repeat(64),
      pdfBytes: 10,
      publishedBy: ADMIN,
      publishedAt: '2027-02-01T00:00:00.000Z',
    });
    expect((await checkLegalAgreementUnpublished(t.db, NOW, maps('2027-03-31'))).lines).toEqual([]);
  });

  it('is registered at warn severity: never a seed obligation', () => {
    expect(CHECKS.find((c) => c.id === 'legal_agreement_unpublished')?.severity).toBe('warn');
  });

  // AECI-1637: the Terms of Service and Privacy Policy switch only once published too.
  it('covers the reader documents', async () => {
    const reader: LegalInForceMaps = {
      ...LEGAL_IN_FORCE_MAPS,
      readerUpcoming: { privacy: { version: '1.2', effectiveOn: '2027-03-31' } },
    };
    const res = await checkLegalAgreementUnpublished(t.db, NOW, reader);
    expect(res.lines).toHaveLength(1);
    expect(res.lines[0]).toMatch(/^privacy 1\.2 \(2027-03-31\) takes effect in 22 days/);
  });
});

describe('checkLegalAgreementDateMoved (AECI-1689)', () => {
  const ADMIN = '00000000-0000-4000-8000-000000000b02';
  const maps = (effectiveOn: string): LegalInForceMaps => ({
    ...LEGAL_IN_FORCE_MAPS,
    agreementUpcoming: { vendor_terms: { version: '1.4', effectiveOn } },
  });
  const publishFor = async (effectiveAt: number) => {
    await t.db.insert(profiles).values({ id: ADMIN, role: 'admin' });
    await t.db.insert(legalVersions).values({
      document: 'vendor_terms',
      version: '1.4',
      effectiveAt,
      summaryJson: '[]',
      material: true,
      requiresAcceptance: true,
      pdfKey: 'legal/vendor-terms/v1.4.pdf',
      pdfSha256: 'a'.repeat(64),
      pdfBytes: 10,
      publishedBy: ADMIN,
      publishedAt: '2027-02-01T00:00:00.000Z',
    });
  };

  it('is clean with an empty upcoming map, and reads nothing', async () => {
    const noDb = new Proxy({} as typeof t.db, {
      get() {
        throw new Error('read D1');
      },
    });
    expect((await checkLegalAgreementDateMoved(noDb)).lines).toEqual([]);
  });

  it('lists a row published for another date than the entry', async () => {
    await publishFor(Date.UTC(2027, 2, 31, 12));
    const { lines } = await checkLegalAgreementDateMoved(t.db, maps('2027-04-15'));
    expect(lines).toEqual([
      'vendor_terms 1.4 was published for 2027-03-31 but the upcoming entry says 2027-04-15: it will not take effect. Move the entry back, or make the new date a new version.',
    ]);
    expect((await checkLegalAgreementDateMoved(t.db, maps('2027-03-31'))).lines).toEqual([]);
  });

  it('is registered at warn severity', () => {
    expect(CHECKS.find((c) => c.id === 'legal_agreement_date_moved')?.severity).toBe('warn');
  });
});

// ── suspensions waiting on an operator (AECI-1623) ──────────────────────────

describe('checkVendorSuspensionPastWindow and checkTerminationRefundUnsettled', () => {
  const VENDOR = '00000000-0000-4000-8000-000000000a01';
  const SUSPENSION = '00000000-0000-4000-8000-000000000a02';
  const seed = async (over: Partial<typeof vendorSuspensions.$inferInsert> = {}) => {
    await t.db.insert(vendors).values({ id: VENDOR, slug: 'bentley', companyName: 'Bentley' });
    await t.db.insert(vendorSuspensions).values({
      id: SUSPENSION,
      vendorId: VENDOR,
      kind: 'breach',
      rule: 'Truthfulness',
      evidence: 'The price edit.',
      reason: 'Reported.',
      suspendedAt: '2026-08-03T17:00:00.000Z',
      suspendedBy: 'admin',
      noticeSentAt: '2026-08-03T17:00:00.000Z',
      ...over,
    });
  };

  it('is silent inside the window', async () => {
    await seed();
    const { lines } = await checkVendorSuspensionPastWindow(t.db, new Date('2026-08-12T20:00:00Z'));
    expect(lines).toEqual([]);
  });

  it('lists a stage 1 window that has passed', async () => {
    await seed();
    const { lines } = await checkVendorSuspensionPastWindow(t.db, new Date('2026-08-13T05:00:00Z'));
    expect(lines).toEqual(['Bentley (bentley) — stage 1 window has passed']);
  });

  it('lists a notice with no confirmed send, whatever the date', async () => {
    await seed({ noticeSentAt: null });
    const { lines } = await checkVendorSuspensionPastWindow(t.db, new Date('2026-08-04T00:00:00Z'));
    expect(lines).toEqual(['Bentley (bentley) — notice not confirmed sent']);
  });

  it('follows stage 2 once it has started', async () => {
    await seed({ stage2Finding: 'Not theirs.', stage2NoticeSentAt: '2026-08-13T17:00:00.000Z' });
    const inside = await checkVendorSuspensionPastWindow(t.db, new Date('2026-08-20T00:00:00Z'));
    expect(inside.lines).toEqual([]);
    const after = await checkVendorSuspensionPastWindow(t.db, new Date('2026-08-25T05:00:00Z'));
    expect(after.lines).toEqual(['Bentley (bentley) — stage 2 window has passed']);
  });

  it('ignores a resolved suspension', async () => {
    await seed({ resolution: 'lifted', resolvedAt: '2026-08-04T00:00:00.000Z' });
    const { lines } = await checkVendorSuspensionPastWindow(t.db, new Date('2027-01-01T00:00:00Z'));
    expect(lines).toEqual([]);
  });

  it('lists a failed refund a day old, and not a fresh one or a manual one', async () => {
    await seed({ resolution: 'terminated', resolvedAt: '2026-08-14T00:00:00.000Z' });
    const row = {
      suspensionId: SUSPENSION,
      paidCents: 25_000,
      grossCents: 10_000,
      costAppliedCents: 0,
      refundCents: 10_000,
      currency: 'usd',
    };
    await t.db.insert(vendorTerminationRefunds).values([
      { ...row, status: 'failed', createdAt: '2026-08-14T00:00:00.000Z' },
      { ...row, status: 'failed', createdAt: '2026-08-15T00:00:00.000Z' },
      { ...row, status: 'manual', createdAt: '2026-08-14T00:00:00.000Z' },
      { ...row, status: 'succeeded', createdAt: '2026-08-14T00:00:00.000Z' },
    ]);
    const { lines } = await checkTerminationRefundUnsettled(t.db, new Date('2026-08-15T12:00:00Z'));
    expect(lines).toEqual(['Bentley (bentley) — failed refund of 10000 cents']);
  });

  it('warns rather than errors: both are operator work, not a broken invariant', () => {
    for (const id of ['vendor_suspension_past_window', 'termination_refund_unsettled']) {
      expect(CHECKS.find((c) => c.id === id)?.severity).toBe('warn');
    }
  });
});

// ── plan-change snapshots overdue (AECI-1621) ─────────────────────────────────

describe('checkPlanSnapshotOverdue', () => {
  const NOW = new Date('2026-11-16T12:00:00.000Z');
  const row = (id: string, dueAt: string, r2Key: string | null = null) => ({
    id,
    productId: 'p-1',
    kind: 'end' as const,
    licenseId: 'l-1',
    cause: 'license.lapsed',
    eventAt: dueAt,
    phase: 'event' as const,
    dueAt,
    r2Key,
    attempts: 3,
    lastError: 'put_refused key=x',
  });

  it('lists only rows unwritten more than 24 hours after they were due', async () => {
    await t.db
      .insert(planChangeSnapshots)
      .values([
        row('late', '2026-11-15T11:00:00.000Z'),
        row('recent', '2026-11-15T13:00:00.000Z'),
        row('written', '2026-11-01T00:00:00.000Z', 'evidence/x.json'),
        row('future', '2026-12-16T00:00:00.000Z'),
      ]);
    const { lines } = await checkPlanSnapshotOverdue(t.db, NOW);
    expect(lines).toEqual([
      'p-1 end/event due 2026-11-15T11:00:00.000Z, 3 attempts (put_refused key=x)',
    ]);
  });

  it('is an error: the ranking evidence is missing', () => {
    expect(CHECKS.find((c) => c.id === 'plan_snapshot_overdue')?.severity).toBe('error');
  });
});

// ── copyright restore clock (AECI-1944) ───────────────────────────────────────

describe('checkDmcaRestoreDue', () => {
  // Received Fri 20 Nov 2026: the restore window is 7 Dec to 11 Dec 2026.
  const NOW = new Date('2026-12-08T12:00:00.000Z');
  const NOTICE = '00000000-0000-4000-8000-000000000300';
  const row = (id: string, over: Partial<typeof dmcaNotices.$inferInsert> = {}) => ({
    id,
    kind: 'counter_notice',
    noticeId: NOTICE,
    receivedAt: '2026-11-20T15:00:00.000Z',
    forwardedAt: '2026-11-20T16:00:00.000Z',
    submitterName: 'Private Person',
    submitterContact: 'private@example.test',
    action: 'pending',
    createdBy: 'admin',
    updatedBy: 'admin',
    ...over,
  });

  it('lists overdue, window-open and unforwarded counter-notices, and nothing else', async () => {
    await t.db
      .insert(dmcaNotices)
      .values([
        row('cn-open'),
        row('cn-late', { receivedAt: '2026-11-02T15:00:00.000Z' }),
        row('cn-unsent', { forwardedAt: null, receivedAt: '2026-12-07T15:00:00.000Z' }),
        row('cn-unsent-late', { forwardedAt: null, receivedAt: '2026-11-02T15:00:00.000Z' }),
        row('cn-waiting', { receivedAt: '2026-12-01T15:00:00.000Z' }),
        row('cn-restored', { restoreOutcome: 'restored' }),
        row('cn-court', { courtActionAt: '2026-12-01T12:00:00.000Z' }),
        row(NOTICE, { kind: 'notice', noticeId: null, action: 'removed', contentIdentified: 'x' }),
      ]);
    const { lines } = await checkDmcaRestoreDue(t.db, NOW);
    expect(lines).toEqual([
      `Counter-notice cn-late (notice ${NOTICE}) — overdue, restore was due by 2026-11-23`,
      `Counter-notice cn-unsent-late (notice ${NOTICE}) — never forwarded to the complainant, and the restore was due by 2026-11-23`,
      `Counter-notice cn-open (notice ${NOTICE}) — restore window open, restore by 2026-12-11`,
      `Counter-notice cn-unsent (notice ${NOTICE}) — not yet forwarded to the complainant, restore due by 2026-12-28`,
    ]);
  });

  // Review finding on AECI-1944: a closed row could vanish from the linked log. It stays
  // on the list instead, because closing a counter-notice does not stop its deadline.
  it('keeps a counter-notice closed with no outcome, and says so', async () => {
    await t.db
      .insert(dmcaNotices)
      .values([row('cn-closed', { closedAt: '2026-12-01T12:00:00.000Z' })]);
    const { lines } = await checkDmcaRestoreDue(t.db, NOW);
    expect(lines).toEqual([
      `Counter-notice cn-closed (notice ${NOTICE}, closed with no outcome recorded) — restore window open, restore by 2026-12-11`,
    ]);
  });

  it('never puts the sender in the digest: ids and dates only', async () => {
    await t.db.insert(dmcaNotices).values([row('cn-open')]);
    const { lines } = await checkDmcaRestoreDue(t.db, NOW);
    expect(lines.join(' ')).not.toMatch(/Private Person|private@example/);
  });

  it('is clean on an empty log', async () => {
    expect((await checkDmcaRestoreDue(t.db, NOW)).lines).toEqual([]);
  });

  it('is an error: a statutory deadline is running', () => {
    expect(CHECKS.find((c) => c.id === 'dmca_restore_due')?.severity).toBe('error');
  });
});

// ── ownership sync: unknown vendor (AECI-1418) ────────────────────────────────

describe('checkOwnershipSyncUnknownVendor', () => {
  const row = (vendorId: string, outcome: string, httpStatus: number | null, at: string) => ({
    vendorId,
    reason: 'claim_approved',
    attempt: 1,
    outcome: outcome as 'permanent',
    httpStatus,
    createdAt: at,
  });

  it('flags a vendor whose LATEST delivery was a 404, and clears one a later delivery fixed', async () => {
    await t.db
      .insert(ownershipSyncDeliveries)
      .values([
        row('v-unknown', 'permanent', 404, '2026-06-23T01:00:00.000Z'),
        row('v-fixed', 'permanent', 404, '2026-06-23T01:00:00.000Z'),
        row('v-fixed', 'delivered', 200, '2026-06-23T02:00:00.000Z'),
        row('v-auth', 'permanent', 401, '2026-06-23T01:00:00.000Z'),
      ]);
    const { lines } = await checkOwnershipSyncUnknownVendor(t.db);
    expect(lines).toEqual([
      'vendor v-unknown: the review app answered 404 (unknown vendor) at 2026-06-23T01:00:00.000Z',
    ]);
  });

  it('is clean on an empty ledger, and registered at warn', async () => {
    expect((await checkOwnershipSyncUnknownVendor(t.db)).lines).toEqual([]);
    expect(CHECKS.find((c) => c.id === 'ownership_sync_unknown_vendor')?.severity).toBe('warn');
  });
});

// ── #12 arrival CF coverage (AECI-868) ────────────────────────────────────────

describe('checkArrivalCfCoverage', () => {
  // `NOW` is 2026-06-24T04:00Z (the cron's hour), so the window is the preceding
  // 24 h. These timestamps sit either side of it.
  const IN_WINDOW = '2026-06-23T18:00:00.000Z';
  const BEFORE_WINDOW = '2026-06-22T18:00:00.000Z';

  async function seedArrivals(
    withAsn: number,
    withoutAsn: number,
    createdAt = IN_WINDOW,
  ): Promise<void> {
    for (let i = 0; i < withAsn; i++) {
      await t.db
        .insert(pageViews)
        .values({ path: '/products/procore', navigation: 'arrival', cfAsn: 23700, createdAt });
    }
    for (let i = 0; i < withoutAsn; i++) {
      await t.db
        .insert(pageViews)
        .values({ path: '/products/procore', navigation: 'arrival', cfAsn: null, createdAt });
    }
  }

  it('passes with no arrivals at all — an empty night is not a telemetry defect', async () => {
    const finding = await checkArrivalCfCoverage(t.db, NOW);
    expect(finding.lines).toEqual([]);
    expect(finding.note).toContain('no full-document arrivals');
  });

  it('passes when coverage is exactly at the floor', async () => {
    await seedArrivals(19, 1); // 95.0% — the boundary must not fail
    const finding = await checkArrivalCfCoverage(t.db, NOW);
    expect(finding.lines).toEqual([]);
    expect(finding.note).toContain('19/20');
    expect(finding.note).toContain('95.0%');
  });

  it('fails when coverage is below the floor, naming the shortfall and the cause', async () => {
    await seedArrivals(0, 12); // the AECI-868 production shape: arrivals, zero ASNs
    const finding = await checkArrivalCfCoverage(t.db, NOW);
    expect(finding.lines).toHaveLength(1);
    expect(finding.lines[0]).toContain('12 of 12');
    expect(finding.lines[0]).toContain('NULL cf_asn');
    expect(finding.lines[0]).toContain('AECI-868');
    expect(finding.note).toContain('0/12');
  });

  it('fails on a partial regression, not only a total one', async () => {
    await seedArrivals(9, 11); // 45%
    const finding = await checkArrivalCfCoverage(t.db, NOW);
    expect(finding.lines).toHaveLength(1);
    expect(finding.lines[0]).toContain('11 of 20');
    expect(finding.lines[0]).toContain('45.0%');
  });

  it('ignores rows outside the 24h window', async () => {
    await seedArrivals(0, 50, BEFORE_WINDOW); // an older outage, already reported
    await seedArrivals(5, 0);
    const finding = await checkArrivalCfCoverage(t.db, NOW);
    expect(finding.lines).toEqual([]);
    expect(finding.note).toContain('5/5');
  });

  it('ignores `spa` rows, which never lost their metadata', async () => {
    await t.db.insert(pageViews).values({
      path: '/products/procore',
      navigation: 'spa',
      cfAsn: 23700,
      createdAt: IN_WINDOW,
    });
    await seedArrivals(0, 4);
    const finding = await checkArrivalCfCoverage(t.db, NOW);
    // The four NULL arrivals are the whole population — a healthy SPA row must
    // not be allowed to lift the ratio back over the floor.
    expect(finding.lines).toHaveLength(1);
    expect(finding.lines[0]).toContain('4 of 4');
  });

  it('is registered at `error` severity — a silent telemetry outage is not a warning', () => {
    const spec = CHECKS.find((c) => c.id === 'arrival_cf_coverage');
    expect(spec).toBeDefined();
    expect(spec!.severity).toBe('error');
    expect(ARRIVAL_CF_COVERAGE_MIN).toBe(0.95);
  });
});

// ── #13 landing CF coverage (AECI-876) ────────────────────────────────────────

describe('checkLandingCfCoverage', () => {
  // `NOW` is 2026-06-24T04:00Z, so the window is the preceding 30 days. These
  // timestamps sit either side of it.
  const IN_WINDOW = '2026-06-10T12:00:00.000Z';
  const BEFORE_WINDOW = '2026-05-01T12:00:00.000Z';

  let seq = 0;
  async function seedSignups(
    withAsn: number,
    withoutAsn: number,
    createdAt = IN_WINDOW,
  ): Promise<void> {
    // `mailing_list.email` is uniquely indexed, so every row needs its own
    // address — a shared one would silently collapse the denominator.
    for (let i = 0; i < withAsn; i++) {
      await t.db
        .insert(mailingList)
        .values({ email: `s${seq++}@example.com`, asn: 23700, createdAt });
    }
    for (let i = 0; i < withoutAsn; i++) {
      await t.db
        .insert(mailingList)
        .values({ email: `s${seq++}@example.com`, asn: null, createdAt });
    }
  }

  it('passes with no signups at all — an empty window is not a telemetry defect', async () => {
    const finding = await checkLandingCfCoverage(t.db, NOW);
    expect(finding.lines).toEqual([]);
    expect(finding.note).toContain('nothing to measure');
  });

  it('passes below the row minimum even when every row is NULL', async () => {
    // Nine all-NULL signups is 0% coverage, and it must still pass: a denominator
    // this small cannot tell an outage from one odd row, and a check that fires
    // on it would be noise rather than signal.
    await seedSignups(0, LANDING_CF_COVERAGE_MIN_ROWS - 1);
    const finding = await checkLandingCfCoverage(t.db, NOW);
    expect(finding.lines).toEqual([]);
    expect(finding.note).toContain('below the');
    expect(finding.note).toContain('nothing to measure');
  });

  it('passes at exactly the floor, on exactly the minimum denominator', async () => {
    // 9/10 = 90.0%. This is the case the two constants were chosen together for:
    // one legitimate NULL on the smallest measurable window must not fail. A
    // later change to either constant has to confront this test.
    await seedSignups(9, 1);
    const finding = await checkLandingCfCoverage(t.db, NOW);
    expect(finding.lines).toEqual([]);
    expect(finding.note).toContain('9/10');
    expect(finding.note).toContain('90.0%');
  });

  it('fails when the window loses its metadata entirely, naming the right cause', async () => {
    await seedSignups(0, 12);
    const finding = await checkLandingCfCoverage(t.db, NOW);
    expect(finding.lines).toHaveLength(1);
    expect(finding.lines[0]).toContain('12 of 12');
    expect(finding.lines[0]).toContain('NULL asn');
    expect(finding.lines[0]).toContain('withForwardedLandingCf');
    // The landing path is a POST, so the AECI-868 gateway override cannot be the
    // cause. The line must say so rather than send a reader to the wrong file.
    expect(finding.lines[0]).toContain('AECI-868 cache-gateway cf override is NOT');
    expect(finding.note).toContain('0/12');
  });

  it('fails on a partial regression, not only a total one', async () => {
    await seedSignups(8, 2); // 80%
    const finding = await checkLandingCfCoverage(t.db, NOW);
    expect(finding.lines).toHaveLength(1);
    expect(finding.lines[0]).toContain('2 of 10');
    expect(finding.lines[0]).toContain('80.0%');
  });

  it('ignores signups outside the 30-day window', async () => {
    await seedSignups(0, 50, BEFORE_WINDOW); // an older outage, already past
    await seedSignups(10, 0);
    const finding = await checkLandingCfCoverage(t.db, NOW);
    expect(finding.lines).toEqual([]);
    expect(finding.note).toContain('10/10');
  });

  it('is registered at `warn` — it invalidates no figure, so it must not page', () => {
    const spec = CHECKS.find((c) => c.id === 'landing_cf_coverage');
    expect(spec).toBeDefined();
    // `error` would route this to the ERROR alert (POST_LAUNCH_MONITORING §1 row
    // 1). The column's only reader is the `/admin/audience` ASN breakdown, so a
    // failure is a lost
    // attribute rather than an unusable day.
    expect(spec!.severity).toBe('warn');
    expect(LANDING_CF_COVERAGE_MIN).toBe(0.9);
    expect(LANDING_CF_COVERAGE_MIN_ROWS).toBe(10);
    // The pairing invariant, stated as the case rather than as the algebra
    // (`1 / (1 - 0.9)` is 10.000000000000002 in float, which would make the
    // algebraic form fail on the exact values it is meant to accept): one
    // legitimate NULL on the smallest measurable window must still pass.
    const oneNullAtMinimum = (LANDING_CF_COVERAGE_MIN_ROWS - 1) / LANDING_CF_COVERAGE_MIN_ROWS;
    expect(oneNullAtMinimum).toBeGreaterThanOrEqual(LANDING_CF_COVERAGE_MIN);
  });
});

// ── browser_evidence_coverage (AECI-1715) ────────────────────────────────────

describe('checkBrowserEvidenceCoverage', () => {
  // `NOW` is 2026-06-24T04:00Z, so the measured day is 2026-06-23, [00:00, 24:00).
  const YESTERDAY = '2026-06-23T12:00:00.000Z';
  const TODAY = '2026-06-24T01:00:00.000Z';
  const DAY_BEFORE = '2026-06-22T23:59:59.000Z';

  type Row = Partial<typeof pageViews.$inferInsert>;

  /** One counted arrival: SSR writer, Turnstile pass, no privacy signal, a US visitor. */
  const base = (overrides: Row = {}): typeof pageViews.$inferInsert => ({
    path: '/products/procore',
    navigation: 'arrival',
    writerProvenance: 'ssr-arrival',
    turnstileVerdict: 'pass',
    privacySignal: false,
    cfCountry: 'US',
    createdAt: YESTERDAY,
    ...overrides,
  });

  async function seed(withEvidence: number, without: number, overrides: Row = {}): Promise<void> {
    const rows = [
      ...Array.from({ length: withEvidence }, (_, i) =>
        base({ browserEvidence: i % 2 === 0 ? 'ran' : 'interacted', ...overrides }),
      ),
      ...Array.from({ length: without }, () => base({ browserEvidence: null, ...overrides })),
    ];
    for (const row of rows) await t.db.insert(pageViews).values(row);
  }

  it('passes a healthy day: 22 of 25 reported', async () => {
    await seed(22, 3);
    const finding = await checkBrowserEvidenceCoverage(t.db, NOW, true);
    expect(finding.lines).toEqual([]);
    expect(finding.skipped).toBeUndefined();
    expect(finding.note).toContain('22/25');
    expect(finding.note).toContain('2026-06-23');
    expect(finding.note).toContain('88.0%');
  });

  it('fails a broken day: 10 of 25 reported, with the share, counts, day and runbook', async () => {
    await seed(10, 15);
    const finding = await checkBrowserEvidenceCoverage(t.db, NOW, true);
    expect(finding.lines).toEqual([
      'Only 40.0% of Turnstile-pass arrivals on 2026-06-23 carried a browser report ' +
        '(10 of 25), below the 80.0% floor. ' +
        'See "Browser evidence coverage" in docs/runbooks/alerts.md.',
    ]);
    expect(finding.note).toContain('10/25');
  });

  it('does not fire under the 20-row minimum, even with no reports at all', async () => {
    await seed(0, 19);
    const finding = await checkBrowserEvidenceCoverage(t.db, NOW, true);
    expect(finding.lines).toEqual([]);
    expect(finding.skipped).toBeUndefined();
    expect(finding.note).toContain('19 Turnstile-pass arrivals');
    expect(finding.note).toContain('nothing to measure');
  });

  it('reports skipped, not a pass, when capture is off for the tier', async () => {
    await seed(0, 25); // would fail if measured
    const finding = await checkBrowserEvidenceCoverage(t.db, NOW, false);
    expect(finding.lines).toEqual([]);
    expect(finding.skipped).toBe(true);
    expect(finding.note).toContain('BROWSER_EVIDENCE_ENABLED');
  });

  it('is skipped through the registry when the deps carry no capture flag', async () => {
    await seed(0, 25);
    const results = await runDataQualityChecks({ db: t.db, now: NOW });
    const result = results.find((r) => r.id === 'browser_evidence_coverage');
    expect(result?.skipped).toBe(true);
    expect(result?.count).toBe(0);

    const on = await runDataQualityChecks({ db: t.db, now: NOW, browserEvidenceEnabled: true });
    expect(on.find((r) => r.id === 'browser_evidence_coverage')?.count).toBe(1);
  });

  it('keeps held-region, privacy, non-pass and other-writer rows out of both numbers', async () => {
    await seed(22, 3); // the counted population: 22 of 25
    // Each excluded group would drag the ratio under the floor if it were counted.
    await seed(0, 30, { cfCountry: 'DE' }); // EU member state
    await seed(0, 30, { cfCountry: 'GB' }); // held beyond the EU
    await seed(0, 30, { cfCountry: null }); // unknown country fails closed
    await seed(0, 30, { cfCountry: 'XX' });
    await seed(0, 30, { privacySignal: true });
    await seed(0, 30, { turnstileVerdict: 'fail' });
    await seed(0, 30, { turnstileVerdict: 'unknown' });
    await seed(0, 30, { turnstileVerdict: null });
    await seed(0, 30, { writerProvenance: 'browser-spa', navigation: 'spa' });
    // And excluded groups that DID report must not lift the numerator either.
    await seed(30, 0, { cfCountry: 'FR' });
    await seed(30, 0, { privacySignal: true });
    await seed(30, 0, { turnstileVerdict: 'fail' });

    const finding = await checkBrowserEvidenceCoverage(t.db, NOW, true);
    expect(finding.lines).toEqual([]);
    expect(finding.note).toContain('22/25');
  });

  it('counts a lowercase or padded non-held country, as the hold rule does', async () => {
    await seed(0, 25, { cfCountry: 'de' }); // held, whatever the case
    await seed(20, 0, { cfCountry: 'us' });
    const finding = await checkBrowserEvidenceCoverage(t.db, NOW, true);
    expect(finding.note).toContain('20/20');
  });

  it('measures the previous UTC day only', async () => {
    await seed(0, 30, { createdAt: TODAY });
    await seed(0, 30, { createdAt: DAY_BEFORE });
    await seed(22, 3);
    const finding = await checkBrowserEvidenceCoverage(t.db, NOW, true);
    expect(finding.lines).toEqual([]);
    expect(finding.note).toContain('22/25');
  });

  it('is registered at `warn`, with the starting values', () => {
    const spec = CHECKS.find((c) => c.id === 'browser_evidence_coverage');
    expect(spec?.severity).toBe('warn');
    expect(BROWSER_EVIDENCE_COVERAGE_MIN).toBe(0.8);
    expect(BROWSER_EVIDENCE_COVERAGE_MIN_ROWS).toBe(20);
  });

  it('reads the tier flag as on only for the exact string "true"', () => {
    expect(browserEvidenceCaptureEnabled({ BROWSER_EVIDENCE_ENABLED: 'true' })).toBe(true);
    expect(browserEvidenceCaptureEnabled({ BROWSER_EVIDENCE_ENABLED: 'false' })).toBe(false);
    expect(browserEvidenceCaptureEnabled({ BROWSER_EVIDENCE_ENABLED: 'TRUE' })).toBe(false);
    expect(browserEvidenceCaptureEnabled({})).toBe(false);
  });
});

// ── ai_crawler_rows_absent (AECI-762) ─────────────────────────────────────────

describe('checkAiCrawlerRowsAbsent', () => {
  // `NOW` is 2026-06-24T04:00Z, so the window is 2026-06-21 to 2026-06-23, [00:00, 24:00).
  const IN_WINDOW = '2026-06-22T12:00:00.000Z';
  const BEFORE_WINDOW = '2026-06-20T23:59:59.000Z';
  const TODAY = '2026-06-24T01:00:00.000Z';

  async function crawl(
    botName: string,
    createdAt: string,
    extra: Partial<typeof pageViews.$inferInsert> = {},
  ) {
    await t.db.insert(pageViews).values({
      path: '/products/:slug',
      concretePath: '/products/procore',
      isBot: true,
      botName,
      createdAt,
      ...extra,
    });
  }

  it('reports nothing to measure on a tier that has never seen an AI crawler', async () => {
    await crawl('Googlebot', BEFORE_WINDOW);
    const finding = await checkAiCrawlerRowsAbsent(t.db, NOW);
    expect(finding.lines).toEqual([]);
    expect(finding.note).toContain('nothing to measure');
  });

  it('passes when an AI crawler wrote a row inside the window', async () => {
    await crawl('GPTBot (OpenAI)', BEFORE_WINDOW);
    await crawl('ChatGPT-User (OpenAI)', IN_WINDOW);
    const finding = await checkAiCrawlerRowsAbsent(t.db, NOW);
    expect(finding.lines).toEqual([]);
    expect(finding.note).toBe('AI crawler rows present from 2026-06-21 to 2026-06-23');
  });

  it('fails after three silent days on a tier that had AI crawler rows', async () => {
    await crawl('OpenAI', BEFORE_WINDOW); // a retired label still counts as history
    await crawl('Googlebot', IN_WINDOW); // other crawlers do not count
    await crawl('ClaudeBot (Anthropic)', TODAY); // today is not a closed day
    const finding = await checkAiCrawlerRowsAbsent(t.db, NOW);
    expect(finding.lines).toEqual([
      'No AI crawler wrote a page_views row from 2026-06-21 to 2026-06-23 (3 days), ' +
        'though this tier has recorded them before. The edge has most likely started ' +
        'blocking AI crawlers. See "AI crawler rows absent" in docs/runbooks/alerts.md.',
    ]);
    expect(finding.note).toBe('0 AI crawler rows from 2026-06-21 to 2026-06-23');
  });

  it('counts only bot rows in the window', async () => {
    await crawl('PerplexityBot', BEFORE_WINDOW);
    await crawl('PerplexityBot', IN_WINDOW, { isBot: false });
    expect((await checkAiCrawlerRowsAbsent(t.db, NOW)).lines).toHaveLength(1);
    // A bot row in the window counts with or without a concrete path.
    await crawl('PerplexityBot', IN_WINDOW, { concretePath: null });
    expect((await checkAiCrawlerRowsAbsent(t.db, NOW)).lines).toEqual([]);
  });

  it('reads history only from bot rows with a concrete path, as the crawl index holds them', async () => {
    await crawl('PerplexityBot', BEFORE_WINDOW, { concretePath: null });
    await crawl('PerplexityBot', BEFORE_WINDOW, { isBot: false });
    const finding = await checkAiCrawlerRowsAbsent(t.db, NOW);
    expect(finding.note).toContain('nothing to measure');
  });

  it('is registered at `warn` and counts 1 when tripped', async () => {
    expect(CHECKS.find((c) => c.id === 'ai_crawler_rows_absent')?.severity).toBe('warn');
    expect(AI_CRAWLER_QUIET_DAYS).toBe(3);
    await crawl('Meta-ExternalAgent (Meta)', BEFORE_WINDOW);
    const results = await runDataQualityChecks({ db: t.db, now: NOW });
    expect(results.find((r) => r.id === 'ai_crawler_rows_absent')?.count).toBe(1);
  });
});

// ── search_console_* (AECI-936) ────────────────────────────────────────────────
// The checks themselves are tested in `search-console-health.spec.ts`. Here: each is
// registered at `error`, the highest severity, and reaches the run's results.

describe('search console checks (AECI-936, AECI-937)', () => {
  it.each([
    'search_console_pull_missed',
    'search_console_stale',
    'search_console_gaps',
    'search_console_urls_missed',
    'search_console_urls_stalled',
  ])('%s is registered at error', (id) => {
    expect(CHECKS.find((c) => c.id === id)?.severity).toBe('error');
  });

  it('fires search_console_gaps through the daily run when a day inside the range has no pull', async () => {
    const pull = (day: string) => ({
      engine: 'google' as const,
      host: 'www.aecintegrations.com',
      day,
      rows: 1,
      truncated: false,
      fetchedAt: '2026-06-23T22:05:00.000Z',
      source: 'weekly' as const,
    });
    await t.db.insert(searchConsolePulls).values([pull('2026-07-05'), pull('2026-07-07')]);
    const results = await runDataQualityChecks({
      db: t.db,
      now: new Date('2026-07-12T04:00:00Z'),
      searchConsolePullEnabled: true,
    });
    // Without the flag (local, staging, demo) the same ledger is skipped, not failed.
    const off = await runDataQualityChecks({ db: t.db, now: new Date('2026-07-12T04:00:00Z') });
    expect(off.find((r) => r.id === 'search_console_gaps')).toMatchObject({
      skipped: true,
      count: 0,
    });
    const gaps = results.find((r) => r.id === 'search_console_gaps');
    expect(gaps?.count).toBe(1);
    expect(gaps?.sample[0]).toContain('Day 2026-07-06 has no completed Google pull');
  });
});

describe('the index sweep checks through the daily run (AECI-937)', () => {
  it('fires both on a tier with the key and skips both without it', async () => {
    await t.db.insert(jobRuns).values({
      job: 'search-console-urls',
      startedAt: '2026-06-01T22:00:00.000Z',
      outcome: 'failed',
    });
    const now = new Date('2026-07-12T04:00:00Z');
    const on = await runDataQualityChecks({ db: t.db, now, searchConsolePullEnabled: true });
    const off = await runDataQualityChecks({ db: t.db, now });
    for (const id of ['search_console_urls_missed', 'search_console_urls_stalled']) {
      expect(on.find((r) => r.id === id)?.count).toBe(1);
      expect(off.find((r) => r.id === id)).toMatchObject({ skipped: true, count: 0 });
    }
  });
});

// ── review_mirror_drift (AECI-1455) ─────────────────────────────────────────────

describe('checkReviewMirrorDrift', () => {
  const BASE = 'https://review.example/ownership';
  const TOKEN = 'review-token';
  const ENV_V2 = {
    REVIEW_APP_OWNERSHIP_URL: BASE,
    REVIEW_APP_OWNERSHIP_TOKEN: TOKEN,
    REVIEW_APP_MIRROR_SCHEMA: '2',
  };
  const HASH_A = 'a'.repeat(64);
  const HASH_B = 'b'.repeat(64);
  const vid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

  /** A `buildRecord` that hashes every vendor to `hashes[id]`, else HASH_A. */
  const builder = (hashes: Record<string, string | null> = {}) =>
    vi.fn(async (_db: unknown, vendorId: string) => {
      const h = vendorId in hashes ? hashes[vendorId] : HASH_A;
      return h === null ? null : { recordHash: h! };
    });

  /** A versions endpoint that answers from `held`, recording each call. */
  function versionsFetch(
    held: Record<string, { version?: number; recordHash: string | null; skipped?: number }>,
  ) {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      const ids = new URL(url).searchParams.get('ids')!.split(',');
      const out = ids
        .filter((id) => id in held)
        .map((id) => ({
          vendorId: id,
          version: held[id]!.version ?? 3,
          recordHash: held[id]!.recordHash,
          ...(held[id]!.skipped === undefined ? {} : { skipped: held[id]!.skipped }),
        }));
      return new Response(JSON.stringify({ vendors: out }), { status: 200 });
    }) as unknown as typeof fetch;
    return { impl, calls };
  }

  async function seedOwned(...ids: string[]): Promise<void> {
    for (const id of ids) await seedVendor({ id, ownedAt: OLD });
  }

  it('is clean when every owned vendor hash matches, and ignores unowned vendors', async () => {
    await seedOwned(vid(1), vid(2));
    await seedVendor({ id: vid(3) }); // not owned: never built, never asked about
    const build = builder();
    const { impl, calls } = versionsFetch({
      [vid(1)]: { recordHash: HASH_A },
      [vid(2)]: { recordHash: HASH_A },
    });
    const out = await checkReviewMirrorDrift(t.db, {
      env: ENV_V2,
      buildRecord: build,
      fetchImpl: impl,
    });
    expect(out.skipped).toBeUndefined();
    expect(out.lines).toEqual([]);
    expect(build).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${BASE}/vendors?ids=${vid(1)},${vid(2)}`);
    expect(calls[0]!.init?.method).toBe('GET');
    expect(new Headers(calls[0]!.init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]!.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('flags a hash mismatch, a vendor missing on the review side, and a v1-only record', async () => {
    await seedOwned(vid(1), vid(2), vid(3), vid(4));
    const { impl } = versionsFetch({
      [vid(1)]: { recordHash: HASH_A }, // match
      [vid(2)]: { recordHash: HASH_B, version: 7 }, // mismatch
      // vid(3) absent: missing
      [vid(4)]: { recordHash: null, version: 2 }, // v1 only
    });
    const out = await checkReviewMirrorDrift(t.db, {
      env: ENV_V2,
      buildRecord: builder(),
      fetchImpl: impl,
    });
    expect(out.lines).toEqual([
      `vendor ${vid(2)}: hash differs (review version 7 holds bbbbbbbbbbbb, live builds aaaaaaaaaaaa)`,
      `vendor ${vid(3)}: missing on the review side`,
      `vendor ${vid(4)}: the review side holds no v2 record (version 2)`,
    ]);
  });

  it('flags a matching hash with skipped parts as partial, and counts it (AECI-1488)', async () => {
    await seedOwned(vid(1), vid(2), vid(3));
    const { impl } = versionsFetch({
      [vid(1)]: { recordHash: HASH_A }, // skipped absent: a receiver that predates it
      [vid(2)]: { recordHash: HASH_A, skipped: 0 },
      [vid(3)]: { recordHash: HASH_A, skipped: 2, version: 9 },
    });
    const out = await checkReviewMirrorDrift(t.db, {
      env: ENV_V2,
      buildRecord: builder(),
      fetchImpl: impl,
    });
    expect(out.lines).toEqual([
      `vendor ${vid(3)}: partial (hash matches, the review side skipped 2 part(s) of version 9)`,
    ]);

    const results = await runDataQualityChecks({
      db: t.db,
      now: NOW,
      reviewMirror: { env: ENV_V2, buildRecord: builder(), fetchImpl: impl },
    });
    const drift = results.find((r) => r.id === 'review_mirror_drift');
    expect(drift?.error).toBeUndefined();
    expect(drift?.severity).toBe('error');
    expect(drift?.count).toBe(1);
    expect(drift?.sample).toEqual(out.lines);
  });

  it('reports a hash mismatch, not partial, when the hash differs and parts were skipped', async () => {
    await seedOwned(vid(1));
    const { impl } = versionsFetch({ [vid(1)]: { recordHash: HASH_B, skipped: 1, version: 5 } });
    const out = await checkReviewMirrorDrift(t.db, {
      env: ENV_V2,
      buildRecord: builder(),
      fetchImpl: impl,
    });
    expect(out.lines).toEqual([
      `vendor ${vid(1)}: hash differs (review version 5 holds bbbbbbbbbbbb, live builds aaaaaaaaaaaa)`,
    ]);
  });

  it('skips a vendor whose record builds to null (row gone between reads)', async () => {
    await seedOwned(vid(1), vid(2));
    const { impl, calls } = versionsFetch({ [vid(1)]: { recordHash: HASH_A } });
    const out = await checkReviewMirrorDrift(t.db, {
      env: ENV_V2,
      buildRecord: builder({ [vid(2)]: null }),
      fetchImpl: impl,
    });
    expect(out.lines).toEqual([]);
    expect(calls[0]!.url).toBe(`${BASE}/vendors?ids=${vid(1)}`);
  });

  it('counts a vendor whose build throws as build_failed and still checks the rest', async () => {
    await seedOwned(vid(1), vid(2), vid(3));
    const long = `products[0].content.name: ${'x'.repeat(400)}`;
    const build = vi.fn(async (_db: unknown, vendorId: string) => {
      if (vendorId === vid(2)) throw new Error(long);
      return { recordHash: HASH_A };
    });
    const { impl, calls } = versionsFetch({
      [vid(1)]: { recordHash: HASH_A },
      [vid(3)]: { recordHash: HASH_B, version: 4 },
    });
    const out = await checkReviewMirrorDrift(t.db, {
      env: ENV_V2,
      buildRecord: build,
      fetchImpl: impl,
    });
    // The failed vendor is not asked about; the others are still compared.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${BASE}/vendors?ids=${vid(1)},${vid(3)}`);
    expect(out.lines).toEqual([
      `vendor ${vid(2)}: build_failed (${long.slice(0, 200)}…)`,
      `vendor ${vid(3)}: hash differs (review version 4 holds bbbbbbbbbbbb, live builds aaaaaaaaaaaa)`,
    ]);

    // Through the orchestrator it is a finding, not an errored check.
    const results = await runDataQualityChecks({
      db: t.db,
      now: NOW,
      reviewMirror: { env: ENV_V2, buildRecord: build, fetchImpl: impl },
    });
    const drift = results.find((r) => r.id === 'review_mirror_drift');
    expect(drift?.error).toBeUndefined();
    expect(drift?.count).toBe(2);
  });

  it('reports build_failed lines and makes no request when every build throws', async () => {
    await seedOwned(vid(1));
    const { impl, calls } = versionsFetch({});
    const out = await checkReviewMirrorDrift(t.db, {
      env: ENV_V2,
      buildRecord: vi.fn(async () => {
        throw new Error('bad stored value');
      }),
      fetchImpl: impl,
    });
    expect(out.lines).toEqual([`vendor ${vid(1)}: build_failed (bad stored value)`]);
    expect(calls).toHaveLength(0);
  });

  it('makes no request when no vendor is owned', async () => {
    await seedVendor({ id: vid(1) });
    const { impl, calls } = versionsFetch({});
    const out = await checkReviewMirrorDrift(t.db, {
      env: ENV_V2,
      buildRecord: builder(),
      fetchImpl: impl,
    });
    expect(out).toEqual({ lines: [], note: 'no owned vendors' });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['not wired', undefined, 'not wired'],
    [
      'URL unset',
      { ...ENV_V2, REVIEW_APP_OWNERSHIP_URL: undefined },
      'REVIEW_APP_OWNERSHIP_URL unset',
    ],
    ['URL blank', { ...ENV_V2, REVIEW_APP_OWNERSHIP_URL: '  ' }, 'REVIEW_APP_OWNERSHIP_URL unset'],
    [
      'token unset',
      { ...ENV_V2, REVIEW_APP_OWNERSHIP_TOKEN: undefined },
      'REVIEW_APP_OWNERSHIP_TOKEN unset',
    ],
    ['schema "1"', { ...ENV_V2, REVIEW_APP_MIRROR_SCHEMA: '1' }, 'is not "2"'],
    ['schema unset', { ...ENV_V2, REVIEW_APP_MIRROR_SCHEMA: undefined }, 'is not "2"'],
  ])('is skipped when %s, with no build and no request', async (_label, env, note) => {
    await seedOwned(vid(1));
    const build = builder();
    const { impl, calls } = versionsFetch({});
    const out = await checkReviewMirrorDrift(
      t.db,
      env ? { env, buildRecord: build, fetchImpl: impl } : undefined,
    );
    expect(out.skipped).toBe(true);
    expect(out.lines).toEqual([]);
    expect(out.note).toContain(note);
    expect(build).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('chunks more than 100 owned vendors into reads of at most 100 ids', async () => {
    const ids = Array.from({ length: 205 }, (_, i) => vid(i + 1));
    await seedOwned(...ids);
    const held = Object.fromEntries(ids.map((id) => [id, { recordHash: HASH_A }]));
    delete held[ids[204]!]; // the last id, in the third chunk, is missing
    const { impl, calls } = versionsFetch(held);
    const out = await checkReviewMirrorDrift(t.db, {
      env: ENV_V2,
      buildRecord: builder(),
      fetchImpl: impl,
    });
    const sizes = calls.map((c) => new URL(c.url).searchParams.get('ids')!.split(',').length);
    expect(sizes).toEqual([100, 100, 5]);
    expect(out.lines).toEqual([`vendor ${ids[204]}: missing on the review side`]);
    expect(out.note).toBe('compared 205 owned vendor(s) in 3 read(s)');
  });

  it('throws on a non-2xx and releases the body', async () => {
    await seedOwned(vid(1));
    const res = new Response('nope', { status: 503 });
    const cancel = vi.spyOn(res.body!, 'cancel');
    const impl = vi.fn(async () => res) as unknown as typeof fetch;
    await expect(
      checkReviewMirrorDrift(t.db, { env: ENV_V2, buildRecord: builder(), fetchImpl: impl }),
    ).rejects.toThrow('review app versions read failed: HTTP 503');
    expect(cancel).toHaveBeenCalled();
  });

  it('throws on a network failure, a timeout, and a body that fails the schema', async () => {
    await seedOwned(vid(1));
    const run = (impl: typeof fetch) =>
      checkReviewMirrorDrift(t.db, { env: ENV_V2, buildRecord: builder(), fetchImpl: impl });

    await expect(
      run((async () => {
        throw new TypeError('connection reset');
      }) as unknown as typeof fetch),
    ).rejects.toThrow('review app versions read failed: connection reset');

    await expect(
      run((async () => {
        throw new DOMException('timed out', 'TimeoutError');
      }) as unknown as typeof fetch),
    ).rejects.toThrow('timed out after 10000 ms');

    await expect(
      run(
        (async () =>
          new Response(JSON.stringify({ vendors: [{ vendorId: 'not-a-uuid' }] }), {
            status: 200,
          })) as unknown as typeof fetch,
      ),
    ).rejects.toThrow('review app versions read failed');
  });

  it('errors (never zero) through the orchestrator when the review side fails', async () => {
    await seedOwned(vid(1));
    const results = await runDataQualityChecks({
      db: t.db,
      now: NOW,
      reviewMirror: {
        env: ENV_V2,
        buildRecord: builder(),
        fetchImpl: (async () => new Response('', { status: 500 })) as unknown as typeof fetch,
      },
    });
    const drift = results.find((r) => r.id === 'review_mirror_drift');
    expect(drift?.error).toContain('HTTP 500');
    expect(hasErrors(results)).toBe(true);
  });

  it('is an error-severity check in the registry', () => {
    expect(CHECKS.find((c) => c.id === 'review_mirror_drift')?.severity).toBe('error');
  });

  describe('the drift repair (AECI-1651)', () => {
    const delivery = (vendorId: string, outcome: string, recordHash: string | null) => ({
      vendorId,
      reason: 'backfill',
      attempt: 1,
      outcome: outcome as 'delivered',
      recordHash,
    });

    it('re-sends a stale hash and a v1-only record, and nothing a send cannot fix', async () => {
      await seedOwned(vid(1), vid(2), vid(3), vid(4), vid(5));
      const { impl } = versionsFetch({
        [vid(1)]: { recordHash: HASH_A }, // match
        [vid(2)]: { recordHash: HASH_B }, // hash differs
        // vid(3) absent: missing, a PUT would 404
        [vid(4)]: { recordHash: null }, // v1 only
        [vid(5)]: { recordHash: HASH_A, skipped: 1 }, // partial: already holds this hash
      });
      const resend = vi.fn(async () => {});
      const out = await checkReviewMirrorDrift(t.db, {
        env: ENV_V2,
        buildRecord: builder(),
        fetchImpl: impl,
        resend,
      });
      expect(resend).toHaveBeenCalledTimes(1);
      expect(resend).toHaveBeenCalledWith([vid(2), vid(4)]);
      // Today's run still reports the drift; the repair shows in the note.
      expect(out.lines).toHaveLength(4);
      expect(out.note).toBe(
        'compared 5 owned vendor(s) in 1 read(s); re-sent 2 vendor(s) to repair',
      );
    });

    it('does not re-send a hash the ledger shows already delivered, so it cannot loop', async () => {
      await seedOwned(vid(1), vid(2), vid(3));
      await t.db.insert(ownershipSyncDeliveries).values([
        delivery(vid(1), 'delivered', HASH_A), // this hash landed: a re-send changes nothing
        delivery(vid(2), 'delivered', HASH_B), // an older hash landed: re-send the new one
        delivery(vid(3), 'exhausted', HASH_A), // this hash never landed: re-send
      ]);
      const { impl } = versionsFetch({
        [vid(1)]: { recordHash: HASH_B },
        [vid(2)]: { recordHash: HASH_B },
        [vid(3)]: { recordHash: HASH_B },
      });
      const resend = vi.fn(async () => {});
      const out = await checkReviewMirrorDrift(t.db, {
        env: ENV_V2,
        buildRecord: builder(),
        fetchImpl: impl,
        resend,
      });
      expect(resend).toHaveBeenCalledWith([vid(2), vid(3)]);
      expect(out.lines).toHaveLength(3);
      expect(out.note).toBe(
        'compared 3 owned vendor(s) in 1 read(s); re-sent 2 vendor(s) to repair, ' +
          '1 not re-sent (this hash was already delivered)',
      );
    });

    it('calls nothing when every vendor matches, and still reports when the re-send throws', async () => {
      await seedOwned(vid(1));
      const clean = vi.fn(async () => {});
      const ok = await checkReviewMirrorDrift(t.db, {
        env: ENV_V2,
        buildRecord: builder(),
        fetchImpl: versionsFetch({ [vid(1)]: { recordHash: HASH_A } }).impl,
        resend: clean,
      });
      expect(clean).not.toHaveBeenCalled();
      expect(ok.note).toBe('compared 1 owned vendor(s) in 1 read(s)');

      const out = await checkReviewMirrorDrift(t.db, {
        env: ENV_V2,
        buildRecord: builder(),
        fetchImpl: versionsFetch({ [vid(1)]: { recordHash: HASH_B } }).impl,
        resend: vi.fn(async () => {
          throw new Error('queue down');
        }),
      });
      expect(out.lines).toHaveLength(1);
    });

    it('chunks the ledger read under the D1 parameter cap', async () => {
      const ids = Array.from({ length: 205 }, (_, i) => vid(i + 1));
      await seedOwned(...ids);
      const held = Object.fromEntries(ids.map((id) => [id, { recordHash: HASH_B }]));
      await t.db.insert(ownershipSyncDeliveries).values(delivery(ids[204]!, 'delivered', HASH_A));
      const resend = vi.fn(async () => {});
      await checkReviewMirrorDrift(t.db, {
        env: ENV_V2,
        buildRecord: builder(),
        fetchImpl: versionsFetch(held).impl,
        resend,
      });
      expect(resend).toHaveBeenCalledWith(ids.slice(0, 204));
    });
  });
});

// ── orchestrator ───────────────────────────────────────────────────────────────

describe('runDataQualityChecks', () => {
  it('returns one result per check and aggregates findings', async () => {
    await seedProduct({ id: 'p1', name: 'Orphan' }); // trips #1
    const results = await runDataQualityChecks({ db: t.db, now: NOW });

    expect(results).toHaveLength(CHECKS.length);
    const orphan = results.find((r) => r.id === 'products_without_vendor');
    expect(orphan?.count).toBe(1);
    // No Algolia creds → drift check skipped.
    expect(results.find((r) => r.id === 'algolia_index_drift')?.skipped).toBe(true);
    expect(hasFindings(results)).toBe(true);
    expect(hasErrors(results)).toBe(false);
  });

  it('captures a thrown check as an error result without aborting the rest', async () => {
    // A runDrift that throws makes the drift check error; the other ten still run.
    const results = await runDataQualityChecks({
      db: t.db,
      now: NOW,
      runDrift: async () => {
        throw new Error('algolia unreachable');
      },
    });
    expect(results).toHaveLength(CHECKS.length);
    const drift = results.find((r) => r.id === 'algolia_index_drift');
    expect(drift?.error).toContain('algolia unreachable');
    expect(hasErrors(results)).toBe(true);
  });
});
