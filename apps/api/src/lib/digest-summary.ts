/**
 * The short summary the 05:00 analytics digest leads with (AECI-2364).
 *
 * Eleven rows over three rolling windows that end at the last full UTC day, then
 * the "Needs you" counts. The Monday weekly digest (AECI-2532) reads the same rows
 * over 7 days, 30 days and all time, plus new vendors and published reviews.
 * Report-only reads: no audit row, no mutation. The email prints the figures only. It compared each with the window before it
 * until 2026-12-04, and that comparison was removed as not useful.
 *
 * Every part reads on its own and fails on its own. A part that throws is null,
 * and the email says that part could not be read rather than printing zeros.
 */

import type { AuditVendorActionName } from '@aeci/shared/audit-vendor-actions';
import { and, eq, gte, inArray, isNotNull, lt, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core';

import type { Db } from '../db/client';
import {
  auditLog,
  listingRequests,
  mailingList,
  pageViews,
  products,
  pageViewClassifications,
  profiles,
  reviews,
  vendors,
} from '../db/schema';
import { readClassificationSeries } from './admin-classification';
import { readAdminQueueCounts, type AdminQueueCounts } from './admin-queue-counts';
import { BOT, NOT_INTERNAL_BEFORE_RETRO_JOIN } from './page-view-predicates';
import { dbAll } from '../db/raw';

/** A window: a number of whole days ending with the last full UTC day, or all time. */
export type SummaryWindow = 1 | 7 | 30 | 'all';

/** The daily digest's windows. The order is the column order in the email. */
export const SUMMARY_WINDOWS = [1, 7, 30] as const satisfies readonly SummaryWindow[];

/** The weekly digest's windows (AECI-2532). */
export const WEEKLY_WINDOWS = [7, 30, 'all'] as const satisfies readonly SummaryWindow[];

/**
 * Where "all time" starts. Every stored timestamp is a later ISO string, so a window
 * from here holds every row the table still has.
 */
export const ALL_TIME_START = '1970-01-01T00:00:00.000Z';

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

/** One row's figure for each window that was read. A window not read is absent. */
export type WindowCounts = Partial<Record<SummaryWindow, number>>;

/** One class row's windows, plus how many days in each were not classified. */
export interface ClassWindowCounts {
  counts: WindowCounts;
  /** Days in the CURRENT window with no classification, per window. */
  unclassifiedDays: WindowCounts;
}

export interface DigestSummary {
  /** The last full UTC day, `YYYY-MM-DD`. Every window ends with it. */
  dayLabel: string;
  /** The windows read, in column order. */
  windows: readonly SummaryWindow[];
  /**
   * New products (first promote), listing requests, Google crawls, account
   * sign-ups, mailing list sign-ups, the net change in Free and Managed plans, and
   * vendors that edited their data. Null when the read failed. The email adds Free
   * and Managed into its Total plans row.
   */
  counts: {
    newProducts: WindowCounts;
    /** Vendor rows created. Only promote creates one, so this is vendors listed. */
    newVendors: WindowCounts;
    listingRequests: WindowCounts;
    googleCrawls: WindowCounts;
    newSignUps: WindowCounts;
    mailingListSignUps: WindowCounts;
    /** Reviews approved by moderation, by `moderated_at`. */
    reviewsPublished: WindowCounts;
    /** Net change in vendors on Free over each window. Can be negative. */
    freePlans: WindowCounts;
    /** Net change in live Managed licenses over each window. Can be negative. */
    managedPlans: WindowCounts;
    vendorsEditing: WindowCounts;
  } | null;
  /** "Visitors (likely people)" and "Unclear visitors". Null when the read failed. */
  classes: {
    likelyPeople: ClassWindowCounts;
    unclear: ClassWindowCounts;
  } | null;
  /** Live queue depths at run time. Null when the read failed. */
  queues: AdminQueueCounts | null;
}

/** Whole UTC days from `from` to `to`. */
function daysBetween(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / DAY_MS,
  );
}

/**
 * Whether the weekly digest goes out with this day's daily (AECI-2532): when the
 * reported day is a Sunday, so the run is Monday's and the week is Monday to Sunday.
 */
export function isWeeklyDigestDay(dayLabel: string): boolean {
  return new Date(`${dayLabel}T00:00:00.000Z`).getUTCDay() === 0;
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
  windows: readonly SummaryWindow[] = SUMMARY_WINDOWS,
): Partial<Record<SummaryWindow, { start: string; end: string }>> {
  const end = dayStartIso(shiftDay(dayLabel, 1));
  const out: Partial<Record<SummaryWindow, { start: string; end: string }>> = {};
  for (const w of windows) {
    out[w] = { start: w === 'all' ? ALL_TIME_START : dayStartIso(shiftDay(dayLabel, 1 - w)), end };
  }
  return out;
}

/** The bounds of each window, in order, and the earliest start among them. */
function boundsList(dayLabel: string, windows: readonly SummaryWindow[]) {
  const b = summaryBounds(dayLabel, windows);
  const list = windows.map((w) => ({ w, ...b[w]! }));
  const widest = list.reduce((min, x) => (x.start < min ? x.start : min), list[0]!.start);
  return { list, widest, end: list[0]!.end };
}

