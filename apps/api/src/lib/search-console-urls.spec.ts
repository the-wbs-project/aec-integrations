/**
 * The Google URL Inspection sweep (AECI-937), against the real migrations in the
 * in-memory D1 harness with Google stubbed. Answers have the documented shape of
 * `urlInspection.index.inspect` (read 2026-12-23). The live call has never been made
 * from here: there is no key.
 *
 * What must hold, because each failure is silent in production:
 *   - the budget is never passed, by retries, by chained messages or by re-runs
 *     (`google-inspection-budget.spec.ts` tests the ledger itself);
 *   - a page Google did not answer for keeps its old answer and its old date;
 *   - licensed vendors' pages come first, and still every page comes round;
 *   - a run that stops says why and what is left.
 */

import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { asc } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  billingAccounts,
  googleInspectionUsage,
  integrations,
  jobRuns,
  licenses,
  products,
  productVendors,
  searchConsoleUrlStatus,
  vendors,
} from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { SEARCH_INGEST_CRON } from './cron-schedules';
import { GOOGLE_TOKEN_ENDPOINT } from './google-service-account';
import {
  INSPECTION_PAGES_LIMIT,
  INSPECTION_REPAIR_RESERVE,
  INSPECTION_SWEEP_LIMIT,
  INSPECTION_WINDOW_HOURS,
} from './google-inspection-budget';
import { URL_INSPECTION_ENDPOINT } from './gsc-inspection';
import {
  fullSweepRuns,
  planSweep,
  readCatalogPageStatus,
  runSearchConsoleUrlsChunk,
  USI_CADENCE_DAYS,
  USI_CHUNK_REQUESTS,
  USI_FAILING_PER_RUN,
  USI_MAX_NAMED_URLS,
  USI_MAX_PER_MINUTE,
  USI_TIME_BUDGET_MS,
  type CatalogPageStatus,
  type UrlStatusChunkResult,
  type UrlStatusDeps,
  type UrlStatusRunState,
  type UrlStatusTarget,
} from './search-console-urls';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const SA_JSON = JSON.stringify({
  client_email: 'urls@example.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
});

const START = '2026-12-20T22:00:00.000Z';
const WWW = 'https://www.aecintegrations.com';
const OLD = '2026-11-01T00:00:00.000Z';

/** The documented 200 body for an indexed page. */
const indexed = (url: string) => ({
  inspectionResult: {
    inspectionResultLink: 'https://search.google.com/search-console/inspect?resource_id=x',
    indexStatusResult: {
      sitemap: [`${WWW}/sitemap.xml`],
      referringUrls: [`${WWW}/products`],
      verdict: 'PASS',
      coverageState: 'Submitted and indexed',
      robotsTxtState: 'ALLOWED',
      indexingState: 'INDEXING_ALLOWED',
      lastCrawlTime: '2026-12-18T03:04:05Z',
      pageFetchState: 'SUCCESSFUL',
      googleCanonical: url,
      userCanonical: url,
      crawledAs: 'MOBILE',
    },
  },
});
/** The documented body for a page Google never crawled: no crawl time, no canonical. */
const UNKNOWN = {
  inspectionResult: {
    indexStatusResult: {
      verdict: 'NEUTRAL',
      coverageState: 'URL is unknown to Google',
      robotsTxtState: 'ROBOTS_TXT_STATE_UNSPECIFIED',
      indexingState: 'INDEXING_STATE_UNSPECIFIED',
      pageFetchState: 'PAGE_FETCH_STATE_UNSPECIFIED',
    },
  },
};
const errorBody = (code: number, reason: string) => ({
  error: { errors: [{ domain: 'usageLimits', reason, message: reason }], code, message: reason },
});

type Answer = { status?: number; body: unknown } | 'hang' | 'drop';
const ok = (body: unknown): Answer => ({ body });
const err = (status: number, reason = 'x'): Answer => ({ status, body: errorBody(status, reason) });

let clock = 0;
let responses: Response[];
let asked: string[];
let requestTimes: number[];

/** Google, with `answer` deciding per URL and per request number (from 1). Each call
 *  takes `latencyMs` of the fake clock. */
function google(
  answer: (url: string, n: number) => Answer = (url) => ok(indexed(url)),
  { token = 200, latencyMs = 0 }: { token?: number; latencyMs?: number } = {},
) {
  return vi.fn(async (endpoint: string, init?: RequestInit) => {
    const reply = (status: number, body: unknown) => {
      const res = new Response(JSON.stringify(body), { status });
      responses.push(res);
      return res;
    };
    if (endpoint === GOOGLE_TOKEN_ENDPOINT) {
      return token === 200
        ? reply(200, { access_token: 'tok' })
        : reply(token, { error: 'invalid_grant' });
    }
    if (endpoint !== URL_INSPECTION_ENDPOINT) throw new Error(`unstubbed ${endpoint}`);
    const url = (JSON.parse(init!.body as string) as { inspectionUrl: string }).inspectionUrl;
    asked.push(url);
    requestTimes.push(clock);
    clock += latencyMs;
    const a = answer(url, asked.length);
    if (a === 'hang') return new Promise<Response>(() => {});
    if (a === 'drop') throw new TypeError('network connection lost');
    return reply(a.status ?? 200, a.body);
  });
}

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  clock = Date.parse(START);
  responses = [];
  asked = [];
  requestTimes = [];
});
afterEach(() => {
  t.dispose();
  vi.restoreAllMocks();
});

