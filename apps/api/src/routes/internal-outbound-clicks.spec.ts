/**
 * AECI-940: `POST /api/internal/outbound-clicks/day` against the in-memory D1 harness,
 * through the real sub-router. PostHog is the one mock, so the heartbeat can be read.
 *
 *   - **Auth.** A missing or wrong token is a 401 and never reaches D1. An unset
 *     `OUTBOUND_CLICKS_INGEST_TOKEN` fails closed.
 *   - **Bounds.** Bad JSON 400, a body over the byte cap 413, an invalid row 400, more
 *     rows than the row cap 400, an impossible date 400, today or a day before the first
 *     click day 400.
 *   - **Replace and ledger.** A post stores the rows and the ledger row; a second post
 *     of the day replaces both; an empty day is a ledgered zero; a row naming an id the
 *     catalog does not hold is dropped and its clicks counted `unresolved`; a truncated
 *     day is stored and ledgered `truncated`.
 *   - **Heartbeat.** `aeci.outbound_clicks.ingest{outcome:ok}` on every stored day.
 */

import { OUTBOUND_CLICKS_MAX_ROWS_PER_DAY, type OutboundClickRow } from '@aeci/shared';
import { asc } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { outboundClickDaily, outboundClickPulls, products, vendors } from '../db/schema';
import type { Env } from '../env';
import { submitMetricsBatch } from '../posthog';
import { makeTestDb, type TestDb } from '../test/d1';
import { fakeExecutionContext } from '../test/helpers';
import {
  MAX_BODY_BYTES,
  OUTBOUND_CLICKS_INGEST_METRIC,
  createOutboundClicksIngestRouter,
} from './internal-outbound-clicks';

vi.mock('../posthog', () => ({
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
  submitDistribution: vi.fn(),
  submitGauge: vi.fn(),
  submitMetricsBatch: vi.fn(),
}));

const TOKEN = 'ingest-token-0123456789abcdef';
const ENV = { ENV: 'production', OUTBOUND_CLICKS_INGEST_TOKEN: TOKEN } as unknown as Env;
const NOW = new Date('2026-12-16T02:25:00.000Z');
const PATH = '/api/internal/outbound-clicks/day';

const V = 'a0000000-0000-4000-8000-000000000001';
const W = 'a0000000-0000-4000-8000-000000000002';
const P1 = 'b0000000-0000-4000-8000-000000000001';
const P2 = 'b0000000-0000-4000-8000-000000000002';
const GONE = 'c0000000-0000-4000-8000-000000000009';

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  vi.mocked(submitMetricsBatch).mockClear();
  await t.db.insert(vendors).values([
    { id: V, slug: 'vee', companyName: 'Vee' },
    { id: W, slug: 'dub', companyName: 'Dub' },
  ]);
  await t.db.insert(products).values([
    { id: P1, slug: 'p-one', name: 'One', promotionStatus: 'promoted' },
    { id: P2, slug: 'p-two', name: 'Two', promotionStatus: 'promoted' },
  ]);
});
afterEach(() => t.dispose());

