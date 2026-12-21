/**
 * Unit tests for the daily operator analytics digest (AECI-526):
 *   - `dailyWindows` — the prior-complete-UTC-day windowing (+ delta baseline).
 *   - `collectAnalyticsMetrics` — the D1 aggregation, exercised against the in-memory
 *     D1 harness so the real Drizzle SQL (window range, product join, top-N) runs.
 *   - `buildAnalyticsDigest` — the pure formatter: the AECI-2364 summary table and
 *     "Needs you" list.
 *
 * AECI-1460 removed the residual, the automation exclusion and the PostHog lines.
 * The tables now filter by the classification record, which the D1 block below
 * exercises against real `page_view_classifications` rows.
 */

import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { pageViews, products, profiles, reviews } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { automationClassFilterForDay } from './admin-classification';
import {
  arrivalTelemetryDegraded,
  buildAnalyticsDigest,
  buildWeeklyDigest,
  collectAnalyticsMetrics,
  computeDelta,
  dailyWindows,
  windowsForDay,
  type AnalyticsMetrics,
} from './analytics-digest';
import type { DigestSummary } from './digest-summary';
import type { ArrivalCfCoverage } from './arrival-coverage';

/** A day whose arrival network telemetry arrived intact — the state every
 *  formatter fixture below assumes unless it is testing the other one. */
const HEALTHY_COVERAGE: ArrivalCfCoverage = { arrivals: 900, arrivalsWithAsn: 900, coverage: 1 };

/** The AECI-868 shape: arrivals landed, none of them carried a network. */
const BLIND_COVERAGE: ArrivalCfCoverage = { arrivals: 2736, arrivalsWithAsn: 0, coverage: 0 };

describe('windowsForDay (AECI-574 — the arbitrary-day window the panel shares)', () => {
  it('produces the same window `dailyWindows` does for the day it reports', () => {
    const now = new Date('2026-07-24T12:00:00.000Z');
    // The panel reports any UTC day through this function; if it ever diverged
    // from the cron's own arithmetic, the digest-parity criterion would silently
    // hold for yesterday and fail for every other day.
    expect(windowsForDay(dailyWindows(now).dayLabel)).toEqual(dailyWindows(now));
  });

  it('crosses a month boundary correctly', () => {
    expect(windowsForDay('2026-07-01')).toEqual({
      startIso: '2026-07-01T00:00:00.000Z',
      endIso: '2026-07-02T00:00:00.000Z',
      priorStartIso: '2026-06-30T00:00:00.000Z',
      dayLabel: '2026-07-01',
    });
  });
});

describe('computeDelta (AECI-574 — the structured form of deltaText)', () => {
  it('reports the diff and a signed percentage', () => {
    expect(computeDelta({ day: 512, prior: 400 })).toEqual({
      current: 512,
      prior: 400,
      diff: 112,
      pct: 28,
    });
    expect(computeDelta({ day: 42, prior: 45 })).toEqual({
      current: 42,
      prior: 45,
      diff: -3,
      pct: -7,
    });
  });

  it('omits the percentage when the prior period was 0 — division would be meaningless', () => {
    expect(computeDelta({ day: 5, prior: 0 })).toEqual({
      current: 5,
      prior: 0,
      diff: 5,
      pct: null,
    });
  });

  it('reports no change as a real zero, never -0', () => {
    expect(computeDelta({ day: 7, prior: 7 })).toEqual({
      current: 7,
      prior: 7,
      diff: 0,
      pct: 0,
    });
    // A drop too small to round to a whole percent would otherwise produce `-0`,
    // which serializes as 0 but fails a strict equality assertion.
    expect(Object.is(computeDelta({ day: 999, prior: 1000 }).pct, 0)).toBe(true);
  });
});

describe('dailyWindows', () => {
  it('reports the prior complete UTC day plus the day before it', () => {
    const w = dailyWindows(new Date('2026-07-24T12:00:00.000Z'));
    expect(w).toEqual({
      startIso: '2026-07-23T00:00:00.000Z',
      endIso: '2026-07-24T00:00:00.000Z',
      priorStartIso: '2026-07-22T00:00:00.000Z',
      dayLabel: '2026-07-23',
    });
  });

  it('crosses a month boundary correctly', () => {
    const w = dailyWindows(new Date('2026-08-01T12:00:00.000Z'));
    expect(w.dayLabel).toBe('2026-07-31');
    expect(w.startIso).toBe('2026-07-31T00:00:00.000Z');
    expect(w.endIso).toBe('2026-08-01T00:00:00.000Z');
    expect(w.priorStartIso).toBe('2026-07-30T00:00:00.000Z');
  });
});

