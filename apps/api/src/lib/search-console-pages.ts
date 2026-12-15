/**
 * The Google per-page Search Analytics pull and its history backfill (AECI-936,
 * `VENDOR_PERFORMANCE_SPEC.md` §6.1 and §3.6, `DATABASE_SCHEMA.md` §9.20 to §9.23).
 *
 * Writes three tables, and only rows for `engine = 'google'`:
 *
 *   - `search_console_daily`: one row per `www.` URL Google reports for a day, with
 *     the entity columns from `./search-console-url-entity`. A URL that names no
 *     catalogue page is kept with all four NULL.
 *   - `search_console_pulls`: the ledger. One row per day pulled, written in the
 *     same commit sequence as the day's rows (see "The ledger invariant").
 *   - `search_console_query_windows`: one row per URL and 28-day window, from one
 *     `page` + `query` call: distinct queries, the clicks and impressions of the
 *     named queries, and Google's top ten strings.
 *
 * Bing writes nothing here. Its per-page shape is unverified (§6.3, AECI-938).
 * `searchAppearance` is not pulled: Google cannot group it with `page`, so it
 * needs its own calls per appearance type. That is a follow-up.
 *
 * ─── Two phases, one job ─────────────────────────────────────────────────────
 *
 * **Weekly** is the cron's message. It re-pulls the newest
 * {@link SCP_WEEKLY_DAYS} complete days, ending {@link SEARCH_INGEST_FINAL_LAG_DAYS}
 * Pacific days before the run, `source = 'weekly'`. Every write is an upsert, so a
 * figure Google finalised late replaces the earlier one. It also re-pulls the
 * query windows that end inside that range. Then, if any older day or window is
 * missing, it hands over to the backfill.
 *
 * **Backfill** pulls each day from {@link SEARCH_CONSOLE_PAGES_FLOOR_DAY} up to the
 * weekly range that has no ledger row, oldest first, {@link SCP_BACKFILL_CHUNK_DAYS}
 * per Queue message, `source = 'backfill'`, and up to
 * {@link SCP_WINDOWS_PER_MESSAGE} missing query windows. The ledger is the state:
 * a message with no cursor reads it and starts at the oldest missing day. The
 * cursor in a chained message only moves the next chunk past days this run already
 * tried, so a day Google keeps failing cannot fill every chunk. Next week's run
 * starts from the floor again and retries it. `scheduled.ts` owns the chain, the
 * `runGscInspectJob` pattern.
 *
 * ─── What is written, and what never is ──────────────────────────────────────
 *
 *   - **A day Google did not answer is never written as zero.** A failed call
 *     writes nothing, not even a ledger row, so the day stays a gap (§2.3 rule 7).
 *   - **An empty answer is a real zero only when the day is final.** With
 *     `dataState: 'final'`, a day Google has not finalised also comes back empty.
 *     So the weekly phase first asks Google which days carry final data (one
 *     `date` call). An empty day newer than the newest final day writes nothing.
 *     A backfill day is at least 17 days old and always final, so an empty answer
 *     there writes a ledger row with `rows = 0`.
 *   - **Never past Google's history.** A day older than
 *     {@link SCP_GOOGLE_HISTORY_DAYS} is not asked for: Google would answer empty
 *     and the ledger would record a zero that was never measured.
 *   - **No `audit_log` row.** These tables are exempt under ADR 0022's 2026-12-15
 *     amendment, an operator-only reading of an external system. The run's record
 *     is its `job_runs` row (`CODE_REVIEW_EXEMPTIONS.md` EX-002).
 *
 * ─── The ledger invariant ────────────────────────────────────────────────────
 *
 * A day's rows and its ledger row commit together. D1 caps a statement at 100
 * bound parameters, so the rows go in multi-row upserts of
 * {@link DAILY_ROWS_PER_STATEMENT}. A large day needs more statements than one
 * batch should hold, so the statements are split into batches of
 * {@link STATEMENTS_PER_BATCH}, committed in order, and **the ledger row is the
 * last statement of the last batch**. A crash or a D1 error between batches
 * leaves some rows and no ledger row. The day then reads as a gap, never as
 * complete, and the next run re-pulls it. Every write is an upsert, so the re-pull
 * is safe. A ledger row therefore always means every row of the day is in.
 *
 * ─── Limits, per Queue message ───────────────────────────────────────────────
 *
 * At most {@link SCP_CONCURRENCY} Google calls are in flight (`mapWithConcurrency`),
 * under the Worker's six connections. One token exchange per message.
 *
 * | | Weekly | Backfill |
 * |---|---|---|
 * | Token exchange | 1 | 1 |
 * | `date` call | 1 | 0 |
 * | Day calls | 14, 28 at most with a second page | 28, 56 at most |
 * | Window calls | 2, 8 at most with pages | 4, 16 at most |
 * | Google requests, worst case | 38 | 73 |
 * | D1 calls, at 1,500 URLs a day | about 90 | about 250 |
 *
 * D1 per day is one resolver batch plus one batch per 50 statements: 1,500 rows
 * are 215 statements, so 5 batches. A window of 5,000 URLs is 834 statements, 17
 * batches. So a message stays under 400 subrequests, far below the 10,000 limit.
 * CPU is JSON parsing and row building, about 1 µs a row. A message stops starting
 * new days at {@link SCP_ROW_BUDGET} Google rows, 200,000 rows or roughly 1 s of
 * CPU, so even 28 days at Google's 50,000-row daily cap cannot exceed 30 s. The
 * rest of the chunk goes to the next message. Wall time is about 10 waves of three
 * calls, well inside the 15-minute consumer cap even if every call times out
 * at 30 s.
 *
 * ─── Fail open ───────────────────────────────────────────────────────────────
 *
 * The `runGoogleSearchIngest` semantics. No key, or a non-public env, is
 * `skipped`. A refused credential is `failed`: the token endpoint refuses it, or
 * every call answers 401 or 403. Any other call failure is `partial`. A 429 or an
 * auth failure stops the message from starting more calls and ends the chain. A
 * D1 error throws, so the queue retries the message. The retry is safe because
 * every write is an upsert and the ledger row comes last.
 */

