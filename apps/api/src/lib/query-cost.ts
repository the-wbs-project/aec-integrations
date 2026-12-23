/**
 * Weekly query-cost watch on Postgres (AECI-2635, replacing the AECI-2264 D1 report;
 * `docs/OBSERVABILITY.md` "Query cost").
 *
 * On 2026-11-27 the taxonomy list reads were 82% of all rows D1 read on production, and
 * nothing watched query cost, only errors. The D1 report read Cloudflare's per-query
 * analytics. Postgres keeps the same kind of figures itself, in the `pg_stat_statements`
 * view (ADR 0065 §4.1). This module reads that view once a week and turns it into the
 * same two alertable numbers:
 *
 * - `overBudget`: read statements that averaged more than {@link QUERY_BLOCK_BUDGET}
 *   buffer blocks per call this week, ran at least {@link QUERY_BUDGET_MIN_CALLS} times
 *   this week, and are not on {@link QUERY_BUDGET_ALLOWLIST}.
 * - `growth`: blocks read per day this week over blocks read per day last week. Over
 *   {@link QUERY_WEEKLY_GROWTH_LIMIT} is the alert.
 *
 * ─── Blocks, not rows ─────────────────────────────────────────────────────────
 * D1 counted rows read, which is what it billed. Postgres has no rows-read counter per
 * statement: `rows` is rows RETURNED, and a full scan that returns one count reads the
 * whole table. The honest Postgres measure of read cost is buffer blocks touched,
 * `shared_blks_hit + shared_blks_read`, in 8 KB pages, cached or not. The budget is
 * therefore in blocks. 1,000 blocks is 8 MB per call. That is a PROVISIONAL threshold:
 * tune it after the first weeks of staging and production runs (the `top_query` log
 * lines carry each statement's blocks per call).
 *
 * ─── A week out of a cumulative view ──────────────────────────────────────────
 * `pg_stat_statements` counts from its last reset or server restart. So each run stores
 * a snapshot (per-statement calls and blocks, the total, and the view's `stats_reset`)
 * in `stats_cache` under {@link QUERY_COST_SNAPSHOT_KEY}, and the next run reports the
 * difference. A missed week makes the gap longer, so growth compares blocks PER DAY.
 * When the view was reset between runs, or no snapshot exists, the run reports the
 * counters since the reset and no growth. The snapshot is derived cron bookkeeping,
 * like the Algolia watermark in the same table: no `audit_log` row (ADR 0022).
 *
 * ─── Whose statements ─────────────────────────────────────────────────────────
 * The view shows a statement's text only to the role that ran it, or to a member of
 * `pg_read_all_stats`. The Worker connects as the `app` role, so it sees its own SQL.
 * Ops scripts and CI jobs connect as `readonly` or `migrator` (AECI-2636), and their
 * statements read `<insufficient privilege>`. Those count in the totals and the
 * growth, but never in `overBudget`: an unreadable statement is not a public read, and
 * it cannot be named or listed.
 *
 * ─── The extension may be absent ──────────────────────────────────────────────
 * The view exists only after `CREATE EXTENSION pg_stat_statements`, and returns rows
 * only when the server preloads the library. Either missing comes back as
 * `{ ok: false, message: 'pg_stat_statements_unavailable' }`, and the cron reports a
 * failed run. Nothing throws.
 */

import { sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import { dbAll } from '../db/raw';
import { statsCache } from '../db/schema';

/** Buffer blocks (8 KB) per call. PROVISIONAL, see the header. */
export const QUERY_BLOCK_BUDGET = 1_000;
/** One-off operator queries run once or twice. A daily cron runs seven times. */
export const QUERY_BUDGET_MIN_CALLS = 5;
export const QUERY_WEEKLY_GROWTH_LIMIT = 1.5;
/** Statements read from the view, by total blocks. Enough to reach past the heavy reads. */
export const QUERY_COST_QUERY_LIMIT = 500;
/** Statements logged to PostHog per run, by blocks this week. */
export const QUERY_COST_REPORT_TOP = 15;
/** The `stats_cache` key of the last run's snapshot. */
export const QUERY_COST_SNAPSHOT_KEY = 'query_cost_snapshot';
/** The text `pg_stat_statements` shows for another role's statement. */
export const UNREADABLE_QUERY_TEXT = '<insufficient privilege>';
/** SQL text kept in a log line. */
const QUERY_TEXT_MAX = 400;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Reads the budget does not cover. `match` is a lowercase fragment of the
 * whitespace-collapsed, lowercased SQL. Every entry says why it is not a public read.
 * Add one only with that reason, and prefer fixing the query.
 *
 * Ported from the D1 list by reading the code that builds each statement. The first
 * staging run's `top_query` lines show the Postgres text: confirm each fragment still
 * matches there. Entries for ops scripts and the datatool are gone. Scripts connect as
 * another role (see the header), and the datatool never reads Postgres (AECI-2637).
 */
export const QUERY_BUDGET_ALLOWLIST: ReadonlyArray<{ match: string; reason: string }> = [
  {
    match: '"page_views"',
    reason:
      'Analytics table. Read by the cron rollups, the admin traffic panels, the admin ' +
      'Insights Performance reads (lib/vendor-performance*.ts, AECI-940), home-stats and ' +
      'account erasure, never by a public read handler. The home-stats view rankings run ' +
      'on the 07:00 cron only since AECI-2379. Since AECI-2262 they read closed days from ' +
      'page_view_product_daily, and the 00:45 traffic-classify run rebuilds that rollup ' +
      'from the last 32 days.',
  },
  {
    match: '"page_view_classifications"',
    reason: 'Analytics table. Read by the traffic-classify cron and the admin panels only.',
  },
  {
    match: 'audit_log',
    reason: 'Operator table. Read by admin screens and ops scripts only.',
  },
  {
    match: '"job_runs"',
    reason: 'Operator table. Read by the System screen and the retention prune only.',
  },
  {
    match: 'sp.review_count + tp.review_count as r',
    reason: 'listCatalogUrls (lib/catalog-urls.ts): the sitemap and SEO build, in the background.',
  },
  {
    match: '"anchor_id"',
    reason:
      'countDistinct(claims.anchorId), the admin catalog overview (lib/admin-catalog.ts), ' +
      'behind requireAdmin().',
  },
  {
    match: 'integrations_sourceproduct_productcategories',
    reason:
      'computeMostActiveCategory (lib/home-stats.ts): every live edge with its endpoint ' +
      'categories, once per debounced home-stats run and the daily cron. Its size is the ' +
      'catalog by definition. Never on a request (AECI-2393).',
  },
  {
    match: '"hidden_at", "updated_at", (select count(*) from product_vendors pv',
    reason:
      'buildVendorRequests (lib/algolia-sync.ts): the Algolia vendor records, with each ' +
      "vendor's reach count, after a promote or a vendor write. A queue job, never a " +
      'public read. The public vendor reads select other columns (AECI-2393).',
  },
  {
    match: 'as t, count(*) as n, 0 as e from',
    reason:
      'tableCounts (routes/admin-system.ts): the exact row count of every table, one ' +
      'UNION ALL, on the /admin/system screen behind requireAdmin() (AECI-2475).',
  },
  {
    match: 'select count(*) from "recrawl_submissions"',
    reason:
      'The recrawl history total on /admin/reindex (routes/admin-reindex.ts), behind ' +
      'requireAdmin(). Its size is the submission log (AECI-2475).',
  },
  {
    match: '"claims_dataobject"',
    reason:
      'The attestation detector sweep (lib/attestation-detectors.ts): every vendor-attested ' +
      'claim on a live integration, with its endpoints. The daily cron only (AECI-2534).',
  },
  {
    match:
      '"source_product_id" in (select "id" from "products" where "products"."promotion_status" = $',
    reason:
      'Algolia index membership, both endpoints promoted: the 09:00 drift check and orphan ' +
      'sweep (lib/algolia-drift-deps.ts) and the sync job (lib/algolia-sync.ts). Background ' +
      'only. Must keep the sync rule byte for byte, so it is listed, not rewritten (AECI-2534).',
  },
  {
    match: 'from "page_view_product_daily"',
    reason:
      'Analytics rollup of page_views. Read by the home-stats view rankings on the 07:00 ' +
      'cron (countProductViewsSince, lib/page-view-product-daily.ts), never by a request ' +
      '(AECI-2534).',
  },
];

/** One statement's cumulative counters, as the view reports them. */
export type StatementCounters = {
  /** `queryid`, as text: it is a 64-bit integer. */
  id: string;
  query: string;
  calls: number;
  blocks: number;
  rows: number;
  totalMs: number;
};

/** What one read of the view returns. */
export type QueryStatsRead = {
  statements: StatementCounters[];
  /** Blocks across every statement in this database, not only the top ones. */
  totalBlocks: number;
  totalCalls: number;
  /** `pg_stat_statements_info.stats_reset`, ISO. Null when the server does not say. */
  statsReset: string | null;
};

export type QueryStatsOutcome = ({ ok: true } & QueryStatsRead) | { ok: false; message: string };

/** The snapshot one run stores for the next. */
export type QueryCostSnapshot = {
  at: string;
  statsReset: string | null;
  totalBlocks: number;
  /** Blocks per day over the window this snapshot closed. Null on a first run. */
  blocksPerDay: number | null;
  statements: Record<string, { calls: number; blocks: number }>;
};

/** One statement's figures over the reported window. */
export type StatementWeek = {
  id: string;
  query: string;
  calls: number;
  blocks: number;
  rows: number;
  totalMs: number;
  avgBlocks: number;
};

export type QueryCostWeek = {
  /** Start of the window: the previous run, or the view's reset. Null when unknown. */
  sinceIso: string | null;
  untilIso: string;
  /** True when the counters go back to a reset, not to the previous run. */
  sinceReset: boolean;
  statements: StatementWeek[];
  blocks: number;
  blocksPerDay: number | null;
  previousBlocksPerDay: number | null;
};

export type QueryCostEvaluation = {
  overBudget: StatementWeek[];
  /** Blocks per day this window over last. Null when either is unknown or last was 0. */
  growth: number | null;
  growthOverLimit: boolean;
};

const STATS_SQL = sql`
  SELECT s.queryid::text AS id,
         s.query AS query,
         s.calls AS calls,
         (s.shared_blks_hit + s.shared_blks_read) AS blocks,
         s.rows AS rows,
         s.total_exec_time AS total_ms
    FROM pg_stat_statements s
   WHERE s.dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
   ORDER BY (s.shared_blks_hit + s.shared_blks_read) DESC, s.queryid
   LIMIT ${sql.raw(String(QUERY_COST_QUERY_LIMIT))}`;

const TOTALS_SQL = sql`
  SELECT coalesce(sum(s.shared_blks_hit + s.shared_blks_read), 0) AS blocks,
         coalesce(sum(s.calls), 0) AS calls,
         (SELECT to_char(i.stats_reset AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            FROM pg_stat_statements_info i) AS stats_reset
    FROM pg_stat_statements s
   WHERE s.dbid = (SELECT oid FROM pg_database WHERE datname = current_database())`;

/**
 * SQLSTATEs that mean the extension is not there or not loaded: 42P01 (the view does
 * not exist, no `CREATE EXTENSION`), 55000 (it exists but the server did not preload
 * the library), 42883 (an old version without a function the view needs).
 */
const UNAVAILABLE = new Set(['42P01', '55000', '42883']);

/** The first SQLSTATE on `error`'s cause chain (Drizzle wraps the `pg` error). */
function sqlState(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** Read the view. Never throws. */
export async function readQueryStats(db: Db): Promise<QueryStatsOutcome> {
  try {
    const rows = await dbAll<{
      id: string;
      query: string | null;
      calls: number;
      blocks: number;
      rows: number;
      total_ms: number;
    }>(db, STATS_SQL);
    const [totals] = await dbAll<{ blocks: number; calls: number; stats_reset: string | null }>(
      db,
      TOTALS_SQL,
    );
    return {
      ok: true,
      statements: rows.map((r) => ({
        id: String(r.id),
        query: r.query ?? '',
        calls: Number(r.calls),
        blocks: Number(r.blocks),
        rows: Number(r.rows),
        totalMs: Number(r.total_ms),
      })),
      totalBlocks: Number(totals?.blocks ?? 0),
      totalCalls: Number(totals?.calls ?? 0),
      statsReset: totals?.stats_reset ?? null,
    };
  } catch (error) {
    const code = sqlState(error);
    if (code && UNAVAILABLE.has(code))
      return { ok: false, message: 'pg_stat_statements_unavailable' };
    return { ok: false, message: error instanceof Error ? error.message : 'query_stats_failed' };
  }
}

/** The last run's snapshot, or null when there is none or it does not parse. */
export async function readSnapshot(db: Db): Promise<QueryCostSnapshot | null> {
  const [row] = await db
    .select({ value: statsCache.value })
    .from(statsCache)
    .where(sql`${statsCache.key} = ${QUERY_COST_SNAPSHOT_KEY}`);
  if (!row) return null;
  return parseSnapshot(row.value);
}

/** Shape-check a stored snapshot. The row is ours, but a bad one must not crash a run. */
export function parseSnapshot(raw: unknown): QueryCostSnapshot | null {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const v = value as Partial<QueryCostSnapshot> | null;
  if (!v || typeof v !== 'object') return null;
  if (typeof v.at !== 'string' || !Number.isFinite(Date.parse(v.at))) return null;
  if (typeof v.totalBlocks !== 'number') return null;
  if (!v.statements || typeof v.statements !== 'object') return null;
  return {
    at: v.at,
    statsReset: typeof v.statsReset === 'string' ? v.statsReset : null,
    totalBlocks: v.totalBlocks,
    blocksPerDay: typeof v.blocksPerDay === 'number' ? v.blocksPerDay : null,
    statements: v.statements as QueryCostSnapshot['statements'],
  };
}

/** Days between two ISO instants, or null when either is missing or the span is empty. */
function daysBetween(fromIso: string | null, toIso: string): number | null {
  if (!fromIso) return null;
  const ms = Date.parse(toIso) - Date.parse(fromIso);
  return Number.isFinite(ms) && ms > 0 ? ms / DAY_MS : null;
}

/**
 * The window since the previous run: each statement's calls and blocks minus the
 * snapshot's. With no usable snapshot, or after a reset, the counters since the reset.
 */
export function weekFrom(
  read: QueryStatsRead,
  previous: QueryCostSnapshot | null,
  nowIso: string,
): QueryCostWeek {
  const reset =
    previous === null ||
    previous.statsReset !== read.statsReset ||
    read.totalBlocks < previous.totalBlocks;
  const base = reset ? {} : previous.statements;
  const statements = read.statements
    .map((s): StatementWeek => {
      const before = base[s.id];
      // A statement whose counters went down was evicted and re-entered the view.
      const fresh = !before || s.calls < before.calls || s.blocks < before.blocks;
      const calls = fresh ? s.calls : s.calls - before.calls;
      const blocks = fresh ? s.blocks : s.blocks - before.blocks;
      return {
        id: s.id,
        query: s.query,
        calls,
        blocks,
        rows: s.rows,
        totalMs: s.totalMs,
        avgBlocks: calls > 0 ? blocks / calls : 0,
      };
    })
    .filter((s) => s.calls > 0)
    .sort((a, b) => b.blocks - a.blocks || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const sinceIso = reset ? read.statsReset : previous.at;
  const blocks = reset ? read.totalBlocks : read.totalBlocks - previous.totalBlocks;
  const days = daysBetween(sinceIso, nowIso);
  return {
    sinceIso,
    untilIso: nowIso,
    sinceReset: reset,
    statements,
    blocks,
    blocksPerDay: days === null ? null : blocks / days,
    // Growth only compares two runs with no reset between them.
    previousBlocksPerDay: reset ? null : previous.blocksPerDay,
  };
}

/** The snapshot this run stores for the next one. */
export function snapshotFor(
  read: QueryStatsRead,
  week: QueryCostWeek,
  nowIso: string,
): QueryCostSnapshot {
  const statements: QueryCostSnapshot['statements'] = {};
  for (const s of read.statements) statements[s.id] = { calls: s.calls, blocks: s.blocks };
  return {
    at: nowIso,
    statsReset: read.statsReset,
    totalBlocks: read.totalBlocks,
    blocksPerDay: week.blocksPerDay,
    statements,
  };
}

/** Upsert the snapshot. Derived cron bookkeeping: no audit row (ADR 0022). */
export async function writeSnapshot(db: Db, snapshot: QueryCostSnapshot): Promise<void> {
  await db
    .insert(statsCache)
    .values({ key: QUERY_COST_SNAPSHOT_KEY, value: snapshot, computedAt: snapshot.at })
    .onConflictDoUpdate({
      target: statsCache.key,
      set: { value: snapshot, computedAt: snapshot.at },
    });
}

/** Lowercased, whitespace collapsed: the form the allowlist matches against. */
export function normaliseQuery(query: string): string {
  return query.replace(/\s+/g, ' ').trim().toLowerCase();
}

const isRead = (normalised: string) => /^(select|with)\b/.test(normalised);

/** The allowlist entry that exempts this statement, if any. */
export function allowlistEntryFor(
  query: string,
): (typeof QUERY_BUDGET_ALLOWLIST)[number] | undefined {
  const q = normaliseQuery(query);
  return QUERY_BUDGET_ALLOWLIST.find((entry) => q.includes(entry.match));
}

export function evaluateQueryCost(week: QueryCostWeek): QueryCostEvaluation {
  const overBudget = week.statements.filter((s) => {
    if (s.calls < QUERY_BUDGET_MIN_CALLS || s.avgBlocks <= QUERY_BLOCK_BUDGET) return false;
    if (s.query.trim() === UNREADABLE_QUERY_TEXT) return false;
    if (!isRead(normaliseQuery(s.query))) return false;
    return !allowlistEntryFor(s.query);
  });
  const growth =
    week.blocksPerDay !== null &&
    week.previousBlocksPerDay !== null &&
    week.previousBlocksPerDay > 0
      ? week.blocksPerDay / week.previousBlocksPerDay
      : null;
  return {
    overBudget,
    growth,
    growthOverLimit: growth !== null && growth > QUERY_WEEKLY_GROWTH_LIMIT,
  };
}

/**
 * The SQL text for a log line: string literals replaced by `?`, whitespace collapsed,
 * cut to fit. The view already replaces constants with `$n`, but a statement the
 * planner could not normalise can still carry a literal email or id, and that must not
 * reach PostHog Logs.
 */
export function queryForLog(query: string): string {
  const q = query
    .replace(/'(?:[^']|'')*'/g, '?')
    .replace(/\s+/g, ' ')
    .trim();
  return q.length > QUERY_TEXT_MAX ? `${q.slice(0, QUERY_TEXT_MAX)}…` : q;
}