const deps = (
  fetchImpl: ReturnType<typeof google>,
  over: Partial<UrlStatusDeps> = {},
): UrlStatusDeps => ({
  db: t.db,
  serviceAccountJson: SA_JSON,
  indexNowKey: 'k',
  publicSiteUrl: WWW,
  fetchImpl: fetchImpl as unknown as typeof fetch,
  now: () => new Date(clock),
  sleep: async (ms) => {
    clock += ms;
  },
  ...over,
});

const state = (over: Partial<UrlStatusRunState> = {}): UrlStatusRunState => ({
  runId: 'run-1',
  chunk: 0,
  startedAt: START,
  target: { kind: 'sweep' },
  ...over,
});

/** Record a finished message, as `job_runs` would. */
async function recordRun(runId: string, result: Partial<UrlStatusChunkResult>) {
  const startedAt = new Date(clock).toISOString();
  await t.db.insert(jobRuns).values({
    job: 'search-console-urls',
    startedAt,
    finishedAt: startedAt,
    outcome: result.alert ? 'failed' : 'ok',
    detail: { runId, ...(result.halted ? { halted: result.halted } : {}) },
  });
}

/** Run a whole chain, one `job_runs` row per message, as the consumer does. */
async function runChain(
  fetchImpl: ReturnType<typeof google>,
  first: UrlStatusRunState = state(),
): Promise<UrlStatusChunkResult[]> {
  const results: UrlStatusChunkResult[] = [];
  let next: UrlStatusRunState | null = first;
  while (next) {
    const result: UrlStatusChunkResult = await runSearchConsoleUrlsChunk(deps(fetchImpl), next);
    results.push(result);
    clock += 1;
    await recordRun(next.runId, result);
    clock += 1;
    next = result.next
      ? { ...next, chunk: next.chunk + 1, urls: result.next, soFar: result.run }
      : null;
    if (results.length > 20) throw new Error('chain did not end');
  }
  return results;
}

async function addProducts(n: number, prefix = 'p') {
  const rows = Array.from({ length: n }, (_, i) => ({
    id: `${prefix}-${String(i).padStart(4, '0')}`,
    slug: `${prefix}${String(i).padStart(4, '0')}`,
    name: `${prefix}${i}`,
  }));
  for (let i = 0; i < rows.length; i += 20) {
    await t.db.insert(products).values(rows.slice(i, i + 20));
  }
}

async function addVendor(slug: string, opts: { license?: 'live' | 'ended' } = {}) {
  await t.db.insert(vendors).values({ id: `v-${slug}`, slug, companyName: slug });
  if (!opts.license) return;
  await t.db
    .insert(billingAccounts)
    .values({ id: `ba-${slug}`, vendorId: `v-${slug}`, name: slug });
  await t.db.insert(licenses).values({
    billingAccountId: `ba-${slug}`,
    source: 'complimentary',
    startsAt: OLD,
    endedAt: opts.license === 'ended' ? '2026-12-01T00:00:00.000Z' : null,
  });
}

async function addStatus(path: string, checkedAt: string, verdict = 'NEUTRAL') {
  await t.db.insert(searchConsoleUrlStatus).values({
    engine: 'google',
    url: `${WWW}${path}`,
    host: 'www.aecintegrations.com',
    verdict,
    coverageState: 'Crawled - currently not indexed',
    checkedAt,
  });
}

const statusRows = () =>
  t.db.select().from(searchConsoleUrlStatus).orderBy(asc(searchConsoleUrlStatus.url));
const statusOf = async (path: string) =>
  (await statusRows()).find((r) => r.url === `${WWW}${path}`);
const paths = (urls: readonly string[]) => urls.map((u) => u.slice(WWW.length));

