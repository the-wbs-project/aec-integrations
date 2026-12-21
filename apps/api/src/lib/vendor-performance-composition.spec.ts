/**
 * The operator-only composition (AECI-940, ruled 2026-12-16) against the
 * real-D1 harness. Every candidate row takes exactly one reason, the reasons sum to the
 * candidates, and `counted` is the summary's views for the same query.
 */

import { VendorPerformanceCompositionResponseSchema } from '@aeci/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { makeTestDb, type TestDb } from '../test/d1';
import {
  IN,
  NOW,
  P1,
  P2,
  P3,
  V,
  W,
  classify,
  makeViewWriter,
  pairPage,
  seedPerformanceWorld,
} from '../test/performance-seed';
import { readVendorPerformance } from './vendor-performance';
import {
  compositionWalkQuery,
  readVendorPerformanceComposition,
  reasonOf,
} from './vendor-performance-composition';

const VERSION = 'tc-2026.12.1';
/** A window day the classifier has not run on. */
const OPEN_DAY = '2026-12-05';

let t: TestDb;
let w: ReturnType<typeof makeViewWriter>;
beforeEach(async () => {
  t = await makeTestDb();
  await seedPerformanceWorld(t);
  w = makeViewWriter(t);
});
afterEach(() => t.dispose());

async function composition(query: Record<string, string> = {}) {
  const body = await readVendorPerformanceComposition(t.db, { vendorId: V, query, now: NOW });
  return VendorPerformanceCompositionResponseSchema.parse(JSON.parse(JSON.stringify(body)));
}

async function seedMix() {
  // On IN, a classified day.
  const human = await w.view(IN, { productId: P1 });
  await classify(t, human, 'browser_with_human_evidence', VERSION);
  const unresolved = await w.view(IN, { productId: P1 });
  await classify(t, unresolved, 'unresolved', VERSION);
  await w.view(IN, { productId: P1 }); // no class on a classified day
  const identified = await w.view(IN, { productId: P1 });
  await classify(t, identified, 'identified_automation', VERSION);
  const suspected = await w.view(IN, {
    ...pairPage,
    pairProductAId: P1,
    pairProductBId: P3,
    navigation: 'spa',
  });
  await classify(t, suspected, 'suspected_automation', VERSION);
  // Internal wins over a class: an operator row that is also automation is internal.
  const op = await w.view(IN, { productId: P1, isOperator: true });
  await classify(t, op, 'identified_automation', VERSION);
  await w.view(IN, { productId: P2, isOwnerVisit: true });
  await w.view(IN, { path: '/vendors/:slug', vendorId: V });
  // An in-app hop on a pair page: counted, navigation spa.
  await w.view(IN, { ...pairPage, pairProductAId: P2, pairProductBId: P3, navigation: 'spa' });
  // A day with no classification at all: kept unfiltered.
  await w.views(2, OPEN_DAY, { productId: P2 });
  // Not candidates: a crawler, another vendor's page, a row outside the window.
  await w.view(IN, { productId: P1, isBot: true, botName: 'Googlebot' });
  await w.view(IN, { productId: P3 });
  await w.view('2026-11-01', { productId: P1 });
}