describe('collectAnalyticsMetrics', () => {
  let t: TestDb;
  beforeEach(async () => {
    t = await makeTestDb();
  });
  afterEach(() => t.dispose());

  // Reported day = 2026-07-23; prior day = 2026-07-22.
  const window = dailyWindows(new Date('2026-07-24T12:00:00.000Z'));

  it('aggregates page views, top products, sign-ins, and moderation depth over the window', async () => {
    await t.db.insert(products).values([
      { id: 'p1', slug: 'p1', name: 'P1' },
      { id: 'p2', slug: 'p2', name: 'P2' },
    ]);
    await t.db.insert(pageViews).values([
      // reported day (07-23): p1×2, p2×1, one non-product view → 4 views, top = p1(2), p2(1)
      { path: '/products/p1', productId: 'p1', createdAt: '2026-07-23T10:00:00.000Z' },
      { path: '/products/p1', productId: 'p1', createdAt: '2026-07-23T11:00:00.000Z' },
      { path: '/products/p2', productId: 'p2', createdAt: '2026-07-23T12:00:00.000Z' },
      { path: '/', createdAt: '2026-07-23T13:00:00.000Z' },
      // prior day (07-22): 2 views
      { path: '/products/p1', productId: 'p1', createdAt: '2026-07-22T10:00:00.000Z' },
      { path: '/', createdAt: '2026-07-22T11:00:00.000Z' },
      // outside both windows (today) — must not be counted
      { path: '/', createdAt: '2026-07-24T09:00:00.000Z' },
    ]);
    await t.db.insert(profiles).values([
      { id: 'u1', createdAt: '2026-07-23T09:00:00.000Z' }, // new today
      { id: 'u2', createdAt: '2026-07-23T18:00:00.000Z' }, // new today
      { id: 'u3', createdAt: '2026-07-22T09:00:00.000Z' }, // new prior day
      { id: 'u4', createdAt: '2026-07-01T09:00:00.000Z' }, // older
    ]);
    const review = (id: string, status: string) => ({
      id,
      productId: 'p1',
      ratingOverall: 5,
      ratingOnboarding: 5,
      title: 't',
      body: 'b',
      status,
      createdAt: '2026-07-23T10:00:00.000Z',
    });
    await t.db
      .insert(reviews)
      .values([review('r1', 'pending'), review('r2', 'pending'), review('r3', 'approved')]);

    const m = await collectAnalyticsMetrics(t.db, window);

    // Rows seeded without `is_bot` are NULL → count as human (`is_bot IS NOT 1`).
    expect(m.pageViews).toEqual({ day: 4, prior: 2 });
    expect(m.botPageViews).toEqual({ day: 0, prior: 0 });
    expect(m.botActivity).toEqual([]);
    // Rows seeded without `referrer_source` are NULL → excluded from the breakdown.
    expect(m.referrers).toEqual([]);
    expect(m.newUsers).toEqual({ day: 2, prior: 1 });
    expect(m.totalUsers).toBe(4);
    expect(m.pendingModeration).toBe(2);
    expect(m.topProducts).toEqual([
      { name: 'P1', slug: 'p1', views: 2 },
      { name: 'P2', slug: 'p2', views: 1 },
    ]);
  });

  it('splits human vs bot page views and groups crawler activity by bot_name', async () => {
    await t.db.insert(products).values([{ id: 'p1', slug: 'p1', name: 'P1' }]);
    await t.db.insert(pageViews).values([
      // reported day (07-23): 2 human views (one on p1), 3 bot views (two Googlebot on p1, one Bingbot)
      {
        path: '/products/p1',
        productId: 'p1',
        isBot: false,
        createdAt: '2026-07-23T10:00:00.000Z',
      },
      { path: '/', isBot: false, createdAt: '2026-07-23T11:00:00.000Z' },
      {
        path: '/products/p1',
        productId: 'p1',
        isBot: true,
        botName: 'Googlebot',
        createdAt: '2026-07-23T12:00:00.000Z',
      },
      {
        path: '/products/p1',
        productId: 'p1',
        isBot: true,
        botName: 'Googlebot',
        createdAt: '2026-07-23T12:05:00.000Z',
      },
      { path: '/', isBot: true, botName: 'Bingbot', createdAt: '2026-07-23T13:00:00.000Z' },
      // prior day (07-22): 1 human, 1 bot
      { path: '/', isBot: false, createdAt: '2026-07-22T10:00:00.000Z' },
      { path: '/', isBot: true, botName: 'Bingbot', createdAt: '2026-07-22T11:00:00.000Z' },
    ]);

    const m = await collectAnalyticsMetrics(t.db, window);

    expect(m.pageViews).toEqual({ day: 2, prior: 1 });
    expect(m.botPageViews).toEqual({ day: 3, prior: 1 });
    // Bot views on p1 are excluded from "most viewed products" → p1 has 1 human view.
    expect(m.topProducts).toEqual([{ name: 'P1', slug: 'p1', views: 1 }]);
    expect(m.botActivity).toEqual([
      { name: 'Googlebot', crawls: 2 },
      { name: 'Bingbot', crawls: 1 },
    ]);
  });

  it('breaks down HUMAN traffic sources by referrer_source, excluding bots and nulls', async () => {
    await t.db.insert(pageViews).values([
      // reported day humans with a source
      {
        path: '/',
        isBot: false,
        referrerSource: 'LinkedIn',
        createdAt: '2026-07-23T10:00:00.000Z',
      },
      {
        path: '/',
        isBot: false,
        referrerSource: 'LinkedIn',
        createdAt: '2026-07-23T10:05:00.000Z',
      },
      { path: '/', isBot: false, referrerSource: 'Google', createdAt: '2026-07-23T11:00:00.000Z' },
      { path: '/', isBot: false, referrerSource: 'Direct', createdAt: '2026-07-23T12:00:00.000Z' },
      // a bot with a source — excluded from the human breakdown
      {
        path: '/',
        isBot: true,
        botName: 'Googlebot',
        referrerSource: 'Google',
        createdAt: '2026-07-23T12:30:00.000Z',
      },
      // a human without a source (pre-classifier row) — excluded (null)
      { path: '/', isBot: false, createdAt: '2026-07-23T13:00:00.000Z' },
    ]);

    const m = await collectAnalyticsMetrics(t.db, window);

    expect(m.referrers).toEqual([
      { source: 'LinkedIn', views: 2 },
      // A count tie reads A to Z (AECI-1243).
      { source: 'Direct', views: 1 },
      { source: 'Google', views: 1 },
    ]);
  });

  it('breaks a count tie A to Z on top products and bot activity (AECI-1243)', async () => {
    // Ids sort opposite to names, so a tie left to the group order fails this.
    await t.db.insert(products).values([
      { id: 'p1', slug: 'zoho', name: 'Zoho' },
      { id: 'p2', slug: 'acumatica', name: 'acumatica' },
      { id: 'p3', slug: 'buildertrend', name: 'Buildertrend' },
    ]);
    const human = (productId: string, minute: number) => ({
      path: `/products/${productId}`,
      productId,
      createdAt: `2026-07-23T10:${String(minute).padStart(2, '0')}:00.000Z`,
    });
    const bot = (botName: string, minute: number) => ({
      path: '/',
      isBot: true,
      botName,
      createdAt: `2026-07-23T11:${String(minute).padStart(2, '0')}:00.000Z`,
    });
    await t.db
      .insert(pageViews)
      .values([
        human('p1', 1),
        human('p2', 2),
        human('p3', 3),
        human('p3', 4),
        bot('bingbot', 1),
        bot('Applebot', 2),
        bot('Zbot', 3),
      ]);

    const m = await collectAnalyticsMetrics(t.db, window);

    expect(m.topProducts.map((p) => p.slug)).toEqual(['buildertrend', 'acumatica', 'zoho']);
    expect(m.botActivity.map((b) => b.name)).toEqual(['Applebot', 'bingbot', 'Zbot']);
  });

  // AECI-575 / ADMIN_PANEL_SPEC §9.6 — the read-side half. The tracker no longer
  // writes these rows, but the ones already in the table must stop counting too,
  // or every pre-fix day stays inflated relative to every post-fix day.
  it('excludes operator-only paths (/admin/*, /account) from every page_views read', async () => {
    await t.db.insert(products).values([{ id: 'p1', slug: 'p1', name: 'P1' }]);
    await t.db.insert(pageViews).values([
      // Real traffic on the reported day: 2 human views, 1 of them on p1.
      {
        path: '/products/p1',
        productId: 'p1',
        isBot: false,
        referrerSource: 'Google',
        createdAt: '2026-07-23T10:00:00.000Z',
      },
      { path: '/', isBot: false, referrerSource: 'Direct', createdAt: '2026-07-23T11:00:00.000Z' },
      // Historical operator navigation — must not count anywhere.
      {
        path: '/admin',
        isBot: false,
        referrerSource: 'Direct',
        createdAt: '2026-07-23T12:00:00.000Z',
      },
      {
        path: '/admin/reviews',
        isBot: false,
        referrerSource: 'Direct',
        createdAt: '2026-07-23T12:05:00.000Z',
      },
      {
        path: '/admin/traffic/breakdown',
        isBot: false,
        referrerSource: 'Direct',
        createdAt: '2026-07-23T12:10:00.000Z',
      },
      {
        path: '/account',
        isBot: false,
        referrerSource: 'Direct',
        createdAt: '2026-07-23T12:15:00.000Z',
      },
      // An admin row that somehow carries a product id (a stale client) — still out.
      {
        path: '/admin/reviews',
        productId: 'p1',
        isBot: false,
        createdAt: '2026-07-23T12:20:00.000Z',
      },
      // A crawler that wandered onto an admin path — excluded from crawler activity too.
      {
        path: '/admin/reviews',
        isBot: true,
        botName: 'Googlebot',
        createdAt: '2026-07-23T12:25:00.000Z',
      },
      // Prior day: 1 real view + 1 admin view.
      { path: '/', isBot: false, createdAt: '2026-07-22T10:00:00.000Z' },
      { path: '/admin/requests', isBot: false, createdAt: '2026-07-22T11:00:00.000Z' },
      // Public paths that merely share a prefix must keep counting.
      {
        path: '/administrators',
        isBot: false,
        referrerSource: 'Google',
        createdAt: '2026-07-23T14:00:00.000Z',
      },
      { path: '/products/admin-tool', isBot: false, createdAt: '2026-07-23T14:05:00.000Z' },
    ]);

    const m = await collectAnalyticsMetrics(t.db, window);

    // 2 real + 2 prefix look-alikes; the 5 human admin/account rows are gone.
    expect(m.pageViews).toEqual({ day: 4, prior: 1 });
    expect(m.botPageViews).toEqual({ day: 0, prior: 0 });
    expect(m.botActivity).toEqual([]);
    expect(m.topProducts).toEqual([{ name: 'P1', slug: 'p1', views: 1 }]);
    // Ranked, not tied — the 4 excluded `Direct` admin rows would have topped this.
    expect(m.referrers).toEqual([
      { source: 'Google', views: 2 },
      { source: 'Direct', views: 1 },
    ]);
  });

  it('excludes operator SESSIONS on public paths (§13 D13), keeping NULL as a visitor', async () => {
    // The half `/admin/*` cannot see: the operator checking their own work on the
    // public site. Nothing about the path, referrer, or network distinguishes
    // these rows — only `is_operator`.
    await t.db.insert(products).values([{ id: 'p1', slug: 'p1', name: 'P1' }]);
    await t.db.insert(pageViews).values([
      // Real visitor traffic on the reported day.
      {
        path: '/products/p1',
        productId: 'p1',
        isBot: false,
        referrerSource: 'Google',
        isOperator: false,
        createdAt: '2026-07-23T10:00:00.000Z',
      },
      // Pre-D13 rows: `is_operator` is NULL and must keep reading as a visitor, so
      // history does not shift under a column it never had.
      { path: '/', isBot: false, referrerSource: 'Direct', createdAt: '2026-07-23T10:30:00.000Z' },
      // The operator, on ordinary public pages, indistinguishable but for the flag.
      {
        path: '/products/p1',
        productId: 'p1',
        isBot: false,
        referrerSource: 'Direct',
        isOperator: true,
        createdAt: '2026-07-23T11:00:00.000Z',
      },
      {
        path: '/',
        isBot: false,
        referrerSource: 'Direct',
        isOperator: true,
        createdAt: '2026-07-23T11:05:00.000Z',
      },
      // Prior day: 1 visitor, 1 operator.
      { path: '/', isBot: false, isOperator: false, createdAt: '2026-07-22T10:00:00.000Z' },
      { path: '/', isBot: false, isOperator: true, createdAt: '2026-07-22T11:00:00.000Z' },
    ]);

    const m = await collectAnalyticsMetrics(t.db, window);

    expect(m.pageViews).toEqual({ day: 2, prior: 1 });
    // The operator's product view would otherwise double P1's count.
    expect(m.topProducts).toEqual([{ name: 'P1', slug: 'p1', views: 1 }]);
    // `Direct` is the bucket operator traffic inflates hardest — both of the
    // operator's rows classified Direct, only the NULL-flagged visitor survives.
    expect(m.referrers).toEqual([
      { source: 'Direct', views: 1 },
      { source: 'Google', views: 1 },
    ]);
  });

  it('recovers the rows a LAPSED operator session left unflagged (AECI-683)', async () => {
    // A replay of production 2026-08-26. The operator's second browser hash on
    // AS23700 was `is_operator = 1` early, went dark for 105 minutes while the
    // access token sat expired, then came back flagged. `resolveVisitorSession`
    // treats a token expired past its grace window as not the operator, so the middle burst is
    // indistinguishable from a visitor on the row itself — only the pair
    // identifies it.
    await t.db.insert(products).values([{ id: 'p1', slug: 'p1', name: 'P1' }]);
    const operatorRow = (createdAt: string, isOperator: boolean | null) => ({
      path: '/products/p1',
      productId: 'p1',
      isBot: false,
      referrerSource: 'Direct',
      userAgentHash: 'd37ac4d2',
      cfAsn: 23700,
      isOperator,
      createdAt,
    });
    await t.db.insert(pageViews).values([
      operatorRow('2026-07-23T02:48:00.000Z', true), // anchor, before the lapse
      operatorRow('2026-07-23T05:46:00.000Z', false), // the leak
      operatorRow('2026-07-23T06:30:00.000Z', false), // the leak
      operatorRow('2026-07-23T07:28:00.000Z', false), // the leak (ended on /auth/login)
      operatorRow('2026-07-23T07:33:00.000Z', true), // anchor, after the lapse
      // A real visitor, same day, different browser and network.
      {
        path: '/products/p1',
        productId: 'p1',
        isBot: false,
        referrerSource: 'Google',
        userAgentHash: 'visitor-ua',
        cfAsn: 7922,
        isOperator: false,
        createdAt: '2026-07-23T09:00:00.000Z',
      },
    ]);

    const m = await collectAnalyticsMetrics(t.db, window);

    // Before AECI-683 this read 4: the visitor plus three leaked operator views.
    expect(m.pageViews.day).toBe(1);
    expect(m.operatorLeakViews).toBe(3);
    // And the leak is what put the operator's own product at the top of the table.
    expect(m.topProducts).toEqual([{ name: 'P1', slug: 'p1', views: 1 }]);
  });

  it('narrows the pair by ASN: the same browser hash elsewhere is a real visitor', async () => {
    // The measured reason this is a PAIR and not a UA hash. Hash `d37ac4d2` spans
    // six ASNs across five countries in production — it is a browser BUILD, shared
    // with strangers. Flagging the hash outright deletes real people in four
    // countries (`operator-pairs.sql`).
    const row = (cfAsn: number, isOperator: boolean, createdAt: string) => ({
      path: '/',
      isBot: false,
      userAgentHash: 'd37ac4d2',
      cfAsn,
      isOperator,
      createdAt,
    });
    await t.db.insert(pageViews).values([
      row(23700, true, '2026-07-23T02:00:00.000Z'), // the operator's own network
      row(23700, false, '2026-07-23T03:00:00.000Z'), // their lapsed row → excluded
      row(3320, false, '2026-07-23T04:00:00.000Z'), // a stranger on the same build
      row(701, false, '2026-07-23T05:00:00.000Z'), // and another
    ]);

    const m = await collectAnalyticsMetrics(t.db, window);
    expect(m.pageViews.day).toBe(2);
    expect(m.operatorLeakViews).toBe(1);
  });

  it('keeps rows with a NULL hash or ASN, which a naive NOT(a=? AND b=?) would drop', async () => {
    // Three-valued logic is the trap here. `NOT (hash = 'x' AND asn = 23700)`
    // evaluates to NULL when `hash` is NULL and the ASN matches, and a WHERE
    // clause drops a NULL row. `NOT EXISTS` keeps it, which is the correct
    // reading: an unidentifiable row is not evidence of anything.
    await t.db.insert(pageViews).values([
      {
        path: '/',
        isBot: false,
        userAgentHash: 'd37ac4d2',
        cfAsn: 23700,
        isOperator: true,
        createdAt: '2026-07-23T02:00:00.000Z',
      },
      // No hash, matching ASN.
      { path: '/', isBot: false, cfAsn: 23700, createdAt: '2026-07-23T03:00:00.000Z' },
      // Matching hash, no ASN.
      { path: '/', isBot: false, userAgentHash: 'd37ac4d2', createdAt: '2026-07-23T04:00:00.000Z' },
      // Neither.
      { path: '/', isBot: false, createdAt: '2026-07-23T05:00:00.000Z' },
    ]);

    const m = await collectAnalyticsMetrics(t.db, window);
    expect(m.pageViews.day).toBe(3);
    expect(m.operatorLeakViews).toBe(0);
  });

  it('stops reaching at OPERATOR_PAIR_LOOKBACK_DAYS', async () => {
    // The bound exists because a pair is only the operator for as long as they
    // hold that browser build on that network. An anchor 31 days out is stale.
    const row = (isOperator: boolean, createdAt: string) => ({
      path: '/',
      isBot: false,
      userAgentHash: 'ua-1',
      cfAsn: 23700,
      isOperator,
      createdAt,
    });
    await t.db.insert(pageViews).values([
      // 2026-07-23T10:00Z minus 30 days is 2026-06-23T10:00Z — this clears it.
      row(true, '2026-06-23T11:00:00.000Z'),
      row(false, '2026-07-23T10:00:00.000Z'),
    ]);
    expect((await collectAnalyticsMetrics(t.db, window)).pageViews.day).toBe(0);

    await t.db.delete(pageViews);
    await t.db.insert(pageViews).values([
      row(true, '2026-06-22T10:00:00.000Z'), // one day too far back
      row(false, '2026-07-23T10:00:00.000Z'),
    ]);
    const m = await collectAnalyticsMetrics(t.db, window);
    expect(m.pageViews.day).toBe(1);
    expect(m.operatorLeakViews).toBe(0);
  });

  it('returns zeroes and empty lists on an empty database', async () => {
    const m = await collectAnalyticsMetrics(t.db, window);
    expect(m.pageViews).toEqual({ day: 0, prior: 0 });
    expect(m.botPageViews).toEqual({ day: 0, prior: 0 });
    expect(m.newUsers).toEqual({ day: 0, prior: 0 });
    expect(m.totalUsers).toBe(0);
    expect(m.pendingModeration).toBe(0);
    expect(m.topProducts).toEqual([]);
    expect(m.referrers).toEqual([]);
    expect(m.botActivity).toEqual([]);
    // No classes at all, so the tables are unfiltered and say so.
    expect(m.tablesUnclassified).toBe(true);
  });
});