/** The column alias for one window in a one-row select. */
function alias(w: SummaryWindow): string {
  return `c_${w}`;
}

function readRow(row: Record<string, unknown> | undefined, windows: readonly SummaryWindow[]) {
  const out: WindowCounts = {};
  for (const w of windows) out[w] = Number(row?.[alias(w)] ?? 0);
  return out;
}

/**
 * One conditional sum per window over one timestamp column, in ONE query. The
 * `where` bounds the scan to the widest window, so an index on the column can seek
 * it.
 */
async function windowCounts(
  db: Db,
  table: PgTable,
  column: AnyPgColumn,
  dayLabel: string,
  windows: readonly SummaryWindow[],
  extra?: SQL,
): Promise<WindowCounts> {
  const { list, widest, end } = boundsList(dayLabel, windows);
  const fields = Object.fromEntries(
    list.map(({ w, start, end: to }) => [
      alias(w),
      sql<number>`coalesce(sum(case when ${column} >= ${start} and ${column} < ${to} then 1 else 0 end), 0)`,
    ]),
  );
  const [row] = await db
    .select(fields)
    .from(table)
    .where(and(gte(column, widest), lt(column, end), extra));
  return readRow(row, windows);
}

/**
 * {@link windowCounts} for distinct values of `key` rather than rows: how many
 * different vendors acted in each window, not how many times.
 */
async function windowDistinctCounts(
  db: Db,
  table: PgTable,
  column: AnyPgColumn,
  key: AnyPgColumn,
  dayLabel: string,
  windows: readonly SummaryWindow[],
  extra?: SQL,
): Promise<WindowCounts> {
  const { list, widest, end } = boundsList(dayLabel, windows);
  const fields = Object.fromEntries(
    list.map(({ w, start, end: to }) => [
      alias(w),
      sql<number>`count(distinct case when ${column} >= ${start} and ${column} < ${to} then ${key} end)`,
    ]),
  );
  const [row] = await db
    .select(fields)
    .from(table)
    .where(and(gte(column, widest), lt(column, end), extra));
  return readRow(row, windows);
}

/**
 * The net change in each plan over each window: the count at the window's end minus
 * the count at its start. Every window shares one end, so one instant per window plus
 * the end is read. All time starts before any row, so its figure is the count now.
 *
 * - **Free** is a vendor that is claimed (`owned_at` set, claim not ended, the test in
 *   `lib/claimed-vendors.ts`) and holds no live Managed license.
 * - **Managed** is one live license, so one product slot. A renewal re-terms its row
 *   in place and changes nothing here. `created_at`, not `starts_at`: an admin grant
 *   may date its term away from the day it lands.
 *
 * A vendor that moves from Free to Managed is -1 Free and +1 Managed. The counts at a
 * past instant are rebuilt from stored dates, so two events that clear a date undercount
 * history: "Return records to AECi" clears `owned_at`, and a seat that returns clears
 * `claim_ended_at`. Both are rare.
 */
async function readPlanNetChanges(
  db: Db,
  dayLabel: string,
  windows: readonly SummaryWindow[],
): Promise<{ free: WindowCounts; managed: WindowCounts }> {
  const { list, end } = boundsList(dayLabel, windows);
  const live = (t: string) =>
    sql`l.created_at < ${t} and (l.ended_at is null or l.ended_at >= ${t})`;
  const free = (t: string) => sql`coalesce(sum(case when v.owned_at < ${t}
    and (v.claim_ended_at is null or v.claim_ended_at >= ${t})
    and not exists (
      select 1 from licenses l join billing_accounts ba on ba.id = l.billing_account_id
      where ba.vendor_id = v.id and ${live(t)}
    ) then 1 else 0 end), 0)`;
  const managed = (t: string) => sql`coalesce(sum(case when ${live(t)} then 1 else 0 end), 0)`;
  // `e` is the count at the shared end, each `c_<window>` the count at that start.
  const columns = (count: (t: string) => SQL) =>
    sql.join(
      [
        sql`${count(end)} as e`,
        ...list.map(({ w, start }) => sql`${count(start)} as ${sql.identifier(alias(w))}`),
      ],
      sql`, `,
    );
  type Row = Record<string, number>;
  const [[f], [m]] = await Promise.all([
    dbAll<Row>(db, sql`select ${columns(free)} from vendors v where v.owned_at is not null`),
    dbAll<Row>(db, sql`select ${columns(managed)} from licenses l`),
  ]);
  const net = (r: Row | undefined): WindowCounts => {
    const e = Number(r?.e ?? 0);
    const out: WindowCounts = {};
    for (const { w } of list) out[w] = e - Number(r?.[alias(w)] ?? 0);
    return out;
  };
  return { free: net(f), managed: net(m) };
}