describe('what is stored', () => {
  it('stores the verdict, coverage, crawl time, canonical, entity and date of an indexed page', async () => {
    await addProducts(1);
    const [r] = await runChain(google());
    expect(r).toMatchObject({ outcome: 'ok', requests: 1, written: 1, failed: 0, next: null });
    expect(await statusOf('/products/p0000')).toMatchObject({
      engine: 'google',
      host: 'www.aecintegrations.com',
      verdict: 'PASS',
      coverageState: 'Submitted and indexed',
      lastCrawledAt: '2026-12-18T03:04:05Z',
      canonicalUrl: `${WWW}/products/p0000`,
      productId: 'p-0000',
      checkedAt: START,
      discoveredAt: null,
      httpStatus: null,
    });
  });

  it('stores NULL, not a guess, for a crawl time and canonical Google left out', async () => {
    await addProducts(1);
    await runChain(google(() => ok(UNKNOWN)));
    expect(await statusOf('/products/p0000')).toMatchObject({
      verdict: 'NEUTRAL',
      coverageState: 'URL is unknown to Google',
      lastCrawledAt: null,
      canonicalUrl: null,
    });
  });

  it('stores an operator URL that is no catalog page with no entity', async () => {
    const url = `${WWW}/about`;
    await runChain(google(), state({ target: { kind: 'urls' }, urls: [url] }));
    expect(await statusOf('/about')).toMatchObject({
      verdict: 'PASS',
      productId: null,
      vendorId: null,
    });
  });

  it('replaces an old answer on the same row, including a field Google now omits', async () => {
    await addProducts(1);
    await addStatus('/products/p0000', OLD, 'PASS');
    await runChain(google(() => ok(UNKNOWN)));
    const rows = await statusRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ verdict: 'NEUTRAL', checkedAt: START });
  });

  it.each([
    ['a 5xx after every retry', err(503, 'backendError'), 'transient'],
    ['a dropped connection', 'drop' as const, 'transient'],
    ['a 400', err(400, 'invalidParameter'), 'rejected'],
    ['a 200 with no verdict', ok({}), 'no_verdict'],
    [
      'an unspecified verdict',
      ok({ inspectionResult: { indexStatusResult: { verdict: 'VERDICT_UNSPECIFIED' } } }),
      'no_verdict',
    ],
  ])('keeps the old row and date on %s, and names the page', async (_name, answer, outcome) => {
    await addProducts(2);
    await addStatus('/products/p0000', OLD, 'PASS');
    const [r] = await runChain(
      google((url) => (url.endsWith('p0000') ? (answer as Answer) : ok(indexed(url)))),
    );
    expect(r).toMatchObject({
      outcome: 'partial',
      reason: 'inspections_failed',
      alert: true,
      written: 1,
      failed: 1,
      run: { failures: [{ url: `${WWW}/products/p0000`, outcome }] },
    });
    expect(await statusOf('/products/p0000')).toMatchObject({
      verdict: 'PASS',
      coverageState: 'Crawled - currently not indexed',
      checkedAt: OLD,
      lastFailedAt: expect.stringMatching(/^2026-12-20T22:/),
    });
    expect(await statusOf('/products/p0001')).toMatchObject({ checkedAt: expect.any(String) });
  });

  it('gives a page that was never answered no verdict, and clears the mark on an answer', async () => {
    await addProducts(1);
    await runChain(google(() => err(400)));
    expect(await statusOf('/products/p0000')).toMatchObject({
      verdict: null,
      lastFailedAt: expect.any(String),
    });
    const [page] = await readCatalogPageStatus(t.db);
    expect(page).toMatchObject({ checkedAt: null, lastFailedAt: expect.any(String) });
    clock += 60_000;
    await runChain(google(), state({ runId: 'run-2', startedAt: new Date(clock).toISOString() }));
    expect(await statusOf('/products/p0000')).toMatchObject({
      verdict: 'PASS',
      productId: 'p-0000',
      lastFailedAt: null,
    });
  });

  it('ends a call that never answers as a timeout, without a retry', async () => {
    await addProducts(1);
    const r = await runSearchConsoleUrlsChunk(
      deps(
        google(() => 'hang'),
        { callTimeoutMs: 5 },
      ),
      state(),
    );
    expect(r).toMatchObject({
      requests: 1,
      failed: 1,
      run: { failures: [{ message: 'timeout' }] },
    });
  });

  it('reads or releases every response body', async () => {
    await addProducts(4);
    await runChain(
      google((url, n) => (n === 1 ? err(503) : n === 2 ? err(400) : ok(indexed(url)))),
    );
    expect(responses.length).toBeGreaterThan(4);
    await Promise.resolve();
    for (const res of responses) expect(res.bodyUsed || res.body === null).toBe(true);
  });
});

