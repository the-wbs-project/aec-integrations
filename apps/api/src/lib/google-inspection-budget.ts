/**
 * The one budget for Google URL Inspection requests (AECI-937). Two jobs share
 * Google's quota for the property: the daily `gsc-inspect` run and the
 * `search-console-urls` sweep, on two queues that can run at the same time.
 *
 * `google_inspection_usage` (`DATABASE_SCHEMA.md` §9.27) is the ledger: requests per
 * UTC hour and lane. A request is RESERVED there before it starts, retries included, by
 * one conditional statement, so two jobs cannot both take the last ones. No row, no
 * request: when the write fails, `take()` throws and nothing is sent.
 *
 * The limits:
 *
 *   | lane          | who                              | most in one window         |
 *   |---------------|----------------------------------|----------------------------|
 *   | `gsc-inspect` | the daily re-crawl run           | 1,500                      |
 *   | `sweep`       | the scheduled sweep and `--all`  | 270, and 300 with `repair` |
 *   | `repair`      | `--urls` and `--vendor`          | 300 with `sweep`           |
 *   | all together  |                                  | 1,800: 2,000 less 200      |
 *
 * So a full sweep always leaves 30 requests to repair what it could not answer.
 *
 * The window is {@link INSPECTION_WINDOW_HOURS} hours, not 24. A 24-hour window still
 * holds yesterday's run when today's starts, so a daily job would get 300, 0, 300, 0.
 * A calendar day would let 23:59 and 00:01 each spend a full budget. The cost: two full
 * bursts 20 to 24 hours apart, which only an operator can cause, may meet Google's own
 * limit. Google then refuses, and the run stops.
 */

