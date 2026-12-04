/**
 * The digest's summary reads (AECI-2364), against the in-memory D1 harness so
 * the real window arithmetic and SQL run.
 *
 * Reported day 2026-12-02. The 24h window is 12-02. The 7d window is
 * 11-26..12-02, with 11-19..11-25 as its prior. The 30d window is
 * 11-03..12-02, with 10-04..11-02 as its prior.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Db } from '../db/client';
import { listingRequests, pageViews, products, profiles } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  CLASS_SERIES_CHUNK_DAYS,
  collectDigestSummary,
  readClassSeriesChunked,
  sumClassWindows,
  summaryBounds,
  summaryMethodSeams,
  summaryTelemetrySeams,
  readDegradedTelemetryDays,
} from './digest-summary';

const DAY = '2026-12-02';
const NOW = new Date('2026-12-03T05:00:00.000Z');

describe('summaryBounds', () => {
  it('ends every window at the start of the day after the reported day', () => {
    const b = summaryBounds(DAY);
    expect(b[1]).toEqual({
      start: '2026-12-02T00:00:00.000Z',
      priorStart: '2026-12-01T00:00:00.000Z',
      end: '2026-12-03T00:00:00.000Z',
    });
    expect(b[7].start).toBe('2026-11-26T00:00:00.000Z');
    expect(b[7].priorStart).toBe('2026-11-19T00:00:00.000Z');
    expect(b[30].start).toBe('2026-11-03T00:00:00.000Z');
    expect(b[30].priorStart).toBe('2026-10-04T00:00:00.000Z');
  });
});

describe('sumClassWindows', () => {
  it('sums each window and counts the days that were not classified', () => {
    const perDay = new Map([
      ['2026-12-02', { version: 'v1', views: { unresolved: 5 } }],
      ['2026-11-30', { version: 'v1', views: { unresolved: 3 } }],
      ['2026-11-20', { version: 'v1', views: { unresolved: 7 } }],
    ]);
    const r = sumClassWindows(perDay, DAY, 'unresolved');
    expect(r.counts[1]).toEqual({ current: 5, prior: 0 });
    expect(r.counts[7]).toEqual({ current: 8, prior: 7 });
    expect(r.counts[30]).toEqual({ current: 15, prior: 0 });
    expect(r.unclassifiedDays).toEqual({ 1: 0, 7: 5, 30: 27 });
    expect(r.comparable).toEqual({ 1: false, 7: false, 30: false });
  });

  const fullDays = (from: number, version: (i: number) => string) =>
    new Map(
      Array.from({ length: 60 }, (_, i) => {
        const d = new Date(Date.parse('2026-12-02T00:00:00Z') - (i + from) * 86_400_000);
        return [d.toISOString().slice(0, 10), { version: version(i), views: { unresolved: 1 } }];
      }),
    );

  it('is comparable only when both windows are classified on one version', () => {
    expect(
      sumClassWindows(
        fullDays(0, () => 'v1'),
        DAY,
        'unresolved',
      ).comparable,
    ).toEqual({
      1: true,
      7: true,
      30: true,
    });
    // The version changed 20 days ago: inside the 30d pair, outside the 24h and 7d pairs.
    const seam = sumClassWindows(
      fullDays(0, (i) => (i < 20 ? 'v2' : 'v1')),
      DAY,
      'unresolved',
    );
    expect(seam.comparable).toEqual({ 1: true, 7: true, 30: false });
  });

  it('is not comparable when only a PRIOR day is missing', () => {
    const perDay = fullDays(0, () => 'v1');
    perDay.delete('2026-11-24');
    const r = sumClassWindows(perDay, DAY, 'unresolved');
    expect(r.unclassifiedDays[7]).toBe(0);
    expect(r.comparable[7]).toBe(false);
    expect(r.comparable[1]).toBe(true);
  });
});

describe('summaryTelemetrySeams', () => {
  it('flags each window whose two periods hold a degraded day', () => {
    expect(summaryTelemetrySeams(new Set(['2026-11-22']), DAY)).toEqual({
      1: false,
      7: true,
      30: true,
    });
    expect(summaryTelemetrySeams(new Set(), DAY)).toEqual({ 1: false, 7: false, 30: false });
  });

  it('treats an unread coverage as unknown, so no arrow is trusted', () => {
    expect(summaryTelemetrySeams(null, DAY)).toEqual({ 1: true, 7: true, 30: true });
  });
});

describe('summaryMethodSeams', () => {
  const change = (at: string, arrivalsComparable: boolean) => ({
    at,
    tier: 'production' as const,
    sha: 'x',
    issue: 'AECI-0',
    summary: 's',
    arrivalsComparable,
  });

  it('flags each window whose current or prior period holds a not-comparable change', () => {
    const r = summaryMethodSeams('production', DAY, [change('2026-11-21T10:00:00.000Z', false)]);
    expect(r).toEqual({ 1: false, 7: true, 30: true });
  });

  it('ignores a comparable change and another tier', () => {
    expect(
      summaryMethodSeams('production', DAY, [change('2026-12-02T10:00:00.000Z', true)]),
    ).toEqual({ 1: false, 7: false, 30: false });
    expect(summaryMethodSeams('staging', DAY, [change('2026-12-02T10:00:00.000Z', false)])).toEqual(
      { 1: false, 7: false, 30: false },
    );
  });
});

describe('collectDigestSummary', () => {
  let t: TestDb;
  beforeEach(async () => {
    t = await makeTestDb();
  });
  afterEach(() => t.dispose());

  it('counts first-promoted products, never a product promote has not shown', async () => {
    await t.db.insert(products).values([
      { id: 'a', slug: 'a', name: 'A', promotedAt: '2026-12-02T08:00:00.000Z' },
      { id: 'b', slug: 'b', name: 'B', promotedAt: '2026-11-28T08:00:00.000Z' },
      { id: 'c', slug: 'c', name: 'C', promotedAt: '2026-11-22T08:00:00.000Z' },
      { id: 'd', slug: 'd', name: 'D', promotedAt: '2026-10-10T08:00:00.000Z' },
      // Promoted today, after the reported day: not counted anywhere.
      { id: 'e', slug: 'e', name: 'E', promotedAt: '2026-12-03T01:00:00.000Z' },
      // Never promoted, though created inside the window.
      { id: 'f', slug: 'f', name: 'F', createdAt: '2026-12-02T08:00:00.000Z' },
    ]);
    const s = await collectDigestSummary(t.db, DAY, NOW);
    expect(s.counts?.newProducts).toEqual({
      1: { current: 1, prior: 0 },
      7: { current: 2, prior: 1 },
      30: { current: 3, prior: 1 },
    });
  });

  it('counts listing requests and sign-ups by when they were created', async () => {
    const req = (createdAt: string) => ({
      listingName: 'X',
      website: 'https://x.example.com',
      submitterEmail: 'x@example.com',
      createdAt,
    });
    await t.db
      .insert(listingRequests)
      .values([req('2026-12-02T10:00:00.000Z'), req('2026-12-01T10:00:00.000Z')]);
    await t.db.insert(profiles).values([{ id: 'u1', createdAt: '2026-11-27T09:00:00.000Z' }]);
    const s = await collectDigestSummary(t.db, DAY, NOW);
    expect(s.counts?.listingRequests[1]).toEqual({ current: 1, prior: 1 });
    expect(s.counts?.listingRequests[7]).toEqual({ current: 2, prior: 0 });
    expect(s.counts?.newSignUps[7]).toEqual({ current: 1, prior: 0 });
    expect(s.counts?.newSignUps[1]).toEqual({ current: 0, prior: 0 });
  });

  it("counts Googlebot only: not Search Console's inspection tool, not people", async () => {
    await t.db.insert(pageViews).values([
      { path: '/a', isBot: true, botName: 'Googlebot', createdAt: '2026-12-02T10:00:00.000Z' },
      { path: '/b', isBot: true, botName: 'Googlebot', createdAt: '2026-12-02T11:00:00.000Z' },
      {
        path: '/c',
        isBot: true,
        botName: 'Google-InspectionTool',
        createdAt: '2026-12-02T12:00:00.000Z',
      },
      { path: '/d', isBot: true, botName: 'Bingbot', createdAt: '2026-12-02T12:00:00.000Z' },
      { path: '/e', createdAt: '2026-12-02T12:00:00.000Z' },
    ]);
    const s = await collectDigestSummary(t.db, DAY, NOW);
    expect(s.counts?.googleCrawls[1]).toEqual({ current: 2, prior: 0 });
  });

  it('sums the stored classes into the windows', async () => {
    const classify = async (createdAt: string, cls: string) => {
      const [row] = await t.db
        .insert(pageViews)
        .values({ path: '/x', createdAt, userAgentHash: 'ua', cfAsn: 7713 })
        .returning({ id: pageViews.id });
      const day = createdAt.slice(0, 10);
      t.raw
        .prepare(
          `INSERT INTO page_view_classifications
             (page_view_id, class, reason_codes, classifier_version, evaluated_at,
              evidence_from, evidence_to, view_day, created_at)
           VALUES (?, ?, '[]', 'v1', ?, ?, ?, ?, ?)`,
        )
        .run(row!.id, cls, createdAt, createdAt, createdAt, day, createdAt);
    };
    await classify('2026-12-02T10:00:00.000Z', 'browser_with_human_evidence');
    await classify('2026-12-02T11:00:00.000Z', 'browser_with_human_evidence');
    await classify('2026-12-02T12:00:00.000Z', 'unresolved');
    await classify('2026-11-28T12:00:00.000Z', 'browser_with_human_evidence');
    await classify('2026-11-28T13:00:00.000Z', 'identified_automation');
    const s = await collectDigestSummary(t.db, DAY, NOW);
    expect(s.classes?.likelyPeople.counts[1].current).toBe(2);
    expect(s.classes?.likelyPeople.counts[7].current).toBe(3);
    expect(s.classes?.unclear.counts[7].current).toBe(1);
    // Two classified days in the 7d window, so five are missing.
    expect(s.classes?.likelyPeople.unclassifiedDays[7]).toBe(5);
  });

  it('reads the queues, with open listing requests older than two days', async () => {
    const req = (createdAt: string, status = 'open') => ({
      listingName: 'X',
      website: 'https://x.example.com',
      submitterEmail: 'x@example.com',
      createdAt,
      status,
    });
    await t.db
      .insert(listingRequests)
      .values([
        req('2026-12-02T10:00:00.000Z'),
        req('2026-11-29T10:00:00.000Z'),
        req('2026-11-20T10:00:00.000Z', 'resolved'),
      ]);
    const s = await collectDigestSummary(t.db, DAY, NOW);
    expect(s.queues?.openListingRequests).toBe(2);
    expect(s.queues?.staleListingRequests).toBe(1);
    expect(s.queues?.pending_reviews).toBe(0);
  });

  it('reads 60 classified days in chunks and merges every day', async () => {
    for (let i = 0; i < 60; i++) {
      const day = new Date(Date.parse('2026-12-02T00:00:00Z') - i * 86_400_000)
        .toISOString()
        .slice(0, 10);
      const at = `${day}T10:00:00.000Z`;
      const [row] = await t.db
        .insert(pageViews)
        .values({ path: '/x', createdAt: at, userAgentHash: 'ua', cfAsn: 7713 })
        .returning({ id: pageViews.id });
      t.raw
        .prepare(
          `INSERT INTO page_view_classifications
             (page_view_id, class, reason_codes, classifier_version, evaluated_at,
              evidence_from, evidence_to, view_day, created_at)
           VALUES (?, 'unresolved', '[]', 'v1', ?, ?, ?, ?, ?)`,
        )
        .run(row!.id, at, at, at, day, at);
    }
    expect(CLASS_SERIES_CHUNK_DAYS).toBeLessThanOrEqual(30);
    const perDay = await readClassSeriesChunked(t.db, '2026-10-04', DAY);
    expect(perDay.size).toBe(60);
    const s = await collectDigestSummary(t.db, DAY, NOW);
    expect(s.classes?.unclear.counts[30]).toEqual({ current: 30, prior: 30 });
    expect(s.classes?.unclear.comparable).toEqual({ 1: true, 7: true, 30: true });
  });

  it('finds the days whose arrivals mostly lacked a network', async () => {
    const arrival = (createdAt: string, cfAsn: number | null) => ({
      path: '/',
      navigation: 'arrival',
      createdAt,
      cfAsn,
    });
    await t.db.insert(pageViews).values([
      arrival('2026-11-30T10:00:00.000Z', null),
      arrival('2026-11-30T11:00:00.000Z', null),
      arrival('2026-12-01T10:00:00.000Z', 7713),
      arrival('2026-12-01T11:00:00.000Z', 7713),
      // A non-arrival row with no ASN does not count.
      { path: '/x', createdAt: '2026-12-02T10:00:00.000Z', cfAsn: null },
    ]);
    expect([...(await readDegradedTelemetryDays(t.db, DAY))]).toEqual(['2026-11-30']);
  });

  it('turns every failed part into null, and never throws', async () => {
    const broken = {
      select: () => {
        throw new Error('D1 down');
      },
      batch: () => {
        throw new Error('D1 down');
      },
    } as unknown as Db;
    await expect(collectDigestSummary(broken, DAY, NOW)).resolves.toEqual({
      dayLabel: DAY,
      methodSeam: { 1: false, 7: false, 30: false },
      telemetrySeam: { 1: true, 7: true, 30: true },
      counts: null,
      classes: null,
      queues: null,
    });
  });
});