describe('the priority order', () => {
  const at = (
    path: string,
    checkedAt: string | null,
    licensed = false,
    lastFailedAt: string | null = null,
  ): CatalogPageStatus => ({
    url: path,
    page: { path, pageType: 'product', publishedAt: null },
    licensed,
    checkedAt,
    lastFailedAt,
  });
  const start = new Date(START);

  it('asks licensed pages first, then never inspected, then the oldest', () => {
    const { urls, plan } = planSweep(
      [
        at('old', '2026-11-02T00:00:00.000Z'),
        at('older', '2026-11-01T00:00:00.000Z'),
        at('never', null),
        at('paid-old', '2026-10-01T00:00:00.000Z', true),
        at('paid-never', null, true),
      ],
      9,
      start,
    );
    expect(urls).toEqual(['paid-never', 'paid-old', 'never', 'older', 'old']);
    expect(plan).toEqual({ pages: 5, due: 5, licensedDue: 2, neverInspected: 2, chosen: 5 });
  });

  it('keeps a third of the run for other pages, so a large vendor cannot starve them', () => {
    const paid = Array.from({ length: 50 }, (_, i) => at(`paid-${i}`, null, true));
    const rest = Array.from({ length: 50 }, (_, i) => at(`rest-${i}`, null));
    const { urls } = planSweep([...rest, ...paid], 9, start);
    expect(urls.filter((u) => u.startsWith('paid'))).toHaveLength(6);
    expect(urls.filter((u) => u.startsWith('rest'))).toHaveLength(3);
    // With no other page due, licensed pages take the whole run.
    expect(planSweep(paid, 9, start).urls).toHaveLength(9);
  });

  it('puts pages that failed last, the longest wait first, and caps them while others are due', () => {
    const failing = Array.from({ length: 50 }, (_, i) =>
      at(`bad-${i}`, null, true, new Date(Date.parse(OLD) - i * 1_000).toISOString()),
    );
    const rest = Array.from({ length: 50 }, (_, i) => at(`rest-${i}`, null));
    const { urls } = planSweep([...failing, ...rest], 30, start);
    expect(urls.slice(0, 20).every((u) => u.startsWith('rest'))).toBe(true);
    expect(urls.slice(20)).toEqual(
      Array.from({ length: USI_FAILING_PER_RUN }, (_, i) => `bad-${49 - i}`),
    );
    // With room to spare they all go.
    expect(planSweep([...failing, ...rest.slice(0, 5)], 60, start).urls).toHaveLength(55);
  });

  it('leaves out a page inspected this week, and takes it again a week later', () => {
    const pages = [at('fresh', '2026-12-18T00:00:00.000Z')];
    expect(planSweep(pages, 9, start).urls).toEqual([]);
    expect(planSweep(pages, 9, new Date('2026-12-27T22:00:00.000Z')).urls).toEqual(['fresh']);
  });

  it('marks the profile, products and both pair pages of a vendor with a live license', async () => {
    await addProducts(4);
    await addVendor('paid', { license: 'live' });
    await addVendor('lapsed', { license: 'ended' });
    await addVendor('free');
    await t.db.insert(productVendors).values([
      { productId: 'p-0000', vendorId: 'v-paid', isPrimary: true },
      { productId: 'p-0001', vendorId: 'v-lapsed', isPrimary: true },
      { productId: 'p-0002', vendorId: 'v-free', isPrimary: true },
    ]);
    await t.db.insert(integrations).values([
      { sourceProductId: 'p-0000', targetProductId: 'p-0002' },
      { sourceProductId: 'p-0001', targetProductId: 'p-0002' },
    ]);
    const licensed = (await readCatalogPageStatus(t.db))
      .filter((p) => p.licensed)
      .map((p) => p.page.path);
    expect(licensed).toHaveLength(4);
    expect(licensed).toEqual(expect.arrayContaining(['/products/p0000', '/vendors/paid']));
    expect(licensed.filter((p) => p.includes('p0000') && p.includes('p0002'))).toHaveLength(2);

    await runChain(google());
    expect(new Set(paths(asked).slice(0, 4))).toEqual(new Set(licensed));
  });
});

/** Sweeps on `days` consecutive days, each from its own tick. Requests per day. */
async function daily(days: number, fetchImpl: ReturnType<typeof google>) {
  const perDay: { requests: number; last: UrlStatusChunkResult }[] = [];
  for (let d = 0; d < days; d++) {
    clock = Date.parse(START) + d * 86_400_000;
    const before = asked.length;
    const results = await runChain(
      fetchImpl,
      state({ runId: `day-${d}`, startedAt: new Date(clock).toISOString() }),
    );
    perDay.push({ requests: asked.length - before, last: results.at(-1)! });
  }
  return perDay;
}