async function readCounts(
  db: Db,
  dayLabel: string,
  windows: readonly SummaryWindow[],
): Promise<DigestSummary['counts']> {
  const [
    newProducts,
    newVendors,
    listings,
    googleCrawls,
    newSignUps,
    mailingListSignUps,
    reviewsPublished,
    plans,
    vendorsEditing,
  ] = await Promise.all([
    // `promoted_at` is set once, on the first promote (`schema.ts`). `created_at`
    // would also count a product that was inserted but never shown.
    windowCounts(
      db,
      products,
      products.promotedAt,
      dayLabel,
      windows,
      isNotNull(products.promotedAt),
    ),
    // Only promote inserts a vendor (`routes/promote.ts`), so a new row is a new listing.
    windowCounts(db, vendors, vendors.createdAt, dayLabel, windows),
    windowCounts(db, listingRequests, listingRequests.createdAt, dayLabel, windows),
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
      windows,
      and(BOT, eq(pageViews.botName, 'Googlebot'), NOT_INTERNAL_BEFORE_RETRO_JOIN),
    ),
    windowCounts(db, profiles, profiles.createdAt, dayLabel, windows),
    // Every new row, whether or not it unsubscribed since. A resubscribe reuses
    // its row and keeps the first `created_at`, so it is not a new sign-up.
    windowCounts(db, mailingList, mailingList.createdAt, dayLabel, windows),
    // A review is public once approved. `moderated_at` is when that happened. A review
    // removed or withdrawn since then no longer counts.
    windowCounts(
      db,
      reviews,
      reviews.moderatedAt,
      dayLabel,
      windows,
      eq(reviews.status, 'approved'),
    ),
    readPlanNetChanges(db, dayLabel, windows),
    // A vendor seat's write records `actor_type = 'user'` and `vendor_id` = the
    // acting vendor (`vendorAuditEntry`). An AECi admin acting for the vendor
    // records `admin` and is not counted. `audit_log_action_idx` seeks the range.
    windowDistinctCounts(
      db,
      auditLog,
      auditLog.createdAt,
      auditLog.vendorId,
      dayLabel,
      windows,
      and(
        inArray(auditLog.action, [...VENDOR_DATA_EDIT_ACTIONS]),
        eq(auditLog.actorType, 'user'),
        isNotNull(auditLog.vendorId),
      ),
    ),
  ]);
  return {
    newProducts,
    newVendors,
    listingRequests: listings,
    googleCrawls,
    newSignUps,
    mailingListSignUps,
    reviewsPublished,
    freePlans: plans.free,
    managedPlans: plans.managed,
    vendorsEditing,
  };
}

/**
 * Sums the stored per-day class views into each window. A day with no
 * classification adds nothing and is counted in `unclassifiedDays`, so the email
 * can say the figure is short rather than present it as complete. All time runs from
 * `firstDay`, the earliest classified day, so the days before it are not gaps.
 */
export function sumClassWindows(
  perDay: ReadonlyMap<string, { version: string; views: Record<string, number> }>,
  dayLabel: string,
  cls: string,
  windows: readonly SummaryWindow[] = SUMMARY_WINDOWS,
  firstDay: string | null = null,
): ClassWindowCounts {
  const counts: WindowCounts = {};
  const unclassifiedDays: WindowCounts = {};
  for (const w of windows) {
    const days = w === 'all' ? (firstDay ? daysBetween(firstDay, dayLabel) + 1 : 0) : w;
    let total = 0;
    let missing = 0;
    for (let i = 0; i < days; i++) {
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

/** The earliest day with a stored classification, or null when there is none. */
async function firstClassifiedDay(db: Db): Promise<string | null> {
  const [row] = await db
    .select({ day: sql<string | null>`min(${pageViewClassifications.viewDay})` })
    .from(pageViewClassifications);
  return row?.day ?? null;
}

async function readClasses(
  db: Db,
  dayLabel: string,
  windows: readonly SummaryWindow[],
): Promise<DigestSummary['classes']> {
  const firstDay = windows.includes('all') ? await firstClassifiedDay(db) : null;
  const longest = Math.max(...windows.map((w) => (w === 'all' ? 0 : w)));
  const fromDay =
    firstDay && firstDay < shiftDay(dayLabel, 1 - longest)
      ? firstDay
      : shiftDay(dayLabel, 1 - longest);
  const perDay = await readClassSeriesChunked(db, fromDay, dayLabel);
  return {
    likelyPeople: sumClassWindows(
      perDay,
      dayLabel,
      'browser_with_human_evidence',
      windows,
      firstDay,
    ),
    unclear: sumClassWindows(perDay, dayLabel, 'unresolved', windows, firstDay),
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

/**
 * Every read the summary needs. Never throws: a failed part is null. The weekly
 * digest passes {@link WEEKLY_WINDOWS} and does not print the queues.
 */
export async function collectDigestSummary(
  db: Db,
  dayLabel: string,
  windows: readonly SummaryWindow[] = SUMMARY_WINDOWS,
): Promise<DigestSummary> {
  const [counts, classes, queues] = await Promise.all([
    orNull(() => readCounts(db, dayLabel, windows), 'counts'),
    orNull(() => readClasses(db, dayLabel, windows), 'classes'),
    orNull(() => readQueues(db), 'queues'),
  ]);
  return { dayLabel, windows, counts, classes, queues };
}
