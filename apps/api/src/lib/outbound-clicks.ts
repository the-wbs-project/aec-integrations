/**
 * Outbound clicks in D1 (AECI-940, `VENDOR_PERFORMANCE_SPEC.md` §3.8): the write behind
 * `POST /api/internal/outbound-clicks/day`, and the reads behind the Performance report
 * and the data-quality checks.
 *
 * ─── Where the numbers come from ─────────────────────────────────────────────
 *
 * Outbound clicks exist only as the consented PostHog event `external_link_clicked`
 * (`ANALYTICS.md` §4). ADR 0024 keeps every PostHog key out of the Workers, so the
 * Worker never asks PostHog. A GitHub Actions job (`outbound-clicks-export.yml`) runs a
 * HogQL query that groups the events inside PostHog, and posts one UTC day of totals
 * at a time. Only totals arrive: no person, session, IP address or event row.
 *
 * What a total means: clicks by visitors who accepted analytics, minus the operator
 * (PostHog's internal-user filter) and the clients PostHog itself flags as bots. It is
 * an undercount by design, and it is not filtered by our own traffic classes, so it is
 * never divided by our counted views (§2.1: "never totals").
 *
 * ─── The ledger invariant ────────────────────────────────────────────────────
 *
 * The `search_console_daily` design (`search-console-pages.ts`), and its lessons:
 *
 * - **Replace, not merge.** The FIRST batch deletes the day's rows and its ledger row.
 *   A row PostHog no longer reports for the day (an event deleted with a person) must
 *   not survive the re-pull, and the trailing re-pull must not count a day twice.
 * - **Ledger row last.** The rows go in multi-row inserts, split into batches of
 *   {@link STATEMENTS_PER_BATCH} and committed in order, and the ledger row is the last
 *   statement of the last batch. A write that stops between batches leaves no ledger
 *   row, so the day reads as unavailable, never as a partial figure and never as zero.
 *   The runner sees the error and the next run posts the day again.
 * - **A day with no row is unavailable.** A ledger row with `rows = 0` is a real zero.
 *
 * ─── Retention ───────────────────────────────────────────────────────────────
 *
 * {@link OUTBOUND_CLICKS_RETENTION_DAYS} (730) days, the privacy policy's two years for
 * product analytics events, so a total never outlives the events it counts. Every write
 * prunes first, in its first batch: ledger rows older than the floor, then the click
 * rows. Ledger first, so a prune that stopped half way leaves rows with no ledger row,
 * which read as unavailable, never a ledger row over missing rows. The export runs
 * daily, so the prune runs daily. If the export stops, the stale alert fires
 * (`data-quality.ts`, `outbound_clicks_stale`) long before a row passes two years.
 *
 * ─── No audit row ────────────────────────────────────────────────────────────
 *
 * Exempt under ADR 0022's 2026-12-16 amendment, on the 2026-11-24 operator-only route:
 * a reading of an external system, rebuilt by re-running the export, read only by the
 * admin Insights tab. The vendor handoff (AECI-2499) re-runs the test. The run's record
 * is the runner's log, the `aeci.outbound_clicks.ingest` metric and the ledger itself.
 */