describe('the budget and the chain', () => {
  it('spends one sweep budget over chained messages, asks each URL once, and leaves the rest', async () => {
    await addProducts(INSPECTION_SWEEP_LIMIT + 40);
    const results = await runChain(google());
    expect(results.length).toBeGreaterThan(1);
    expect(asked).toHaveLength(INSPECTION_SWEEP_LIMIT);
    expect(new Set(asked).size).toBe(INSPECTION_SWEEP_LIMIT);
    for (const r of results) expect(r.requests).toBeLessThanOrEqual(USI_CHUNK_REQUESTS);
    expect(results[0]!.plan).toMatchObject({
      due: INSPECTION_SWEEP_LIMIT + 40,
      chosen: INSPECTION_SWEEP_LIMIT,
    });
    // More pages than one run is how a rolling sweep works. It is not a fault.
    for (const r of results) expect(r).toMatchObject({ outcome: 'ok', alert: false });
    expect(results.at(-1)!).toMatchObject({
      run: { requests: INSPECTION_SWEEP_LIMIT, written: INSPECTION_SWEEP_LIMIT },
      budget: {
        used: INSPECTION_SWEEP_LIMIT,
        room: { sweep: 0, repair: INSPECTION_REPAIR_RESERVE },
      },
    });
  });

  it('resumes the next Sunday with the pages it did not reach', async () => {
    await addProducts(INSPECTION_SWEEP_LIMIT + 40);
    await runChain(google());
    const first = new Set(asked);
    asked = [];
    clock = Date.parse('2026-12-27T22:00:00.000Z');
    await runChain(google(), state({ runId: 'run-2', startedAt: new Date(clock).toISOString() }));
    expect(asked.slice(0, 40).every((u) => !first.has(u))).toBe(true);
    expect(await statusRows()).toHaveLength(INSPECTION_SWEEP_LIMIT + 40);
    // Then the oldest answers again.
    expect(asked).toHaveLength(INSPECTION_SWEEP_LIMIT);
  });

  it.each([2, 10])(
    'gets its full budget on each of %i consecutive days',
    async (days) => {
      await addProducts(INSPECTION_SWEEP_LIMIT * days + 5);
      const perDay = await daily(days, google());
      expect(perDay.map((d) => d.requests)).toEqual(
        Array.from({ length: days }, () => INSPECTION_SWEEP_LIMIT),
      );
      expect(perDay.every((d) => !d.last.alert)).toBe(true);
      expect(INSPECTION_WINDOW_HOURS).toBeLessThan(24);
    },
    60_000,
  );

  it('counts retries, so failing pages can never pass the budget', async () => {
    await addProducts(INSPECTION_SWEEP_LIMIT);
    // Every other page fails all three attempts.
    const bad = (url: string) => Number(url.slice(-4)) % 2 === 1;
    const results = await runChain(google((url) => (bad(url) ? err(500) : ok(indexed(url)))));
    expect(asked).toHaveLength(INSPECTION_SWEEP_LIMIT);
    expect(results.reduce((n, r) => n + r.requests, 0)).toBe(INSPECTION_SWEEP_LIMIT);
    expect(results.at(-1)!.left).toBeGreaterThan(0);
    // One alert for the run, on its last message, with the whole run's failures.
    expect(results.map((r) => r.alert)).toEqual([...results.slice(1).map(() => false), true]);
    expect(results.at(-1)!.run.failed).toBe(results.reduce((n, r) => n + r.failed, 0));
    expect(results.at(-1)!.run.failures.length).toBe(INSPECTION_REPAIR_RESERVE);
  });

  it('leaves the reserve for a repair right after a full sweep', async () => {
    await addProducts(INSPECTION_SWEEP_LIMIT + 40);
    await runChain(google());
    asked = [];
    const named = Array.from({ length: 5 }, (_, i) => `${WWW}/products/p000${i}`);
    const [r] = await runChain(
      google(),
      state({
        runId: 'fix',
        target: { kind: 'urls' },
        urls: named,
        startedAt: new Date(clock).toISOString(),
      }),
    );
    expect(r).toMatchObject({ outcome: 'ok', alert: false, written: 5, left: 0 });
  });

  it('ends a scheduled run quietly when an operator run spent the budget that day', async () => {
    await addProducts(INSPECTION_SWEEP_LIMIT * 2);
    await runChain(google(), state({ target: { kind: 'all' } }));
    clock += 60 * 60_000;
    const [r] = await runChain(
      google(),
      state({ runId: 'cron', startedAt: new Date(clock).toISOString() }),
    );
    expect(asked).toHaveLength(INSPECTION_SWEEP_LIMIT);
    expect(r).toMatchObject({ outcome: 'ok', alert: false, requests: 0, next: null });
    expect(r!.plan).toMatchObject({ chosen: 0 });
  });

  it('sends no request when the ledger cannot be written', async () => {
    await addProducts(3);
    t.raw.exec(
      `CREATE TRIGGER no_ledger BEFORE INSERT ON google_inspection_usage BEGIN SELECT RAISE(ABORT, 'D1_ERROR'); END`,
    );
    await expect(runSearchConsoleUrlsChunk(deps(google()), state())).rejects.toThrow();
    expect(asked).toEqual([]);
  });

  it('starves nothing when 100 pages always fail, and still retries them', async () => {
    await addProducts(100, 'bad');
    await addProducts(300, 'good');
    const f = google((url) => (url.includes('/bad') ? err(503) : ok(indexed(url))));
    const failures: number[] = [];
    for (let w = 0; w < 4; w++) {
      clock = Date.parse(START) + w * 7 * 86_400_000;
      const results = await runChain(
        f,
        state({ runId: `w-${w}`, startedAt: new Date(clock).toISOString() }),
      );
      failures.push(results.at(-1)!.run.failed);
      expect(results.at(-1)!.alert).toBe(true);
    }
    const good = (await statusRows()).filter((r) => r.url.includes('/good'));
    expect(good).toHaveLength(300);
    expect(good.every((r) => r.verdict === 'PASS')).toBe(true);
    // Every run still asks some of them again, and says so.
    expect(Math.min(...failures)).toBeGreaterThan(0);
  }, 60_000);
});

