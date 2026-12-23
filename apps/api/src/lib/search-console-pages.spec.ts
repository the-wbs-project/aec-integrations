/**
 * The Google per-page pull and its backfill (AECI-936), against the real migrations
 * in the in-memory D1 harness with Google stubbed. The fetch stub follows
 * `search-ingest.spec.ts`. Response shapes follow Google's `searchanalytics.query`.
 *
 * Google's 25,000-row page is shrunk to 5 here, so paging and truncation can be
 * tested with a handful of rows. The real value is pinned in `search-ingest.spec.ts`.
 *
 * What must hold, because each failure is silent in production:
 *   - a day Google did not answer, or has not finalised, is never written as zero;
 *   - a day's or window's ledger row commits after every one of its rows;
 *   - a re-pull replaces the day or window whole, so a URL Google dropped is gone;
 *   - the backfill resumes from the ledger, oldest first, with no state in the message;
 *   - every call carries the anchored `www.` filter and `dataState: 'final'`;
 *   - every unread error body is released.
 */

import { generateKeyPairSync } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  products,
  searchConsoleDaily,
  searchConsolePulls,
  searchConsoleQueryWindows,
  searchConsoleWindowPulls,
  vendors,
} from '../db/schema';
import { runBatch } from '../db/batch';
import { makeTestDb, type TestDb } from '../test/d1';
import { shiftDay } from './admin-analytics';
import { GOOGLE_TOKEN_ENDPOINT, SEARCH_CONSOLE_SITE } from './google-service-account';
import { SEARCH_CONSOLE_API_BASE } from './search-console-api';
import {
  aggregateQueryWindow,
  DAILY_ROWS_PER_STATEMENT,
  readSearchConsoleFreshness,
  runSearchConsolePagesChunk,
  SCP_BACKFILL_CHUNK_DAYS,
  SCP_CONCURRENCY,
  SEARCH_CONSOLE_PAGES_FLOOR_DAY,
  searchConsolePagesRanges,
  WINDOW_ROWS_PER_STATEMENT,
  windowEndsThrough,
  writeSearchConsoleDay,
  writeSearchConsoleWindow,
  type SearchConsolePagesDeps,
} from './search-console-pages';
import { SEARCH_INGEST_WWW_PAGE_REGEX } from './search-ingest';

// Every batch goes through `runBatch`, so the spec watches it: the statements of
// each batch are its second argument.
vi.mock('../db/batch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db/batch')>();
  return { ...actual, runBatch: vi.fn(actual.runBatch) };
});
const { runBatch: realRunBatch } =
  await vi.importActual<typeof import('../db/batch')>('../db/batch');

/** The `runBatch` spy, cleared and back on the real implementation. */
function batchSpy() {
  const spy = vi.mocked(runBatch);
  spy.mockReset();
  spy.mockImplementation(realRunBatch);
  return spy;
}

vi.mock('./search-ingest', async (importActual) => ({
  ...(await importActual<typeof import('./search-ingest')>()),
  SEARCH_ANALYTICS_ROW_LIMIT: 5,
}));
const ROW_LIMIT = 5;

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const SA_JSON = JSON.stringify({
  client_email: 'pages@example.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
});

/** Sunday 2026-12-20 22:00 UTC, the cron's slot. 14:00 the same day in California. */
const NOW = new Date('2026-12-20T22:00:00.000Z');
const WEEKLY_END = '2026-12-17';
const WEEKLY_START = '2026-12-04';

const WWW = 'https://www.aecintegrations.com';
const QUERY_URL = `${SEARCH_CONSOLE_API_BASE}/sites/${encodeURIComponent(SEARCH_CONSOLE_SITE)}/searchAnalytics/query`;

type Body = {
  startDate: string;
  endDate: string;
  dimensions?: string[];
  dimensionFilterGroups?: {
    filters: { dimension: string; operator: string; expression: string }[];
  }[];
  dataState?: string;
  rowLimit?: number;
  startRow?: number;
};
type Row = {
  keys: string[];
  clicks?: number;
  impressions?: number;
  ctr?: number;
  position?: number;
};
type Answer = { rows?: Row[] } | number;

interface Script {
  token?: object | number;
  /** The `date` call: which days carry final data. */
  finalDays?: Answer;
  /** Per day, per page index. A function so a test can count calls. */
  day?: (day: string, page: number) => Answer;
  window?: (end: string, page: number) => Answer;
}

const responses: Response[] = [];
function respond(answer: Answer | object): Response {
  const res =
    typeof answer === 'number'
      ? new Response('{"error":{"code":1}}', { status: answer })
      : new Response(JSON.stringify(answer), { status: 200 });
  responses.push(res);
  return res;
}

const pageRow = (path: string, clicks = 1, impressions = 10): Row => ({
  keys: [`${WWW}${path}`],
  clicks,
  impressions,
  ctr: impressions ? clicks / impressions : 0,
  position: 7.5,
});

/** By default every weekly day is final and has one row for Procore. */
function google(script: Script = {}) {
  const finalDays: Answer = script.finalDays ?? {
    rows: [{ keys: [WEEKLY_END], clicks: 1, impressions: 10 }],
  };
  const day = script.day ?? (() => ({ rows: [pageRow('/products/procore')] }));
  const window = script.window ?? (() => ({ rows: [] }));
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url === GOOGLE_TOKEN_ENDPOINT) return respond(script.token ?? { access_token: 'tok' });
    if (url !== QUERY_URL) throw new Error(`unstubbed ${url}`);
    const body = JSON.parse(init!.body as string) as Body;
    const page = (body.startRow ?? 0) / ROW_LIMIT;
    const dims = body.dimensions?.join(',');
    if (dims === 'date') return respond(finalDays);
    if (dims === 'page') return respond(day(body.startDate, page));
    if (dims === 'page,query') return respond(window(body.endDate, page));
    throw new Error(`unexpected dimensions ${dims}`);
  });
}

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  responses.length = 0;
});
afterEach(() => {
  t.dispose();
  vi.restoreAllMocks();
  batchSpy();
});

const deps = (
  fetchImpl: ReturnType<typeof google>,
  over: Partial<SearchConsolePagesDeps> = {},
): SearchConsolePagesDeps => ({
  db: t.db,
  serviceAccountJson: SA_JSON,
  indexNowKey: 'k',
  publicSiteUrl: WWW,
  fetchImpl: fetchImpl as unknown as typeof fetch,
  now: () => NOW,
  sleep: async () => {},
  ...over,
});

const bodies = (fetchImpl: ReturnType<typeof google>): Body[] =>
  fetchImpl.mock.calls
    .filter(([u]) => u === QUERY_URL)
    .map(([, init]) => JSON.parse((init as RequestInit).body as string) as Body);

