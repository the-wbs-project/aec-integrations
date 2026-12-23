/**
 * The shared URL Inspection budget (AECI-937), on the real migrations. What must hold:
 * no order of runs, retries or crashes sends more than the limits in any window, the two
 * jobs together included, and a request is never sent uncounted.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { googleInspectionUsage } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  INSPECTION_GOOGLE_DAILY_QUOTA,
  INSPECTION_MANUAL_RESERVE,
  INSPECTION_PAGES_LIMIT,
  INSPECTION_RECRAWL_LIMIT,
  INSPECTION_REPAIR_RESERVE,
  INSPECTION_SHARED_LIMIT,
  INSPECTION_SWEEP_LIMIT,
  inspectionFreesAt,
  inspectionRoom,
  inspectionUsageQuery,
  openInspectionBudget,
  readInspectionUsage,
  type InspectionUsageRow,
} from './google-inspection-budget';

const NOW = new Date('2026-12-20T22:10:00.000Z');

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

const row = (hour: string, lane: InspectionUsageRow['lane'], requests: number) => ({
  hour,
  lane,
  requests,
});
const total = async () =>
  (await t.db.select().from(googleInspectionUsage)).reduce((n, r) => n + r.requests, 0);

/** Take until refused, `width` calls in flight. */
async function drain(budget: ReturnType<typeof openInspectionBudget>, width = 4) {
  let going = true;
  while (going) {
    going = (await Promise.all(Array.from({ length: width }, budget.take))).every(Boolean);
  }
  await budget.release();
  return budget.made();
}

describe('the limits', () => {
  it('fit inside Google 2,000 a day with the manual reserve', () => {
    expect(INSPECTION_RECRAWL_LIMIT + INSPECTION_PAGES_LIMIT + INSPECTION_MANUAL_RESERVE).toBe(
      INSPECTION_GOOGLE_DAILY_QUOTA,
    );
  });

  it('give each lane its own room, and hold 30 back from the sweep', () => {
    expect(inspectionRoom([], 'gsc-inspect')).toBe(1_500);
    expect(inspectionRoom([], 'sweep')).toBe(INSPECTION_SWEEP_LIMIT);
    const swept = [row('2026-12-20T22', 'sweep', INSPECTION_SWEEP_LIMIT)];
    expect(inspectionRoom(swept, 'sweep')).toBe(0);
    expect(inspectionRoom(swept, 'repair')).toBe(INSPECTION_REPAIR_RESERVE);
    // Repairs spend the sweep's part too.
    expect(inspectionRoom([row('2026-12-20T22', 'repair', 300)], 'sweep')).toBe(0);
  });

  it('stop either job when the two together reach the shared limit', () => {
    const rows = [row('2026-12-20T10', 'gsc-inspect', INSPECTION_SHARED_LIMIT - 5)];
    expect(inspectionRoom(rows, 'sweep')).toBe(5);
    expect(inspectionRoom(rows, 'repair')).toBe(5);
  });
});

describe('inspectionFreesAt', () => {
  it('is null with room, else when the hour that holds the room leaves the window', () => {
    expect(inspectionFreesAt([], 'sweep')).toBeNull();
    const rows = [row('2026-12-20T21', 'sweep', 200), row('2026-12-20T22', 'sweep', 70)];
    expect(inspectionFreesAt(rows, 'sweep')).toBe('2026-12-21T18:00:00.000Z');
  });

  it('agrees with the read: no room just before, room at that time', async () => {
    await t.db.insert(googleInspectionUsage).values(row('2026-12-20T22', 'sweep', 270));
    const at = Date.parse(inspectionFreesAt(await readInspectionUsage(t.db, NOW), 'sweep')!);
    const room = async (ms: number) =>
      inspectionRoom(await readInspectionUsage(t.db, new Date(ms)), 'sweep');
    expect(await room(at - 1)).toBe(0);
    expect(await room(at)).toBe(270);
    // Before the same time next day, so a daily run is never short.
    expect(at).toBeLessThan(NOW.getTime() + 86_400_000);
  });
});

describe('openInspectionBudget', () => {
  it('stops at the lane limit with calls in flight together, and counts exactly', async () => {
    const budget = openInspectionBudget(t.db, 'sweep', { now: () => NOW });
    expect(await drain(budget)).toBe(INSPECTION_SWEEP_LIMIT);
    expect(budget.spent()).toBe(true);
    expect(await total()).toBe(INSPECTION_SWEEP_LIMIT);
  });

  it('stops at `max` without calling the budget spent, and gives back what it did not use', async () => {
    const budget = openInspectionBudget(t.db, 'sweep', { now: () => NOW, max: 17 });
    expect(await drain(budget)).toBe(17);
    expect(budget.spent()).toBe(false);
    expect(await total()).toBe(17);
    const next = openInspectionBudget(t.db, 'sweep', { now: () => NOW });
    await next.take();
    await next.release();
    expect(await total()).toBe(18);
  });

  it('never passes the shared limit with both jobs and a repair at once', async () => {
    const lanes = ['gsc-inspect', 'sweep', 'repair', 'gsc-inspect', 'sweep'] as const;
    const made = await Promise.all(
      lanes.map((lane) => drain(openInspectionBudget(t.db, lane, { now: () => NOW }))),
    );
    const sum = made.reduce((a, b) => a + b, 0);
    expect(sum).toBe(await total());
    expect(sum).toBeLessThanOrEqual(INSPECTION_SHARED_LIMIT);
    expect(sum + INSPECTION_MANUAL_RESERVE).toBeLessThanOrEqual(INSPECTION_GOOGLE_DAILY_QUOTA);
  });

  it('counts a request in the hour it is made, not when the message started', async () => {
    let at = new Date('2026-12-20T22:59:00.000Z');
    const budget = openInspectionBudget(t.db, 'sweep', { now: () => at });
    await budget.take();
    at = new Date('2026-12-20T23:01:00.000Z');
    await budget.take();
    await budget.release();
    expect(await readInspectionUsage(t.db, at)).toEqual([
      row('2026-12-20T22', 'sweep', 1),
      row('2026-12-20T23', 'sweep', 1),
    ]);
  });

  it('throws, and allows nothing, when the ledger cannot be written', async () => {
    t.raw.exec('DROP TABLE google_inspection_usage');
    const budget = openInspectionBudget(t.db, 'sweep', { now: () => NOW });
    await expect(budget.take()).rejects.toThrow();
    expect(budget.made()).toBe(0);
  });
});

describe('inspectionUsageQuery', () => {
  it('reads what readInspectionUsage reads', async () => {
    await t.db
      .insert(googleInspectionUsage)
      .values([row('2026-12-20T01', 'sweep', 9), row('2026-12-20T02', 'repair', 4)]);
    const { sql, params } = inspectionUsageQuery(NOW);
    const raw = t.raw.prepare(sql).all(...params);
    expect(raw).toEqual(await readInspectionUsage(t.db, NOW));
    expect(raw).toEqual([row('2026-12-20T02', 'repair', 4)]);
  });
});