describe('fullSweepRuns', () => {
  /** What `planSweep` itself takes, run by run, until every page has an answer. */
  function simulate(all: number, licensed: number, cadenceDays: number): number {
    const pages: CatalogPageStatus[] = Array.from({ length: all }, (_, i) => ({
      url: `u${i}`,
      page: { path: `u${i}`, pageType: 'product', publishedAt: null },
      licensed: i < licensed,
      checkedAt: null,
      lastFailedAt: null,
    }));
    const byUrl = new Map(pages.map((p) => [p.url, p]));
    for (let runs = 0; ; runs++) {
      if (pages.every((p) => p.checkedAt !== null)) return runs;
      const at = new Date(Date.parse(START) + runs * cadenceDays * 86_400_000);
      for (const url of planSweep(pages, INSPECTION_SWEEP_LIMIT, at).urls) {
        byUrl.get(url)!.checkedAt = new Date(at.getTime() + 60_000).toISOString();
      }
    }
  }

  it('counts in runs of the weekly cron', () => {
    expect(USI_CADENCE_DAYS).toBe(7);
    // Cloudflare numbers Sunday 1.
    expect(SEARCH_INGEST_CRON).toBe('0 22 * * 1');
  });

  // Licensed pages, then runs at the weekly cadence and at a daily one.
  it.each([
    [0, 32, 32],
    [50, 39, 33],
    [100, 50, 34],
    [200, 93, 36],
    [500, 89, 44],
  ])('is what the plan takes, for %i licensed of 8,500 pages', (licensed, weekly, daily) => {
    expect(fullSweepRuns({ all: 8_500, licensed })).toBe(weekly);
    expect(simulate(8_500, licensed, 7)).toBe(weekly);
    expect(fullSweepRuns({ all: 8_500, licensed }, 1)).toBe(daily);
    expect(simulate(8_500, licensed, 1)).toBe(daily);
  });
});

describe('one message', () => {
  it('holds the pace under a fast Google', async () => {
    await addProducts(USI_CHUNK_REQUESTS);
    await runSearchConsoleUrlsChunk(deps(google()), state());
    expect(requestTimes).toHaveLength(USI_CHUNK_REQUESTS);
    for (const from of requestTimes) {
      const minute = requestTimes.filter((x) => x >= from && x < from + 60_000);
      // One slice may straddle the minute.
      expect(minute.length).toBeLessThanOrEqual(USI_MAX_PER_MINUTE + 12);
    }
    expect(clock - Date.parse(START)).toBeGreaterThan(40_000);
  });

  it('stops starting slices after the time budget and chains the rest', async () => {
    await addProducts(60);
    const r = await runSearchConsoleUrlsChunk(
      deps(google(undefined, { latencyMs: 20_000 })),
      state(),
    );
    expect(clock - Date.parse(START)).toBeLessThan(USI_TIME_BUDGET_MS + 12 * 20_000 + 1);
    expect(r.outcome).toBe('ok');
    expect(r.next).toHaveLength(60 - r.written);
  });

  it('fits the longest URL list in one 128 KB queue message', () => {
    const urls = Array.from(
      { length: USI_MAX_NAMED_URLS },
      (_, i) => `${WWW}/products/${'a'.repeat(100)}/integrations/${'b'.repeat(100)}-${i}`,
    );
    expect(JSON.stringify(state({ urls })).length).toBeLessThan(100_000);
  });
});

