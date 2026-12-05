/**
 * The short summary the 05:00 analytics digest leads with (AECI-2364).
 *
 * Eight rows over three rolling windows that end at the last full UTC day, then
 * the "Needs you" counts. Report-only reads: no audit row, no mutation. The
 * email prints the figures only. It compared each with the window before it
 * until 2026-12-04, and that comparison was removed as not useful.
 *
 * Every part reads on its own and fails on its own. A part that throws is null,
 * and the email says that part could not be read rather than printing zeros.
 */

import type { AuditVendorActionName } from '@aeci/shared/audit-vendor-actions';
import { and, eq, gte, inArray, isNotNull, lt, sql, type SQL } from 'drizzle-orm';
import type { AnySQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core';

import type { Db } from '../db/client';
import {
  auditLog,
  listingRequests,
  mailingList,
  pageViews,
  products,
  profiles,
} from '../db/schema';
import { readClassificationSeries } from './admin-classification';
import { readAdminQueueCounts, type AdminQueueCounts } from './admin-queue-counts';
import { BOT, NOT_INTERNAL_BEFORE_RETRO_JOIN } from './page-view-predicates';

/** The three windows, in days. The order is the column order in the email. */
export const SUMMARY_WINDOWS = [1, 7, 30] as const;
export type SummaryWindow = (typeof SUMMARY_WINDOWS)[number];

const DAY_MS = 86_400_000;

/**
 * The audit actions that count as a vendor editing its data for the "Vendors
 * that edited" row. Each is a write a vendor seat makes to public catalog
 * content: a product it creates, its company or product details, versions,
 * integrations, connector
 * mappings, claims and attestations, and the owner's answer to a change
 * request that writes the catalog. Left out on purpose: "Looks right" reviews,
 * which change nothing, contests a vendor files, which ask rather than write,
 * review replies, seats, billing and licenses.
 */
export const VENDOR_DATA_EDIT_ACTIONS = [
  'vendor.updated',
  // A vendor's direct create (`vendor-product-create.ts`) and a proposal accept.
  // Not in the vendor action registry, because promote writes it too. Promote
  // records `actor_type = 'workflow'` and no vendor, so the filter below drops it.
  'product.created',
  'product.updated',
  'product_version.created',
  'product_version.updated',
  'product_version.deleted',
  'product_proposal.accepted',
  'claim.created',
  'attestation.created',
  'attestation.retracted',
  'integration.created',
  'integration.claimed',
  'integration.updated',
  'integration.link_set',
  'integration.link_removed',
  'integration.retired',
  'integration.restored',
  'connector_mapping.updated',
  'integration.contest.accepted',
  'integration.pair_contest.accepted',
] as const satisfies readonly (AuditVendorActionName | 'product.created')[];

/** One row's figure for each of the three windows. */
export type WindowCounts = Record<SummaryWindow, number>;

/** One class row's three windows, plus how many days in each were not classified. */
export interface ClassWindowCounts {
  counts: WindowCounts;
  /** Days in the CURRENT window with no classification, per window. */
  unclassifiedDays: Record<SummaryWindow, number>;
}

export interface DigestSummary {
  /** The last full UTC day, `YYYY-MM-DD`. Every window ends with it. */
  dayLabel: string;
  /**
   * New products (first promote), listing requests, Google crawls, account
   * sign-ups, mailing list sign-ups and vendors that edited their data. Null when
   * the read failed.
   */
  counts: {
    newProducts: WindowCounts;
    listingRequests: WindowCounts;
    googleCrawls: WindowCounts;
    newSignUps: WindowCounts;
    mailingListSignUps: WindowCounts;
    vendorsEditing: WindowCounts;
  } | null;
  /** "Likely people" and "Unclear visitors". Null when the read failed. */
  classes: {
    likelyPeople: ClassWindowCounts;
    unclear: ClassWindowCounts;
  } | null;
  /** Live queue depths at run time. Null when the read failed. */
  queues: AdminQueueCounts | null;
}

/** `label` moved by `delta` whole UTC days. */
function shiftDay(label: string, delta: number): string {
  return new Date(Date.parse(`${label}T00:00:00.000Z`) + delta * DAY_MS).toISOString().slice(0, 10);
}

function dayStartIso(label: string): string {
  return `${label}T00:00:00.000Z`;
}

/**
 * The ISO bounds `[start, end)` of every window. `end` is the start of the day
 * after `dayLabel`.
 */
export function summaryBounds(
  dayLabel: string,
): Record<SummaryWindow, { start: string; end: string }> {
  const end = dayStartIso(shiftDay(dayLabel, 1));
  const out = {} as Record<SummaryWindow, { start: string; end: string }>;
  for (const w of SUMMARY_WINDOWS) out[w] = { start: dayStartIso(shiftDay(dayLabel, 1 - w)), end };
  return out;
}

/**
 * Three conditional sums over one timestamp column in ONE query, one per
 * window. The `where` bounds the scan to the widest window, so an index on the
 * column can seek it.
 */
async function windowCounts(
  db: Db,
  table: SQLiteTable,
  column: AnySQLiteColumn,
  dayLabel: string,
  extra?: SQL,
): Promise<WindowCounts> {
  const b = summaryBounds(dayLabel);
  const sum = (from: string, to: string) =>
    sql<number>`coalesce(sum(case when ${column} >= ${from} and ${column} < ${to} then 1 else 0 end), 0)`;
  const [row] = await db
    .select({
      c1: sum(b[1].start, b[1].end),
      c7: sum(b[7].start, b[7].end),
      c30: sum(b[30].start, b[30].end),
    })
    .from(table)
    .where(and(gte(column, b[30].start), lt(column, b[30].end), extra));
  return { 1: Number(row?.c1 ?? 0), 7: Number(row?.c7 ?? 0), 30: Number(row?.c30 ?? 0) };
}

/**
 * {@link windowCounts} for distinct values of `key` rather than rows: how many
 * different vendors acted in each window, not how many times.
 */
async function windowDistinctCounts(
  db: Db,
  table: SQLiteTable,
  column: AnySQLiteColumn,
  key: AnySQLiteColumn,
  dayLabel: string,
  extra?: SQL,
): Promise<WindowCounts> {
  const b = summaryBounds(dayLabel);
  const distinct = (from: string, to: string) =>
    sql<number>`count(distinct case when ${column} >= ${from} and ${column} < ${to} then ${key} end)`;
  const [row] = await db
    .select({
      c1: distinct(b[1].start, b[1].end),
      c7: distinct(b[7].start, b[7].end),
      c30: distinct(b[30].start, b[30].end),
    })
    .from(table)
    .where(and(gte(column, b[30].start), lt(column, b[30].end), extra));
  return { 1: Number(row?.c1 ?? 0), 7: Number(row?.c7 ?? 0), 30: Number(row?.c30 ?? 0) };
}

async function readCounts(db: Db, dayLabel: string): Promise<DigestSummary['counts']> {
  const [newProducts, listings, googleCrawls, newSignUps, mailingListSignUps, vendorsEditing] =
    await Promise.all([
      // `promoted_at` is set once, on the first promote (`schema.ts`). `created_at`
      // would also count a product that was inserted but never shown.
      windowCounts(db, products, products.promotedAt, dayLabel, isNotNull(products.promotedAt)),
      windowCounts(db, listingRequests, listingRequests.createdAt, dayLabel),
      // `Google-InspectionTool` is its own `bot_name` since AECI-2061, so the
      // operator's own Search Console tests are not counted here. The path and flag
      // halves of the internal filter apply. The operator-pair retro-join does not:
      // a Googlebot row cannot carry an operator's browser, and the join is a
      // correlated subquery per row over 30 days.
      windowCounts(
        db,
        pageViews,
        pageViews.createdAt,
        dayLabel,
        and(BOT, eq(pageViews.botName, 'Googlebot'), NOT_INTERNAL_BEFORE_RETRO_JOIN),
      ),
      windowCounts(db, profiles, profiles.createdAt, dayLabel),
      // Every new row, whether or not it unsubscribed since. A resubscribe reuses
      // its row and keeps the first `created_at`, so it is not a new sign-up.
      windowCounts(db, mailingList, mailingList.createdAt, dayLabel),
      // A vendor seat's write records `actor_type = 'user'` and `vendor_id` = the
      // acting vendor (`vendorAuditEntry`). An AECi admin acting for the vendor
      // records `admin` and is not counted. `audit_log_action_idx` seeks the range.
      windowDistinctCounts(
        db,
        auditLog,
        auditLog.createdAt,
        auditLog.vendorId,
        dayLabel,
        and(
          inArray(auditLog.action, [...VENDOR_DATA_EDIT_ACTIONS]),
          eq(auditLog.actorType, 'user'),
          isNotNull(auditLog.vendorId),
        ),
      ),
    ]);
  return {
    newProducts,
    listingRequests: listings,
    googleCrawls,
    newSignUps,
    mailingListSignUps,
    vendorsEditing,
  };
}

/**
 * Sums the stored per-day class views into the three windows. A day with no
 * classification adds nothing and is counted in `unclassifiedDays`, so the email
 * can say the figure is short rather than present it as complete.
 */
export function sumClassWindows(
  perDay: ReadonlyMap<string, { version: string; views: Record<string, number> }>,
  dayLabel: string,
  cls: string,
): ClassWindowCounts {
  const counts = {} as WindowCounts;
  const unclassifiedDays = {} as Record<SummaryWindow, number>;
  for (const w of SUMMARY_WINDOWS) {
    let total = 0;
    let missing = 0;
    for (let i = 0; i < w; i++) {
      const day = perDay.get(shiftDay(dayLabel, -i));
      total += day?.views[cls] ?? 0;
      if (!day) missing += 1;
    }
    counts[w] = total;
    unclassifiedDays[w] = missing;
  }
  return { counts, unclassifiedDays };
}

/**
 * Days per `readClassificationSeries` call. That read binds two parameters per
 * classified day plus the internal-traffic filter's own, and D1 refuses a
 * statement with more than 100 bound parameters. The in-memory test database
 * does not enforce the limit, so the chunk size is the guard.
 */
export const CLASS_SERIES_CHUNK_DAYS = 15;

/** The per-day class views for `[fromDay, toDay]`, read in chunks. */
export async function readClassSeriesChunked(
  db: Db,
  fromDay: string,
  toDay: string,
): Promise<Map<string, { version: string; views: Record<string, number> }>> {
  const perDay = new Map<string, { version: string; views: Record<string, number> }>();
  let start = fromDay;
  while (start <= toDay) {
    const end = shiftDay(start, CLASS_SERIES_CHUNK_DAYS - 1);
    const chunk = await readClassificationSeries(db, {
      fromDay: start,
      toDay: end < toDay ? end : toDay,
    });
    for (const [day, v] of chunk.perDay) perDay.set(day, v);
    start = shiftDay(start, CLASS_SERIES_CHUNK_DAYS);
  }
  return perDay;
}

async function readClasses(db: Db, dayLabel: string): Promise<DigestSummary['classes']> {
  const perDay = await readClassSeriesChunked(db, shiftDay(dayLabel, -(30 - 1)), dayLabel);
  return {
    likelyPeople: sumClassWindows(perDay, dayLabel, 'browser_with_human_evidence'),
    unclear: sumClassWindows(perDay, dayLabel, 'unresolved'),
  };
}

/**
 * Open listing requests are not read here: the support inbox agent works them
 * from the alert email, so the digest does not list them under "Needs you".
 */
async function readQueues(db: Db): Promise<DigestSummary['queues']> {
  return readAdminQueueCounts(db);
}

async function orNull<T>(read: () => Promise<T>, part: string): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    console.warn(`[analytics-digest] summary part "${part}" could not be read`, err);
    return null;
  }
}

/** Every read the summary needs. Never throws: a failed part is null. */
export async function collectDigestSummary(db: Db, dayLabel: string): Promise<DigestSummary> {
  const [counts, classes, queues] = await Promise.all([
    orNull(() => readCounts(db, dayLabel), 'counts'),
    orNull(() => readClasses(db, dayLabel), 'classes'),
    orNull(() => readQueues(db), 'queues'),
  ]);
  return { dayLabel, counts, classes, queues };
}
