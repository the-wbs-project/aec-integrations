/**
 * AECI-940: the outbound click store. The ledger invariant (a write that stops between
 * batches leaves the day a gap, never partial), the retention prune, the ledger read
 * the data-quality checks use, the two checks, and the fold the Performance report uses.
 * The route is in `routes/internal-outbound-clicks.spec.ts`.
 */

import type { OutboundClickRow } from '@aeci/shared';
import { asc } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { outboundClickDaily, outboundClickPulls, products, vendors } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { CHECKS, runDataQualityChecks } from './data-quality';
import {
  OUTBOUND_CLICKS_STALE_DAYS,
  checkOutboundClicksGaps,
  checkOutboundClicksStale,
  foldOutboundClicks,
  readOutboundClickLedgerState,
  readOutboundClicks,
  writeOutboundClickDay,
  type OutboundClickGroup,
} from './outbound-clicks';

const V = 'a0000000-0000-4000-8000-000000000001';
const W = 'a0000000-0000-4000-8000-000000000002';
const P1 = 'b0000000-0000-4000-8000-000000000001';
const P2 = 'b0000000-0000-4000-8000-000000000002';
const P3 = 'b0000000-0000-4000-8000-000000000003';
const PULLED_AT = '2026-12-16T02:25:00.000Z';

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(vendors).values([
    { id: V, slug: 'vee', companyName: 'Vee' },
    { id: W, slug: 'dub', companyName: 'Dub' },
  ]);
  await t.db.insert(products).values([
    { id: P1, slug: 'p-one', name: 'One', promotionStatus: 'promoted' },
    { id: P2, slug: 'p-two', name: 'Two', promotionStatus: 'promoted' },
    { id: P3, slug: 'p-three', name: 'Three', promotionStatus: 'promoted' },
  ]);
});
afterEach(() => {
  vi.restoreAllMocks();
  t.dispose();
});

const row = (over: Partial<OutboundClickRow> = {}): OutboundClickRow => ({
  source_entity_type: 'product',
  source_entity_id: P1,
  owner_vendor_id: V,
  link_origin: 'vendor',
  link_purpose: 'website',
  clicks: 1,
  ...over,
});

const write = (day: string, rows: OutboundClickRow[], pulledAt = PULLED_AT) =>
  writeOutboundClickDay(t.db, {
    day,
    rows,
    unattributed: 0,
    truncated: false,
    source: 'daily',
    pulledAt,
  });