describe('a run Google stops', () => {
  it.each([
    ['429', err(429, 'rateLimitExceeded')],
    ['403 with a quota reason', err(403, 'quotaExceeded')],
  ])(
    'halts on a spent quota mid-run (%s): stores what it has and chains nothing',
    async (_n, a) => {
      await addProducts(40);
      const results = await runChain(google((url, n) => (n > 14 ? a : ok(indexed(url)))));
      expect(results).toHaveLength(1);
      const [r] = results;
      expect(r).toMatchObject({
        outcome: 'partial',
        reason: 'quota',
        halted: 'quota',
        // Pages were answered first, and the run before did not end so: a spent day.
        alert: false,
        next: null,
      });
      expect(await statusRows()).toHaveLength(14);
      expect(r!.written + r!.failed + r!.left).toBe(40);
      // One slice of refusals at most, and none retried.
      expect(asked.length).toBeLessThanOrEqual(24);
    },
  );

  it('alerts on a quota stop with no answer at all, which may be a blocked project', async () => {
    await addProducts(40);
    const [r] = await runChain(google(() => err(403, 'dailyLimitExceeded')));
    expect(r).toMatchObject({ alert: true, reason: 'quota_no_answer', written: 0 });
  });

  it('alerts when two runs in a row end on the quota, and not on a third after a clean one', async () => {
    await addProducts(60);
    const spent = () => {
      const from = asked.length;
      return google((url, n) => (n > from + 14 ? err(429) : ok(indexed(url))));
    };
    const alerts: boolean[] = [];
    for (const [i, f] of [spent, spent, google, spent].entries()) {
      clock = Date.parse(START) + i * 7 * 86_400_000;
      const results = await runChain(
        f(),
        state({ runId: `q-${i}`, startedAt: new Date(clock).toISOString() }),
      );
      alerts.push(results.at(-1)!.alert);
    }
    expect(alerts).toEqual([false, true, false, false]);
  });

  it('tells an operator who named pages that the quota stopped them', async () => {
    await addProducts(20);
    const urls = Array.from(
      { length: 20 },
      (_, i) => `${WWW}/products/p00${String(i).padStart(2, '0')}`,
    );
    const [r] = await runChain(
      google((url, n) => (n > 10 ? err(429) : ok(indexed(url)))),
      state({ target: { kind: 'urls' }, urls }),
    );
    expect(r!.alert).toBe(true);
    expect(r!.leftUrls!.length + r!.written).toBe(20);
  });

  it('halts as failed when Google refuses the credential', async () => {
    await addProducts(40);
    const [r] = await runChain(google(() => err(403, 'forbidden')));
    expect(r).toMatchObject({ outcome: 'failed', reason: 'google_refused_credential', next: null });
    expect(await statusRows()).toHaveLength(0);
  });

  it('halts after one slice when Google is down, instead of spending the budget', async () => {
    await addProducts(100);
    const [r] = await runChain(google(() => err(503)));
    expect(r).toMatchObject({ outcome: 'partial', reason: 'google_unavailable', next: null });
    // Twelve pages and the home page, three attempts each.
    expect(asked).toHaveLength(39);
    expect(r!.left).toBe(88);
    // The pages are not at fault, so none is sent to the back of the line.
    expect(await statusRows()).toHaveLength(0);
  });

  it('carries on past a slice of failing pages when Google answers for the home page', async () => {
    await addProducts(20);
    const bad = (url: string) => url.includes('/products/') && Number(url.slice(-4)) < 12;
    const [r] = await runChain(google((url) => (bad(url) ? err(503) : ok(indexed(url)))));
    expect(r).toMatchObject({ reason: 'inspections_failed', written: 8, failed: 12 });
    expect(await statusOf('/')).toBeUndefined();
  });

  it('retries a 5xx and stores the later answer', async () => {
    await addProducts(1);
    const [r] = await runChain(google((url, n) => (n < 3 ? err(500) : ok(indexed(url)))));
    expect(r).toMatchObject({ outcome: 'ok', requests: 3, written: 1, failed: 0 });
  });

  it('asks for nothing when the token is refused or unavailable', async () => {
    await addProducts(3);
    const refused = await runSearchConsoleUrlsChunk(
      deps(google(undefined, { token: 400 })),
      state(),
    );
    expect(refused).toMatchObject({ outcome: 'failed', requests: 0, left: 3, next: null });
    const down = await runSearchConsoleUrlsChunk(deps(google(undefined, { token: 503 })), state());
    expect(down).toMatchObject({ outcome: 'partial', reason: 'token_transient', left: 3 });
    expect(asked).toEqual([]);
  });

  it('skips with no key, or on a tier that is not public, before any call', async () => {
    const f = google();
    expect(
      await runSearchConsoleUrlsChunk(deps(f, { serviceAccountJson: undefined }), state()),
    ).toMatchObject({ outcome: 'skipped', reason: 'no_creds' });
    expect(
      await runSearchConsoleUrlsChunk(deps(f, { indexNowKey: undefined }), state()),
    ).toMatchObject({ outcome: 'skipped', reason: 'not_public' });
    expect(f).not.toHaveBeenCalled();
  });

  it('throws on a D1 failure, and the retry asks only for what was not stored', async () => {
    await addProducts(30);
    const batch = t.db.batch.bind(t.db);
    let writes = 0;
    const spy = vi.spyOn(t.db, 'batch').mockImplementation((async (stmts: never) => {
      const sql = (stmts as { toSQL(): { sql: string } }[])[0]!.toSQL().sql;
      if (sql.startsWith('insert into "search_console_url_status"') && ++writes === 2) {
        throw new Error('D1_ERROR');
      }
      return batch(stmts);
    }) as never);
    await expect(runSearchConsoleUrlsChunk(deps(google()), state())).rejects.toThrow('D1_ERROR');
    spy.mockRestore();
    expect(await statusRows()).toHaveLength(12);
    asked = [];
    await runChain(google());
    expect(asked).toHaveLength(18);
    expect(await statusRows()).toHaveLength(30);
  });
});

