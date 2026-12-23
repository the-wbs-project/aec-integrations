/**
 * The Google URL Inspection sweep (AECI-937), against the real migrations in the
 * in-memory D1 harness with Google stubbed. Answers have the documented shape of
 * `urlInspection.index.inspect` (read 2026-12-23). The live call has never been made
 * from here: there is no key.
 *
 * What must hold, because each failure is silent in production:
 *   - the budget is never passed, by retries, by chained messages or by re-runs;
 *   - a page Google did not answer for keeps its old answer and its old date;
 *   - licensed vendors' pages come first, and still every page comes round;
 *   - a run that stops says why and what is left.
 */

import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { asc, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  billingAccounts,
  integrations,
  jobRuns,
  licenses,
  products,
  productVendors,
  searchConsoleUrlStatus,
  vendors,
} from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { GOOGLE_TOKEN_ENDPOINT } from './google-service-account';
import { GSC_INSPECT_RUN_BUDGET } from './gsc-inspect-job';
import { URL_INSPECTION_ENDPOINT } from './gsc-inspection';
import {
  planSweep,
  readCatalogPageStatus,
  readInspectionUsage,
  runSearchConsoleUrlsChunk,
  USI_CHUNK_REQUESTS,
  USI_GOOGLE_DAILY_QUOTA,
  USI_MANUAL_RESERVE,
  USI_MAX_NAMED_URLS,
  USI_MAX_PER_MINUTE,
  USI_RUN_BUDGET,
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
async function recordRun(
  requests: number | null,
  startedAt = new Date(clock).toISOString(),
  outcome: 'ok' | 'failed' | 'skipped' = 'ok',
) {
  await t.db.insert(jobRuns).values({
    job: 'search-console-urls',
    startedAt,
    finishedAt: startedAt,
    outcome,
    detail: requests === null ? { error: 'D1_ERROR' } : { requests },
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
    await recordRun(result.requests);
    clock += 1;
    next = result.next ? { ...next, chunk: next.chunk + 1, urls: result.next } : null;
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

describe('the budget constants', () => {
  it('fit Google 2,000 a day beside the daily re-crawl inspections and the manual reserve', () => {
    expect(USI_RUN_BUDGET + GSC_INSPECT_RUN_BUDGET + USI_MANUAL_RESERVE).toBeLessThanOrEqual(
      USI_GOOGLE_DAILY_QUOTA,
    );
    expect(USI_CHUNK_REQUESTS).toBeLessThanOrEqual(USI_RUN_BUDGET);
  });
});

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
      written: 1,
      failed: 1,
      failures: [{ url: `${WWW}/products/p0000`, outcome }],
    });
    expect(await statusOf('/products/p0000')).toMatchObject({ verdict: 'PASS', checkedAt: OLD });
    expect(await statusOf('/products/p0001')).toMatchObject({ checkedAt: expect.any(String) });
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
    expect(r).toMatchObject({ requests: 1, failed: 1, failures: [{ message: 'timeout' }] });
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
  const at = (path: string, checkedAt: string | null, licensed = false): CatalogPageStatus => ({
    url: path,
    page: { path, pageType: 'product', publishedAt: null },
    licensed,
    checkedAt,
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

describe('the budget and the chain', () => {
  it('spends one run budget over chained messages, asks each URL once, and leaves the rest', async () => {
    await addProducts(USI_RUN_BUDGET + 40);
    const results = await runChain(google());
    expect(results.length).toBeGreaterThan(1);
    expect(asked).toHaveLength(USI_RUN_BUDGET);
    expect(new Set(asked).size).toBe(USI_RUN_BUDGET);
    for (const r of results) expect(r.requests).toBeLessThanOrEqual(USI_CHUNK_REQUESTS);
    expect(results[0]!.plan).toMatchObject({ due: USI_RUN_BUDGET + 40, chosen: USI_RUN_BUDGET });
    // More pages than one run is how a rolling sweep works. It is not a fault.
    expect(results.map((r) => r.outcome)).toEqual(results.map(() => 'ok'));
    expect(results.at(-1)!.budget.usedAfter).toBe(USI_RUN_BUDGET);
  });

  it('resumes the next Sunday with the pages it did not reach', async () => {
    await addProducts(USI_RUN_BUDGET + 40);
    await runChain(google());
    const first = new Set(asked);
    asked = [];
    clock = Date.parse('2026-12-27T22:00:00.000Z');
    await runChain(google(), state({ startedAt: new Date(clock).toISOString() }));
    expect(asked.slice(0, 40).every((u) => !first.has(u))).toBe(true);
    expect(await statusRows()).toHaveLength(USI_RUN_BUDGET + 40);
    // Then the oldest answers again.
    expect(asked).toHaveLength(USI_RUN_BUDGET);
  });

  it('counts retries, so failing pages can never pass the budget', async () => {
    await addProducts(USI_RUN_BUDGET);
    // Every other page fails all three attempts.
    const bad = (url: string) => Number(url.slice(-4)) % 2 === 1;
    const results = await runChain(google((url) => (bad(url) ? err(500) : ok(indexed(url)))));
    expect(asked).toHaveLength(USI_RUN_BUDGET);
    expect(results.reduce((n, r) => n + r.requests, 0)).toBe(USI_RUN_BUDGET);
    expect(results.at(-1)!.left).toBeGreaterThan(0);
    expect(results.some((r) => r.outcome === 'partial')).toBe(true);
  });

  it('counts every run of the last 24 hours, so a re-run cannot pass the budget', async () => {
    await addProducts(USI_RUN_BUDGET * 2);
    await runChain(google());
    clock += 60 * 60_000;
    const [again] = await runChain(
      google(),
      state({ target: { kind: 'all' }, startedAt: new Date(clock).toISOString() }),
    );
    expect(asked).toHaveLength(USI_RUN_BUDGET);
    expect(again).toMatchObject({
      outcome: 'partial',
      reason: 'budget_spent',
      requests: 0,
      left: USI_RUN_BUDGET * 2,
    });
    // A day after the first run the budget is back.
    clock = Date.parse(START) + 25 * 60 * 60_000;
    await runChain(
      google(),
      state({ target: { kind: 'all' }, startedAt: new Date(clock).toISOString() }),
    );
    expect(asked).toHaveLength(USI_RUN_BUDGET * 2);
    expect(await statusRows()).toHaveLength(USI_RUN_BUDGET * 2);
  });

  it('charges a crashed message a full chunk, a skipped one nothing, and ignores the row in flight', async () => {
    await recordRun(40, '2026-12-20T20:00:00.000Z');
    await recordRun(null, '2026-12-20T20:30:00.000Z', 'failed');
    await recordRun(null, '2026-12-20T20:40:00.000Z', 'skipped');
    await recordRun(99, '2026-12-19T21:00:00.000Z');
    await t.db.insert(jobRuns).values({ job: 'search-console-urls', startedAt: START });
    const now = new Date(START);
    expect(await readInspectionUsage(t.db, now)).toBe(40 + USI_CHUNK_REQUESTS);
    expect(await readInspectionUsage(t.db, now, 'charge')).toBe(40 + 2 * USI_CHUNK_REQUESTS);
  });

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
      expect(r).toMatchObject({ outcome: 'partial', reason: 'quota', next: null });
      expect(await statusRows()).toHaveLength(14);
      expect(r!.written + r!.failed + r!.left).toBe(40);
      // One slice of refusals at most, and none retried.
      expect(asked.length).toBeLessThanOrEqual(24);
    },
  );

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
    expect(asked).toHaveLength(36);
    expect(r!.left).toBe(88);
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
    await recordRun(null, undefined, 'failed');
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

  it('reports what the budget did not reach, and says so once', async () => {
    await addProducts(USI_RUN_BUDGET + 10);
    const results = await run({ kind: 'all' });
    expect(results[0]).toMatchObject({ outcome: 'partial', reason: 'budget_spent', left: 10 });
    expect(results.slice(1).every((r) => r.outcome === 'ok')).toBe(true);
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
    await recordRun(first.requests);
    // The pull's message records its own job row, which is not in this ledger.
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
      state({ chunk: 1, urls: first.next! }),
    );
    expect(second).toMatchObject({ outcome: 'ok', written: 50, next: null });
    expect(second.budget.usedBefore).toBe(100);
    expect(
      await t.db.select().from(jobRuns).where(eq(jobRuns.job, 'search-console-urls')),
    ).toHaveLength(1);
  });
});