describe('composition', () => {
  it("gives every candidate one reason when rows share the operator's visitor pair", async () => {
    await seedMix();
    const c = await composition();
    expect(c.floor_mode).toBe('operator');
    expect(c.candidates).toBe(11);
    // Every row here shares the operator row's visitor pair ('ua', 7713), so the
    // retro-join makes most of them internal. Only the sums are checked here; the
    // clean-pair case below checks each reason.
    const sum = c.reasons.reduce((a, r) => a + r.rows, 0);
    expect(sum).toBe(c.candidates);
    expect(c.navigation.arrival + c.navigation.spa).toBe(c.candidates);
  });

  it('splits by reason, class and navigation on a clean visitor pair', async () => {
    const clean = { userAgentHash: 'visitor', cfAsn: 64500 };
    const human = await w.view(IN, { productId: P1, ...clean });
    await classify(t, human, 'browser_with_human_evidence', VERSION);
    const unresolved = await w.view(IN, { productId: P1, ...clean });
    await classify(t, unresolved, 'unresolved', VERSION);
    await w.view(IN, { productId: P1, ...clean });
    const identified = await w.view(IN, { productId: P1, ...clean });
    await classify(t, identified, 'identified_automation', VERSION);
    const suspected = await w.view(IN, {
      ...pairPage,
      ...clean,
      pairProductAId: P1,
      pairProductBId: P3,
      navigation: 'spa',
    });
    await classify(t, suspected, 'suspected_automation', VERSION);
    const op = await w.view(IN, { productId: P1, isOperator: true, userAgentHash: 'op', cfAsn: 1 });
    await classify(t, op, 'identified_automation', VERSION);
    await w.view(IN, { productId: P2, isOwnerVisit: true, ...clean });
    await w.view(IN, { path: '/vendors/:slug', vendorId: V, ...clean });
    await w.view(IN, {
      ...pairPage,
      ...clean,
      pairProductAId: P2,
      pairProductBId: P3,
      navigation: 'spa',
    });
    await w.views(2, OPEN_DAY, { productId: P2, ...clean });
    await w.view(IN, { productId: P1, isBot: true, botName: 'Googlebot', ...clean });
    await w.view(IN, { productId: P3, ...clean });

    const c = await composition();
    expect(c.candidates).toBe(11);
    expect(c.reasons).toEqual([
      { reason: 'counted', rows: 7, arrival: 6, spa: 1 },
      { reason: 'internal', rows: 1, arrival: 1, spa: 0 },
      { reason: 'owner_visit', rows: 1, arrival: 1, spa: 0 },
      { reason: 'identified_automation', rows: 1, arrival: 1, spa: 0 },
      { reason: 'suspected_automation', rows: 1, arrival: 0, spa: 1 },
    ]);
    expect(c.reasons.reduce((a, r) => a + r.rows, 0)).toBe(c.candidates);
    expect(c.navigation).toEqual({ arrival: 9, spa: 2 });
    // Counted rows by class: one each on IN's version, two kept on the open day.
    expect(c.totals).toEqual({
      browser_with_human_evidence: 1,
      unresolved: 1,
      // The unclassed product view, the profile view and the in-app pair hop.
      unclassified: 3,
      unclassified_day: 2,
    });
    const inDay = c.days.find((d) => d.day === IN)!;
    expect(inDay).toMatchObject({ version: VERSION });
    const open = c.days.find((d) => d.day === OPEN_DAY)!;
    expect(open).toMatchObject({ version: null, unclassified_day: 2 });
    expect(c.classified_days).toBe(1);
    expect(c.unclassified_days).toBe(c.window.days - 1);
    expect(c.versions).toEqual([{ version: VERSION, first_day: IN, last_day: IN, days: 1 }]);
    expect(c.notes.map((n) => n.code)).toContain('days_unclassified');

    // `counted` is the summary's views for the same query, to the row.
    const summary = await readVendorPerformance(t.db, {
      vendorId: V,
      mode: 'operator',
      query: {},
      now: NOW,
    });
    const views =
      ('current' in summary.totals.profile_views ? summary.totals.profile_views.current : 0) +
      summary.totals.product_views.current +
      summary.totals.pair_views.current;
    expect(c.reasons[0]!.rows).toBe(views);
  });

  it('sums to the candidates and matches the summary on the shared-pair seed too', async () => {
    await seedMix();
    const c = await composition();
    const summary = await readVendorPerformance(t.db, {
      vendorId: V,
      mode: 'operator',
      query: {},
      now: NOW,
    });
    const views =
      ('current' in summary.totals.profile_views ? summary.totals.profile_views.current : 0) +
      summary.totals.product_views.current +
      summary.totals.pair_views.current;
    expect(c.reasons.find((r) => r.reason === 'counted')!.rows).toBe(views);
  });

  it('says which days its unclassified-days note counts, apart from the calendar days', async () => {
    const clean = { userAgentHash: 'visitor', cfAsn: 64500 };
    const human = await w.view(IN, { productId: P1, ...clean });
    await classify(t, human, 'browser_with_human_evidence', VERSION);
    await w.views(2, OPEN_DAY, { productId: P2, ...clean });
    const c = await composition();
    // The body counts calendar days: one classified, the rest not.
    expect(c.classified_days).toBe(1);
    expect(c.unclassified_days).toBe(c.window.days - 1);
    // The note counts days with counted views: two had views, one of them unclassified.
    const n = c.notes.find((x) => x.code === 'days_unclassified');
    expect(n?.params).toEqual({ days: 1, days_with_views: 2 });
    expect(n?.message).toMatch(/^1 of the 2 days with counted views /);
  });

  it('keeps the note and the body apart when no day is classified', async () => {
    const clean = { userAgentHash: 'visitor', cfAsn: 64500 };
    await w.view(IN, { productId: P1, ...clean });
    await w.view(OPEN_DAY, { productId: P1, ...clean });
    const c = await composition();
    expect(c.classified_days).toBe(0);
    expect(c.unclassified_days).toBe(c.window.days);
    const n = c.notes.find((x) => x.code === 'days_unclassified');
    expect(n?.params).toEqual({ days: 2, days_with_views: 2 });
    expect(n?.message).toMatch(/^2 of the 2 days with counted views /);
  });

  it('narrows to a picked product like the summary', async () => {
    const clean = { userAgentHash: 'visitor', cfAsn: 64500 };
    await w.views(3, IN, { productId: P1, ...clean });
    await w.views(2, IN, { productId: P2, ...clean });
    await w.view(IN, { path: '/vendors/:slug', vendorId: V, ...clean });
    const c = await composition({ product: P2 });
    expect(c.candidates).toBe(2);
    expect(c.reasons[0]).toEqual({ reason: 'counted', rows: 2, arrival: 2, spa: 0 });
  });

  it("is 404 for another vendor's product, like the summary", async () => {
    await expect(composition({ product: P3 })).rejects.toMatchObject({ status: 404 });
    await expect(
      readVendorPerformanceComposition(t.db, { vendorId: W, query: { product: P1 }, now: NOW }),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe('the walk', () => {
  it('binds a fixed number of parameters however many products a vendor owns (D1 caps at 100)', () => {
    const many = Array.from({ length: 300 }, (_, i) => `product-${i}`);
    const versions = new Map([[IN, VERSION]]);
    const few = compositionWalkQuery(t.db, { vendorId: V, productIds: [P1] }, versions, IN, IN);
    const lots = compositionWalkQuery(t.db, { vendorId: V, productIds: many }, versions, IN, IN);
    expect(lots.toSQL().params.length).toBe(few.toSQL().params.length);
    expect(lots.toSQL().params.length).toBeLessThan(100);
  });
});

describe('reasonOf', () => {
  it('takes the first test a row fails', () => {
    expect(reasonOf({ internal: 1, ownerVisit: 1, cls: 'identified_automation' })).toBe('internal');
    expect(reasonOf({ internal: 0, ownerVisit: 1, cls: 'suspected_automation' })).toBe(
      'owner_visit',
    );
    expect(reasonOf({ internal: 0, ownerVisit: 0, cls: 'identified_automation' })).toBe(
      'identified_automation',
    );
    expect(reasonOf({ internal: 0, ownerVisit: 0, cls: 'suspected_automation' })).toBe(
      'suspected_automation',
    );
    expect(reasonOf({ internal: 0, ownerVisit: 0, cls: 'unresolved' })).toBe('counted');
    expect(reasonOf({ internal: 0, ownerVisit: 0, cls: null })).toBe('counted');
  });
});
