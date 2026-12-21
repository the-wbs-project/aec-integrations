/**
 * The digest's summary reads (AECI-2364), against the in-memory D1 harness so
 * the real window arithmetic and SQL run.
 *
 * Reported day 2026-12-02. The 24h window is 12-02. The 7d window is
 * 11-26..12-02. The 30d window is 11-03..12-02.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Db } from '../db/client';
import {
  auditLog,
  billingAccounts,
  licenses,
  listingRequests,
  mailingList,
  pageViews,
  products,
  profiles,
  reviews,
  vendors,
} from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  CLASS_SERIES_CHUNK_DAYS,
  collectDigestSummary,
  readClassSeriesChunked,
  sumClassWindows,
  summaryBounds,
  WEEKLY_WINDOWS,
} from './digest-summary';

const DAY = '2026-12-02';

describe('summaryBounds', () => {
  it('ends every window at the start of the day after the reported day', () => {
    const b = summaryBounds(DAY);
    expect(b[1]).toEqual({
      start: '2026-12-02T00:00:00.000Z',
      end: '2026-12-03T00:00:00.000Z',
    });
    expect(b[7]?.start).toBe('2026-11-26T00:00:00.000Z');
    expect(b[30]?.start).toBe('2026-11-03T00:00:00.000Z');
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
    expect(r.counts).toEqual({ 1: 5, 7: 8, 30: 15 });
    expect(r.unclassifiedDays).toEqual({ 1: 0, 7: 5, 30: 27 });
  });

  it('runs all time from the first classified day, so earlier days are not gaps', () => {
    const perDay = new Map([
      ['2026-12-02', { version: 'v1', views: { unresolved: 5 } }],
      ['2026-11-30', { version: 'v1', views: { unresolved: 3 } }],
      ['2026-11-20', { version: 'v1', views: { unresolved: 7 } }],
    ]);
    const r = sumClassWindows(perDay, DAY, 'unresolved', WEEKLY_WINDOWS, '2026-11-20');
    expect(r.counts).toEqual({ 7: 8, 30: 15, all: 15 });
    // 2026-11-20 to 2026-12-02 is 13 days, 3 of them classified.
    expect(r.unclassifiedDays).toEqual({ 7: 5, 30: 27, all: 10 });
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
    const s = await collectDigestSummary(t.db, DAY);
    expect(s.counts?.newProducts).toEqual({ 1: 1, 7: 2, 30: 3 });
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
    const s = await collectDigestSummary(t.db, DAY);
    expect(s.counts?.listingRequests[1]).toBe(1);
    expect(s.counts?.listingRequests[7]).toBe(2);
    expect(s.counts?.newSignUps[7]).toBe(1);
    expect(s.counts?.newSignUps[1]).toBe(0);
  });

  it('counts mailing list sign-ups by when the row was created, unsubscribed or not', async () => {
    await t.db.insert(mailingList).values([
      { email: 'a@example.com', createdAt: '2026-12-02T10:00:00.000Z' },
      {
        email: 'b@example.com',
        createdAt: '2026-12-02T11:00:00.000Z',
        unsubscribedAt: '2026-12-02T12:00:00.000Z',
      },
      { email: 'c@example.com', createdAt: '2026-11-30T10:00:00.000Z' },
      { email: 'd@example.com', createdAt: '2026-12-03T01:00:00.000Z' },
    ]);
    const s = await collectDigestSummary(t.db, DAY);
    expect(s.counts?.mailingListSignUps[1]).toBe(2);
    expect(s.counts?.mailingListSignUps[7]).toBe(3);
  });

  it('counts each vendor that edited its data once, and only seat edits', async () => {
    const row = (
      vendorId: string | null,
      action: string,
      createdAt: string,
      actorType = 'user',
    ) => ({ actorType, action, vendorId, entityType: 'product', entityId: 'p', createdAt });
    await t.db.insert(auditLog).values([
      // Vendor v1 edits twice in the day: one vendor.
      row('v1', 'product.updated', '2026-12-02T09:00:00.000Z'),
      row('v1', 'vendor.updated', '2026-12-02T10:00:00.000Z'),
      row('v2', 'integration.updated', '2026-12-02T11:00:00.000Z'),
      // A vendor whose only act is creating a product directly.
      row('v6', 'product.created', '2026-12-02T12:00:00.000Z'),
      // Promote writes the same action with no vendor and a workflow actor.
      row(null, 'product.created', '2026-12-02T12:00:00.000Z', 'workflow'),
      // An AECi admin acting on v3's product is not a vendor edit.
      row('v3', 'product.updated', '2026-12-02T11:00:00.000Z', 'admin'),
      // "Looks right" and a seat invite are not data edits.
      row('v4', 'product.reviewed', '2026-12-02T11:00:00.000Z'),
      row('v5', 'vendor_seat.invited', '2026-12-02T11:00:00.000Z'),
      // The day before: in the 7d window, not the 24h one.
      row('v2', 'product_version.created', '2026-12-01T11:00:00.000Z'),
    ]);
    const s = await collectDigestSummary(t.db, DAY);
    expect(s.counts?.vendorsEditing[1]).toBe(3);
    expect(s.counts?.vendorsEditing[7]).toBe(3);
  });

  it('nets Free plans: claims add, ended claims and moves to Managed take away', async () => {
    const v = (id: string, ownedAt: string | null, claimEndedAt: string | null = null) => ({
      id,
      slug: id,
      companyName: id,
      ownedAt,
      claimEndedAt,
    });
    await t.db.insert(vendors).values([
      // Claimed in the day: +1 in every window.
      v('a', '2026-12-02T09:00:00.000Z'),
      // Claimed 4 days ago: +1 in 7d and 30d.
      v('b', '2026-11-28T10:00:00.000Z'),
      // Claimed long ago, claim ended in the day: -1 in every window.
      v('c', '2026-10-01T10:00:00.000Z', '2026-12-02T12:00:00.000Z'),
      // Claimed long ago, moved to Managed 10 days ago: -1 in 30d.
      v('d', '2026-10-01T10:00:00.000Z'),
      // Claimed long ago and still Free: no change.
      v('e', '2026-10-01T10:00:00.000Z'),
      // Claimed after the day, and never claimed.
      v('f', '2026-12-03T00:00:00.000Z'),
      v('g', null),
    ]);
    await t.db.insert(billingAccounts).values({ id: 'ba-d', vendorId: 'd', name: 'd' });
    await t.db.insert(licenses).values({
      id: 'l-d',
      billingAccountId: 'ba-d',
      source: 'invoice',
      startsAt: '2026-01-01T00:00:00.000Z',
      createdAt: '2026-11-22T10:00:00.000Z',
    });
    const s = await collectDigestSummary(t.db, DAY);
    expect(s.counts?.freePlans).toEqual({ 1: 0, 7: 1, 30: 0 });
  });

  it('nets Managed plans: one per license started, minus one per license ended', async () => {
    await t.db.insert(vendors).values({ id: 'v1', slug: 'v1', companyName: 'v1' });
    await t.db.insert(billingAccounts).values({ id: 'ba1', vendorId: 'v1', name: 'v1' });
    const l = (id: string, createdAt: string, endedAt: string | null = null) => ({
      id,
      billingAccountId: 'ba1',
      source: 'invoice',
      // The term date does not decide the window.
      startsAt: '2026-01-01T00:00:00.000Z',
      endedAt,
      endReason: endedAt ? 'revoked' : null,
      createdAt,
    });
    await t.db.insert(licenses).values([
      // Two products put on Managed in the day: +2 in every window.
      l('l1', '2026-12-02T09:00:00.000Z'),
      l('l2', '2026-12-02T10:00:00.000Z'),
      // Started and ended inside the 7d window: no change in 7d or 30d.
      l('l3', '2026-11-29T10:00:00.000Z', '2026-12-01T10:00:00.000Z'),
      // Started long ago, ended in the day: -1 in every window.
      l('l4', '2026-09-01T10:00:00.000Z', '2026-12-02T12:00:00.000Z'),
      // Started long ago, ended 20 days ago: -1 in 30d.
      l('l5', '2026-09-01T10:00:00.000Z', '2026-11-12T10:00:00.000Z'),
      // Live and old: no change. Started after the day: not counted.
      l('l6', '2026-09-01T10:00:00.000Z'),
      l('l7', '2026-12-03T00:00:00.000Z'),
    ]);
    const s = await collectDigestSummary(t.db, DAY);
    expect(s.counts?.managedPlans).toEqual({ 1: 1, 7: 1, 30: 0 });
  });

  it('reads 7d, 30d and all time for the weekly digest', async () => {
    await t.db.insert(mailingList).values([
      { email: 'a@example.com', createdAt: '2026-12-01T10:00:00.000Z' },
      { email: 'b@example.com', createdAt: '2026-11-20T10:00:00.000Z' },
      { email: 'c@example.com', createdAt: '2025-06-01T10:00:00.000Z' },
      // After the day: not in any window, all time included.
      { email: 'd@example.com', createdAt: '2026-12-03T01:00:00.000Z' },
    ]);
    const s = await collectDigestSummary(t.db, DAY, WEEKLY_WINDOWS);
    expect(s.windows).toEqual([7, 30, 'all']);
    expect(s.counts?.mailingListSignUps).toEqual({ 7: 1, 30: 2, all: 3 });
  });

  it('counts new vendors by created_at', async () => {
    const v = (id: string, createdAt: string) => ({ id, slug: id, companyName: id, createdAt });
    await t.db
      .insert(vendors)
      .values([
        v('a', '2026-12-02T09:00:00.000Z'),
        v('b', '2026-11-25T09:00:00.000Z'),
        v('c', '2026-01-25T09:00:00.000Z'),
      ]);
    const s = await collectDigestSummary(t.db, DAY, WEEKLY_WINDOWS);
    expect(s.counts?.newVendors).toEqual({ 7: 1, 30: 2, all: 3 });
  });

  it('counts reviews published by moderated_at, approved only', async () => {
    await t.db.insert(vendors).values({ id: 'v1', slug: 'v1', companyName: 'v1' });
    await t.db.insert(products).values({ id: 'p1', slug: 'p1', name: 'P1' });
    const r = (id: string, status: string, moderatedAt: string | null) => ({
      id,
      productId: 'p1',
      status,
      moderatedAt,
      ratingOverall: 5,
      ratingOnboarding: 5,
      title: 't',
      body: 'b',
    });
    await t.db.insert(reviews).values([
      r('r1', 'approved', '2026-12-02T09:00:00.000Z'),
      r('r2', 'approved', '2026-11-10T09:00:00.000Z'),
      r('r3', 'approved', '2026-01-10T09:00:00.000Z'),
      // Rejected, removed and still pending do not count.
      r('r4', 'rejected', '2026-12-02T09:00:00.000Z'),
      r('r5', 'removed', '2026-12-02T09:00:00.000Z'),
      r('r6', 'pending', null),
    ]);
    const s = await collectDigestSummary(t.db, DAY, WEEKLY_WINDOWS);
    expect(s.counts?.reviewsPublished).toEqual({ 7: 1, 30: 2, all: 3 });
  });

  it('gives the count now as the all-time change in plans', async () => {
    const v = (id: string, ownedAt: string | null, claimEndedAt: string | null = null) => ({
      id,
      slug: id,
      companyName: id,
      ownedAt,
      claimEndedAt,
    });
    await t.db.insert(vendors).values([
      v('a', '2026-12-02T09:00:00.000Z'),
      v('b', '2025-10-01T10:00:00.000Z'),
      // Ended: not on Free now.
      v('c', '2025-10-01T10:00:00.000Z', '2026-11-01T10:00:00.000Z'),
    ]);
    await t.db.insert(billingAccounts).values({ id: 'ba-b', vendorId: 'b', name: 'b' });
    await t.db.insert(licenses).values({
      id: 'l1',
      billingAccountId: 'ba-b',
      source: 'invoice',
      startsAt: '2025-01-01T00:00:00.000Z',
      createdAt: '2025-11-01T10:00:00.000Z',
    });
    const s = await collectDigestSummary(t.db, DAY, WEEKLY_WINDOWS);
    // Free now: a only (b is on Managed, c ended). Managed now: one license.
    expect(s.counts?.freePlans?.all).toBe(1);
    expect(s.counts?.managedPlans?.all).toBe(1);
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
    const s = await collectDigestSummary(t.db, DAY);
    expect(s.counts?.googleCrawls[1]).toBe(2);
  });

  it('sums the stored classes into the windows', async () => {
    const classify = async (createdAt: string, cls: string) => {
      const [row] = await t.db
        .insert(pageViews)
        .values({ path: '/x', createdAt, userAgentHash: 'ua', cfAsn: 7713 })
        .returning({ id: pageViews.id });
      const day = createdAt.slice(0, 10);
      await t.run(
        `INSERT INTO page_view_classifications
             (page_view_id, class, reason_codes, classifier_version, evaluated_at,
              evidence_from, evidence_to, view_day, created_at)
           VALUES (?, ?, '[]', 'v1', ?, ?, ?, ?, ?)`,
        row!.id,
        cls,
        createdAt,
        createdAt,
        createdAt,
        day,
        createdAt,
      );
    };
    await classify('2026-12-02T10:00:00.000Z', 'browser_with_human_evidence');
    await classify('2026-12-02T11:00:00.000Z', 'browser_with_human_evidence');
    await classify('2026-12-02T12:00:00.000Z', 'unresolved');
    await classify('2026-11-28T12:00:00.000Z', 'browser_with_human_evidence');
    await classify('2026-11-28T13:00:00.000Z', 'identified_automation');
    const s = await collectDigestSummary(t.db, DAY);
    expect(s.classes?.likelyPeople.counts[1]).toBe(2);
    expect(s.classes?.likelyPeople.counts[7]).toBe(3);
    expect(s.classes?.unclear.counts[7]).toBe(1);
    // Two classified days in the 7d window, so five are missing.
    expect(s.classes?.likelyPeople.unclassifiedDays[7]).toBe(5);
  });

  it('reads the queues, and leaves open listing requests out', async () => {
    await t.db.insert(listingRequests).values({
      listingName: 'X',
      website: 'https://x.example.com',
      submitterEmail: 'x@example.com',
      createdAt: '2026-11-20T10:00:00.000Z',
    });
    const s = await collectDigestSummary(t.db, DAY);
    expect(s.queues?.pending_reviews).toBe(0);
    expect(s.queues).not.toHaveProperty('openListingRequests');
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
      await t.run(
        `INSERT INTO page_view_classifications
             (page_view_id, class, reason_codes, classifier_version, evaluated_at,
              evidence_from, evidence_to, view_day, created_at)
           VALUES (?, 'unresolved', '[]', 'v1', ?, ?, ?, ?, ?)`,
        row!.id,
        at,
        at,
        at,
        day,
        at,
      );
    }
    expect(CLASS_SERIES_CHUNK_DAYS).toBeLessThanOrEqual(30);
    const perDay = await readClassSeriesChunked(t.db, '2026-10-04', DAY);
    expect(perDay.size).toBe(60);
    const s = await collectDigestSummary(t.db, DAY);
    expect(s.classes?.unclear.counts[30]).toBe(30);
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
    await expect(collectDigestSummary(broken, DAY)).resolves.toEqual({
      dayLabel: DAY,
      windows: [1, 7, 30],
      counts: null,
      classes: null,
      queues: null,
    });
  });
});