import { and, eq, gte, sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import { googleInspectionUsage, type GoogleInspectionLane } from '../db/schema';

/** Google's published limit per property and day
 *  (https://developers.google.com/webmaster-tools/limits, read 2026-12-23). */
export const INSPECTION_GOOGLE_DAILY_QUOTA = 2_000;
/** Kept free for a person using URL Inspection in the Search Console UI. Google does
 *  not say whether the UI draws on the same quota, so we assume it does. */
export const INSPECTION_MANUAL_RESERVE = 200;
/** What both jobs together may send in one window. */
export const INSPECTION_SHARED_LIMIT = INSPECTION_GOOGLE_DAILY_QUOTA - INSPECTION_MANUAL_RESERVE;
/** `gsc-inspect`'s share. */
export const INSPECTION_RECRAWL_LIMIT = 1_500;
/** `search-console-urls`'s share, and the part of it only a repair may spend. */
export const INSPECTION_PAGES_LIMIT = 300;
export const INSPECTION_REPAIR_RESERVE = 30;
export const INSPECTION_SWEEP_LIMIT = INSPECTION_PAGES_LIMIT - INSPECTION_REPAIR_RESERVE;
/** How far back a request counts. Shorter than any daily cadence, so each day's run
 *  gets its full share even when it starts up to three hours early. */
export const INSPECTION_WINDOW_HOURS = 20;

/** Requests reserved together. A crash can leave at most this many counted unsent. */
const BLOCK = 12;
const HOUR_MS = 3_600_000;

export interface InspectionUsageRow {
  /** `YYYY-MM-DDTHH`, UTC. */
  hour: string;
  lane: GoogleInspectionLane;
  requests: number;
}

const hourKey = (at: Date) => at.toISOString().slice(0, 13);
const windowStart = (now: Date) =>
  hourKey(new Date(now.getTime() - INSPECTION_WINDOW_HOURS * HOUR_MS));

function usedBy(rows: readonly InspectionUsageRow[], lanes?: readonly GoogleInspectionLane[]) {
  return rows.reduce((n, r) => (lanes && !lanes.includes(r.lane) ? n : n + r.requests), 0);
}

/** Requests the sweep and repairs made in the window. */
export const pagesUsed = (rows: readonly InspectionUsageRow[]) => usedBy(rows, ['sweep', 'repair']);

/** Each limit that binds a lane: the lanes it counts, and the most they may reach. */
function limitsOf(
  lane: GoogleInspectionLane,
): { lanes?: readonly GoogleInspectionLane[]; max: number }[] {
  const shared = { max: INSPECTION_SHARED_LIMIT };
  const pages = { lanes: ['sweep', 'repair'] as const, max: INSPECTION_PAGES_LIMIT };
  switch (lane) {
    case 'gsc-inspect':
      return [shared, { lanes: ['gsc-inspect'], max: INSPECTION_RECRAWL_LIMIT }];
    case 'sweep':
      return [shared, pages, { lanes: ['sweep'], max: INSPECTION_SWEEP_LIMIT }];
    case 'repair':
      return [shared, pages];
  }
}

/** Requests `lane` may still start, given the window's rows. */
export function inspectionRoom(
  rows: readonly InspectionUsageRow[],
  lane: GoogleInspectionLane,
): number {
  return Math.max(0, Math.min(...limitsOf(lane).map((l) => l.max - usedBy(rows, l.lanes))));
}

/** When `lane` next has room, as an ISO time, or null when it has some now. */
export function inspectionFreesAt(
  rows: readonly InspectionUsageRow[],
  lane: GoogleInspectionLane,
): string | null {
  let left = [...rows].sort((a, b) => (a.hour < b.hour ? -1 : 1));
  let freed: string | null = null;
  while (inspectionRoom(left, lane) === 0 && left.length > 0) {
    freed = left[0]!.hour;
    left = left.filter((r) => r.hour !== freed);
  }
  if (freed === null) return null;
  // The hour leaves the window once its last minute is outside it.
  return new Date(
    Date.parse(`${freed}:00:00.000Z`) + (INSPECTION_WINDOW_HOURS + 1) * HOUR_MS,
  ).toISOString();
}

/** The window's rows, oldest first. */
export async function readInspectionUsage(db: Db, now: Date): Promise<InspectionUsageRow[]> {
  return db
    .select()
    .from(googleInspectionUsage)
    .where(gte(googleInspectionUsage.hour, windowStart(now)))
    .orderBy(googleInspectionUsage.hour, googleInspectionUsage.lane);
}

/** The same read as plain SQL, for `ops:search-console-reinspect` over the HTTP API. */
export const inspectionUsageQuery = (now: Date) => ({
  sql: 'select hour, lane, requests from google_inspection_usage where hour >= ? order by hour, lane',
  params: [windowStart(now)],
});

/** Reserve exactly `n` requests, or none. One statement, so it is atomic. */
async function reserve(db: Db, lane: GoogleInspectionLane, n: number, now: Date): Promise<boolean> {
  const from = windowStart(now);
  const checks = limitsOf(lane).map(({ lanes, max }) => {
    const only = lanes
      ? sql` and lane in (${sql.join(
          lanes.map((l) => sql`${l}`),
          sql`, `,
        )})`
      : sql``;
    return sql`(select coalesce(sum(requests), 0) from google_inspection_usage where hour >= ${from}${only}) + ${n} <= ${max}`;
  });
  const rows = await db.all(sql`
    insert into google_inspection_usage (hour, lane, requests)
    select ${hourKey(now)}, ${lane}, ${n} where ${sql.join(checks, sql` and `)}
    on conflict (hour, lane) do update set requests = requests + excluded.requests
    returning requests`);
  return rows.length > 0;
}

export interface InspectionBudget {
  /** Ask before EVERY request, retries included. False: do not send it. Throws when
   *  the ledger cannot be written, so an uncounted request is impossible. */
  take: () => Promise<boolean>;
  /** Requests allowed so far. */
  made: () => number;
  /** True once the shared or lane limit refused one. */
  spent: () => boolean;
  /** Give back what was reserved and not used. Call it when done, always. */
  release: () => Promise<void>;
}

/** Open a lane's budget for one consumer invocation of at most `max` requests. */
export function openInspectionBudget(
  db: Db,
  lane: GoogleInspectionLane,
  opts: { now?: () => Date; max?: number } = {},
): InspectionBudget {
  const { now = () => new Date(), max = Number.POSITIVE_INFINITY } = opts;
  let pool = 0;
  let poolHour = '';
  let made = 0;
  let spent = false;
  let queue: Promise<unknown> = Promise.resolve();

  const release = async () => {
    const unused = pool;
    pool = 0;
    if (unused === 0) return;
    try {
      await db
        .update(googleInspectionUsage)
        .set({ requests: sql`${googleInspectionUsage.requests} - ${unused}` })
        .where(and(eq(googleInspectionUsage.hour, poolHour), eq(googleInspectionUsage.lane, lane)));
    } catch {
      // Left counted: the budget errs low, never over.
    }
  };

  const takeOne = async (): Promise<boolean> => {
    if (made >= max || spent) return false;
    const at = now();
    // A block bought in an earlier hour goes back, so a request counts when it is made.
    if (pool > 0 && poolHour !== hourKey(at)) await release();
    if (pool === 0) {
      const room = inspectionRoom(await readInspectionUsage(db, at), lane);
      const want = Math.min(BLOCK, max - made, room);
      if (want > 0 && (await reserve(db, lane, want, at))) pool = want;
      // Another job took the room between the two statements: one is still worth a try.
      else if (want > 1 && (await reserve(db, lane, 1, at))) pool = 1;
      if (pool === 0) {
        spent = true;
        return false;
      }
      poolHour = hourKey(at);
    }
    pool--;
    made++;
    return true;
  };

  return {
    // One at a time: calls in flight together must not each buy a block.
    take: () => {
      const next = queue.then(takeOne);
      queue = next.catch(() => {});
      return next;
    },
    made: () => made,
    spent: () => spent,
    release,
  };
}
