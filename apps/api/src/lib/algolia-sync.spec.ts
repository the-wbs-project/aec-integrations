/**
 * Unit tests for the AECI-139 incremental sync core — Drizzle/D1 (ADR 0016 /
 * AECI-253). Replaces the fake-Prisma suite: each case seeds REAL rows on the
 * in-memory D1 harness and drives the Algolia batch transport with a FAKE `fetch`
 * (recording every `{requests}` body it receives). That exercises the real
 * membership partition (promoted → upsert, else delete; integration eligible iff
 * BOTH endpoints promoted), the watermark window `(gtIso, lteIso]` over the ISO
 * `updated_at` TEXT, the watermark fence (advance on success, hold on failure),
 * chunk-and-stop, transform-error resilience, and the promote-hook id targeting —
 * against the actual queries, no Prisma, no network.
 */

import { ALGOLIA_BATCH_MAX } from '@aeci/shared/algolia-batch';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  auditLog,
  connectorEvidencedPairs,
  fieldHides,
  fieldOverrides,
  integrations,
  products,
  productVendors,
  statsCache,
  vendors,
} from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { RECORDS_RETURNED_ACTION } from './vendor-handback';
import {
  ALGOLIA_WATERMARK_KEY,
  CONNECTOR_MOVED_AUDIT_ACTION,
  RECORDS_RETURNED_AUDIT_ACTION,
  indexEntity,
  readWatermark,
  runDailySync,
  syncIndexTargets,
  syncPromoteTargets,
  vendorIdsForProducts,
  writeWatermark,
  type AlgoliaSyncFilter,
  type AlgoliaWatermark,
} from './algolia-sync';

const CREDS = { appId: 'APP', apiKey: 'write-key' };
const ENV = 'staging' as const;

// A window wide enough to cover every seeded `updated_at` unless a test overrides it.
const ALL: AlgoliaSyncFilter = {
  type: 'window',
  gtIso: '1970-01-01T00:00:00.000Z',
  lteIso: '2999-01-01T00:00:00.000Z',
};

// Valid UUIDs for any id the record schemas would validate downstream.
const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

// ── Seed helpers ─────────────────────────────────────────────────────────────

async function seedProduct(
  id: string,
  over: Partial<typeof products.$inferInsert> = {},
): Promise<void> {
  await t.db.insert(products).values({
    id,
    slug: id,
    name: `Product ${id}`,
    promotionStatus: 'promoted',
    updatedAt: '2026-06-05T00:00:00.000Z',
    ...over,
  });
}

async function seedVendor(
  id: string,
  over: Partial<typeof vendors.$inferInsert> = {},
): Promise<void> {
  await t.db.insert(vendors).values({
    id,
    slug: id,
    companyName: `Vendor ${id}`,
    promotionStatus: 'promoted',
    updatedAt: '2026-06-05T00:00:00.000Z',
    ...over,
  });
}

async function seedIntegration(
  id: string,
  sourceProductId: string,
  targetProductId: string,
  over: Partial<typeof integrations.$inferInsert> = {},
): Promise<void> {
  await t.db.insert(integrations).values({
    id,
    sourceProductId,
    targetProductId,
    mechanismKind: 'native',
    updatedAt: '2026-06-05T00:00:00.000Z',
    ...over,
  });
}

// ── Fake Algolia batch transport (records each request body) ─────────────────

type BatchCall = {
  url: string;
  body: { requests: Array<{ action: string; body: { objectID: string } }> };
};

function makeFetch(failOn?: (url: string) => boolean) {
  const calls: BatchCall[] = [];
  const fn = vi.fn(async (url: string, init: { body: string }) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (failOn?.(url)) return new Response(JSON.stringify({ message: 'boom' }), { status: 500 });
    return new Response(JSON.stringify({ taskID: 1 }), { status: 200 });
  });
  return { fetchImpl: fn as unknown as typeof fetch, calls };
}

const actionsOf = (call: BatchCall) =>
  call.body.requests.map((r) => `${r.action}:${r.body.objectID}`);

// ── indexEntity: membership partition (products) ─────────────────────────────