import {
  OUTBOUND_CLICKS_RETENTION_DAYS,
  canonicalPairIds,
  isUtcDay,
  outboundClickSourceKey,
  type OutboundClickDayRequest,
  type OutboundClickDayResponse,
} from '@aeci/shared';
import { and, asc, desc, eq, gte, lt, lte, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';

import type { Db } from '../db/client';
import { outboundClickDaily, outboundClickPulls, products, vendors } from '../db/schema';
import { shiftDay } from './admin-analytics';
import type { BatchStmt, BatchTuple } from './audit';
import { runBatch } from '../db/batch';
import { jsonEach } from '../db/dialect';

/** Statements per `db.batch`, as in `search-console-pages.ts`. */
const STATEMENTS_PER_BATCH = 50;

/** 13 bound columns a row: 7 rows stay under D1's 100 bound parameters. */
const ROWS_PER_STATEMENT = 7;

// ─── Write ────────────────────────────────────────────────────────────────────

/** Which of `ids` exist in `table`, read as one JSON array so the parameter count is fixed. */
async function existingIds(
  db: Db,
  table: typeof products | typeof vendors,
  ids: ReadonlySet<string>,
): Promise<Set<string>> {
  if (ids.size === 0) return new Set();
  const rows = await db
    .select({ id: table.id })
    .from(table)
    .where(sql`${table.id} in (select value from ${jsonEach(JSON.stringify([...ids]))})`);
  return new Set(rows.map((r) => r.id));
}

/**
 * Store one day: prune past retention, delete what the day held, then its rows, then its
 * ledger row, in that order (the ledger invariant). Throws on a D1 error, which the route answers 500 and
 * the runner retries. `pulledAt` stamps every row and the ledger row.
 */
export async function writeOutboundClickDay(
  db: Db,
  input: OutboundClickDayRequest & { pulledAt: string },
): Promise<OutboundClickDayResponse & { statements: number; batches: number }> {
  const { day, unattributed, source, pulledAt } = input;
  const truncated = input.truncated ?? false;

  // The stored keys, and the catalog ids each row may name.
  const rows = input.rows.map((r) => {
    const sourceKey = outboundClickSourceKey(r.source_entity_type, r.source_entity_id);
    const [pairA, pairB] =
      r.source_entity_type === 'pair'
        ? (sourceKey.split(':') as [string, string])
        : ([null, null] as const);
    return {
      ...r,
      sourceKey,
      ownerKey: r.owner_vendor_id?.toLowerCase() ?? '',
      pairA,
      pairB,
    };
  });
  const productIds = new Set<string>();
  const vendorIds = new Set<string>();
  for (const r of rows) {
    if (r.source_entity_type === 'product') productIds.add(r.sourceKey);
    if (r.source_entity_type === 'vendor') vendorIds.add(r.sourceKey);
    if (r.pairA) productIds.add(r.pairA);
    if (r.pairB) productIds.add(r.pairB);
    if (r.ownerKey) vendorIds.add(r.ownerKey);
  }
  const [liveProducts, liveVendors, before] = await Promise.all([
    existingIds(db, products, productIds),
    existingIds(db, vendors, vendorIds),
    db
      .select({ day: outboundClickPulls.day })
      .from(outboundClickPulls)
      .where(eq(outboundClickPulls.day, day))
      .limit(1)
      .then((r) => r[0]),
  ]);
  const p = (id: string | null) => (id !== null && liveProducts.has(id) ? id : null);
  const v = (id: string) => (id !== '' && liveVendors.has(id) ? id : null);

  // A row is stored only when every id it names exists now. The PostHog project key is
  // public, so an id the catalog does not hold is forged or stale: its clicks are
  // counted on the ledger (`unresolved`) and never stored as a real click.
  let unresolved = 0;
  let clicks = 0;
  const values = rows.flatMap((r) => {
    const productId = r.source_entity_type === 'product' ? p(r.sourceKey) : null;
    const vendorId = r.source_entity_type === 'vendor' ? v(r.sourceKey) : null;
    const pairProductAId = p(r.pairA);
    const pairProductBId = p(r.pairB);
    const ownerVendorId = v(r.ownerKey);
    const sourceResolved =
      r.source_entity_type === 'product'
        ? productId !== null
        : r.source_entity_type === 'vendor'
          ? vendorId !== null
          : pairProductAId !== null && pairProductBId !== null;
    if (!sourceResolved || (r.ownerKey !== '' && ownerVendorId === null)) {
      unresolved += r.clicks;
      return [];
    }
    clicks += r.clicks;
    return [
      {
        day,
        sourceEntityType: r.source_entity_type,
        sourceKey: r.sourceKey,
        ownerKey: r.ownerKey,
        linkOrigin: r.link_origin,
        linkPurpose: r.link_purpose,
        productId,
        vendorId,
        pairProductAId,
        pairProductBId,
        ownerVendorId,
        clicks: r.clicks,
        pulledAt,
      },
    ];
  });

  // FIRST, in the first batch: the retention prune (ledger first), then the day's old
  // rows and its ledger row.
  const floor = shiftDay(pulledAt.slice(0, 10), -OUTBOUND_CLICKS_RETENTION_DAYS);
  const stmts: BatchStmt[] = [
    db.delete(outboundClickPulls).where(lt(outboundClickPulls.day, floor)),
    db.delete(outboundClickDaily).where(lt(outboundClickDaily.day, floor)),
    db.delete(outboundClickDaily).where(eq(outboundClickDaily.day, day)),
    db.delete(outboundClickPulls).where(eq(outboundClickPulls.day, day)),
  ];
  for (let i = 0; i < values.length; i += ROWS_PER_STATEMENT) {
    stmts.push(db.insert(outboundClickDaily).values(values.slice(i, i + ROWS_PER_STATEMENT)));
  }
  // LAST, so it commits only after every row above it (the ledger invariant).
  stmts.push(
    db.insert(outboundClickPulls).values({
      day,
      rows: values.length,
      clicks,
      unattributed,
      unresolved,
      truncated,
      pulledAt,
      source,
    }),
  );
  for (let i = 0; i < stmts.length; i += STATEMENTS_PER_BATCH) {
    await runBatch(db, stmts.slice(i, i + STATEMENTS_PER_BATCH) as BatchTuple);
  }
  return {
    day,
    rows: values.length,
    clicks,
    unattributed,
    unresolved,
    truncated,
    replaced: before !== undefined,
    statements: stmts.length,
    batches: Math.ceil(stmts.length / STATEMENTS_PER_BATCH),
  };
}

// ─── Read: the Performance report ─────────────────────────────────────────────

/** A stored row as the report reads it: entity columns only, never the raw keys. */
export interface OutboundClickGroup {
  day: string;
  productId: string | null;
  vendorId: string | null;
  pairA: string | null;
  pairB: string | null;
  ownerVendorId: string | null;
  linkOrigin: string;
  clicks: number;
}

/** What the report needs to know about click coverage. */
export interface OutboundClickCoverage {
  /** Days in the read range with a ledger row. */
  pulled: Set<string>;
  /** Days in the read range the runner cut at the row cap (`truncated`). */
  truncated: Set<string>;
  /** The oldest ledger day overall: "clicks collected from". Null with no ledger row. */
  since: string | null;
}

/**
 * The scope's click rows and the ledger over `[fromDay, toDay]`. One read per table,
 * plus the ledger's oldest day (one index end). The row read seeks the four partial
 * entity indexes; the table holds a few hundred rows a day at most.
 */
export async function readOutboundClicks(
  db: Db,
  scope: { vendorId: string | null; productIds: readonly string[] },
  fromDay: string,
  toDay: string,
): Promise<{ rows: OutboundClickGroup[]; coverage: OutboundClickCoverage }> {
  const ids = JSON.stringify(scope.productIds);
  const inIds = (col: PgColumn) => sql`${col} in (select value from ${jsonEach(ids)})`;
  const arms = [
    inIds(outboundClickDaily.productId),
    inIds(outboundClickDaily.pairProductAId),
    inIds(outboundClickDaily.pairProductBId),
  ];
  if (scope.vendorId !== null)
    arms.unshift(sql`${outboundClickDaily.vendorId} = ${scope.vendorId}`);
  const [rows, ledger, first] = await Promise.all([
    db
      .select({
        day: outboundClickDaily.day,
        productId: outboundClickDaily.productId,
        vendorId: outboundClickDaily.vendorId,
        pairA: outboundClickDaily.pairProductAId,
        pairB: outboundClickDaily.pairProductBId,
        ownerVendorId: outboundClickDaily.ownerVendorId,
        linkOrigin: outboundClickDaily.linkOrigin,
        clicks: outboundClickDaily.clicks,
      })
      .from(outboundClickDaily)
      .where(
        and(
          gte(outboundClickDaily.day, fromDay),
          lte(outboundClickDaily.day, toDay),
          sql`(${sql.join(arms, sql` or `)})`,
        ),
      ),
    db
      .select({ day: outboundClickPulls.day, truncated: outboundClickPulls.truncated })
      .from(outboundClickPulls)
      .where(and(gte(outboundClickPulls.day, fromDay), lte(outboundClickPulls.day, toDay))),
    db
      .select({ day: outboundClickPulls.day })
      .from(outboundClickPulls)
      .orderBy(asc(outboundClickPulls.day))
      .limit(1)
      .then((r) => r[0]),
  ]);
  return {
    rows: rows.map((r) => ({ ...r, clicks: Number(r.clicks) })),
    coverage: {
      pulled: new Set(ledger.map((r) => r.day)),
      truncated: new Set(ledger.filter((r) => r.truncated).map((r) => r.day)),
      since: first?.day ?? null,
    },
  };
}

/** One entity's clicks in each window. */
export interface ClickWindowCounts {
  cur: number;
  prev: number;
}

/** The three §3.2 buckets of a pair page, per window. */
export interface PairClickBuckets {
  cur: { to_you: number; shared: number; elsewhere: number };
  prev: { to_you: number; shared: number; elsewhere: number };
}

export interface OutboundClicksFold {
  /** Delivered clicks (owner = the vendor) from the scope's pages, per day. */
  deliveredPerDay: Map<string, number>;
  /** Delivered clicks from each in-scope product's own page. */
  productDelivered: Map<string, ClickWindowCounts>;
  /** Per canonical pair key with both sides known, the three buckets. */
  pairBuckets: Map<string, PairClickBuckets & { a: string; b: string }>;
}

const emptyBuckets = () => ({ to_you: 0, shared: 0, elsewhere: 0 });

/**
 * Fold the rows for vendor `vendorId`. The scope's pages are its profile (when no
 * product is picked), its in-scope products' pages, and pair pages naming an in-scope
 * product: the same pages its views count. A click is **delivered** when the link's
 * owner is the vendor (§3.2). On a pair page it falls in one bucket: delivered
 * ("to you"), shared (`link_origin = 'aeci'`, owner not the vendor), else elsewhere.
 *
 * Days the ledger lacks are skipped here: the caller treats them as unavailable.
 */
export function foldOutboundClicks(
  rows: readonly OutboundClickGroup[],
  input: {
    vendorId: string;
    scopeIds: readonly string[];
    picked: boolean;
    currentFrom: string;
    pulled: ReadonlySet<string>;
  },
): OutboundClicksFold {
  const inScope = new Set(input.scopeIds);
  const out: OutboundClicksFold = {
    deliveredPerDay: new Map(),
    productDelivered: new Map(),
    pairBuckets: new Map(),
  };
  for (const r of rows) {
    if (!input.pulled.has(r.day)) continue;
    const cur = r.day >= input.currentFrom;
    const delivered = r.ownerVendorId === input.vendorId;
    const n = r.clicks;
    const isPair = r.pairA !== null || r.pairB !== null;
    const inPage =
      r.productId !== null
        ? inScope.has(r.productId)
        : isPair
          ? (r.pairA !== null && inScope.has(r.pairA)) || (r.pairB !== null && inScope.has(r.pairB))
          : r.vendorId === input.vendorId && !input.picked;
    if (!inPage) continue;
    if (delivered) {
      out.deliveredPerDay.set(r.day, (out.deliveredPerDay.get(r.day) ?? 0) + n);
    }
    if (r.productId !== null && delivered) {
      const c = out.productDelivered.get(r.productId) ?? { cur: 0, prev: 0 };
      if (cur) c.cur += n;
      else c.prev += n;
      out.productDelivered.set(r.productId, c);
    }
    if (isPair) {
      const [a, b] = canonicalPairIds(r.pairA, r.pairB);
      if (a === null || b === null) continue;
      const key = `${a}:${b}`;
      const c = out.pairBuckets.get(key) ?? { a, b, cur: emptyBuckets(), prev: emptyBuckets() };
      const half = cur ? c.cur : c.prev;
      if (delivered) half.to_you += n;
      else if (r.linkOrigin === 'aeci') half.shared += n;
      else half.elsewhere += n;
      out.pairBuckets.set(key, c);
    }
  }
  return out;
}

// ─── Read: freshness, for the data-quality checks ─────────────────────────────

/** The ledger's shape over the retention period. */
export interface OutboundClickLedgerState {
  /** The newest ledgered day, or null when the tier never received a day. */
  newest: string | null;
  /** The oldest ledgered day inside retention, or null. */
  oldest: string | null;
  /** Days between `oldest` and `newest` with no ledger row, oldest first. */
  missing: string[];
}

/**
 * The ledger's days from the retention floor up to `today`, and the gaps between the
 * oldest and the newest. At most {@link OUTBOUND_CLICKS_RETENTION_DAYS} rows.
 */
export async function readOutboundClickLedgerState(
  db: Db,
  today: string,
): Promise<OutboundClickLedgerState> {
  const floor = shiftDay(today, -OUTBOUND_CLICKS_RETENTION_DAYS);
  const rows = await db
    .select({ day: outboundClickPulls.day })
    .from(outboundClickPulls)
    .where(gte(outboundClickPulls.day, floor))
    .orderBy(desc(outboundClickPulls.day));
  // A stored day that is not a real calendar day (written by hand, or before the
  // contract refused one) is skipped, so the walk below always terminates.
  const valid = rows.filter((r) => isUtcDay(r.day) && r.day <= today);
  if (valid.length === 0) return { newest: null, oldest: null, missing: [] };
  const days = new Set(valid.map((r) => r.day));
  const newest = valid[0]!.day;
  const oldest = valid[valid.length - 1]!.day;
  const missing: string[] = [];
  for (let d = oldest; d < newest; d = shiftDay(d, 1)) if (!days.has(d)) missing.push(d);
  return { newest, oldest, missing };
}

// ─── Data-quality checks ──────────────────────────────────────────────────────

/**
 * The newest stored day may be this many days behind today (UTC) before
 * `outbound_clicks_stale` fires. The export runs at 02:20 UTC and posts through
 * yesterday, so at the 04:00 data-quality run the newest day is normally yesterday.
 * Two days behind means one run failed or never started, and the next one also
 * did not recover it.
 */
export const OUTBOUND_CLICKS_STALE_DAYS = 2;

/** The runbook heading every finding points to. */
const RUNBOOK = 'See "Outbound click export failed or stale" in docs/runbooks/alerts.md.';

/** The finding shape `data-quality.ts` attaches an id and severity to. */
interface ClickFinding {
  lines: string[];
  note?: string;
  skipped?: boolean;
}

/**
 * `outbound_clicks_stale` (AECI-940): the newest stored day is more than
 * {@link OUTBOUND_CLICKS_STALE_DAYS} days old. A tier that never received a day is not
 * stale: the liveness sweep's `activeFrom` covers a job that never ran. Skipped
 * on a tier that holds no ingest token (`enabled` false): only production runs the
 * export, so a seeded or copied database never raises it.
 */
export async function checkOutboundClicksStale(
  db: Db,
  now: Date,
  enabled: boolean,
): Promise<ClickFinding> {
  if (!enabled) return { lines: [], skipped: true, note: 'This tier does not receive the export' };
  const today = now.toISOString().slice(0, 10);
  const state = await readOutboundClickLedgerState(db, today);
  const limit = shiftDay(today, -OUTBOUND_CLICKS_STALE_DAYS);
  // Never stored a day: a fresh install, not a stopped export. The liveness entry's
  // `activeFrom` covers "never ran", as it does for `indexnow-send`.
  if (state.newest === null) return { lines: [], note: 'No day stored yet' };
  if (state.newest >= limit) return { lines: [], note: `Newest stored day ${state.newest}` };
  return {
    lines: [
      `The newest stored outbound click day is ${state.newest}. The daily export has not ` +
        `stored a day since. ${RUNBOOK}`,
    ],
    note: `Newest stored day ${state.newest}`,
  };
}

/**
 * `outbound_clicks_gaps` (AECI-940): a day between the oldest and newest stored days
 * with no ledger row. A write that stopped between batches leaves one, and the report
 * shows that day as unavailable until it is posted again. Skipped as its sibling.
 */
export async function checkOutboundClicksGaps(
  db: Db,
  now: Date,
  enabled: boolean,
): Promise<ClickFinding> {
  if (!enabled) return { lines: [], skipped: true, note: 'This tier does not receive the export' };
  const state = await readOutboundClickLedgerState(db, now.toISOString().slice(0, 10));
  return {
    lines: state.missing.map((d) => `Day ${d} has no stored outbound click totals. ${RUNBOOK}`),
    ...(state.oldest ? { note: `Stored from ${state.oldest} to ${state.newest}` } : {}),
  };
}