const ownerId = (i: number) => `d0000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

/** `n` distinct rows, one per owner. The owners are put in the catalog so every row resolves. */
async function manyRows(n: number): Promise<OutboundClickRow[]> {
  const owners = Array.from({ length: n }, (_, i) => ({
    id: ownerId(i),
    slug: `owner-${i}`,
    companyName: `Owner ${i}`,
  }));
  for (let i = 0; i < owners.length; i += 7) {
    await t.db
      .insert(vendors)
      .values(owners.slice(i, i + 7))
      .onConflictDoNothing();
  }
  return owners.map((o) => row({ owner_vendor_id: o.id }));
}

const count = async (table: typeof outboundClickDaily | typeof outboundClickPulls) =>
  (await t.db.select().from(table)).length;

describe('writeOutboundClickDay: the ledger invariant', () => {
  it('splits a big day into batches with the ledger row last', async () => {
    const result = await write('2026-12-15', await manyRows(400));
    // 2 prune + 2 day deletes + ceil(400 / 7) inserts + 1 ledger = 63 statements.
    expect(result).toMatchObject({ rows: 400, clicks: 400, statements: 63, batches: 2 });
    expect(await count(outboundClickDaily)).toBe(400);
    expect(await ledger()).toMatchObject([{ day: '2026-12-15', rows: 400 }]);
  });

  it('leaves the day a gap when the write stops between batches, never a partial figure', async () => {
    await write('2026-12-15', [row({ clicks: 7 })]);
    const real = t.db.$client.exclusive.bind(t.db.$client);
    let calls = 0;
    vi.spyOn(t.db.$client, 'exclusive').mockImplementation(((stmts: Parameters<typeof real>[0]) => {
      calls += 1;
      if (calls === 2) return Promise.reject(new Error('D1 went away'));
      return real(stmts);
    }) as unknown as typeof t.db.batch);

    const big = await manyRows(400);
    await expect(write('2026-12-15', big)).rejects.toThrow('D1 went away');
    // The first batch committed: the old rows and the old ledger row are gone, some new
    // rows are in. With no ledger row the reader treats the day as unavailable.
    expect(await ledger()).toEqual([]);
    const { coverage } = await readOutboundClicks(
      t.db,
      { vendorId: V, productIds: [P1] },
      '2026-12-15',
      '2026-12-15',
    );
    expect(coverage.pulled.has('2026-12-15')).toBe(false);
    const fold = foldOutboundClicks(
      (
        await readOutboundClicks(
          t.db,
          { vendorId: V, productIds: [P1] },
          '2026-12-15',
          '2026-12-15',
        )
      ).rows,
      {
        vendorId: V,
        scopeIds: [P1],
        picked: false,
        currentFrom: '2026-12-15',
        pulled: coverage.pulled,
      },
    );
    expect(fold.deliveredPerDay.size).toBe(0);

    // The next post repairs it whole.
    vi.restoreAllMocks();
    await write('2026-12-15', [row({ clicks: 2 })]);
    expect(await ledger()).toMatchObject([{ day: '2026-12-15', clicks: 2 }]);
    expect(await count(outboundClickDaily)).toBe(1);
  });

  it('prunes days past the 730-day retention, ledger and rows, on every write', async () => {
    await write('2024-12-15', [row()], '2024-12-16T02:00:00.000Z');
    await write('2024-12-16', [row()], '2024-12-17T02:00:00.000Z');
    // 2026-12-16 minus 730 days is 2024-12-16: that day is kept, the one before goes.
    await write('2026-12-15', [row()]);
    expect((await ledger()).map((l) => l.day)).toEqual(['2024-12-16', '2026-12-15']);
    const days = (await t.db.select().from(outboundClickDaily)).map((r) => r.day).sort();
    expect(days).toEqual(['2024-12-16', '2026-12-15']);
  });

  it('drops a row naming an id the catalog does not hold, and counts its clicks as unresolved', async () => {
    const ghost = 'e0000000-0000-4000-8000-000000000009';
    const result = await write('2026-12-15', [
      row({ clicks: 3 }),
      row({ source_entity_id: ghost, clicks: 50 }), // forged product page
      row({ owner_vendor_id: ghost, clicks: 40 }), // forged owner
      row({ source_entity_type: 'vendor', source_entity_id: ghost, clicks: 30 }),
      row({ source_entity_type: 'pair', source_entity_id: `${P1}:${ghost}`, clicks: 20 }),
      row({ link_purpose: 'docs', owner_vendor_id: null, clicks: 2 }), // no owner: kept
    ]);
    expect(result).toMatchObject({ rows: 2, clicks: 5, unresolved: 140, truncated: false });
    expect(await count(outboundClickDaily)).toBe(2);
    expect(await ledger()).toMatchObject([
      { day: '2026-12-15', rows: 2, clicks: 5, unresolved: 140, truncated: false },
    ]);
  });

  it('records a truncated day on the ledger and the read coverage', async () => {
    const result = await writeOutboundClickDay(t.db, {
      day: '2026-12-15',
      rows: [row()],
      unattributed: 900,
      truncated: true,
      source: 'daily',
      pulledAt: PULLED_AT,
    });
    expect(result.truncated).toBe(true);
    expect(await ledger()).toMatchObject([{ truncated: true, unattributed: 900 }]);
    const { coverage } = await readOutboundClicks(
      t.db,
      { vendorId: V, productIds: [P1] },
      '2026-12-14',
      '2026-12-15',
    );
    expect([...coverage.truncated]).toEqual(['2026-12-15']);
  });

  it('keeps the row and its raw key when the catalog row is deleted (SET NULL)', async () => {
    await write('2026-12-15', [row({ source_entity_id: P3, owner_vendor_id: W })]);
    await t.run('DELETE FROM products WHERE id = ?', P3);
    await t.run('DELETE FROM vendors WHERE id = ?', W);
    expect(await t.db.select().from(outboundClickDaily)).toMatchObject([
      { sourceKey: P3, productId: null, ownerKey: W, ownerVendorId: null },
    ]);
  });
});

const ledger = () => t.db.select().from(outboundClickPulls).orderBy(asc(outboundClickPulls.day));

async function ledgerDays(...days: string[]) {
  await t.db.insert(outboundClickPulls).values(
    days.map((day) => ({
      day,
      rows: 0,
      clicks: 0,
      unattributed: 0,
      pulledAt: PULLED_AT,
      source: 'daily' as const,
    })),
  );
}

describe('readOutboundClickLedgerState and the data-quality checks', () => {
  const NOW = new Date('2026-12-16T04:00:00.000Z');

  it('reads nothing on a tier that never received a day', async () => {
    expect(await readOutboundClickLedgerState(t.db, '2026-12-16')).toEqual({
      newest: null,
      oldest: null,
      missing: [],
    });
  });

  it('lists the days missing between the oldest and the newest', async () => {
    await ledgerDays('2026-12-10', '2026-12-11', '2026-12-14', '2026-12-15');
    expect(await readOutboundClickLedgerState(t.db, '2026-12-16')).toEqual({
      newest: '2026-12-15',
      oldest: '2026-12-10',
      missing: ['2026-12-12', '2026-12-13'],
    });
    const gaps = await checkOutboundClicksGaps(t.db, NOW, true);
    expect(gaps.lines).toEqual([
      expect.stringContaining('Day 2026-12-12 has no stored outbound click totals'),
      expect.stringContaining('Day 2026-12-13'),
    ]);
  });

  it('skips a stored day that is not a real calendar day, and one in the future', async () => {
    await ledgerDays('2026-11-31', '2026-11-99', '2026-02-30', '2026-12-14', '2027-01-01');
    expect(await readOutboundClickLedgerState(t.db, '2026-12-16')).toEqual({
      newest: '2026-12-14',
      oldest: '2026-12-14',
      missing: [],
    });
  });

  it('is stale only past the allowance, and an empty ledger is a note, not a finding', async () => {
    expect(OUTBOUND_CLICKS_STALE_DAYS).toBe(2);
    expect(await checkOutboundClicksStale(t.db, NOW, true)).toEqual({
      lines: [],
      note: 'No day stored yet',
    });
    await ledgerDays('2026-12-14');
    expect((await checkOutboundClicksStale(t.db, NOW, true)).lines).toEqual([]);
    const later = new Date('2026-12-17T04:00:00.000Z');
    expect((await checkOutboundClicksStale(t.db, later, true)).lines).toEqual([
      expect.stringContaining('The newest stored outbound click day is 2026-12-14'),
    ]);
  });

  it('skips both checks on a tier without the ingest token', async () => {
    await ledgerDays('2026-11-01', '2026-11-03');
    expect(await checkOutboundClicksStale(t.db, NOW, false)).toMatchObject({
      lines: [],
      skipped: true,
    });
    expect(await checkOutboundClicksGaps(t.db, NOW, false)).toMatchObject({ skipped: true });
  });

  it('registers both at error, and reaches the daily run only when enabled', async () => {
    for (const id of ['outbound_clicks_stale', 'outbound_clicks_gaps']) {
      expect(CHECKS.find((c) => c.id === id)?.severity, id).toBe('error');
    }
    await ledgerDays('2026-12-12', '2026-12-15');
    const on = await runDataQualityChecks({ db: t.db, now: NOW, outboundClicksEnabled: true });
    expect(on.find((r) => r.id === 'outbound_clicks_gaps')?.count).toBe(2);
    expect(on.find((r) => r.id === 'outbound_clicks_stale')?.count).toBe(0);
    const off = await runDataQualityChecks({ db: t.db, now: NOW });
    expect(off.find((r) => r.id === 'outbound_clicks_gaps')).toMatchObject({
      skipped: true,
      count: 0,
    });
  });
});

describe('foldOutboundClicks', () => {
  const g = (over: Partial<OutboundClickGroup>): OutboundClickGroup => ({
    day: '2026-12-15',
    productId: null,
    vendorId: null,
    pairA: null,
    pairB: null,
    ownerVendorId: V,
    linkOrigin: 'vendor',
    clicks: 1,
    ...over,
  });
  const pulled = new Set(['2026-12-01', '2026-12-15']);
  const base = {
    vendorId: V,
    scopeIds: [P1, P2],
    picked: false,
    currentFrom: '2026-12-10',
    pulled,
  };

  it('counts delivered clicks from the scope pages, per day and per product', () => {
    const fold = foldOutboundClicks(
      [
        g({ productId: P1, clicks: 3 }),
        g({ productId: P1, day: '2026-12-01', clicks: 2 }),
        g({ productId: P1, ownerVendorId: W, clicks: 5 }), // another vendor's link
        g({ productId: P3, clicks: 7 }), // not this vendor's product page
        g({ vendorId: V, clicks: 1 }), // the profile
        g({ vendorId: W, clicks: 4 }), // another vendor's profile
        g({ productId: P1, day: '2026-12-14', clicks: 9 }), // a day with no ledger row
      ],
      base,
    );
    expect([...fold.deliveredPerDay]).toEqual([
      ['2026-12-15', 4],
      ['2026-12-01', 2],
    ]);
    expect(fold.productDelivered.get(P1)).toEqual({ cur: 3, prev: 2 });
    expect(fold.productDelivered.has(P3)).toBe(false);
  });

  it('leaves the profile out when a product is picked', () => {
    const fold = foldOutboundClicks([g({ vendorId: V, clicks: 1 })], { ...base, picked: true });
    expect(fold.deliveredPerDay.size).toBe(0);
  });

  it('puts each pair click in one §3.2 bucket', () => {
    const pair = { pairA: P1, pairB: P3 };
    const fold = foldOutboundClicks(
      [
        g({ ...pair, clicks: 2 }), // to you
        g({ ...pair, ownerVendorId: W, linkOrigin: 'aeci', clicks: 3 }), // shared
        g({ ...pair, ownerVendorId: W, linkOrigin: 'vendor', clicks: 4 }), // elsewhere
        g({ ...pair, ownerVendorId: null, linkOrigin: 'vendor', clicks: 1 }), // elsewhere
        g({ ...pair, day: '2026-12-01', clicks: 6 }), // previous window
      ],
      base,
    );
    expect(fold.pairBuckets.get(`${P1}:${P3}`)).toEqual({
      a: P1,
      b: P3,
      cur: { to_you: 2, shared: 3, elsewhere: 5 },
      prev: { to_you: 6, shared: 0, elsewhere: 0 },
    });
    expect(fold.deliveredPerDay.get('2026-12-15')).toBe(2);
  });

  it('skips a pair row with a side the catalog lost', () => {
    const fold = foldOutboundClicks([g({ pairA: P1, pairB: null, clicks: 2 })], base);
    expect(fold.pairBuckets.size).toBe(0);
    // Still delivered from a page in scope.
    expect(fold.deliveredPerDay.get('2026-12-15')).toBe(2);
  });
});