import { mapWithConcurrency, WORKER_CONNECTION_LIMIT } from '@aeci/shared/concurrency';
import { compareText } from '@aeci/shared/text-sort';
import { and, eq, gte, lt, max, sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import {
  searchConsoleDaily,
  searchConsolePulls,
  searchConsoleQueryWindows,
  type SearchConsoleEngine,
  type SearchConsolePullSource,
  type SearchConsoleTopQuery,
} from '../db/schema';
import { shiftDay } from './admin-analytics';
import type { BatchStmt, BatchTuple } from './audit';
import {
  getGoogleAccessToken,
  GOOGLE_TOKEN_ENDPOINT,
  GOOGLE_TOKEN_TIMEOUT_MESSAGE,
  parseServiceAccount,
  type TokenResult,
} from './google-service-account';
import {
  querySearchAnalytics,
  SEARCH_CONSOLE_RETRY_DELAYS_MS,
  toCount,
  type SearchAnalyticsQuery,
  type SearchAnalyticsRow,
  type SearchConsoleCallOpts,
  type SearchConsoleErrorKind,
} from './search-console-api';
import {
  resolveSearchConsoleUrlEntities,
  SEARCH_CONSOLE_CANONICAL_HOST,
  type SearchConsoleUrlEntity,
} from './search-console-url-entity';
import {
  pacificDay,
  SEARCH_ANALYTICS_ROW_LIMIT,
  SEARCH_INGEST_FINAL_LAG_DAYS,
  SEARCH_INGEST_WWW_ORIGIN,
  SEARCH_INGEST_WWW_PAGE_REGEX,
} from './search-ingest';

/**
 * The first day the backfill asks for: the site's first public day.
 *
 * Production went live on 2026-07-05 (ADR 0019, "Production went live on
 * **2026-07-05**"). The apex and `www.` cutover deploy is `2026-07-05T18:10:27Z`
 * (`POST_LAUNCH_HEALTH_REPORT.md`, the 2026-07-11 entry; `PHASE_8_COMPLETION.md`),
 * which is 11:10 the same day in California, Google's reporting day. Before it,
 * `www.` served the coming-soon page. `ANALYTICS_BASELINE.md` records impressions
 * rising off zero around 2026-07-07, which agrees. A fact, not a tunable.
 */
export const SEARCH_CONSOLE_PAGES_FLOOR_DAY = '2026-07-05';

/**
 * Google keeps about 16 months of Search Analytics (recalled, not verified). A day
 * older than this is never asked for, because Google would answer empty and the
 * ledger would record a zero nobody measured. 470 days is 16 months less a margin.
 */
export const SCP_GOOGLE_HISTORY_DAYS = 470;

/** Days the weekly phase re-pulls: two weekly runs, as `search-ingest` does. */
export const SCP_WEEKLY_DAYS = 14;
/** Days per backfill message. */
export const SCP_BACKFILL_CHUNK_DAYS = 28;
/** The query window's length. Search Console's own reports use 28. */
export const SCP_WINDOW_DAYS = 28;
/** Window ends are 7 days apart, anchored so the first window starts on the floor. */
export const SCP_WINDOW_STEP_DAYS = 7;
/** Missing query windows per backfill message. */
export const SCP_WINDOWS_PER_MESSAGE = 4;
/** Google calls in flight. Under the Worker's ~6 connections and far under
 *  Google's 1,200 queries a minute. */
export const SCP_CONCURRENCY = 3;
/** Pages per day call. Google returns at most 50,000 rows a day per search type,
 *  which is two full pages. */
export const SCP_DAY_MAX_PAGES = 2;
/** Pages per window call. Page and query over 28 days is Google's most expensive
 *  query. Four pages is 100,000 rows, far past this site. */
export const SCP_WINDOW_MAX_PAGES = 4;
/** Google rows a message may process before it stops starting new days. */
export const SCP_ROW_BUDGET = 200_000;
/** Chained messages per run. 16 months of backfill is 18 chunks, so this only
 *  stops a chain that has gone wrong. */
export const SCP_MAX_CHAIN = 30;
/** Chunks run inline when no queue is bound (local dev). */
export const SCP_INLINE_MAX_CHUNKS = 3;
/** Top query strings kept per URL and window. */
export const SCP_TOP_QUERIES = 10;
/** A ledger whose newest `fetched_at` is older than this is stale (§4.4). */
export const SEARCH_CONSOLE_STALE_DAYS = 7;

export const SEARCH_CONSOLE_PAGES_RUN_METRIC = 'aeci.search_console_pages.run';
export const SEARCH_CONSOLE_PAGES_ROWS_METRIC = 'aeci.search_console_pages.rows';

/** 14 bound columns: 7 rows use 98 of D1's 100 parameters. */
const DAILY_ROWS_PER_STATEMENT = 7;
/** 15 bound columns: 6 rows use 90. */
const WINDOW_ROWS_PER_STATEMENT = 6;
/** Statements per `db.batch`. */
const STATEMENTS_PER_BATCH = 50;
/** Failures kept in the `job_runs` detail. */
const FAILURES_KEPT = 20;
const ERROR_MESSAGE_MAX = 200;

const ENGINE: SearchConsoleEngine = 'google';
const HOST = SEARCH_CONSOLE_CANONICAL_HOST;
const WWW_PREFIX = `${SEARCH_INGEST_WWW_ORIGIN}/`;

const WWW_FILTER: NonNullable<SearchAnalyticsQuery['dimensionFilterGroups']> = [
  {
    groupType: 'and',
    filters: [
      { dimension: 'page', operator: 'includingRegex', expression: SEARCH_INGEST_WWW_PAGE_REGEX },
    ],
  },
];

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export type SearchConsolePagesPhase = 'weekly' | 'backfill';

/** Where a chained backfill message resumes. Both fields are hints past which the
 *  next chunk looks; the ledger decides what is missing. */
export interface SearchConsolePagesCursor {
  /** The newest day this run already tried. */
  daysAfter: string | null;
  /** The newest window end this run already tried. */
  windowsAfter: string | null;
}

export interface SearchConsolePagesFailure {
  kind: 'token' | 'final_days' | 'day' | 'window';
  /** The day or window end, when there is one. */
  key?: string;
  outcome: SearchConsoleErrorKind | 'refused' | 'transient';
  message: string;
}

export interface SearchConsolePagesChunkResult {
  outcome: 'ok' | 'partial' | 'skipped' | 'failed';
  /** Why it was skipped or failed, or `token_transient` / `quota`. */
  reason?: string;
  phase: SearchConsolePagesPhase;
  /** The weekly range, in Pacific days. Absent when skipped. */
  weekly?: { start: string; end: string };
  /** The oldest day the backfill may ask for. Absent when skipped. */
  floor?: string;
  /** Google requests made, the token exchange excluded. */
  calls: number;
  days: {
    asked: number;
    /** Days whose rows and ledger row committed. */
    ledgered: number;
    /** Ledgered with `rows = 0`. */
    empty: number;
    /** Empty, and newer than Google's newest final day: not written. */
    notFinal: number;
    failed: number;
    truncated: number;
    /** Left for the next message by the row budget or a halt. */
    deferred: number;
  };
  windows: { asked: number; written: number; empty: number; failed: number; truncated: number };
  /** Rows upserted, per table. */
  rows: { daily: number; queryWindows: number; pulls: number };
  failures: SearchConsolePagesFailure[];
  /** Where the next backfill message starts, or null when the chain ends here. */
  next: SearchConsolePagesCursor | null;
}

export interface SearchConsolePagesDeps {
  db: Db;
  /** `GSC_SA_KEY_JSON`. */
  serviceAccountJson: string | undefined;
  /** `INDEXNOW_KEY` + `PUBLIC_SITE_URL`: the "public and indexable" signal
   *  `search-ingest` and `gsc-inspect` use. Production only. */
  indexNowKey: string | undefined;
  publicSiteUrl: string | undefined;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  callTimeoutMs?: number;
}

export interface SearchConsolePagesRequest {
  phase: SearchConsolePagesPhase;
  /** A chained backfill message's cursor. Absent: start at the oldest missing day. */
  cursor?: SearchConsolePagesCursor;
}

function emptyResult(
  phase: SearchConsolePagesPhase,
  outcome: SearchConsolePagesChunkResult['outcome'],
  reason?: string,
): SearchConsolePagesChunkResult {
  return {
    outcome,
    ...(reason !== undefined ? { reason } : {}),
    phase,
    calls: 0,
    days: { asked: 0, ledgered: 0, empty: 0, notFinal: 0, failed: 0, truncated: 0, deferred: 0 },
    windows: { asked: 0, written: 0, empty: 0, failed: 0, truncated: 0 },
    rows: { daily: 0, queryWindows: 0, pulls: 0 },
    failures: [],
    next: null,
  };
}

/** Every day from `start` to `end`, inclusive. */
function daysBetween(start: string, end: string): string[] {
  const out: string[] = [];
  for (let d = start; d <= end; d = shiftDay(d, 1)) out.push(d);
  return out;
}

/**
 * Every window end up to `last`, inclusive, whose window starts on or after
 * `floor`. The ends are anchored on {@link SEARCH_CONSOLE_PAGES_FLOOR_DAY}, never on
 * the moving history floor, so a window end is the same date in every run.
 */
export function windowEndsThrough(floor: string, last: string): string[] {
  const out: string[] = [];
  for (
    let end = shiftDay(SEARCH_CONSOLE_PAGES_FLOOR_DAY, SCP_WINDOW_DAYS - 1);
    end <= last;
    end = shiftDay(end, SCP_WINDOW_STEP_DAYS)
  ) {
    if (windowStartOf(end) >= floor) out.push(end);
  }
  return out;
}

function windowStartOf(end: string): string {
  return shiftDay(end, -(SCP_WINDOW_DAYS - 1));
}

/** The weekly range and the backfill floor, from the run's clock. */
export function searchConsolePagesRanges(now: Date): {
  weekly: { start: string; end: string };
  floor: string;
} {
  const today = pacificDay(now);
  const end = shiftDay(today, -SEARCH_INGEST_FINAL_LAG_DAYS);
  const start = shiftDay(end, -(SCP_WEEKLY_DAYS - 1));
  const historyFloor = shiftDay(today, -SCP_GOOGLE_HISTORY_DAYS);
  const floor =
    historyFloor > SEARCH_CONSOLE_PAGES_FLOOR_DAY ? historyFloor : SEARCH_CONSOLE_PAGES_FLOOR_DAY;
  return { weekly: { start, end }, floor };
}

function truncate(message: string): string {
  return message.slice(0, ERROR_MESSAGE_MAX);
}

type PagedResult =
  | { ok: true; rows: SearchAnalyticsRow[]; truncated: boolean; calls: number }
  | { ok: false; kind: SearchConsoleErrorKind; message: string; calls: number };

/** One query, paged with `startRow` only while a page comes back full. */
async function queryPaged(
  fetchImpl: typeof fetch,
  token: string,
  query: SearchAnalyticsQuery,
  maxPages: number,
  opts: SearchConsoleCallOpts,
): Promise<PagedResult> {
  const rows: SearchAnalyticsRow[] = [];
  for (let page = 0; page < maxPages; page++) {
    const res = await querySearchAnalytics(
      fetchImpl,
      token,
      {
        ...query,
        rowLimit: SEARCH_ANALYTICS_ROW_LIMIT,
        ...(page > 0 ? { startRow: page * SEARCH_ANALYTICS_ROW_LIMIT } : {}),
      },
      opts,
    );
    // The transport discards every body it does not read, on every error path.
    if (!res.ok) return { ...res, calls: page + 1 };
    rows.push(...res.rows);
    if (res.rows.length < SEARCH_ANALYTICS_ROW_LIMIT) {
      return { ok: true, rows, truncated: false, calls: page + 1 };
    }
  }
  return { ok: true, rows, truncated: true, calls: maxPages };
}

/** Commit statements in batches, in order. The caller puts the ledger row last. */
async function commitInOrder(db: Db, stmts: BatchStmt[]): Promise<void> {
  for (let i = 0; i < stmts.length; i += STATEMENTS_PER_BATCH) {
    await db.batch(stmts.slice(i, i + STATEMENTS_PER_BATCH) as BatchTuple);
  }
}

/** A Google count as a non-negative integer, or null. */
function countOf(value: unknown): number | null {
  const n = toCount(value);
  return n === null || n < 0 ? null : Math.round(n);
}

function realOf(value: unknown): number | null {
  return toCount(value);
}

interface DailyRow {
  url: string;
  impressions: number;
  clicks: number;
  ctr: number | null;
  position: number | null;
}

/** Google's rows for one day, `www.` only, one per URL. A row with no counts is
 *  dropped, never filled with 0. */
function dailyRowsOf(rows: readonly SearchAnalyticsRow[]): DailyRow[] {
  const byUrl = new Map<string, DailyRow>();
  for (const row of rows) {
    const url = row.keys?.[0];
    if (!url || !url.startsWith(WWW_PREFIX)) continue;
    const impressions = countOf(row.impressions);
    const clicks = countOf(row.clicks);
    if (impressions === null || clicks === null) continue;
    // A duplicate URL would make the multi-row upsert touch one row twice, which
    // SQLite refuses. Google does not repeat a key; keep the last if it ever did.
    byUrl.set(url, {
      url,
      impressions,
      clicks,
      ctr: realOf(row.ctr),
      position: realOf(row.position),
    });
  }
  return [...byUrl.values()];
}

/**
 * Write one day: its rows, then its ledger row, in that order (see "The ledger
 * invariant"). Returns the statement count, for tests. Throws on a D1 error.
 */
export async function writeSearchConsoleDay(
  db: Db,
  input: {
    day: string;
    rows: readonly DailyRow[];
    entities: ReadonlyMap<string, SearchConsoleUrlEntity>;
    truncated: boolean;
    source: SearchConsolePullSource;
    fetchedAt: string;
  },
): Promise<{ statements: number; batches: number }> {
  const { day, rows, entities, truncated, source, fetchedAt } = input;
  const stmts: BatchStmt[] = [];
  for (let i = 0; i < rows.length; i += DAILY_ROWS_PER_STATEMENT) {
    const values = rows.slice(i, i + DAILY_ROWS_PER_STATEMENT).map((r) => {
      const e = entities.get(r.url);
      return {
        day,
        engine: ENGINE,
        host: HOST,
        url: r.url,
        periodDays: null,
        productId: e?.productId ?? null,
        vendorId: e?.vendorId ?? null,
        pairProductAId: e?.pairProductAId ?? null,
        pairProductBId: e?.pairProductBId ?? null,
        impressions: r.impressions,
        clicks: r.clicks,
        ctr: r.ctr,
        position: r.position,
        fetchedAt,
      };
    });
    stmts.push(
      db
        .insert(searchConsoleDaily)
        .values(values)
        .onConflictDoUpdate({
          target: [
            searchConsoleDaily.day,
            searchConsoleDaily.engine,
            searchConsoleDaily.host,
            searchConsoleDaily.url,
          ],
          set: {
            periodDays: sql`excluded.period_days`,
            productId: sql`excluded.product_id`,
            vendorId: sql`excluded.vendor_id`,
            pairProductAId: sql`excluded.pair_product_a_id`,
            pairProductBId: sql`excluded.pair_product_b_id`,
            impressions: sql`excluded.impressions`,
            clicks: sql`excluded.clicks`,
            ctr: sql`excluded.ctr`,
            position: sql`excluded.position`,
            fetchedAt: sql`excluded.fetched_at`,
          },
        }),
    );
  }
  // LAST, so it commits only after every row above it (the ledger invariant).
  stmts.push(
    db
      .insert(searchConsolePulls)
      .values({ engine: ENGINE, host: HOST, day, rows: rows.length, truncated, fetchedAt, source })
      .onConflictDoUpdate({
        target: [searchConsolePulls.engine, searchConsolePulls.host, searchConsolePulls.day],
        set: { rows: rows.length, truncated, fetchedAt, source },
      }),
  );
  await commitInOrder(db, stmts);
  return { statements: stmts.length, batches: Math.ceil(stmts.length / STATEMENTS_PER_BATCH) };
}

interface WindowAggregate {
  url: string;
  distinctQueries: number;
  namedClicks: number;
  namedImpressions: number;
  topQueries: SearchConsoleTopQuery[];
}

/** Google's `page` + `query` rows, per `www.` URL. */
export function aggregateQueryWindow(rows: readonly SearchAnalyticsRow[]): WindowAggregate[] {
  const byUrl = new Map<string, { queries: Map<string, SearchConsoleTopQuery> }>();
  for (const row of rows) {
    const url = row.keys?.[0];
    const query = row.keys?.[1];
    if (!url || !url.startsWith(WWW_PREFIX) || !query) continue;
    const clicks = countOf(row.clicks) ?? 0;
    const impressions = countOf(row.impressions) ?? 0;
    const entry = byUrl.get(url) ?? { queries: new Map<string, SearchConsoleTopQuery>() };
    entry.queries.set(query, { query, clicks, impressions, position: realOf(row.position) });
    byUrl.set(url, entry);
  }
  const out: WindowAggregate[] = [];
  for (const [url, { queries }] of byUrl) {
    const all = [...queries.values()];
    // Highest clicks first, then impressions. Ties fall to the query text, which
    // case never decides (`compareText`).
    const top = [...all]
      .sort(
        (a, b) =>
          b.clicks - a.clicks || b.impressions - a.impressions || compareText(a.query, b.query),
      )
      .slice(0, SCP_TOP_QUERIES);
    out.push({
      url,
      distinctQueries: all.length,
      namedClicks: all.reduce((n, q) => n + q.clicks, 0),
      namedImpressions: all.reduce((n, q) => n + q.impressions, 0),
      topQueries: top,
    });
  }
  return out;
}

async function writeQueryWindow(
  db: Db,
  input: {
    windowEnd: string;
    aggregates: readonly WindowAggregate[];
    entities: ReadonlyMap<string, SearchConsoleUrlEntity>;
    truncated: boolean;
    fetchedAt: string;
  },
): Promise<void> {
  const { windowEnd, aggregates, entities, truncated, fetchedAt } = input;
  const windowStart = windowStartOf(windowEnd);
  const stmts: BatchStmt[] = [];
  for (let i = 0; i < aggregates.length; i += WINDOW_ROWS_PER_STATEMENT) {
    const values = aggregates.slice(i, i + WINDOW_ROWS_PER_STATEMENT).map((a) => {
      const e = entities.get(a.url);
      return {
        engine: ENGINE,
        host: HOST,
        url: a.url,
        windowEnd,
        windowStart,
        distinctQueries: a.distinctQueries,
        namedClicks: a.namedClicks,
        namedImpressions: a.namedImpressions,
        topQueries: a.topQueries,
        truncated,
        productId: e?.productId ?? null,
        vendorId: e?.vendorId ?? null,
        pairProductAId: e?.pairProductAId ?? null,
        pairProductBId: e?.pairProductBId ?? null,
        fetchedAt,
      };
    });
    stmts.push(
      db
        .insert(searchConsoleQueryWindows)
        .values(values)
        .onConflictDoUpdate({
          target: [
            searchConsoleQueryWindows.engine,
            searchConsoleQueryWindows.host,
            searchConsoleQueryWindows.url,
            searchConsoleQueryWindows.windowEnd,
          ],
          set: {
            windowStart: sql`excluded.window_start`,
            distinctQueries: sql`excluded.distinct_queries`,
            namedClicks: sql`excluded.named_clicks`,
            namedImpressions: sql`excluded.named_impressions`,
            topQueries: sql`excluded.top_queries`,
            truncated: sql`excluded.truncated`,
            productId: sql`excluded.product_id`,
            vendorId: sql`excluded.vendor_id`,
            pairProductAId: sql`excluded.pair_product_a_id`,
            pairProductBId: sql`excluded.pair_product_b_id`,
            fetchedAt: sql`excluded.fetched_at`,
          },
        }),
    );
  }
  if (stmts.length > 0) await commitInOrder(db, stmts);
}

/** The ledger's days for the range, with each day's row count. */
async function readLedger(db: Db, from: string, before: string): Promise<Map<string, number>> {
  const rows = await db
    .select({ day: searchConsolePulls.day, rows: searchConsolePulls.rows })
    .from(searchConsolePulls)
    .where(
      and(
        eq(searchConsolePulls.engine, ENGINE),
        eq(searchConsolePulls.host, HOST),
        gte(searchConsolePulls.day, from),
        lt(searchConsolePulls.day, before),
      ),
    );
  return new Map(rows.map((r) => [r.day, r.rows]));
}

/**
 * Window ends with no work left: a stored row, or every day of the window in the
 * ledger with no rows, where Google can have no query to report. A window whose
 * answer was empty for another reason (every query anonymised) has neither and is
 * asked again next week. That costs one call per such window.
 */
async function doneWindows(
  db: Db,
  ends: readonly string[],
  ledger: ReadonlyMap<string, number>,
): Promise<Set<string>> {
  const done = new Set<string>();
  if (ends.length === 0) return done;
  const stored = await db
    .selectDistinct({ windowEnd: searchConsoleQueryWindows.windowEnd })
    .from(searchConsoleQueryWindows)
    .where(
      and(
        eq(searchConsoleQueryWindows.engine, ENGINE),
        eq(searchConsoleQueryWindows.host, HOST),
        gte(searchConsoleQueryWindows.windowEnd, ends[0]!),
        lt(searchConsoleQueryWindows.windowEnd, shiftDay(ends[ends.length - 1]!, 1)),
      ),
    );
  for (const r of stored) done.add(r.windowEnd);
  for (const end of ends) {
    if (done.has(end)) continue;
    const days = daysBetween(windowStartOf(end), end);
    if (days.every((d) => ledger.get(d) === 0)) done.add(end);
  }
  return done;
}

/** One token per message, with `search-ingest`'s in-process retry of a transient
 *  failure. */
async function exchangeToken(
  deps: SearchConsolePagesDeps,
  account: NonNullable<ReturnType<typeof parseServiceAccount>>,
): Promise<TokenResult> {
  const { fetchImpl = fetch, sleep, callTimeoutMs } = deps;
  let token: TokenResult = { ok: false, kind: 'transient', message: 'not_attempted' };
  for (let attempt = 0; attempt <= SEARCH_CONSOLE_RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await (sleep ?? realSleep)(SEARCH_CONSOLE_RETRY_DELAYS_MS[attempt - 1]!);
    token = await getGoogleAccessToken(fetchImpl, account, GOOGLE_TOKEN_ENDPOINT, callTimeoutMs);
    if (token.ok || token.kind === 'refused') break;
    if (token.message === GOOGLE_TOKEN_TIMEOUT_MESSAGE) break;
  }
  return token;
}

/**
 * Run one message of the job. Never throws on a Google failure. A D1 failure
 * throws, so the consumer retries the message.
 */
export async function runSearchConsolePagesChunk(
  deps: SearchConsolePagesDeps,
  request: SearchConsolePagesRequest,
): Promise<SearchConsolePagesChunkResult> {
  const { db, fetchImpl = fetch, now = () => new Date(), sleep, callTimeoutMs } = deps;
  const { phase } = request;
  const account = parseServiceAccount(deps.serviceAccountJson);
  if (!account) return emptyResult(phase, 'skipped', 'no_creds');
  if (!deps.indexNowKey || !deps.publicSiteUrl) return emptyResult(phase, 'skipped', 'not_public');

  const startedAt = now();
  const fetchedAt = startedAt.toISOString();
  const { weekly, floor } = searchConsolePagesRanges(startedAt);
  const result: SearchConsolePagesChunkResult = { ...emptyResult(phase, 'ok'), weekly, floor };
  const fail = (f: SearchConsolePagesFailure) => {
    if (result.failures.length < FAILURES_KEPT) result.failures.push(f);
  };

  // What this message will pull. The ledger is read before any Google call, so a
  // backfill message with nothing left spends no token.
  const ledger = await readLedger(db, floor, weekly.start);
  const backfillDays = daysBetween(floor, shiftDay(weekly.start, -1)).filter((d) => !ledger.has(d));
  const backfillEnds = windowEndsThrough(floor, shiftDay(weekly.start, -1));
  const doneEnds = await doneWindows(db, backfillEnds, ledger);
  const backfillWindows = backfillEnds.filter((e) => !doneEnds.has(e));

  let days: string[];
  let windows: string[];
  let source: SearchConsolePullSource;
  if (phase === 'weekly') {
    days = daysBetween(weekly.start, weekly.end);
    windows = []; // Decided after the final-days call below.
    source = 'weekly';
  } else {
    const daysAfter = request.cursor?.daysAfter ?? null;
    const windowsAfter = request.cursor?.windowsAfter ?? null;
    days = backfillDays
      .filter((d) => daysAfter === null || d > daysAfter)
      .slice(0, SCP_BACKFILL_CHUNK_DAYS);
    windows = backfillWindows
      .filter((e) => windowsAfter === null || e > windowsAfter)
      .slice(0, SCP_WINDOWS_PER_MESSAGE);
    source = 'backfill';
    if (days.length === 0 && windows.length === 0) return result;
  }

  const token = await exchangeToken(deps, account);
  if (!token.ok) {
    if (token.kind === 'refused') {
      return { ...result, outcome: 'failed', reason: token.message };
    }
    // Transient after the retries: recorded, nothing written, no chain. Next
    // Sunday re-pulls the weekly range and resumes the backfill from the ledger.
    fail({ kind: 'token', outcome: 'transient', message: truncate(token.message) });
    return { ...result, outcome: 'partial', reason: 'token_transient' };
  }

  const opts: SearchConsoleCallOpts = {
    ...(sleep ? { sleep } : {}),
    ...(callTimeoutMs !== undefined ? { timeoutMs: callTimeoutMs } : {}),
  };
  const outcomes: SearchConsoleErrorKind[] = [];
  let halted: 'quota' | 'auth' | null = null;
  const noteFailure = (kind: SearchConsoleErrorKind) => {
    outcomes.push(kind);
    if (kind === 'quota') halted = 'quota';
    else if (kind === 'auth' && halted === null) halted = 'auth';
  };

  // Weekly only: which days Google has final data for. An empty page answer for a
  // day after the newest final day is "not yet", never zero.
  let newestFinal: string | null = null;
  let finalKnown = false;
  if (phase === 'weekly') {
    const res = await querySearchAnalytics(
      fetchImpl,
      token.token,
      {
        startDate: weekly.start,
        endDate: weekly.end,
        dimensions: ['date'],
        type: 'web',
        dataState: 'final',
        dimensionFilterGroups: WWW_FILTER,
        rowLimit: SEARCH_ANALYTICS_ROW_LIMIT,
      },
      opts,
    );
    result.calls++;
    if (!res.ok) {
      noteFailure(res.kind);
      fail({ kind: 'final_days', outcome: res.kind, message: truncate(res.message) });
    } else {
      finalKnown = true;
      for (const row of res.rows) {
        const d = row.keys?.[0];
        if (d && d >= weekly.start && d <= weekly.end && (newestFinal === null || d > newestFinal))
          newestFinal = d;
      }
    }
    // The windows that end inside the weekly range, on a day Google has finalised.
    // Without the final-days answer, the lagged end stands, as in `search-ingest`.
    const lastEnd = finalKnown ? newestFinal : weekly.end;
    windows =
      lastEnd === null
        ? []
        : windowEndsThrough(floor, lastEnd).filter((e) => e >= weekly.start && e <= weekly.end);
  }

  // ── Days ────────────────────────────────────────────────────────────────────
  let rowsSeen = 0;
  const attempted: string[] = [];
  const daySettled = await mapWithConcurrency(
    days,
    Math.min(SCP_CONCURRENCY, WORKER_CONNECTION_LIMIT),
    async (day) => {
      // Checked when the day starts: a wave starts together, so the days left
      // behind are always the newest of the chunk.
      if (halted !== null || rowsSeen >= SCP_ROW_BUDGET) {
        result.days.deferred++;
        return;
      }
      attempted.push(day);
      result.days.asked++;
      const res = await queryPaged(
        fetchImpl,
        token.token,
        {
          startDate: day,
          endDate: day,
          dimensions: ['page'],
          type: 'web',
          dataState: 'final',
          dimensionFilterGroups: WWW_FILTER,
        },
        SCP_DAY_MAX_PAGES,
        opts,
      );
      result.calls += res.calls;
      if (!res.ok) {
        noteFailure(res.kind);
        result.days.failed++;
        fail({ kind: 'day', key: day, outcome: res.kind, message: truncate(res.message) });
        return;
      }
      rowsSeen += res.rows.length;
      const rows = dailyRowsOf(res.rows);
      if (
        rows.length === 0 &&
        phase === 'weekly' &&
        (!finalKnown || newestFinal === null || day > newestFinal)
      ) {
        // Not final yet, or finality unknown: a gap, not a zero.
        result.days.notFinal++;
        return;
      }
      const entities = await resolveSearchConsoleUrlEntities(
        db,
        rows.map((r) => r.url),
      );
      await writeSearchConsoleDay(db, {
        day,
        rows,
        entities,
        truncated: res.truncated,
        source,
        fetchedAt,
      });
      result.days.ledgered++;
      if (rows.length === 0) result.days.empty++;
      if (res.truncated) result.days.truncated++;
      result.rows.daily += rows.length;
      result.rows.pulls++;
    },
  );
  // `mapWithConcurrency` never rejects. A D1 error inside a day sits in its settled
  // result, so it is rethrown here and the queue retries the message.
  throwFirstRejection(daySettled);

  // ── Query windows ─────────────────────────────────────────────────────────
  const windowsAttempted: string[] = [];
  const windowSettled = await mapWithConcurrency(
    windows,
    Math.min(SCP_CONCURRENCY, WORKER_CONNECTION_LIMIT),
    async (windowEnd) => {
      if (halted !== null) return;
      windowsAttempted.push(windowEnd);
      result.windows.asked++;
      const res = await queryPaged(
        fetchImpl,
        token.token,
        {
          startDate: windowStartOf(windowEnd),
          endDate: windowEnd,
          dimensions: ['page', 'query'],
          type: 'web',
          dataState: 'final',
          dimensionFilterGroups: WWW_FILTER,
        },
        SCP_WINDOW_MAX_PAGES,
        opts,
      );
      result.calls += res.calls;
      if (!res.ok) {
        noteFailure(res.kind);
        result.windows.failed++;
        fail({ kind: 'window', key: windowEnd, outcome: res.kind, message: truncate(res.message) });
        return;
      }
      const aggregates = aggregateQueryWindow(res.rows);
      if (aggregates.length === 0) {
        result.windows.empty++;
        return;
      }
      const entities = await resolveSearchConsoleUrlEntities(
        db,
        aggregates.map((a) => a.url),
      );
      await writeQueryWindow(db, {
        windowEnd,
        aggregates,
        entities,
        truncated: res.truncated,
        fetchedAt,
      });
      result.windows.written++;
      if (res.truncated) result.windows.truncated++;
      result.rows.queryWindows += aggregates.length;
    },
  );
  throwFirstRejection(windowSettled);

  // ── Outcome ───────────────────────────────────────────────────────────────
  const refused =
    outcomes.length > 0 && outcomes.length === result.calls && outcomes.every((k) => k === 'auth');
  if (refused) {
    return { ...result, outcome: 'failed', reason: 'google_refused_credential', next: null };
  }
  if (outcomes.length > 0) {
    result.outcome = 'partial';
    if (halted === 'quota') result.reason = 'quota';
  }
  if (halted !== null) return { ...result, next: null };

  // ── Chain ─────────────────────────────────────────────────────────────────
  if (phase === 'weekly') {
    result.next =
      backfillDays.length > 0 || backfillWindows.length > 0
        ? { daysAfter: null, windowsAfter: null }
        : null;
    return result;
  }
  const lastDay = attempted.length > 0 ? attempted.reduce((a, b) => (b > a ? b : a)) : null;
  const lastWindow =
    windowsAttempted.length > 0 ? windowsAttempted.reduce((a, b) => (b > a ? b : a)) : null;
  const daysAfter = lastDay ?? request.cursor?.daysAfter ?? null;
  const windowsAfter = lastWindow ?? request.cursor?.windowsAfter ?? null;
  const moreDays = backfillDays.some((d) => daysAfter === null || d > daysAfter);
  const moreWindows = backfillWindows.some((e) => windowsAfter === null || e > windowsAfter);
  result.next = moreDays || moreWindows ? { daysAfter, windowsAfter } : null;
  return result;
}

function throwFirstRejection(settled: readonly PromiseSettledResult<unknown>[]): void {
  for (const s of settled) if (s.status === 'rejected') throw s.reason;
}

/** The freshness of one engine's per-URL data, for the §4.4 caveats. */
export interface SearchConsoleFreshness {
  /** The newest `search_console_pulls.fetched_at`, or null with no ledger row. */
  fetchedAt: string | null;
  /** `search_console_not_connected` with no ledger row at all,
   *  `search_console_stale` when the newest pull is older than
   *  {@link SEARCH_CONSOLE_STALE_DAYS}, else null. */
  note: 'search_console_not_connected' | 'search_console_stale' | null;
}

/**
 * Read how fresh an engine's per-URL data is (`VENDOR_PERFORMANCE_SPEC.md` §4.4).
 * One indexed read over the ledger's primary key.
 */
export async function readSearchConsoleFreshness(
  db: Db,
  engine: SearchConsoleEngine,
  now: Date = new Date(),
): Promise<SearchConsoleFreshness> {
  const [row] = await db
    .select({ fetchedAt: max(searchConsolePulls.fetchedAt) })
    .from(searchConsolePulls)
    .where(eq(searchConsolePulls.engine, engine));
  const fetchedAt = row?.fetchedAt ?? null;
  if (fetchedAt === null) return { fetchedAt: null, note: 'search_console_not_connected' };
  const ageMs = now.getTime() - Date.parse(fetchedAt);
  return {
    fetchedAt,
    note: ageMs > SEARCH_CONSOLE_STALE_DAYS * 86_400_000 ? 'search_console_stale' : null,
  };
}