async function post(
  body: unknown,
  opts: { env?: Env; token?: string | null; raw?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const token = opts.token === undefined ? TOKEN : opts.token;
  if (token !== null) headers['authorization'] = `Bearer ${token}`;
  return createOutboundClicksIngestRouter(t.factory, () => NOW).request(
    PATH,
    { method: 'POST', headers, body: opts.raw ?? JSON.stringify(body) },
    opts.env ?? ENV,
    fakeExecutionContext(),
  );
}

const row = (over: Partial<OutboundClickRow> = {}): OutboundClickRow => ({
  source_entity_type: 'product',
  source_entity_id: P1,
  owner_vendor_id: V,
  link_origin: 'vendor',
  link_purpose: 'website',
  clicks: 3,
  ...over,
});

const day = (d: string, rows: OutboundClickRow[], unattributed = 0) => ({
  day: d,
  rows,
  unattributed,
  source: 'daily' as const,
});

const stored = () =>
  t.db
    .select()
    .from(outboundClickDaily)
    .orderBy(asc(outboundClickDaily.day), asc(outboundClickDaily.sourceKey));
const ledger = () => t.db.select().from(outboundClickPulls).orderBy(asc(outboundClickPulls.day));

describe('auth', () => {
  it('refuses a missing or wrong token before D1', async () => {
    expect((await post(day('2026-12-15', [row()]), { token: null })).status).toBe(401);
    expect((await post(day('2026-12-15', [row()]), { token: 'nope' })).status).toBe(401);
    expect(await ledger()).toEqual([]);
  });

  it('fails closed when the tier holds no token', async () => {
    const env = { ENV: 'staging' } as unknown as Env;
    expect((await post(day('2026-12-15', [row()]), { env })).status).toBe(401);
  });
});

describe('bounds', () => {
  it('answers 400 for a body that is not JSON', async () => {
    const res = await post(null, { raw: '{not json' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'MALFORMED_REQUEST',
    );
  });

  it('answers 413 for a body over the cap, before parsing it', async () => {
    const res = await post(null, { raw: ' '.repeat(MAX_BODY_BYTES + 1) });
    expect(res.status).toBe(413);
  });

  it('refuses a row whose entity id does not match its type, and duplicate rows', async () => {
    expect((await post(day('2026-12-15', [row({ source_entity_id: `${P1}:${P2}` })]))).status).toBe(
      400,
    );
    expect(
      (await post(day('2026-12-15', [row({ source_entity_type: 'pair', source_entity_id: P1 })])))
        .status,
    ).toBe(400);
    // The same pair in both orientations is one key.
    const a = row({ source_entity_type: 'pair', source_entity_id: `${P1}:${P2}` });
    const b = row({ source_entity_type: 'pair', source_entity_id: `${P2}:${P1}` });
    expect((await post(day('2026-12-15', [a, b]))).status).toBe(400);
    expect(await ledger()).toEqual([]);
  });

  it('refuses an impossible calendar date', async () => {
    for (const d of ['2026-11-31', '2026-11-99', '2026-02-30', '2026-13-01']) {
      const res = await post(day(d, []));
      expect(res.status, d).toBe(400);
    }
    expect(await ledger()).toEqual([]);
  });

  it('refuses more rows than the row cap with 400', async () => {
    const rows = Array.from({ length: OUTBOUND_CLICKS_MAX_ROWS_PER_DAY + 1 }, (_, i) =>
      row({ owner_vendor_id: `d0000000-0000-4000-8000-${String(i).padStart(12, '0')}` }),
    );
    expect((await post(day('2026-12-15', rows))).status).toBe(400);
    expect(await ledger()).toEqual([]);
  });

  it('refuses today, a future day and a day before clicks carried their owner', async () => {
    for (const d of ['2026-12-16', '2026-12-17', '2026-10-09']) {
      const res = await post(day(d, []));
      expect(res.status, d).toBe(400);
    }
    expect((await post(day('2026-10-10', []))).status).toBe(200);
  });
});

describe('replace and ledger', () => {
  it('stores the rows, resolves the entity columns, and writes the ledger row', async () => {
    const res = await post(
      day(
        '2026-12-15',
        [
          row(),
          row({
            source_entity_type: 'pair',
            source_entity_id: `${P2}:${P1}`,
            owner_vendor_id: W,
            link_origin: 'aeci',
            link_purpose: 'listing',
            clicks: 2,
          }),
          row({
            source_entity_type: 'vendor',
            source_entity_id: V,
            link_purpose: 'docs',
            clicks: 1,
          }),
        ],
        4,
      ),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      day: '2026-12-15',
      rows: 3,
      clicks: 6,
      unattributed: 4,
      unresolved: 0,
      truncated: false,
      replaced: false,
    });
    const rows = await stored();
    expect(rows).toHaveLength(3);
    const pair = rows.find((r) => r.sourceEntityType === 'pair')!;
    // Canonical order, lower id first, whichever orientation the event carried.
    expect(pair).toMatchObject({
      sourceKey: `${P1}:${P2}`,
      pairProductAId: P1,
      pairProductBId: P2,
      productId: null,
      ownerVendorId: W,
      ownerKey: W,
    });
    expect(rows.find((r) => r.sourceEntityType === 'vendor')).toMatchObject({ vendorId: V });
    expect(await ledger()).toEqual([
      {
        day: '2026-12-15',
        rows: 3,
        clicks: 6,
        unattributed: 4,
        unresolved: 0,
        truncated: false,
        pulledAt: NOW.toISOString(),
        source: 'daily',
      },
    ]);
  });

  it('replaces the day whole on a second post, and leaves other days alone', async () => {
    await post(day('2026-12-14', [row({ clicks: 9 })]));
    await post(day('2026-12-15', [row(), row({ link_purpose: 'docs', clicks: 1 })]));
    const res = await post({ ...day('2026-12-15', [row({ clicks: 5 })]), source: 'manual' });
    expect(((await res.json()) as { replaced: boolean }).replaced).toBe(true);
    const rows = await stored();
    expect(rows.map((r) => [r.day, r.linkPurpose, r.clicks])).toEqual([
      ['2026-12-14', 'website', 9],
      ['2026-12-15', 'website', 5],
    ]);
    expect((await ledger()).map((l) => [l.day, l.clicks, l.source])).toEqual([
      ['2026-12-14', 9, 'daily'],
      ['2026-12-15', 5, 'manual'],
    ]);
  });

  it('ledgers an empty day as a real zero', async () => {
    await post(day('2026-12-15', [row()]));
    await post(day('2026-12-15', []));
    expect(await stored()).toEqual([]);
    expect(await ledger()).toMatchObject([{ day: '2026-12-15', rows: 0, clicks: 0 }]);
  });

  it('drops a row naming an id the catalog does not hold, and counts its clicks unresolved', async () => {
    const res = await post(
      day('2026-12-15', [
        row({ source_entity_id: GONE, clicks: 5 }),
        row({ source_entity_type: 'pair', source_entity_id: `${P1}:${GONE}`, clicks: 7 }),
        row({ owner_vendor_id: GONE, link_purpose: 'docs', clicks: 11 }),
        row({ owner_vendor_id: null, link_origin: 'aeci', link_purpose: 'source', clicks: 2 }),
      ]),
    );
    expect(await res.json()).toMatchObject({ rows: 1, clicks: 2, unresolved: 23 });
    // Only the row whose every id resolves is stored. An owner the event called unknown
    // is not unresolved: '' in the key, NULL column.
    expect(await stored()).toMatchObject([
      { linkPurpose: 'source', ownerKey: '', ownerVendorId: null, clicks: 2 },
    ]);
    expect(await ledger()).toMatchObject([{ rows: 1, clicks: 2, unresolved: 23 }]);
  });

  it('stores a truncated day and records it on the ledger', async () => {
    const res = await post({ ...day('2026-12-15', [row()], 40_000), truncated: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ truncated: true, unattributed: 40_000 });
    expect(await ledger()).toMatchObject([{ day: '2026-12-15', truncated: true }]);
  });

  it('emits the heartbeat on every stored day', async () => {
    await post(day('2026-12-15', [row()]));
    await post({ ...day('2026-12-14', []), source: 'manual' });
    const points = vi.mocked(submitMetricsBatch).mock.calls.map((c) => c[3][0]);
    expect(points).toEqual([
      expect.objectContaining({
        metric: OUTBOUND_CLICKS_INGEST_METRIC,
        tags: ['outcome:ok', 'source:daily'],
      }),
      expect.objectContaining({ tags: ['outcome:ok', 'source:manual'] }),
    ]);
  });

  it('emits nothing for a refused post', async () => {
    await post(day('2026-12-16', []));
    expect(submitMetricsBatch).not.toHaveBeenCalled();
  });
});