describe('operator runs', () => {
  const run = (target: UrlStatusTarget, urls?: string[]) =>
    runChain(google(), state({ target, ...(urls ? { urls } : {}) }));

  it('asks about one vendor only, however recently its pages were inspected', async () => {
    await addProducts(3);
    await addVendor('one');
    await t.db
      .insert(productVendors)
      .values({ productId: 'p-0001', vendorId: 'v-one', isPrimary: true });
    await addStatus('/products/p0001', '2026-12-20T10:00:00.000Z');
    const [r] = await run({ kind: 'vendor', slug: 'one' });
    expect(r!.outcome).toBe('ok');
    expect(paths(asked).sort()).toEqual(['/products/p0001', '/vendors/one']);
  });

  it('fails for a vendor with no public page, so a typo is not a silent success', async () => {
    const [r] = await run({ kind: 'vendor', slug: 'nobody' });
    expect(r).toMatchObject({ outcome: 'failed', reason: 'vendor_has_no_public_page' });
  });

  it('asks about exactly the named pages', async () => {
    await addProducts(3);
    await run({ kind: 'urls' }, [`${WWW}/products/p0002`]);
    expect(paths(asked)).toEqual(['/products/p0002']);
  });

  it('ends clean over several runs of one pass, and names no page twice', async () => {
    const extra = 10;
    await addProducts(INSPECTION_SWEEP_LIMIT + extra);
    const first = await run({ kind: 'all' });
    expect(first.at(-1)).toMatchObject({ outcome: 'ok', alert: false, left: extra });
    clock = Date.parse(START) + 86_400_000;
    const second = await runChain(
      google(),
      state({
        runId: 'pass-2',
        target: { kind: 'all', olderThan: START },
        startedAt: new Date(clock).toISOString(),
      }),
    );
    expect(second.at(-1)).toMatchObject({ outcome: 'ok', written: extra, left: 0 });
    expect(new Set(asked).size).toBe(asked.length);
  });

  it('tells the operator when the budget cut a vendor run short, and the next one finishes', async () => {
    const extra = 10;
    await addProducts(INSPECTION_PAGES_LIMIT + extra);
    await addVendor('big');
    for (let i = 0; i < INSPECTION_PAGES_LIMIT + extra; i += 20) {
      await t.db.insert(productVendors).values(
        Array.from({ length: Math.min(20, INSPECTION_PAGES_LIMIT + extra - i) }, (_, j) => ({
          productId: `p-${String(i + j).padStart(4, '0')}`,
          vendorId: 'v-big',
          isPrimary: true,
        })),
      );
    }
    const first = await run({ kind: 'vendor', slug: 'big' });
    expect(first.filter((r) => r.alert)).toHaveLength(1);
    // The vendor's own page is one more.
    expect(first.at(-1)).toMatchObject({ reason: 'budget_spent', alert: true, left: extra + 1 });
    clock = Date.parse(START) + 86_400_000;
    const second = await runChain(
      google(),
      state({
        runId: 'pass-2',
        target: { kind: 'vendor', slug: 'big', olderThan: START },
        startedAt: new Date(clock).toISOString(),
      }),
    );
    expect(second.at(-1)).toMatchObject({ outcome: 'ok', alert: false, left: 0 });
  });
});

describe('beside the Search Analytics pull', () => {
  it('shares a queue that runs one message at a time on every tier', () => {
    const config = readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8');
    for (const env of ['staging', 'demo', 'production']) {
      const consumer = new RegExp(
        `\\{[^{}]*"queue": "aeci-reconcile-${env}",[^{}]*"max_batch_size"[^{}]*\\}`,
      ).exec(config)?.[0];
      expect(consumer, env).toContain('"max_concurrency": 1');
    }
  });

  it('is unchanged by a pull message between two of its own', async () => {
    await addProducts(150);
    const first = await runSearchConsoleUrlsChunk(deps(google()), state());
    clock += 1_000;
    await t.db.insert(jobRuns).values({
      job: 'search-console-pages',
      startedAt: new Date(clock).toISOString(),
      outcome: 'ok',
      detail: { requests: 999 },
    });
    clock += 1_000;
    const second = await runSearchConsoleUrlsChunk(
      deps(google()),
      state({ chunk: 1, urls: first.next!, soFar: first.run }),
    );
    expect(second).toMatchObject({ outcome: 'ok', written: 50, next: null, run: { written: 150 } });
    const usage = await t.db.select().from(googleInspectionUsage);
    expect(usage).toEqual([{ hour: '2026-12-20T22', lane: 'sweep', requests: 150 }]);
  });
});