describe('indexEntity — products', () => {
  it('upserts promoted rows and deletes non-promoted rows in one batch', async () => {
    await seedProduct('keep', { promotionStatus: 'promoted' });
    await seedProduct('gone', { promotionStatus: 'retracted' });
    await seedProduct('gone-2', { promotionStatus: 'rejected' });
    const { fetchImpl, calls } = makeFetch();

    const result = await indexEntity(t.db, fetchImpl, CREDS, ENV, 'products', ALL);

    expect(result).toMatchObject({
      entity: 'products',
      saved: 1,
      deleted: 2,
      ok: true,
      transformErrors: 0,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://APP.algolia.net/1/indexes/staging_products/batch');
    expect(actionsOf(calls[0]!).sort()).toEqual(
      ['deleteObject:gone', 'deleteObject:gone-2', 'updateObject:keep'].sort(),
    );
  });

  it('is a no-op (no fetch) when nothing changed', async () => {
    const { fetchImpl, calls } = makeFetch();
    const result = await indexEntity(t.db, fetchImpl, CREDS, ENV, 'products', ALL);
    expect(result).toMatchObject({ saved: 0, deleted: 0, ok: true });
    expect(calls).toHaveLength(0);
  });

  it('reports ok:false with the upstream message on a push failure', async () => {
    await seedProduct('p-1');
    const { fetchImpl } = makeFetch(() => true);
    const result = await indexEntity(t.db, fetchImpl, CREDS, ENV, 'products', ALL);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('boom');
  });

  it('chunks at ALGOLIA_BATCH_MAX and stops at the first failed chunk', async () => {
    // ALGOLIA_BATCH_MAX + 1 promoted rows → two chunks; fail only the 2nd call.
    for (let i = 0; i <= ALGOLIA_BATCH_MAX; i++) {
      await seedProduct(u(i), { slug: `p-${i}`, name: `P${i}` });
    }
    let nth = 0;
    const { fetchImpl, calls } = makeFetch(() => ++nth === 2);

    const result = await indexEntity(t.db, fetchImpl, CREDS, ENV, 'products', ALL);

    expect(calls).toHaveLength(2);
    expect(calls[0]!.body.requests).toHaveLength(ALGOLIA_BATCH_MAX);
    expect(calls[1]!.body.requests).toHaveLength(1);
    // First chunk succeeded (counted), second failed → stop, ok:false.
    expect(result.ok).toBe(false);
    expect(result.saved).toBe(ALGOLIA_BATCH_MAX);
    expect(result.error).toBe('boom');
  });
});

// ── indexEntity: window selects only (gtIso, lteIso] ─────────────────────────

describe('indexEntity — watermark window', () => {
  it('pushes only rows whose updated_at is in (gtIso, lteIso]', async () => {
    await seedProduct('before', { updatedAt: '2026-06-01T00:00:00.000Z' }); // == gt → excluded
    await seedProduct('inside', { updatedAt: '2026-06-05T00:00:00.000Z' }); // in window
    await seedProduct('edge', { updatedAt: '2026-06-09T03:00:00.000Z' }); // == lte → included
    await seedProduct('after', { updatedAt: '2026-06-10T00:00:00.000Z' }); // > lte → excluded
    const { fetchImpl, calls } = makeFetch();

    const result = await indexEntity(t.db, fetchImpl, CREDS, ENV, 'products', {
      type: 'window',
      gtIso: '2026-06-01T00:00:00.000Z',
      lteIso: '2026-06-09T03:00:00.000Z',
    });

    expect(result.saved).toBe(2);
    expect(actionsOf(calls[0]!).sort()).toEqual(
      ['updateObject:edge', 'updateObject:inside'].sort(),
    );
  });
});

// ── indexEntity: a value hide set or cleared in the window (AECI-1238) ───────

describe('indexEntity — value hides in the window (AECI-1238)', () => {
  const W: AlgoliaSyncFilter = {
    type: 'window',
    gtIso: '2026-06-01T00:00:00.000Z',
    lteIso: '2026-06-09T00:00:00.000Z',
  };
  const OUTSIDE = '2026-05-01T00:00:00.000Z';
  const INSIDE = '2026-06-05T00:00:00.000Z';
  const hide = (
    id: number,
    entityType: string,
    entityId: string,
    field: string,
    over: Partial<typeof fieldHides.$inferInsert> = {},
  ) =>
    t.db.insert(fieldHides).values({
      id: u(id),
      entityType,
      entityId,
      field,
      reason: 'A public source disputes it.',
      sourceUrl: 'https://example.test/source',
      receivedAt: '2026-05-01',
      setAt: OUTSIDE,
      ...over,
    });
  type Body = { objectID: string; description?: string | null; mechanism_name?: string | null };
  const bodies = (call: BatchCall) => call.body.requests.map((r) => r.body as Body);

  it('re-pushes a record whose hide was set or cleared in the window, though updated_at is old', async () => {
    // A hide and an admin clear never move updated_at, so the window must see them.
    await seedProduct('hidden', { updatedAt: OUTSIDE, description: 'Disputed.' });
    await seedProduct('cleared', { updatedAt: OUTSIDE, description: 'Stands.' });
    await seedProduct('old-hide', { updatedAt: OUTSIDE, description: 'Old.' });
    await seedProduct('untouched', { updatedAt: OUTSIDE });
    await hide(1, 'product', 'hidden', 'description', { setAt: INSIDE });
    await hide(2, 'product', 'cleared', 'description', {
      clearedAt: INSIDE,
      clearKind: 'restored',
    });
    await hide(3, 'product', 'old-hide', 'description');
    const { fetchImpl, calls } = makeFetch();

    const result = await indexEntity(t.db, fetchImpl, CREDS, ENV, 'products', W);

    expect(result).toMatchObject({ saved: 2, ok: true });
    const byId = new Map(bodies(calls[0]!).map((b) => [b.objectID, b]));
    expect([...byId.keys()].sort()).toEqual(['cleared', 'hidden']);
    expect(byId.get('hidden')!.description).toBeNull();
    expect(byId.get('cleared')!.description).toBe('Stands.');
  });

  it('does the same for a company, an integration and an evidenced pair', async () => {
    await seedVendor('v', { updatedAt: OUTSIDE });
    await hide(4, 'vendor', 'v', 'description', { setAt: INSIDE });
    await seedProduct('a', { updatedAt: OUTSIDE });
    await seedProduct('b', { updatedAt: OUTSIDE });
    await seedProduct('conn', { updatedAt: OUTSIDE, productRole: 'connector' });
    await seedIntegration('edge', 'a', 'b', { updatedAt: OUTSIDE, mechanismName: 'Disputed' });
    await hide(5, 'integration', 'edge', 'mechanism_name', { setAt: INSIDE });
    await t.db.insert(connectorEvidencedPairs).values({
      id: 'pair',
      productAId: 'a',
      productBId: 'b',
      connectorProductId: 'conn',
      mechanismName: 'Disputed too',
      updatedAt: OUTSIDE,
    });
    await hide(6, 'connector_evidenced_pair', 'pair', 'mechanism_name', { setAt: INSIDE });

    const vendorsRun = makeFetch();
    expect(await indexEntity(t.db, vendorsRun.fetchImpl, CREDS, ENV, 'vendors', W)).toMatchObject({
      saved: 1,
    });
    expect(bodies(vendorsRun.calls[0]!).map((b) => b.objectID)).toEqual(['v']);

    const edges = makeFetch();
    expect(await indexEntity(t.db, edges.fetchImpl, CREDS, ENV, 'integrations', W)).toMatchObject({
      saved: 2,
    });
    const pushed = bodies(edges.calls[0]!);
    expect(pushed.map((b) => b.objectID).sort()).toEqual(['edge', 'pair']);
    expect(pushed.every((b) => b.mechanism_name === null)).toBe(true);
  });
});

// ── indexEntity: a connector whose delivered set changed (AECI-2090) ─────────

describe('indexEntity — connected products in the window (AECI-2090)', () => {
  const W: AlgoliaSyncFilter = {
    type: 'window',
    gtIso: '2026-06-01T00:00:00.000Z',
    lteIso: '2026-06-09T00:00:00.000Z',
  };
  const OUTSIDE = '2026-05-01T00:00:00.000Z';
  const INSIDE = '2026-06-05T00:00:00.000Z';
  type Body = { objectID: string; connected_product_names?: string[] };
  const bodies = (call: BatchCall) => call.body.requests.map((r) => r.body as Body);

  it('re-pushes a connector when an endpoint or a delivered row changed, though its updated_at is old', async () => {
    // Endpoints: 'renamed' was edited in the window; the rest were not.
    await seedProduct('a-old', { updatedAt: OUTSIDE, name: 'Old Endpoint' });
    await seedProduct('b-renamed', { updatedAt: INSIDE, name: 'Renamed Endpoint' });
    await seedProduct('c-old', { updatedAt: OUTSIDE, name: 'Other Endpoint' });
    await seedProduct('d-old', { updatedAt: OUTSIDE, name: 'Fourth Endpoint' });
    // Three connectors, none edited in the window.
    await seedProduct('conn-pair', { updatedAt: OUTSIDE, productRole: 'connector' });
    await seedProduct('conn-edge', { updatedAt: OUTSIDE, productRole: 'connector' });
    await seedProduct('conn-quiet', { updatedAt: OUTSIDE, productRole: 'connector' });
    // A pair whose endpoint was renamed in the window.
    await t.db.insert(connectorEvidencedPairs).values({
      id: 'pair',
      productAId: 'a-old',
      productBId: 'b-renamed',
      connectorProductId: 'conn-pair',
      updatedAt: OUTSIDE,
    });
    // An integrations row retired in the window, with a connector that is not an endpoint.
    await seedIntegration('edge', 'a-old', 'c-old', {
      poweredByProductId: 'conn-edge',
      retiredAt: INSIDE,
      updatedAt: INSIDE,
    });
    // Nothing about this one moved.
    await seedIntegration('quiet', 'c-old', 'd-old', {
      poweredByProductId: 'conn-quiet',
      updatedAt: OUTSIDE,
    });
    const { fetchImpl, calls } = makeFetch();

    await indexEntity(t.db, fetchImpl, CREDS, ENV, 'products', W);

    const byId = new Map(bodies(calls[0]!).map((b) => [b.objectID, b]));
    expect([...byId.keys()].sort()).toEqual(['b-renamed', 'conn-edge', 'conn-pair']);
    expect(byId.get('conn-pair')!.connected_product_names).toEqual([
      'Old Endpoint',
      'Renamed Endpoint',
    ]);
    // The retired row is no longer live, so the re-push drops its names.
    expect(byId.get('conn-edge')!.connected_product_names).toEqual([]);
  });

  it('re-pushes a connector an edge moved away from, though no row points at it any more', async () => {
    await seedProduct('a-old', { updatedAt: OUTSIDE, name: 'Old Endpoint' });
    await seedProduct('c-old', { updatedAt: OUTSIDE, name: 'Other Endpoint' });
    await seedProduct('conn-left', { updatedAt: OUTSIDE, productRole: 'connector' });
    await seedProduct('conn-left-long-ago', { updatedAt: OUTSIDE, productRole: 'connector' });
    await seedProduct('conn-new', { updatedAt: OUTSIDE, productRole: 'connector' });
    // The edge now belongs to `conn-new`, stamped before the window so only the
    // audit arm can select `conn-left`.
    await seedIntegration('moved', 'a-old', 'c-old', {
      poweredByProductId: 'conn-new',
      updatedAt: OUTSIDE,
    });
    const moved = (id: string, productId: string, createdAt: string) => ({
      id,
      actorType: 'system',
      action: CONNECTOR_MOVED_AUDIT_ACTION,
      entityType: 'integration',
      entityId: 'moved',
      productId,
      createdAt,
    });
    await t.db
      .insert(auditLog)
      .values([
        moved('al-in', 'conn-left', INSIDE),
        moved('al-out', 'conn-left-long-ago', OUTSIDE),
      ]);
    // Another action naming a product in the window does not count.
    await t.db.insert(auditLog).values({
      ...moved('al-other', 'conn-new', INSIDE),
      action: 'integration.updated',
    });
    const { fetchImpl, calls } = makeFetch();

    await indexEntity(t.db, fetchImpl, CREDS, ENV, 'products', W);

    const byId = new Map(bodies(calls[0]!).map((b) => [b.objectID, b]));
    expect([...byId.keys()]).toEqual(['conn-left']);
    expect(byId.get('conn-left')!.connected_product_names).toEqual([]);
  });
});

// ── indexEntity: the company-facts display rule (AECI-1635) ──────────────────

describe('indexEntity — company facts follow the display rule (AECI-1635)', () => {
  const W: AlgoliaSyncFilter = {
    type: 'window',
    gtIso: '2026-06-01T00:00:00.000Z',
    lteIso: '2026-06-09T00:00:00.000Z',
  };
  const OUTSIDE = '2026-05-01T00:00:00.000Z';
  const INSIDE = '2026-06-05T00:00:00.000Z';
  type Body = { objectID: string; headquarters?: string | null };
  const bodies = (call: BatchCall) => call.body.requests.map((r) => r.body as Body);

  it('keys the window arm on the action the return writes', () => {
    expect(RECORDS_RETURNED_AUDIT_ACTION).toBe(RECORDS_RETURNED_ACTION);
  });

  it('re-pushes a vendor whose records returned to AECi in the window, though updated_at is old', async () => {
    // The return clears owned_at and leaves updated_at alone.
    await seedVendor('returned', { updatedAt: OUTSIDE, headquarters: 'Vendor-set City' });
    await seedVendor('returned-long-ago', { updatedAt: OUTSIDE, headquarters: 'Old City' });
    await seedVendor('untouched', { updatedAt: OUTSIDE });
    const audit = (id: number, entityId: string, createdAt: string) => ({
      id: u(id),
      actorType: 'admin',
      action: RECORDS_RETURNED_ACTION,
      entityType: 'vendor',
      entityId,
      createdAt,
    });
    await t.db
      .insert(auditLog)
      .values([audit(70, 'returned', INSIDE), audit(71, 'returned-long-ago', OUTSIDE)]);
    // Another action on the vendor in the window does not count.
    await t.db.insert(auditLog).values({
      ...audit(72, 'untouched', INSIDE),
      action: 'vendor.updated',
    });
    const { fetchImpl, calls } = makeFetch();

    const result = await indexEntity(t.db, fetchImpl, CREDS, ENV, 'vendors', W);

    expect(result).toMatchObject({ saved: 1, ok: true });
    const pushed = bodies(calls[0]!);
    expect(pushed.map((b) => b.objectID)).toEqual(['returned']);
    expect(pushed[0]!.headquarters).toBeNull();
  });

  it('indexes an unsourced value a still-true AECi correction stands behind', async () => {
    await seedVendor('corrected', { updatedAt: INSIDE, headquarters: 'Boston, MA' });
    await seedVendor('stale', { updatedAt: INSIDE, headquarters: 'Moved On' });
    const correction = (id: number, entityId: string, value: string) => ({
      id: u(id),
      entityType: 'vendor',
      entityId,
      field: 'headquarters',
      value,
      reason: 'R',
      sourceUrl: 'https://registry.example',
      setAt: INSIDE,
    });
    await t.db
      .insert(fieldOverrides)
      .values([correction(80, 'corrected', 'Boston, MA'), correction(81, 'stale', 'Was Here')]);
    const { fetchImpl, calls } = makeFetch();

    await indexEntity(t.db, fetchImpl, CREDS, ENV, 'vendors', W);

    const byId = new Map(bodies(calls[0]!).map((b) => [b.objectID, b]));
    expect(byId.get('corrected')!.headquarters).toBe('Boston, MA');
    expect(byId.get('stale')!.headquarters).toBeNull();
  });
});

// ── indexEntity: membership partition (integrations) ─────────────────────────

describe('indexEntity — integrations', () => {
  it('upserts eligible (both endpoints promoted) and deletes ineligible', async () => {
    // keep: both endpoints promoted. gone: target NOT promoted → ineligible.
    await seedProduct('src', { promotionStatus: 'promoted' });
    await seedProduct('tgt-promoted', { promotionStatus: 'promoted' });
    await seedProduct('tgt-pending', { promotionStatus: 'pending' });
    await seedIntegration('keep', 'src', 'tgt-promoted');
    await seedIntegration('gone', 'src', 'tgt-pending');
    const { fetchImpl, calls } = makeFetch();

    const result = await indexEntity(t.db, fetchImpl, CREDS, ENV, 'integrations', ALL);

    expect(result).toMatchObject({ entity: 'integrations', saved: 1, deleted: 1, ok: true });
    expect(calls[0]!.url).toBe('https://APP.algolia.net/1/indexes/staging_integrations/batch');
    expect(actionsOf(calls[0]!).sort()).toEqual(['deleteObject:gone', 'updateObject:keep'].sort());
  });

  it('deletes an integration when EITHER endpoint is not promoted (source unpromoted)', async () => {
    await seedProduct('src-pending', { promotionStatus: 'pending' });
    await seedProduct('tgt', { promotionStatus: 'promoted' });
    await seedIntegration('gone', 'src-pending', 'tgt');
    const { fetchImpl, calls } = makeFetch();

    const result = await indexEntity(t.db, fetchImpl, CREDS, ENV, 'integrations', ALL);
    expect(result).toMatchObject({ saved: 0, deleted: 1, ok: true });
    expect(actionsOf(calls[0]!)).toEqual(['deleteObject:gone']);
  });

  it('skips (and counts) a row whose transform throws — never wedges the run', async () => {
    await seedProduct('src', { promotionStatus: 'promoted' });
    await seedProduct('tgt', { promotionStatus: 'promoted' });
    await seedIntegration('good', 'src', 'tgt', { mechanismKind: 'native' });
    // The DB CHECK guards a bad mechanism_kind on INSERT/UPDATE, so seed a valid
    // row and corrupt the column with the CHECK dropped — this plants the exact
    // data-integrity violation the transform's fail-loud branch exists to catch, and
    // drives it through the real query path. Dropping it changes the schema, so the
    // harness clones a fresh database for the next test.
    await seedIntegration('bad', 'src', 'tgt', { mechanismKind: 'webhook' });
    await t.exec('ALTER TABLE integrations DROP CONSTRAINT integrations_mechanism_kind_check');
    await t.run(`UPDATE integrations SET mechanism_kind = 'telepathy' WHERE id = ?`, 'bad');
    const { fetchImpl, calls } = makeFetch();

    const result = await indexEntity(t.db, fetchImpl, CREDS, ENV, 'integrations', ALL);

    expect(result).toMatchObject({ saved: 1, transformErrors: 1, ok: true });
    expect(calls[0]!.body.requests.map((r) => r.body.objectID)).toEqual(['good']);
  });
});

// ── runDailySync: watermark fence + window ───────────────────────────────────

describe('runDailySync', () => {
  const NOW = new Date('2026-06-09T03:00:00.000Z');
  const PRIOR: AlgoliaWatermark = {
    products: '2026-06-01T00:00:00.000Z',
    vendors: '2026-06-01T00:00:00.000Z',
    integrations: '2026-06-01T00:00:00.000Z',
  };

  async function seedWatermark(value: AlgoliaWatermark): Promise<void> {
    await t.db
      .insert(statsCache)
      .values({ key: ALGOLIA_WATERMARK_KEY, value, computedAt: '2026-06-01T00:00:00.000Z' });
  }
  const readBack = () =>
    t.db.query.statsCache.findFirst({ where: eq(statsCache.key, ALGOLIA_WATERMARK_KEY) });

  it('windows each entity by [prior, cutoff] and advances every watermark on success', async () => {
    await seedWatermark(PRIOR);
    // In-window vs out-of-window product: only the in-window one should sync.
    await seedProduct('fresh', { updatedAt: '2026-06-05T00:00:00.000Z' });
    await seedProduct('stale', { updatedAt: '2026-05-01T00:00:00.000Z' }); // ≤ prior → excluded
    await seedVendor('v-1', { updatedAt: '2026-06-05T00:00:00.000Z' });
    const { fetchImpl, calls } = makeFetch();

    const result = await runDailySync(t.db, fetchImpl, CREDS, ENV, NOW);

    expect(result.cutoff).toBe('2026-06-09T03:00:00.000Z');
    // Only 'fresh' was in the product window.
    const productCall = calls.find((c) => c.url.includes('staging_products'))!;
    expect(actionsOf(productCall)).toEqual(['updateObject:fresh']);

    const value = (await readBack())!.value as AlgoliaWatermark;
    expect(value).toEqual({
      products: '2026-06-09T03:00:00.000Z',
      vendors: '2026-06-09T03:00:00.000Z',
      integrations: '2026-06-09T03:00:00.000Z',
    });
  });

  it('holds the watermark of an entity whose push failed (others advance)', async () => {
    await seedWatermark(PRIOR);
    await seedProduct('p-1');
    await seedVendor('v-1');
    // Only the vendors index push fails.
    const { fetchImpl } = makeFetch((url) => url.includes('staging_vendors'));

    await runDailySync(t.db, fetchImpl, CREDS, ENV, NOW);

    const value = (await readBack())!.value as AlgoliaWatermark;
    expect(value).toEqual({
      products: '2026-06-09T03:00:00.000Z',
      vendors: '2026-06-01T00:00:00.000Z', // held for retry
      integrations: '2026-06-09T03:00:00.000Z',
    });
  });

  it('treats a missing watermark row as epoch (self-healing full sweep)', async () => {
    // No stats_cache row seeded → epoch gt → an old row still falls in the window.
    await seedProduct('ancient', { updatedAt: '2000-01-01T00:00:00.000Z' });
    const { fetchImpl, calls } = makeFetch();

    await runDailySync(t.db, fetchImpl, CREDS, ENV, NOW);

    const productCall = calls.find((c) => c.url.includes('staging_products'))!;
    expect(actionsOf(productCall)).toEqual(['updateObject:ancient']);
    // And the watermark row is created at the cutoff.
    const value = (await readBack())!.value as AlgoliaWatermark;
    expect(value.products).toBe('2026-06-09T03:00:00.000Z');
  });
});

// ── readWatermark / writeWatermark round-trip ────────────────────────────────

describe('watermark persistence', () => {
  it('readWatermark defaults every entity to epoch when no row exists', async () => {
    const wm = await readWatermark(t.db);
    expect(wm).toEqual({
      products: '1970-01-01T00:00:00.000Z',
      vendors: '1970-01-01T00:00:00.000Z',
      integrations: '1970-01-01T00:00:00.000Z',
    });
  });

  it('writeWatermark round-trips through the stats_cache singleton (insert then update)', async () => {
    const first: AlgoliaWatermark = {
      products: '2026-06-01T00:00:00.000Z',
      vendors: '2026-06-02T00:00:00.000Z',
      integrations: '2026-06-03T00:00:00.000Z',
    };
    await writeWatermark(t.db, first, new Date('2026-06-09T03:00:00.000Z'));
    expect(await readWatermark(t.db)).toEqual(first);

    // Re-write upserts the same singleton row (onConflictDoUpdate), not a second.
    const second: AlgoliaWatermark = { ...first, products: '2026-06-08T00:00:00.000Z' };
    await writeWatermark(t.db, second, new Date('2026-06-10T03:00:00.000Z'));
    expect(await readWatermark(t.db)).toEqual(second);

    const rows = await t.db.select().from(statsCache);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.computedAt).toBe('2026-06-10T03:00:00.000Z');
  });
});

// ── syncPromoteTargets: id-scoped, skips empty entities ──────────────────────

describe('syncPromoteTargets', () => {
  it('indexes the touched product + vendors by id and skips empty integrations', async () => {
    await seedProduct('p-1');
    await seedProduct('p-other'); // present but NOT a target → must not be pushed
    await seedVendor('v-1');
    const { fetchImpl, calls } = makeFetch();

    const results = await syncPromoteTargets(t.db, fetchImpl, CREDS, ENV, {
      product: { id: 'p-1' },
      vendors: [{ id: 'v-1' }],
      integrations: [],
    });

    expect(results.map((r) => r.entity)).toEqual(['products', 'vendors']);
    expect(calls.map((c) => c.url)).toEqual([
      'https://APP.algolia.net/1/indexes/staging_products/batch',
      'https://APP.algolia.net/1/indexes/staging_vendors/batch',
    ]);
    // Only the targeted product id was indexed (id filter, not the whole table).
    const productCall = calls.find((c) => c.url.includes('staging_products'))!;
    expect(actionsOf(productCall)).toEqual(['updateObject:p-1']);
  });

  it('returns no results when the promote touched nothing indexable', async () => {
    const { fetchImpl, calls } = makeFetch();
    const results = await syncPromoteTargets(t.db, fetchImpl, CREDS, ENV, {
      product: null,
      vendors: [],
      integrations: [],
    });
    expect(results).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

// ── AECI-1897: the vendors of an edge's products re-index too ────────────────
//
// The vendor `integration_count` is reach: every live edge touching the vendor's
// products. So an edge write moves the count of every endpoint's vendor, not only
// the owner's, and the by-id syncs must re-index them all.

describe('endpoint vendors join the vendor targets (AECI-1897)', () => {
  async function seedTwoVendors(): Promise<void> {
    await seedVendor('v-owner');
    await seedVendor('v-partner');
    await seedVendor('v-bystander');
    await seedProduct('p-owner');
    await seedProduct('p-partner');
    await seedProduct('p-bystander');
    await t.db.insert(productVendors).values([
      { productId: 'p-owner', vendorId: 'v-owner' },
      { productId: 'p-partner', vendorId: 'v-partner' },
      { productId: 'p-bystander', vendorId: 'v-bystander' },
    ]);
  }

  const vendorCallIds = (calls: BatchCall[]) =>
    calls
      .filter((c) => c.url.includes('staging_vendors'))
      .flatMap((c) => c.body.requests.map((r) => r.body.objectID))
      .sort();

  it('vendorIdsForProducts reads by id and by slug, deduplicated', async () => {
    await seedTwoVendors();
    expect(await vendorIdsForProducts(t.db, { ids: ['p-owner', 'p-partner', 'p-owner'] })).toEqual([
      'v-owner',
      'v-partner',
    ]);
    expect(await vendorIdsForProducts(t.db, { slugs: ['p-partner'] })).toEqual(['v-partner']);
    expect(await vendorIdsForProducts(t.db, {})).toEqual([]);
  });

  it('syncIndexTargets re-indexes the owner and the partner endpoint vendor, in one request', async () => {
    await seedTwoVendors();
    await seedIntegration('i-1', 'p-owner', 'p-partner', { builtByVendorId: 'v-owner' });
    const { fetchImpl, calls } = makeFetch();

    const results = await syncIndexTargets(t.db, fetchImpl, CREDS, ENV, {
      integrations: ['i-1'],
      products: ['p-owner', 'p-partner'],
      vendors: ['v-owner'],
      vendorsOfProducts: ['p-owner', 'p-partner'],
    });

    expect(results.every((r) => r.ok)).toBe(true);
    expect(calls.filter((c) => c.url.includes('staging_vendors'))).toHaveLength(1);
    expect(vendorCallIds(calls)).toEqual(['v-owner', 'v-partner']);
  });

  it('syncIndexTargets without vendorsOfProducts indexes only the named vendors', async () => {
    await seedTwoVendors();
    const { fetchImpl, calls } = makeFetch();
    await syncIndexTargets(t.db, fetchImpl, CREDS, ENV, {
      integrations: [],
      products: [],
      vendors: ['v-owner'],
    });
    expect(vendorCallIds(calls)).toEqual(['v-owner']);
  });

  it('syncPromoteTargets adds the vendors of the edge product slugs', async () => {
    await seedTwoVendors();
    const { fetchImpl, calls } = makeFetch();
    await syncPromoteTargets(t.db, fetchImpl, CREDS, ENV, {
      product: { id: 'p-owner' },
      vendors: [{ id: 'v-owner' }],
      integrations: [],
      vendorsOfProductSlugs: ['p-owner', 'p-partner'],
    });
    expect(vendorCallIds(calls)).toEqual(['v-owner', 'v-partner']);
  });

  it('splits a long vendor list into chunks under the D1 bound-parameter cap', async () => {
    const ids = Array.from({ length: 85 }, (_, i) => `v-${String(i).padStart(3, '0')}`);
    for (const id of ids) await seedVendor(id);
    const { fetchImpl, calls } = makeFetch();
    const results = await syncIndexTargets(t.db, fetchImpl, CREDS, ENV, {
      integrations: [],
      products: [],
      vendors: ids,
    });
    expect(results.map((r) => r.entity)).toEqual(['vendors', 'vendors']);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(vendorCallIds(calls)).toEqual(ids);
  });

  it('a failed lookup still re-indexes the named vendors and reports the failure', async () => {
    await seedTwoVendors();
    const { fetchImpl, calls } = makeFetch();
    const broken = new Proxy(t.db, {
      get(target, key, receiver) {
        if (key === 'selectDistinct') {
          return () => {
            throw new Error('d1 down');
          };
        }
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    const results = await syncIndexTargets(broken, fetchImpl, CREDS, ENV, {
      integrations: [],
      products: [],
      vendors: ['v-owner'],
      vendorsOfProducts: ['p-partner'],
    });
    expect(vendorCallIds(calls)).toEqual(['v-owner']);
    const failed = results.filter((r) => !r.ok);
    expect(failed).toHaveLength(1);
    expect(failed[0]?.entity).toBe('vendors');
    expect(failed[0]?.error).toContain('d1 down');
  });
});