describe('collectAnalyticsMetrics — the tables filter by class (AECI-1460)', () => {
  let t: TestDb;
  beforeEach(async () => {
    t = await makeTestDb();
    await t.db.insert(products).values([
      { id: 'p1', slug: 'p1', name: 'P1' },
      { id: 'p2', slug: 'p2', name: 'P2' },
      { id: 'p3', slug: 'p3', name: 'P3' },
    ]);
  });
  afterEach(() => t.dispose());

  const DAY = '2026-07-23';
  const window = windowsForDay(DAY);
  const AT = `${DAY}T10:00:00.000Z`;

  async function view(extra: Partial<typeof pageViews.$inferInsert> = {}): Promise<number> {
    const [row] = await t.db
      .insert(pageViews)
      .values({ path: '/products/x', createdAt: AT, ...extra })
      .returning({ id: pageViews.id });
    return row!.id;
  }

  /** One stored classification. `evaluatedAt` decides which version is the
   *  day's latest, exactly as `latestVersionPerDay` reads it. */
  async function classify(
    id: number,
    cls: string,
    version = 'v1',
    day = DAY,
    evaluatedAt = `${day}T23:59:00.000Z`,
  ) {
    await t.run(
      `INSERT INTO page_view_classifications
           (page_view_id, class, reason_codes, classifier_version, evaluated_at,
            evidence_from, evidence_to, view_day, created_at)
         VALUES (?, ?, '[]', ?, ?, ?, ?, ?, ?)`,
      id,
      cls,
      version,
      evaluatedAt,
      `${day}T00:00:00.000Z`,
      `${day}T00:00:00.000Z`,
      day,
      evaluatedAt,
    );
  }

  const onProduct = (productId: string, referrerSource: string) => ({
    path: `/products/${productId}`,
    productId,
    referrerSource,
  });

  it('drops classed automation, keeps unresolved and not-yet-classified views', async () => {
    // p1 is all automation and would lead the table on raw counts.
    await classify(await view(onProduct('p1', 'Direct')), 'identified_automation');
    await classify(await view(onProduct('p1', 'Direct')), 'identified_automation');
    await classify(await view(onProduct('p1', 'Direct')), 'suspected_automation');
    await classify(await view(onProduct('p2', 'Google')), 'unresolved');
    await classify(await view(onProduct('p3', 'Bing')), 'browser_with_human_evidence');
    // No classification row on a classified day, and NULL hash/ASN: kept. A join
    // or a NOT IN would be NULL for this row and drop it.
    await view({ ...onProduct('p3', 'Bing'), userAgentHash: null, cfAsn: null });

    const m = await collectAnalyticsMetrics(t.db, window);

    expect(m.tablesUnclassified).toBe(false);
    expect(m.topProducts).toEqual([
      { name: 'P3', slug: 'p3', views: 2 },
      { name: 'P2', slug: 'p2', views: 1 },
    ]);
    expect(m.referrers).toEqual([
      { source: 'Bing', views: 2 },
      { source: 'Google', views: 1 },
    ]);
    // The raw human count is untouched: the filter is the tables' only.
    expect(m.pageViews.day).toBe(6);
  });

  it("reads the day's latest version only", async () => {
    // Automation on v1, unresolved on v2 (evaluated later): kept.
    const a = await view(onProduct('p1', 'Direct'));
    await classify(a, 'identified_automation', 'v1', DAY, `${DAY}T12:00:00.000Z`);
    await classify(a, 'unresolved', 'v2', DAY, `${DAY}T23:00:00.000Z`);
    // Unresolved on v1, automation on v2: dropped.
    const b = await view(onProduct('p2', 'Direct'));
    await classify(b, 'unresolved', 'v1', DAY, `${DAY}T12:00:00.000Z`);
    await classify(b, 'suspected_automation', 'v2', DAY, `${DAY}T23:00:00.000Z`);

    const m = await collectAnalyticsMetrics(t.db, window);
    expect(m.topProducts).toEqual([{ name: 'P1', slug: 'p1', views: 1 }]);
  });

  it('drops a classed-automation pair-page view for BOTH endpoints (AECI-929)', async () => {
    const pair = {
      path: '/products/:contextSlug/integrations/:otherSlug',
      pairProductAId: 'p1',
      pairProductBId: 'p2',
    };
    await classify(await view(pair), 'identified_automation');
    await classify(await view(pair), 'identified_automation');
    await classify(await view(pair), 'unresolved');
    await classify(await view({ path: '/products/p2', productId: 'p2' }), 'unresolved');

    const m = await collectAnalyticsMetrics(t.db, window);
    // p2: its own view plus the kept pair view. p1: the kept pair view only.
    expect(m.topProducts).toEqual([
      { name: 'P2', slug: 'p2', views: 2 },
      { name: 'P1', slug: 'p1', views: 1 },
    ]);
  });

  it('leaves the tables unfiltered, and says so, on a day with no classes', async () => {
    // Classes exist for the PRIOR day only. They must not filter the reported day.
    const prior = '2026-07-22';
    await classify(
      await view({ ...onProduct('p1', 'Direct'), createdAt: `${prior}T10:00:00.000Z` }),
      'identified_automation',
      'v1',
      prior,
    );
    await view(onProduct('p1', 'Direct'));
    await view(onProduct('p1', 'Direct'));

    const m = await collectAnalyticsMetrics(t.db, window);
    expect(m.tablesUnclassified).toBe(true);
    expect(m.topProducts).toEqual([{ name: 'P1', slug: 'p1', views: 2 }]);
    expect(m.referrers).toEqual([{ source: 'Direct', views: 2 }]);
  });

  it('compiles to a NOT EXISTS with three bound parameters and no compound SELECT', async () => {
    await classify(await view(), 'unresolved', 'tc-2026.10.2');
    const f = await automationClassFilterForDay(t.db, DAY);
    expect(f).toMatchObject({ version: 'tc-2026.10.2', unclassified: false });
    const q = new SQLiteSyncDialect().sqlToQuery(f.predicate!);
    expect(q.sql).toMatch(/^not exists \(/);
    expect(q.sql).not.toMatch(/union/i);
    // AECI-940: the day's version travels in a one-day `{ day: version }` map, the
    // window filter's shape, still three parameters.
    expect(q.params).toEqual([
      JSON.stringify({ [DAY]: 'tc-2026.10.2' }),
      'identified_automation',
      'suspected_automation',
    ]);
    // It correlates on the unaliased outer table.
    expect(q.sql).toContain('"page_views"."id"');
  });
});

describe('buildAnalyticsDigest: the summary table and "Needs you" (AECI-2364)', () => {
  const base: AnalyticsMetrics = {
    pageViews: { day: 512, prior: 400 },
    botPageViews: { day: 260, prior: 300 },
    newUsers: { day: 8, prior: 5 },
    totalUsers: 143,
    pendingModeration: 3,
    topProducts: [{ name: 'Revit', slug: 'revit', views: 120 }],
    referrers: [{ source: 'Direct', views: 300 }],
    botActivity: [{ name: 'Bingbot', crawls: 150 }],
    tablesUnclassified: false,
    operatorLeakViews: 0,
    arrivalCoverage: HEALTHY_COVERAGE,
    priorArrivalCoverage: HEALTHY_COVERAGE,
    classification: null,
  };
  const w = (c1: number, c7: number, c30: number) => ({ 1: c1, 7: c7, 30: c30 });
  const noGaps = { 1: 0, 7: 0, 30: 0 };
  // A classified day, so the Unresolved-client checks can run.
  const classified: AnalyticsMetrics['classification'] = {
    day: {
      summary: {
        classifier_version: 'tc-1',
        counts: [],
        internal_excluded: { views: 0, operator_leak_inferred: 0 },
        basis: 'requests',
        version_seam: null,
        method_seams: [],
      },
      unresolved: 0,
      classified: 100,
      unresolvedShareExceeded: false,
    },
    prior: null,
    versionSeam: null,
  };
  const zeroQueues = {
    pending_reviews: 0,
    pending_requests: 0,
    pending_claims: 0,
    pending_reindex: 0,
    pending_contests: 0,
    pending_review_responses: 0,
    pending_review_updates: 0,
  };
  const summary: DigestSummary = {
    dayLabel: '2026-12-02',
    windows: [1, 7, 30],
    counts: {
      newProducts: w(3, 11, 38),
      newVendors: w(0, 1, 4),
      listingRequests: w(1, 4, 9),
      googleCrawls: w(212, 1400, 5900),
      newSignUps: w(0, 2, 7),
      mailingListSignUps: w(2, 9, 31),
      reviewsPublished: w(1, 2, 8),
      freePlans: w(1, -2, 5),
      managedPlans: w(0, 1, -3),
      vendorsEditing: w(1, 3, 6),
    },
    classes: {
      likelyPeople: {
        counts: w(41, 260, 980),
        unclassifiedDays: noGaps,
      },
      unclear: {
        counts: w(18, 130, 510),
        unclassifiedDays: noGaps,
      },
    },
    queues: { ...zeroQueues, pending_reviews: 2 },
  };
  const day: AnalyticsMetrics = { ...base, classification: classified };
  const opts = {
    env: 'production',
    dayLabel: '2026-12-02',
    generatedAt: new Date('2026-12-03T05:00:05.000Z'),
    unresolvedClients: [],
    unresolvedIdentities: [],
    unresolvedNetworkGroups: [],
    summary,
    siteUrl: 'https://www.aecintegrations.com',
  };

  it('leads the subject with new products, likely people, listing requests and the work count', () => {
    expect(buildAnalyticsDigest(day, opts).subject).toBe(
      'AECi daily, 2026-12-02: 3 new products, 41 likely people, 1 listing request · 1 need you',
    );
  });

  it('prints the eleven rows over 24h, 7d and 30d, in order, with no arrows', () => {
    const { text } = buildAnalyticsDigest(day, opts);
    const labels = [
      'New products',
      'Listing requests',
      'Visitors (likely people)',
      'Unclear visitors',
      'Google crawls',
      'New sign-ups',
      'Mailing list sign-ups',
      'Free plans',
      'Managed plans',
      'Total plans',
      'Vendors that edited',
    ];
    const at = labels.map((l) => text.indexOf(`\n${l} `));
    expect(at.every((i) => i > 0)).toBe(true);
    expect([...at].sort((x, y) => x - y)).toEqual(at);
    expect(text).toMatch(/\s+24h\s+7d\s+30d/);
    expect(text).toMatch(/New products\s+3\s+11\s+38/);
    expect(text).toMatch(/Google crawls\s+212\s+1,400\s+5,900/);
    expect(text).toMatch(/Mailing list sign-ups\s+2\s+9\s+31/);
    expect(text).toMatch(/Free plans\s+\+1\s+-2\s+\+5/);
    expect(text).toMatch(/Managed plans\s+0\s+\+1\s+-3/);
    expect(text).toMatch(/Total plans\s+\+1\s+-1\s+\+2/);
    expect(text).toMatch(/Vendors that edited\s+1\s+3\s+6/);
    expect(text).toMatch(/Visitors \(likely people\)\s+41\s+260\s+980\n/);
    expect(text).not.toMatch(/[▲▼%]/);
  });

  it('prints plan gains in green and losses in red, and zero in ink', () => {
    const { html } = buildAnalyticsDigest(day, opts);
    expect(html).toMatch(/color:#15803d">\+1</);
    expect(html).toMatch(/color:#b91c1c">-2</);
    expect(html).toMatch(/color:#b91c1c">-3</);
    expect(html).toMatch(/color:#27272a">0</);
  });

  it('lists the waiting work with admin links, and nothing for an empty queue', () => {
    const { text, html } = buildAnalyticsDigest(day, opts);
    expect(text).not.toContain('listing request open');
    expect(text).toContain(
      '- 2 reviews waiting for moderation https://www.aecintegrations.com/admin/reviews',
    );
    expect(text).not.toContain('vendor claim');
    expect(text).not.toContain('contest');
    expect(html).toContain('href="https://www.aecintegrations.com/admin/reviews"');
    expect(text).toContain('Full detail: https://www.aecintegrations.com/admin/overview');
  });

  it('lists claims, contests, replies and requests when they are waiting', () => {
    const { text, subject } = buildAnalyticsDigest(day, {
      ...opts,
      summary: {
        ...summary,
        queues: {
          ...zeroQueues,
          pending_claims: 1,
          pending_contests: 2,
          pending_review_responses: 1,
          pending_review_updates: 2,
          pending_requests: 3,
        },
      },
    });
    expect(text).toContain('- 1 vendor claim open');
    expect(text).toContain('- 2 contests or protests open');
    expect(text).toContain(
      '- 1 vendor reply waiting for moderation https://www.aecintegrations.com/admin/review-responses',
    );
    expect(text).toContain(
      '- 2 review updates waiting for moderation https://www.aecintegrations.com/admin/review-updates',
    );
    expect(text).toContain('- 3 vendor requests open');
    expect(subject).toContain(' · 5 need you');
  });

  it('says nothing is waiting when every queue is empty', () => {
    const { text, subject } = buildAnalyticsDigest(day, {
      ...opts,
      summary: { ...summary, queues: zeroQueues },
    });
    expect(text).toContain('Needs you\nNothing is waiting.');
    expect(subject).not.toContain('need you');
  });

  it('prints dashes, not zeros, for a part whose read failed', () => {
    const { text, subject } = buildAnalyticsDigest(day, {
      ...opts,
      summary: { ...summary, counts: null, queues: null },
    });
    expect(text).toMatch(/New products\s+-\s+-\s+-/);
    expect(text).toMatch(/Visitors \(likely people\)\s+41/);
    expect(text).toContain('A row with dashes could not be read this morning.');
    expect(text).toContain('The queues could not be read this morning.');
    expect(subject).toBe('AECi daily, 2026-12-02: 41 likely people · 1 need you');
  });

  it('never prints an unclassified day as zero people in the subject', () => {
    const unclassified = buildAnalyticsDigest(day, {
      ...opts,
      summary: {
        ...summary,
        classes: {
          likelyPeople: {
            ...summary.classes!.likelyPeople,
            counts: w(0, 219, 939),
            unclassifiedDays: { 1: 1, 7: 1, 30: 1 },
          },
          unclear: summary.classes!.unclear,
        },
      },
    });
    expect(unclassified.subject).toContain('likely people NOT CLASSIFIED');
    expect(unclassified.subject).not.toContain('0 likely people');
    const failed = buildAnalyticsDigest(day, { ...opts, summary: { ...summary, classes: null } });
    expect(failed.subject).toContain('likely people UNAVAILABLE');
  });

  it('marks a window with unclassified days', () => {
    const { text } = buildAnalyticsDigest(day, {
      ...opts,
      summary: {
        ...summary,
        classes: {
          likelyPeople: {
            counts: w(41, 260, 980),
            unclassifiedDays: { 1: 0, 7: 1, 30: 1 },
          },
          unclear: {
            counts: w(18, 130, 510),
            unclassifiedDays: noGaps,
          },
        },
      },
    });
    expect(text).toMatch(/Visitors \(likely people\)\s+41\s+260\*\s+980\*\n/);
    expect(text).toContain('Some days in this window are not classified yet');
  });

  it('explains the two traffic labels in plain words', () => {
    const { text, html } = buildAnalyticsDigest(day, opts);
    expect(text).toContain('Visitors (likely people): our app ran in the browser');
    expect(html).toContain('Visitors (likely people): our app ran in the browser');
  });

  it('no longer prints the old sections', () => {
    const { text } = buildAnalyticsDigest(day, opts);
    for (const gone of [
      'Traffic by class',
      'Most viewed products',
      'Traffic sources',
      'Crawler activity',
      'Bingbot',
      'Revit',
    ]) {
      expect(text).not.toContain(gone);
    }
  });

  it('renders a light-only HTML document with a real table header', () => {
    const { html } = buildAnalyticsDigest(day, opts);
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<meta name="color-scheme" content="light">');
    expect(html).toContain('<th scope="col"');
    expect(html).toContain('<th scope="row"');
    expect(html).toContain('Needs you');
  });

  it('uses relative links when the site URL is not set', () => {
    const { text } = buildAnalyticsDigest(day, { ...opts, siteUrl: undefined });
    expect(text).toContain('Full detail: /admin/overview');
  });
});

describe('buildWeeklyDigest (AECI-2532)', () => {
  const w = (c7: number, c30: number, all: number) => ({ 7: c7, 30: c30, all });
  const summary: DigestSummary = {
    dayLabel: '2026-12-13',
    windows: [7, 30, 'all'],
    counts: {
      newProducts: w(11, 38, 1240),
      newVendors: w(2, 9, 610),
      listingRequests: w(4, 9, 57),
      googleCrawls: w(1400, 5900, 61000),
      newSignUps: w(2, 7, 88),
      mailingListSignUps: w(9, 31, 402),
      reviewsPublished: w(3, 10, 145),
      freePlans: w(2, -1, 40),
      managedPlans: w(-1, 0, 6),
      vendorsEditing: w(3, 6, 52),
    },
    classes: {
      likelyPeople: { counts: w(260, 980, 9100), unclassifiedDays: w(0, 0, 0) },
      unclear: { counts: w(130, 510, 4000), unclassifiedDays: w(0, 0, 0) },
    },
    queues: null,
  };
  const opts = {
    env: 'production',
    dayLabel: '2026-12-13',
    summary,
    siteUrl: 'https://www.aecintegrations.com',
  };

  it('leads the subject with the week', () => {
    expect(buildWeeklyDigest(opts).subject).toBe(
      'AECi weekly, week ending 2026-12-13: 11 new products, 260 likely people, 3 reviews',
    );
  });

  it('prints 7d, 30d and all time, the weekly rows in order, and no Unclear visitors', () => {
    const { text } = buildWeeklyDigest(opts);
    expect(text).toMatch(/\s+7d\s+30d\s+All time/);
    const labels = [
      'New products',
      'New vendors',
      'Listing requests',
      'Visitors (likely people)',
      'Google crawls',
      'New sign-ups',
      'Mailing list sign-ups',
      'Reviews published',
      'Free plans',
      'Managed plans',
      'Total plans',
      'Vendors that edited',
    ];
    const at = labels.map((l) => text.indexOf(`\n${l} `));
    expect(at.every((i) => i > 0)).toBe(true);
    expect([...at].sort((x, y) => x - y)).toEqual(at);
    expect(text).not.toContain('Unclear visitors');
    expect(text).toMatch(/New products\s+11\s+38\s+1,240/);
    expect(text).toMatch(/Reviews published\s+3\s+10\s+145/);
    expect(text).toMatch(/Total plans\s+\+1\s+-1\s+\+46/);
  });

  it('has no "Needs you" section, and explains all time', () => {
    const { text, html } = buildWeeklyDigest(opts);
    expect(text).not.toContain('Needs you');
    expect(html).not.toContain('Needs you');
    expect(html).toContain('AECi weekly');
    expect(html).toContain('Last 7 days, 30 days and all time');
    expect(text).toContain('All time: every record we still hold.');
  });

  it('prints dashes and the unread note when the counts could not be read', () => {
    const { text } = buildWeeklyDigest({ ...opts, summary: { ...summary, counts: null } });
    expect(text).toMatch(/New vendors\s+-\s+-\s+-/);
    expect(text).toContain('A row with dashes could not be read this morning.');
  });
});

describe('buildAnalyticsDigest — a telemetry outage (AECI-869)', () => {
  const SEP10: AnalyticsMetrics = {
    pageViews: { day: 878, prior: 900 },
    botPageViews: { day: 1851, prior: 1700 },
    newUsers: { day: 0, prior: 0 },
    totalUsers: 143,
    pendingModeration: 0,
    topProducts: [],
    referrers: [],
    tablesUnclassified: true,
    botActivity: [],
    operatorLeakViews: 0,
    arrivalCoverage: BLIND_COVERAGE,
    priorArrivalCoverage: BLIND_COVERAGE,
    classification: null,
  };
  const opts = {
    env: 'production',
    dayLabel: '2026-09-10',
    generatedAt: new Date('2026-09-11T05:00:00.000Z'),
    unresolvedClients: [],
    unresolvedIdentities: [],
    unresolvedNetworkGroups: [],
    summary: {
      dayLabel: '2026-09-10',
      windows: [1, 7, 30] as const,
      counts: null,
      classes: null,
      queues: null,
    },
  };

  it('puts the outage in the subject and first in "Needs you"', () => {
    const { subject, text } = buildAnalyticsDigest(SEP10, opts);
    expect(subject).toContain(' · NO NETWORK TELEMETRY');
    const needs = text.slice(text.indexOf('Needs you'));
    expect(needs.split('\n')[1]).toContain('Only 0 of 2736 arrivals carried a network');
  });

  it('says nothing when telemetry is healthy, or on a quiet night', () => {
    for (const cov of [HEALTHY_COVERAGE, { arrivals: 0, arrivalsWithAsn: 0, coverage: 1 }]) {
      const { subject, text } = buildAnalyticsDigest(
        { ...SEP10, arrivalCoverage: cov, priorArrivalCoverage: cov },
        opts,
      );
      expect(subject).not.toContain('TELEMETRY');
      expect(text).not.toContain('arrivals carried a network');
    }
  });
});

describe('collectAnalyticsMetrics — arrival telemetry coverage (AECI-869)', () => {
  let t: TestDb;
  beforeEach(async () => {
    t = await makeTestDb();
  });
  afterEach(() => t.dispose());

  const window = dailyWindows(new Date('2026-09-11T05:00:00.000Z')); // reports 2026-09-10

  it('measures BOTH days, so the delta rule has a baseline to check', async () => {
    await t.db.insert(pageViews).values([
      // The reported day, blind: four arrivals, one kept its ASN → 0.25.
      ...[1, 2, 3].map((n) => ({
        path: '/',
        navigation: 'arrival',
        createdAt: `2026-09-10T0${n}:00:00.000Z`,
      })),
      { path: '/', navigation: 'arrival', cfAsn: 13335, createdAt: '2026-09-10T04:00:00.000Z' },
      // An `spa` row on the same day: never in scope, because the browser tracker
      // POSTs its own request and was unaffected by AECI-868.
      { path: '/', navigation: 'spa', createdAt: '2026-09-10T05:00:00.000Z' },
      // The prior day, healthy.
      { path: '/', navigation: 'arrival', cfAsn: 13335, createdAt: '2026-09-09T01:00:00.000Z' },
      { path: '/', navigation: 'arrival', cfAsn: 7922, createdAt: '2026-09-09T02:00:00.000Z' },
    ]);

    const m = await collectAnalyticsMetrics(t.db, window);
    expect(m.arrivalCoverage).toEqual({ arrivals: 4, arrivalsWithAsn: 1, coverage: 0.25 });
    expect(m.priorArrivalCoverage).toEqual({ arrivals: 2, arrivalsWithAsn: 2, coverage: 1 });
    expect(arrivalTelemetryDegraded(m.arrivalCoverage)).toBe(true);
    expect(arrivalTelemetryDegraded(m.priorArrivalCoverage)).toBe(false);
    // Either day degraded is enough — the mixed case is the one that misleads.
  });

  it('treats a day with no arrivals as healthy, not as blind', async () => {
    const m = await collectAnalyticsMetrics(t.db, window);
    expect(m.arrivalCoverage).toEqual({ arrivals: 0, arrivalsWithAsn: 0, coverage: 1 });
    expect(arrivalTelemetryDegraded(m.arrivalCoverage)).toBe(false);
  });
});