const ledger = () => t.db.select().from(searchConsolePulls).orderBy(searchConsolePulls.day);
const dailyRows = () => t.db.select().from(searchConsoleDaily);
const windowLedger = () =>
  t.db.select().from(searchConsoleWindowPulls).orderBy(searchConsoleWindowPulls.windowEnd);
const windowRows = () => t.db.select().from(searchConsoleQueryWindows);
const sqlOf = (stmt: unknown) => (stmt as { toSQL: () => { sql: string } }).toSQL().sql;
const paramsOf = (stmt: unknown) =>
  (stmt as { toSQL: () => { params: unknown[] } }).toSQL().params.length;
const pageBodies = (fetchImpl: ReturnType<typeof google>) =>
  bodies(fetchImpl).filter((b) => b.dimensions?.join() === 'page');

/** Ledger rows for every backfill day except `except`, so a test can leave a few gaps. */
async function fillLedger(except: readonly string[] = []) {
  const { floor, weekly } = searchConsolePagesRanges(NOW);
  const values = [];
  for (let d = floor; d < weekly.start; ) {
    if (!except.includes(d)) {
      values.push({
        engine: 'google' as const,
        host: 'www.aecintegrations.com',
        day: d,
        rows: 1,
        truncated: false,
        fetchedAt: '2026-12-01T00:00:00.000Z',
        source: 'backfill' as const,
      });
    }
    const next = new Date(`${d}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    d = next.toISOString().slice(0, 10);
  }
  for (let i = 0; i < values.length; i += 10) {
    await t.db.insert(searchConsolePulls).values(values.slice(i, i + 10));
  }
}

/** A window-ledger row for every backfill window except `except`. */
async function fillWindows(except: readonly string[] = []) {
  const ends = windowEndsThrough(SEARCH_CONSOLE_PAGES_FLOOR_DAY, shiftDay(WEEKLY_START, -1));
  for (const end of ends) {
    if (except.includes(end)) continue;
    await t.db.insert(searchConsoleWindowPulls).values({
      engine: 'google',
      host: 'www.aecintegrations.com',
      windowEnd: end,
      windowStart: shiftDay(end, -27),
      rows: 1,
      fetchedAt: '2026-12-01T00:00:00.000Z',
      source: 'backfill',
    });
  }
}

describe('ranges', () => {
  it('ends the weekly range three Pacific days back, and floors the backfill at launch', () => {
    expect(searchConsolePagesRanges(NOW)).toEqual({
      weekly: { start: WEEKLY_START, end: WEEKLY_END },
      floor: SEARCH_CONSOLE_PAGES_FLOOR_DAY,
    });
  });

  it('never reaches past Google history: the floor moves once launch is too old', () => {
    const { floor } = searchConsolePagesRanges(new Date('2028-06-01T22:00:00.000Z'));
    expect(floor > SEARCH_CONSOLE_PAGES_FLOOR_DAY).toBe(true);
  });

  it('anchors window ends on the launch day, so they never move with the history floor', () => {
    const ends = windowEndsThrough(SEARCH_CONSOLE_PAGES_FLOOR_DAY, '2026-08-20');
    expect(ends).toEqual(['2026-08-01', '2026-08-08', '2026-08-15']);
    expect(windowEndsThrough('2026-07-10', '2026-08-20')).toEqual(['2026-08-08', '2026-08-15']);
  });
});

describe('skip and fail paths', () => {
  it('skips with no key, and calls nothing', async () => {
    const fetchImpl = google();
    const r = await runSearchConsolePagesChunk(deps(fetchImpl, { serviceAccountJson: undefined }), {
      phase: 'weekly',
    });
    expect(r).toMatchObject({ outcome: 'skipped', reason: 'no_creds', next: null });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['indexNowKey', { indexNowKey: undefined }],
    ['publicSiteUrl', { publicSiteUrl: undefined }],
  ])('skips off a public env (no %s), and calls nothing', async (_name, over) => {
    const fetchImpl = google();
    const r = await runSearchConsolePagesChunk(deps(fetchImpl, over), { phase: 'backfill' });
    expect(r).toMatchObject({ outcome: 'skipped', reason: 'not_public' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('fails when the token exchange is refused, and writes nothing', async () => {
    const fetchImpl = google({ token: 401 });
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'weekly' });
    expect(r).toMatchObject({ outcome: 'failed', reason: 'token_http_401', next: null });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await ledger()).toHaveLength(0);
    expect(responses.every((res) => res.bodyUsed)).toBe(true);
  });

  it('records a token failure that stays transient as partial, and does not chain', async () => {
    const fetchImpl = google({ token: 503 });
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'weekly' });
    expect(r).toMatchObject({ outcome: 'partial', reason: 'token_transient', next: null });
    expect(await ledger()).toHaveLength(0);
  });

  it('fails when Google refuses the credential on every call', async () => {
    const fetchImpl = google({ finalDays: 403, day: () => 403 });
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'weekly' });
    expect(r).toMatchObject({ outcome: 'failed', reason: 'google_refused_credential', next: null });
    expect(await ledger()).toHaveLength(0);
  });
});

describe('the weekly phase', () => {
  it('asks once per day with the www. filter, final data and the page dimension', async () => {
    await fillLedger();
    await fillWindows();
    const fetchImpl = google();
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'weekly' });
    expect(r.outcome).toBe('ok');
    const days = bodies(fetchImpl).filter((b) => b.dimensions?.join() === 'page');
    expect(days).toHaveLength(14);
    for (const b of bodies(fetchImpl)) {
      expect(b.dataState).toBe('final');
      expect(b.dimensionFilterGroups?.[0]?.filters).toEqual([
        { dimension: 'page', operator: 'includingRegex', expression: SEARCH_INGEST_WWW_PAGE_REGEX },
      ]);
      expect(b.rowLimit).toBe(ROW_LIMIT);
    }
    for (const b of days) {
      expect(b.startDate).toBe(b.endDate);
      expect(b.startRow).toBeUndefined();
    }
    const rows = (await ledger()).filter((x) => x.day >= WEEKLY_START);
    expect(rows).toHaveLength(14);
    expect(rows.every((x) => x.source === 'weekly' && x.rows === 1)).toBe(true);
    // Nothing older is missing, so no backfill message follows.
    expect(r.next).toBeNull();
  });

  it('resolves entity columns and keeps every www. URL, with NULL where none applies', async () => {
    await fillLedger();
    await t.db.insert(products).values([
      { id: 'p-b-revit', slug: 'revit', name: 'Revit', promotionStatus: 'promoted' },
      { id: 'p-a-procore', slug: 'procore', name: 'Procore', promotionStatus: 'promoted' },
    ]);
    await t.db.insert(vendors).values({ id: 'v-bentley', slug: 'bentley', companyName: 'Bentley' });
    const fetchImpl = google({
      day: (day) =>
        day === WEEKLY_END
          ? {
              rows: [
                pageRow('/products/procore'),
                pageRow('/vendors/bentley'),
                pageRow('/products/revit/integrations/procore'),
                pageRow('/docs/vendors/plans'),
                // Outside the filter: never stored, whatever Google sends.
                {
                  keys: ['https://demo.aecintegrations.com/products/procore'],
                  clicks: 1,
                  impressions: 1,
                },
              ],
            }
          : { rows: [] },
    });
    await runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'weekly' });
    const rows = await t.db
      .select()
      .from(searchConsoleDaily)
      .where(eq(searchConsoleDaily.day, WEEKLY_END));
    const byPath = Object.fromEntries(rows.map((r) => [r.url.slice(WWW.length), r]));
    expect(Object.keys(byPath).sort()).toEqual([
      '/docs/vendors/plans',
      '/products/procore',
      '/products/revit/integrations/procore',
      '/vendors/bentley',
    ]);
    expect(byPath['/products/procore']).toMatchObject({
      productId: 'p-a-procore',
      engine: 'google',
      host: 'www.aecintegrations.com',
      periodDays: null,
      impressions: 10,
      clicks: 1,
    });
    expect(byPath['/vendors/bentley']).toMatchObject({ vendorId: 'v-bentley', productId: null });
    expect(byPath['/products/revit/integrations/procore']).toMatchObject({
      productId: null,
      pairProductAId: 'p-a-procore',
      pairProductBId: 'p-b-revit',
    });
    expect(byPath['/docs/vendors/plans']).toMatchObject({
      productId: null,
      vendorId: null,
      pairProductAId: null,
      pairProductBId: null,
    });
  });

  it('writes no ledger row for an empty day Google has not finalised: a gap, never a zero', async () => {
    await fillLedger();
    const newestFinal = '2026-12-15';
    const fetchImpl = google({
      finalDays: { rows: [{ keys: [newestFinal], clicks: 0, impressions: 3 }] },
      day: (day) =>
        day === '2026-12-10' ? { rows: [pageRow('/products/procore')] } : { rows: [] },
    });
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'weekly' });
    const days = (await ledger()).map((x) => [x.day, x.rows]);
    // Up to the newest final day, an empty answer is a measured zero.
    expect(days).toContainEqual(['2026-12-04', 0]);
    expect(days).toContainEqual(['2026-12-10', 1]);
    expect(days).toContainEqual([newestFinal, 0]);
    // After it, nothing is recorded.
    expect(days.map(([d]) => d)).not.toContain('2026-12-16');
    expect(days.map(([d]) => d)).not.toContain(WEEKLY_END);
    expect(r.days).toMatchObject({ asked: 14, ledgered: 12, empty: 11, notFinal: 2 });
  });

  it('writes no zero when the final-days call failed and an answer is empty', async () => {
    await fillLedger();
    const fetchImpl = google({ finalDays: 500, day: () => ({ rows: [] }) });
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'weekly' });
    expect(r.outcome).toBe('partial');
    expect(r.days).toMatchObject({ asked: 14, ledgered: 0, notFinal: 14 });
    expect((await ledger()).filter((x) => x.source === 'weekly')).toHaveLength(0);
  });

  it('never writes a day whose call failed, and releases every error body', async () => {
    await fillLedger();
    const fetchImpl = google({
      day: (day) =>
        day === '2026-12-08'
          ? 500
          : day === '2026-12-09'
            ? 400
            : { rows: [pageRow('/products/procore')] },
    });
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'weekly' });
    expect(r).toMatchObject({ outcome: 'partial', days: { failed: 2 } });
    const weekly = (await ledger()).filter((x) => x.source === 'weekly').map((x) => x.day);
    expect(weekly).not.toContain('2026-12-08');
    expect(weekly).not.toContain('2026-12-09');
    expect(weekly).toHaveLength(12);
    expect(
      await t.db.select().from(searchConsoleDaily).where(eq(searchConsoleDaily.day, '2026-12-08')),
    ).toHaveLength(0);
    // 500 is retried twice (three bodies), 400 is not.
    const errors = responses.filter((res) => res.status !== 200);
    expect(errors).toHaveLength(4);
    for (const res of errors) expect(res.bodyUsed).toBe(true);
    expect(r.failures).toContainEqual(
      expect.objectContaining({ kind: 'day', key: '2026-12-09', outcome: 'rejected' }),
    );
  });

  it('replaces earlier values on the next weekly re-pull, and a re-run adds nothing', async () => {
    await fillLedger();
    let clicks = 1;
    const fetchImpl = google({ day: () => ({ rows: [pageRow('/products/procore', clicks, 40)] }) });
    await runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'weekly' });
    const before = await dailyRows();
    expect(before).toHaveLength(14);

    clicks = 6;
    const later = new Date(NOW.getTime() + 60_000);
    await runSearchConsolePagesChunk(deps(fetchImpl, { now: () => later }), { phase: 'weekly' });
    const after = await dailyRows();
    expect(after).toHaveLength(14);
    expect(after.every((r) => r.clicks === 6 && r.fetchedAt === later.toISOString())).toBe(true);
    expect((await ledger()).filter((x) => x.source === 'weekly')).toHaveLength(14);
  });

  it('hands over to the backfill when an older day has no ledger row', async () => {
    await fillLedger(['2026-09-01']);
    const r = await runSearchConsolePagesChunk(deps(google()), { phase: 'weekly' });
    expect(r.next).toEqual({ daysAfter: null, windowsAfter: null });
  });

  it('pages with startRow only when a page comes back full, and flags a cut answer', async () => {
    await fillLedger();
    const full = (n: number) => Array.from({ length: n }, (_, i) => pageRow(`/products/p${i}`));
    const fetchImpl = google({
      day: (day, page) => {
        if (day === '2026-12-05')
          return {
            rows: page === 0 ? full(ROW_LIMIT) : full(2).map((r, i) => pageRow(`/vendors/v${i}`)),
          };
        if (day === '2026-12-06')
          return {
            rows:
              page === 0
                ? full(ROW_LIMIT)
                : full(ROW_LIMIT).map((r, i) => pageRow(`/vendors/v${i}`)),
          };
        return { rows: [pageRow('/products/procore')] };
      },
    });
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'weekly' });
    const paged = bodies(fetchImpl).filter(
      (b) => b.dimensions?.join() === 'page' && b.startRow !== undefined,
    );
    expect(paged.map((b) => [b.startDate, b.startRow]).sort()).toEqual([
      ['2026-12-05', ROW_LIMIT],
      ['2026-12-06', ROW_LIMIT],
    ]);
    const byDay = Object.fromEntries((await ledger()).map((x) => [x.day, x]));
    expect(byDay['2026-12-05']).toMatchObject({ rows: ROW_LIMIT + 2, truncated: false });
    expect(byDay['2026-12-06']).toMatchObject({ rows: 2 * ROW_LIMIT, truncated: true });
    expect(r.days.truncated).toBe(1);
  });

  it('stops starting calls on a 429 and ends the chain', async () => {
    await fillLedger(['2026-09-01']);
    const fetchImpl = google({
      day: (day) => (day === WEEKLY_START ? 429 : { rows: [pageRow('/products/procore')] }),
    });
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'weekly' });
    expect(r).toMatchObject({ outcome: 'partial', reason: 'quota', next: null });
    // The first wave was already in flight; later waves never start.
    expect(r.days.asked).toBe(SCP_CONCURRENCY);
    expect(r.days.deferred).toBe(14 - SCP_CONCURRENCY);
  });

  it('throws a D1 error so the queue retries the message', async () => {
    await fillLedger();
    const sqlOf = (stmts: unknown[]) =>
      stmts.map((x) => (x as { toSQL: () => { sql: string } }).toSQL().sql).join(';');
    batchSpy().mockImplementation(((db: never, stmts: never) => {
      if (sqlOf(stmts).includes('search_console_pulls')) throw new Error('D1_ERROR');
      return realRunBatch(db, stmts);
    }) as never);
    await expect(runSearchConsolePagesChunk(deps(google()), { phase: 'weekly' })).rejects.toThrow(
      'D1_ERROR',
    );
  });
});

describe('the backfill', () => {
  it('resumes from the ledger with no state in the message: oldest missing days first', async () => {
    const gaps = ['2026-07-05', '2026-08-14', '2026-11-30', '2026-12-03'];
    await fillLedger(gaps);
    await fillWindows();
    const fetchImpl = google({ day: () => ({ rows: [] }) });
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'backfill' });
    const asked = bodies(fetchImpl)
      .filter((b) => b.dimensions?.join() === 'page')
      .map((b) => b.startDate)
      .sort();
    expect(asked).toEqual(gaps);
    // Backfill days are long final: an empty answer is a measured zero.
    const written = (await ledger()).filter((x) => gaps.includes(x.day));
    expect(written.map((x) => [x.day, x.rows, x.source])).toEqual(
      gaps.map((d) => [d, 0, 'backfill']),
    );
    expect(r.next).toBeNull();
    // No date call in the backfill: it never asks about the weekly range.
    expect(bodies(fetchImpl).some((b) => b.dimensions?.join() === 'date')).toBe(false);
  });

  it('takes 28 days per message and passes a cursor past the days it tried', async () => {
    const fetchImpl = google();
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'backfill' });
    expect(r.days.asked).toBe(SCP_BACKFILL_CHUNK_DAYS);
    const days = (await ledger()).map((x) => x.day);
    expect(days[0]).toBe(SEARCH_CONSOLE_PAGES_FLOOR_DAY);
    expect(days[days.length - 1]).toBe('2026-08-01');
    expect(r.next).toEqual({ daysAfter: '2026-08-01', windowsAfter: expect.any(String) });

    // The chained message continues from the ledger and the cursor.
    const fetch2 = google();
    const r2 = await runSearchConsolePagesChunk(deps(fetch2), {
      phase: 'backfill',
      cursor: r.next!,
    });
    const asked = bodies(fetch2)
      .filter((b) => b.dimensions?.join() === 'page')
      .map((b) => b.startDate)
      .sort();
    expect(asked[0]).toBe('2026-08-02');
    expect(r2.days.asked).toBe(SCP_BACKFILL_CHUNK_DAYS);
  });

  it('moves past a day that keeps failing instead of retrying it in every chunk', async () => {
    await fillLedger(['2026-08-01', '2026-08-02']);
    await fillWindows();
    const fetchImpl = google({ day: (day) => (day === '2026-08-01' ? 500 : { rows: [] }) });
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), {
      phase: 'backfill',
      cursor: { daysAfter: null, windowsAfter: null },
    });
    expect(r.days).toMatchObject({ asked: 2, failed: 1, ledgered: 1 });
    expect(r.next).toBeNull();
  });

  it('spends no token when nothing is missing', async () => {
    await fillLedger();
    await fillWindows();
    const fetchImpl = google();
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'backfill' });
    expect(r).toMatchObject({ outcome: 'ok', next: null, calls: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('query windows', () => {
  it('aggregates per page: distinct queries, named sums and the top ten', () => {
    const rows = [
      ...Array.from({ length: 12 }, (_, i) => ({
        keys: [`${WWW}/products/procore`, `q${String(i).padStart(2, '0')}`],
        clicks: i % 3,
        impressions: 10 + i,
        position: 4,
      })),
      { keys: [`${WWW}/vendors/bentley`, 'Bentley'], clicks: 1, impressions: 2, position: 1 },
      { keys: [`${WWW}/vendors/bentley`, 'bentley'], clicks: 1, impressions: 2, position: 1 },
      { keys: ['https://demo.aecintegrations.com/x', 'q'], clicks: 9, impressions: 9 },
    ];
    const out = aggregateQueryWindow(rows);
    const procore = out.find((a) => a.url.endsWith('procore'))!;
    expect(procore.distinctQueries).toBe(12);
    expect(procore.namedClicks).toBe(rows.slice(0, 12).reduce((n, r) => n + r.clicks, 0));
    expect(procore.topQueries).toHaveLength(10);
    // Clicks first, then impressions.
    expect(procore.topQueries[0]).toMatchObject({ query: 'q11', clicks: 2, impressions: 21 });
    expect(out.find((a) => a.url.endsWith('bentley'))!.distinctQueries).toBe(2);
    expect(out).toHaveLength(2);
  });

  it('writes the weekly windows with entities, and flags a cut answer', async () => {
    await fillLedger();
    await t.db
      .insert(products)
      .values({ id: 'p-a-procore', slug: 'procore', name: 'Procore', promotionStatus: 'promoted' });
    const fetchImpl = google({
      window: (_end, page) => ({
        rows: Array.from({ length: ROW_LIMIT }, (_, i) => ({
          keys: [`${WWW}/products/procore`, `p${page}-q${i}`],
          clicks: 1,
          impressions: 2,
          position: 3,
        })),
      }),
    });
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'weekly' });
    // Window ends are 7 days apart, so two fall in the 14-day weekly range.
    const ends = windowEndsThrough(SEARCH_CONSOLE_PAGES_FLOOR_DAY, WEEKLY_END).filter(
      (e) => e >= WEEKLY_START,
    );
    expect(ends).toHaveLength(2);
    const rows = await t.db.select().from(searchConsoleQueryWindows);
    expect(rows.map((x) => x.windowEnd).sort()).toEqual(ends);
    expect(rows[0]).toMatchObject({
      productId: 'p-a-procore',
      distinctQueries: 4 * ROW_LIMIT,
      truncated: true,
    });
    expect(rows[0]!.topQueries).toHaveLength(10);
    expect(r.windows).toMatchObject({ asked: 2, written: 2, truncated: 2 });
    const calls = bodies(fetchImpl).filter((b) => b.dimensions?.join() === 'page,query');
    expect(calls).toHaveLength(8);
  });

  it('backfills windows with no ledger row, and ledgers an empty answer as zero', async () => {
    await fillLedger();
    const ends = windowEndsThrough(SEARCH_CONSOLE_PAGES_FLOOR_DAY, '2026-12-03');
    // The first window is ledgered. The second has stored rows but no ledger row:
    // a write that stopped between batches, so it is not done.
    await fillWindows(ends.slice(1));
    await t.db.insert(searchConsoleQueryWindows).values({
      engine: 'google',
      host: 'www.aecintegrations.com',
      url: `${WWW}/stale`,
      windowEnd: ends[1]!,
      windowStart: shiftDay(ends[1]!, -27),
      distinctQueries: 1,
      namedClicks: 0,
      namedImpressions: 1,
      topQueries: [],
      fetchedAt: 'x',
    });
    const fetchImpl = google({
      // The third window has no named query: a real, final zero.
      window: (end) =>
        end === ends[2]
          ? { rows: [] }
          : { rows: [{ keys: [`${WWW}/`, 'aec'], clicks: 0, impressions: 1 }] },
    });
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'backfill' });
    const asked = bodies(fetchImpl)
      .filter((b) => b.dimensions?.join() === 'page,query')
      .map((b) => b.endDate);
    expect(asked).not.toContain(ends[0]);
    expect(asked.sort()).toEqual([ends[1], ends[2], ends[3], ends[4]].sort());
    expect(r.next).toMatchObject({ windowsAfter: ends[4] });
    expect(r.windows).toMatchObject({ asked: 4, written: 4, empty: 1 });
    expect(r.rows.windowPulls).toBe(4);
    const byEnd = Object.fromEntries((await windowLedger()).map((x) => [x.windowEnd, x]));
    expect(byEnd[ends[2]!]).toMatchObject({ rows: 0, source: 'backfill' });
    expect(byEnd[ends[1]!]).toMatchObject({ rows: 1, windowStart: shiftDay(ends[1]!, -27) });
    // The re-pull replaced the window: the stale URL is gone.
    const second = (await windowRows()).filter((x) => x.windowEnd === ends[1]);
    expect(second.map((x) => x.url)).toEqual([`${WWW}/`]);

    // The empty window is ledgered, so the next message does not ask for it again.
    const fetch2 = google();
    await runSearchConsolePagesChunk(deps(fetch2), { phase: 'backfill' });
    const asked2 = bodies(fetch2)
      .filter((b) => b.dimensions?.join() === 'page,query')
      .map((b) => b.endDate);
    expect(asked2).not.toContain(ends[2]);
  });

  it('writes no window zero in the weekly phase when the final-days call failed', async () => {
    await fillLedger();
    await fillWindows();
    const fetchImpl = google({ finalDays: 500, window: () => ({ rows: [] }) });
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'weekly' });
    expect(r.windows).toMatchObject({ asked: 2, written: 0, empty: 2 });
    expect((await windowLedger()).filter((x) => x.source === 'weekly')).toHaveLength(0);
  });

  it('re-pulls a window whose batch 2 threw, whole, with the ledger row only at the end', async () => {
    await fillLedger();
    const ends = windowEndsThrough(SEARCH_CONSOLE_PAGES_FLOOR_DAY, '2026-12-03');
    await fillWindows([ends[0]!]);
    // 400 URLs are 67 statements, plus two deletes and the ledger: two batches.
    const aggregates = Array.from({ length: 400 }, (_, i) => ({
      url: `${WWW}/products/p${i}`,
      distinctQueries: 1,
      namedClicks: 0,
      namedImpressions: 1,
      topQueries: [],
    }));
    const write = {
      windowEnd: ends[0]!,
      aggregates,
      entities: new Map(),
      truncated: false,
      source: 'backfill' as const,
      fetchedAt: '2026-12-20T22:00:00.000Z',
    };
    let n = 0;
    const spy = batchSpy().mockImplementation(((db: never, stmts: never) => {
      n++;
      if (n === 2) throw new Error('D1_ERROR');
      return realRunBatch(db, stmts);
    }) as never);
    await expect(writeSearchConsoleWindow(t.db, write)).rejects.toThrow('D1_ERROR');
    // Batch 1 committed: some rows, no ledger row. The window reads as not done.
    expect((await windowRows()).length).toBeGreaterThan(0);
    expect((await windowLedger()).map((x) => x.windowEnd)).not.toContain(ends[0]);
    spy.mockImplementation(realRunBatch);

    // The retried message asks for the window again and writes it whole.
    const recorded = batchSpy();
    const fetchImpl = google({
      window: () => ({ rows: [{ keys: [`${WWW}/`, 'aec'], clicks: 0, impressions: 1 }] }),
    });
    await runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'backfill' });
    const asked = bodies(fetchImpl)
      .filter((b) => b.dimensions?.join() === 'page,query')
      .map((b) => b.endDate);
    expect(asked).toContain(ends[0]);
    // The partial rows of the failed write are gone, and the ledger row is last.
    const rows = (await windowRows()).filter((x) => x.windowEnd === ends[0]);
    expect(rows.map((x) => x.url)).toEqual([`${WWW}/`]);
    expect(await windowLedger()).toContainEqual(
      expect.objectContaining({ windowEnd: ends[0], rows: 1 }),
    );
    const windowBatches = recorded.mock.calls
      .map(([, stmts]) => stmts as unknown as unknown[])
      .filter((stmts) => stmts.some((x) => sqlOf(x).includes('search_console_window_pulls')));
    expect(windowBatches).toHaveLength(1);
    const stmts = windowBatches[0]!;
    expect(sqlOf(stmts[0])).toMatch(/^delete from "search_console_query_windows"/);
    expect(sqlOf(stmts[1])).toMatch(/^delete from "search_console_window_pulls"/);
    expect(sqlOf(stmts[stmts.length - 1])).toMatch(/^insert into "search_console_window_pulls"/);
  });
});

describe('the ledger invariant', () => {
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      url: `${WWW}/products/p${i}`,
      impressions: 1,
      clicks: 0,
      ctr: 0,
      position: 1,
    }));
  const input = (n: number) => ({
    day: '2026-09-01',
    rows: rows(n),
    entities: new Map(),
    truncated: false,
    source: 'backfill' as const,
    fetchedAt: '2026-12-20T22:00:00.000Z',
  });

  it('puts the ledger row last, so a large day spans batches and the ledger commits with the last', async () => {
    // 7 rows a statement: 400 rows are 58 statements, plus two deletes and the
    // ledger, in 2 batches.
    const spy = batchSpy();
    const out = await writeSearchConsoleDay(t.db, input(400));
    expect(out).toEqual({ statements: 61, batches: 2 });
    const firstBatch = spy.mock.calls[0]![1] as unknown as unknown[];
    expect(sqlOf(firstBatch[0])).toMatch(/^delete from "search_console_daily"/);
    expect(sqlOf(firstBatch[1])).toMatch(/^delete from "search_console_pulls"/);
    const lastBatch = spy.mock.calls[spy.mock.calls.length - 1]![1] as unknown as unknown[];
    const lastSql = (lastBatch[lastBatch.length - 1] as { toSQL: () => { sql: string } }).toSQL()
      .sql;
    expect(lastSql).toContain('search_console_pulls');
    expect(await dailyRows()).toHaveLength(400);
    expect(await ledger()).toEqual([expect.objectContaining({ day: '2026-09-01', rows: 400 })]);
  });

  it('leaves no ledger row when a later batch fails: the day reads as a gap, never as complete', async () => {
    let n = 0;
    batchSpy().mockImplementation(((db: never, stmts: never) => {
      n++;
      if (n === 2) throw new Error('D1_ERROR');
      return realRunBatch(db, stmts);
    }) as never);
    await expect(writeSearchConsoleDay(t.db, input(400))).rejects.toThrow('D1_ERROR');
    expect((await dailyRows()).length).toBeGreaterThan(0);
    expect(await ledger()).toHaveLength(0);
  });

  it('writes a ledger row with rows = 0 for an empty day', async () => {
    await writeSearchConsoleDay(t.db, input(0));
    expect(await ledger()).toEqual([expect.objectContaining({ rows: 0, source: 'backfill' })]);
    expect(await dailyRows()).toHaveLength(0);
  });
});

describe('replace, not merge', () => {
  it('drops a URL Google no longer reports for a re-pulled day, so nothing counts twice', async () => {
    await fillLedger();
    await fillWindows();
    // Week one: Google reports the page under two URL forms.
    const first = google({
      day: () => ({
        rows: [pageRow('/products/procore', 1, 10), pageRow('/products/procore/', 1, 5)],
      }),
    });
    await runSearchConsolePagesChunk(deps(first), { phase: 'weekly' });
    // Week two: Google moved the impressions onto one form.
    const later = new Date(NOW.getTime() + 60_000);
    const second = google({ day: () => ({ rows: [pageRow('/products/procore', 2, 15)] }) });
    await runSearchConsolePagesChunk(deps(second, { now: () => later }), { phase: 'weekly' });

    const rows = (await dailyRows()).filter((r) => r.day === WEEKLY_END);
    expect(rows.map((r) => [r.url, r.impressions])).toEqual([[`${WWW}/products/procore`, 15]]);
    expect((await ledger()).find((x) => x.day === WEEKLY_END)).toMatchObject({
      rows: 1,
      fetchedAt: later.toISOString(),
    });
  });

  it('leaves a re-pulled day a gap, not a mix, when its second batch fails', async () => {
    const day = '2026-09-01';
    const input = (n: number, prefix: string) => ({
      day,
      rows: Array.from({ length: n }, (_, i) => ({
        url: `${WWW}/${prefix}${i}`,
        impressions: 1,
        clicks: 0,
        ctr: 0,
        position: 1,
      })),
      entities: new Map(),
      truncated: false,
      source: 'weekly' as const,
      fetchedAt: '2026-12-20T22:00:00.000Z',
    });
    await writeSearchConsoleDay(t.db, input(3, 'old'));
    let n = 0;
    batchSpy().mockImplementation(((db: never, stmts: never) => {
      n++;
      if (n === 2) throw new Error('D1_ERROR');
      return realRunBatch(db, stmts);
    }) as never);
    await expect(writeSearchConsoleDay(t.db, input(400, 'new'))).rejects.toThrow('D1_ERROR');
    // The old rows went with batch 1 and the ledger row with them: a gap, which
    // reads as unavailable and is pulled again. No old row survives beside new ones.
    expect(await ledger()).toHaveLength(0);
    const urls = (await dailyRows()).map((r) => r.url);
    expect(urls.some((u) => u.includes('/old'))).toBe(false);
  });
});

describe('limits and the chain', () => {
  it("keeps every daily and window statement within D1's 100 bound parameters", async () => {
    const spy = batchSpy();
    await writeSearchConsoleDay(t.db, {
      day: '2026-09-01',
      rows: Array.from({ length: DAILY_ROWS_PER_STATEMENT }, (_, i) => ({
        url: `${WWW}/products/p${i}`,
        impressions: 1,
        clicks: 0,
        ctr: 0.5,
        position: 1,
      })),
      entities: new Map(),
      truncated: false,
      source: 'backfill',
      fetchedAt: 'x',
    });
    await writeSearchConsoleWindow(t.db, {
      windowEnd: '2026-08-01',
      aggregates: Array.from({ length: WINDOW_ROWS_PER_STATEMENT }, (_, i) => ({
        url: `${WWW}/products/p${i}`,
        distinctQueries: 1,
        namedClicks: 0,
        namedImpressions: 1,
        topQueries: [],
      })),
      entities: new Map(),
      truncated: false,
      source: 'backfill',
      fetchedAt: 'x',
    });
    // The better-sqlite3 harness does not enforce D1's cap, so count the params.
    const stmts = spy.mock.calls.flatMap(([, b]) => b as unknown as unknown[]);
    const daily = stmts.find((x) => sqlOf(x).startsWith('insert into "search_console_daily"'));
    const window = stmts.find((x) =>
      sqlOf(x).startsWith('insert into "search_console_query_windows"'),
    );
    expect(paramsOf(daily)).toBe(98);
    expect(paramsOf(window)).toBe(90);
    for (const x of stmts) expect(paramsOf(x)).toBeLessThanOrEqual(100);
  });

  it('asks a second page after an exactly full page, and an empty second page ends it', async () => {
    await fillLedger();
    await fillWindows();
    const full = Array.from({ length: ROW_LIMIT }, (_, i) => pageRow(`/products/p${i}`));
    const fetchImpl = google({
      day: (day, page) =>
        day === WEEKLY_END ? (page === 0 ? { rows: full } : { rows: [] }) : { rows: [] },
    });
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'weekly' });
    const asked = pageBodies(fetchImpl).filter((b) => b.startDate === WEEKLY_END);
    expect(asked.map((b) => b.startRow)).toEqual([undefined, ROW_LIMIT]);
    expect((await ledger()).find((x) => x.day === WEEKLY_END)).toMatchObject({
      rows: ROW_LIMIT,
      truncated: false,
    });
    expect(r.days.truncated).toBe(0);
  });

  it('treats Monday 07:30 UTC as the Pacific Sunday before it', () => {
    expect(searchConsolePagesRanges(new Date('2026-12-21T07:30:00.000Z'))).toEqual(
      searchConsolePagesRanges(NOW),
    );
    // An hour later it is Monday in California, and the range moves a day.
    expect(searchConsolePagesRanges(new Date('2026-12-21T08:30:00.000Z')).weekly.end).toBe(
      shiftDay(WEEKLY_END, 1),
    );
  });

  it('defers the rest of a chunk past the row budget, and the next message resumes there', async () => {
    await fillWindows();
    const fetchImpl = google();
    const r = await runSearchConsolePagesChunk(deps(fetchImpl, { rowBudget: 5 }), {
      phase: 'backfill',
    });
    expect(r.days.deferred).toBeGreaterThan(0);
    expect(r.days.asked + r.days.deferred).toBe(SCP_BACKFILL_CHUNK_DAYS);
    const tried = pageBodies(fetchImpl)
      .map((b) => b.startDate)
      .sort();
    // The days left behind are the newest of the chunk, and the cursor stops before them.
    expect(tried[0]).toBe(SEARCH_CONSOLE_PAGES_FLOOR_DAY);
    expect(r.next?.daysAfter).toBe(tried[tried.length - 1]);

    const fetch2 = google();
    await runSearchConsolePagesChunk(deps(fetch2), { phase: 'backfill', cursor: r.next! });
    const resumed = pageBodies(fetch2)
      .map((b) => b.startDate)
      .sort();
    expect(resumed[0]).toBe(shiftDay(r.next!.daysAfter!, 1));
  });

  it('stops starting days and windows once the time budget is spent, and chains the rest', async () => {
    // Each read of the clock moves it a minute; the budget is five.
    let tick = 0;
    const clock = () => new Date(NOW.getTime() + tick++ * 60_000);
    const fetchImpl = google();
    const r = await runSearchConsolePagesChunk(
      deps(fetchImpl, { now: clock, timeBudgetMs: 5 * 60_000 }),
      { phase: 'backfill' },
    );
    expect(r.days.asked).toBeGreaterThan(0);
    expect(r.days.deferred).toBeGreaterThan(0);
    expect(r.days.asked + r.days.deferred).toBe(SCP_BACKFILL_CHUNK_DAYS);
    expect(r.windows.asked).toBe(0);
    expect(r.windows.deferred).toBeGreaterThan(0);
    const tried = pageBodies(fetchImpl)
      .map((b) => b.startDate)
      .sort();
    expect(r.next).toEqual({ daysAfter: tried[tried.length - 1], windowsAfter: null });
    expect(r.outcome).toBe('ok');
  });

  it('re-pulls a day the backfill skipped after repeated failure on the next weekly run', async () => {
    const bad = '2026-08-01';
    await fillLedger([bad]);
    await fillWindows();
    // This week: the day fails every attempt, and the chain moves past it.
    const failing = google({ day: (day) => (day === bad ? 500 : { rows: [] }) });
    const r1 = await runSearchConsolePagesChunk(deps(failing), {
      phase: 'backfill',
      cursor: { daysAfter: null, windowsAfter: null },
    });
    expect(r1.days.failed).toBe(1);
    expect(r1.next).toBeNull();
    expect((await ledger()).map((x) => x.day)).not.toContain(bad);

    // Next Sunday: the weekly message sees the gap and starts a chain with no cursor.
    const nextWeek = new Date(NOW.getTime() + 7 * 86_400_000);
    const weekly = await runSearchConsolePagesChunk(deps(google(), { now: () => nextWeek }), {
      phase: 'weekly',
    });
    expect(weekly.next).toEqual({ daysAfter: null, windowsAfter: null });
    const healed = google();
    await runSearchConsolePagesChunk(deps(healed, { now: () => nextWeek }), {
      phase: 'backfill',
      cursor: weekly.next!,
    });
    expect(pageBodies(healed).map((b) => b.startDate)).toContain(bad);
    expect((await ledger()).map((x) => x.day)).toContain(bad);
  });
});

describe('the operator re-pull (AECI-936)', () => {
  const pageDays = (fetchImpl: ReturnType<typeof google>) =>
    pageBodies(fetchImpl)
      .map((b) => b.startDate)
      .sort();
  const windowEnds = (fetchImpl: ReturnType<typeof google>) =>
    bodies(fetchImpl)
      .filter((b) => b.dimensions?.join() === 'page,query')
      .map((b) => b.endDate)
      .sort();

  it('re-pulls every day in its range, ledgered or not, and replaces it as source repull', async () => {
    await fillLedger();
    await fillWindows();
    const fetchImpl = google({ day: () => ({ rows: [pageRow('/products/procore', 9, 90)] }) });
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), {
      phase: 'repull',
      repull: { days: { from: '2026-09-01', through: '2026-09-03' }, windows: null },
    });
    expect(r).toMatchObject({ outcome: 'ok', phase: 'repull', next: null });
    expect(pageDays(fetchImpl)).toEqual(['2026-09-01', '2026-09-02', '2026-09-03']);
    // Below the weekly range: no final-days call.
    expect(bodies(fetchImpl).some((b) => b.dimensions?.join() === 'date')).toBe(false);
    const repulled = (await ledger()).filter((x) => x.source === 'repull');
    expect(repulled.map((x) => [x.day, x.rows])).toEqual([
      ['2026-09-01', 1],
      ['2026-09-02', 1],
      ['2026-09-03', 1],
    ]);
    expect((await dailyRows()).every((x) => x.clicks === 9)).toBe(true);
  });

  it('clamps an open range to the floor and the weekly end, and chains through the queue', async () => {
    const fetchImpl = google();
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), {
      phase: 'repull',
      repull: { days: { from: null, through: null }, windows: null },
    });
    expect(r.days.asked).toBe(SCP_BACKFILL_CHUNK_DAYS);
    expect(pageDays(fetchImpl)[0]).toBe(SEARCH_CONSOLE_PAGES_FLOOR_DAY);
    expect(r.next).toEqual({ daysAfter: '2026-08-01', windowsAfter: null });

    const fetch2 = google();
    await runSearchConsolePagesChunk(deps(fetch2), {
      phase: 'repull',
      repull: { days: { from: null, through: null }, windows: null },
      cursor: r.next!,
    });
    expect(pageDays(fetch2)[0]).toBe('2026-08-02');
  });

  it('ends the chain on the last chunk and reaches into the weekly range with the final-days call', async () => {
    const fetchImpl = google();
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), {
      phase: 'repull',
      repull: { days: { from: '2026-12-10', through: '2027-01-30' }, windows: null },
    });
    expect(pageDays(fetchImpl)).toEqual(daysThrough('2026-12-10', WEEKLY_END));
    expect(bodies(fetchImpl).filter((b) => b.dimensions?.join() === 'date')).toHaveLength(1);
    expect(r.next).toBeNull();
  });

  it('re-pulls ledgered windows in its range, and drops one Google has not finalised', async () => {
    await fillLedger();
    await fillWindows();
    const fetchImpl = google({
      // Google's newest final day sits before the 2026-12-12 window end.
      finalDays: { rows: [{ keys: ['2026-12-08'] }] },
      window: () => ({ rows: [{ keys: [`${WWW}/`, 'aec'], clicks: 1, impressions: 2 }] }),
    });
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), {
      phase: 'repull',
      repull: { days: null, windows: { from: '2026-11-20', through: '2026-12-17' } },
    });
    expect(windowEnds(fetchImpl)).toEqual(['2026-11-21', '2026-11-28', '2026-12-05']);
    expect(r.outcome).toBe('ok');
    const byEnd = Object.fromEntries((await windowLedger()).map((x) => [x.windowEnd, x.source]));
    expect(byEnd).toMatchObject({
      '2026-11-21': 'repull',
      '2026-11-28': 'repull',
      '2026-12-05': 'repull',
    });
    expect(byEnd['2026-12-12']).toBeUndefined();
  });

  it('keeps a day that held rows when Google answers it empty, and reports it as emptied', async () => {
    await writeSearchConsoleDay(t.db, {
      day: '2026-09-02',
      rows: [
        { url: `${WWW}/a`, clicks: 1, impressions: 5, ctr: 0.2, position: 3 },
        { url: `${WWW}/b`, clicks: 0, impressions: 2, ctr: 0, position: 9 },
      ],
      entities: new Map(),
      truncated: false,
      source: 'backfill',
      fetchedAt: '2026-12-01T00:00:00.000Z',
    });
    const fetchImpl = google({
      day: (day) => (day === '2026-09-02' ? { rows: [] } : { rows: [pageRow('/x')] }),
    });
    const r = await runSearchConsolePagesChunk(deps(fetchImpl), {
      phase: 'repull',
      repull: { days: { from: '2026-09-01', through: '2026-09-03' }, windows: null },
    });
    expect(r.outcome).toBe('partial');
    expect(r.days).toMatchObject({ emptied: 1, ledgered: 2 });
    expect(r.failures).toContainEqual(
      expect.objectContaining({ kind: 'day', key: '2026-09-02', outcome: 'emptied' }),
    );
    expect((await dailyRows()).filter((x) => x.day === '2026-09-02')).toHaveLength(2);
    expect((await ledger()).find((x) => x.day === '2026-09-02')).toMatchObject({
      rows: 2,
      source: 'backfill',
    });
  });

  it('keeps a window that held rows when Google answers it empty, and reports it', async () => {
    const end = '2026-09-05';
    await writeSearchConsoleWindow(t.db, {
      windowEnd: end,
      aggregates: aggregateQueryWindow([{ keys: [`${WWW}/`, 'aec'], clicks: 1, impressions: 3 }]),
      entities: new Map(),
      truncated: false,
      source: 'backfill',
      fetchedAt: '2026-12-01T00:00:00.000Z',
    });
    const r = await runSearchConsolePagesChunk(deps(google({ window: () => ({ rows: [] }) })), {
      phase: 'repull',
      repull: { days: null, windows: { from: end, through: end } },
    });
    expect(r.outcome).toBe('partial');
    expect(r.windows.emptied).toBe(1);
    expect(r.failures).toContainEqual(
      expect.objectContaining({ kind: 'window', key: end, outcome: 'emptied' }),
    );
    expect((await windowRows()).filter((x) => x.windowEnd === end)).toHaveLength(1);
  });

  it('reports a weekly day the budget left behind, since the weekly range never chains', async () => {
    await fillLedger();
    await fillWindows();
    const r = await runSearchConsolePagesChunk(deps(google(), { rowBudget: 3 }), {
      phase: 'weekly',
    });
    expect(r.days.deferred).toBeGreaterThan(0);
    expect(r.outcome).toBe('partial');
    expect(r.failures.filter((f) => f.outcome === 'deferred')).toHaveLength(r.days.deferred);
    expect(r.failures[0]).toMatchObject({ kind: 'day', outcome: 'deferred' });
  });

  it('is safe beside a weekly run over the same days: one ledger row and one set of rows per day', async () => {
    await fillLedger();
    await fillWindows();
    let n = 0;
    // Each answer differs, so a mix of two runs inside one day would show.
    const fetchImpl = google({
      day: () => {
        n++;
        return { rows: [pageRow('/products/procore', n, 100), pageRow(`/run-${n % 2}`, n, 100)] };
      },
    });
    await Promise.all([
      runSearchConsolePagesChunk(deps(fetchImpl), { phase: 'weekly' }),
      runSearchConsolePagesChunk(deps(fetchImpl), {
        phase: 'repull',
        repull: { days: { from: WEEKLY_START, through: WEEKLY_END }, windows: null },
      }),
    ]);
    const weeklyDays = daysThrough(WEEKLY_START, WEEKLY_END);
    const pulls = (await ledger()).filter((x) => weeklyDays.includes(x.day));
    expect(pulls.map((x) => x.day)).toEqual(weeklyDays);
    const daily = await dailyRows();
    for (const d of weeklyDays) {
      const rows = daily.filter((x) => x.day === d);
      // Exactly one run's answer survives for each day, and the ledger counts it.
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map((x) => x.clicks)).size).toBe(1);
      expect(pulls.find((x) => x.day === d)?.rows).toBe(2);
    }
  });
});

function daysThrough(from: string, through: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= through; d = shiftDay(d, 1)) out.push(d);
  return out;
}

describe('readSearchConsoleFreshness', () => {
  it('says not connected with no ledger row, stale after 8 days, and fresh otherwise', async () => {
    expect(await readSearchConsoleFreshness(t.db, 'google', NOW)).toEqual({
      fetchedAt: null,
      note: 'search_console_not_connected',
    });
    await t.db.insert(searchConsolePulls).values({
      engine: 'google',
      host: 'www.aecintegrations.com',
      day: '2026-12-01',
      rows: 0,
      fetchedAt: '2026-12-12T21:00:00.000Z',
      source: 'weekly',
    });
    // 8 days and 1 hour old: stale (ruled 2026-12-16, SEARCH_CONSOLE_STALE_DAYS = 8).
    expect(await readSearchConsoleFreshness(t.db, 'google', NOW)).toEqual({
      fetchedAt: '2026-12-12T21:00:00.000Z',
      note: 'search_console_stale',
    });
    // 7 days and 1 hour old: a weekly run a few hours late still reads fresh.
    expect(
      await readSearchConsoleFreshness(t.db, 'google', new Date('2026-12-19T22:00:00.000Z')),
    ).toEqual({ fetchedAt: '2026-12-12T21:00:00.000Z', note: null });
    // Bing has no rows: not connected, whatever Google holds.
    expect((await readSearchConsoleFreshness(t.db, 'bing', NOW)).note).toBe(
      'search_console_not_connected',
    );
  });
});
