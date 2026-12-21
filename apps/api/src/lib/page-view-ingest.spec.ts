/**
 * The page-view queue (AECI-2260): the request path enqueues and touches no D1, the
 * consumer batches, dedupes, retries instead of dropping, and lands the later UPDATEs.
 */
import { PAGE_VIEW_CF_HEADERS, PAGE_VIEW_WRITER_HEADER, PAGE_VIEW_WRITERS } from '@aeci/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { pageViews, products } from '../db/schema';
import type { Env } from '../env';
import { submitCount } from '../posthog';
import { createPageViewsHandler, createTurnstileVerdictHandler } from '../routes/page-views';
import { makeTestDb, type TestDb } from '../test/d1';
import { buildAppWithHandler, TEST_ENV } from '../test/helpers';
import type { DbFactory } from './handler-utils';
import {
  consumePageViewBatch,
  isPageViewQueue,
  PAGE_VIEW_MAX_RETRIES,
  type IngestMessage,
  type PageViewQueueMessage,
  type PageViewViewMessage,
} from './page-view-ingest';

vi.mock('../posthog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../posthog')>()),
  logToPosthog: vi.fn(),
  submitCount: vi.fn(),
}));

vi.mock('./turnstile', () => ({ verifyTurnstile: vi.fn(async () => 'pass') }));

const CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const RAY = '8f00aa11bb22cc33-IAD';
const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  vi.mocked(submitCount).mockClear();
  await t.db
    .insert(products)
    .values({ id: u(1), slug: 'revit', name: 'Revit', promotionStatus: 'promoted' });
});
afterEach(() => {
  t.dispose();
  vi.restoreAllMocks();
});

function fakeQueue() {
  const sent: PageViewQueueMessage[] = [];
  return { queue: { send: vi.fn(async (m: PageViewQueueMessage) => void sent.push(m)) }, sent };
}

function ctx() {
  const promises: Promise<unknown>[] = [];
  return {
    promises,
    ctx: {
      waitUntil: (p: Promise<unknown>) => promises.push(p),
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext,
  };
}

/** POST one page view with a queue bound. Returns the queued messages. */
async function postView(
  queue: ReturnType<typeof fakeQueue>,
  opts: {
    headers?: Record<string, string>;
    factory?: DbFactory;
    now?: number;
    body?: Record<string, unknown>;
  } = {},
) {
  if (opts.now !== undefined) vi.spyOn(Date, 'now').mockReturnValue(opts.now);
  const app = buildAppWithHandler({
    method: 'post',
    path: '/api/page-views',
    handler: createPageViewsHandler(opts.factory ?? t.factory),
  });
  const c = ctx();
  const res = await app.request(
    '/api/page-views',
    {
      method: 'POST',
      body: JSON.stringify(
        opts.body ?? { route: '/products/:slug', path: '/products/revit', navigation: 'arrival' },
      ),
      headers: {
        'content-type': 'application/json',
        'user-agent': CHROME_UA,
        [PAGE_VIEW_WRITER_HEADER]: PAGE_VIEW_WRITERS.ssrArrival,
        [PAGE_VIEW_CF_HEADERS.ray]: RAY,
        ...opts.headers,
      },
    },
    { ...TEST_ENV, PAGE_VIEW_QUEUE: queue.queue } as unknown as Env,
    c.ctx,
  );
  await Promise.all(c.promises);
  return res;
}

/** A Queue `Message` double that records what the consumer decided. */
function msg(body: unknown, attempts = 1) {
  const m = {
    body,
    attempts,
    acked: false,
    retried: null as null | { delaySeconds?: number },
    ack() {
      m.acked = true;
    },
    retry(o?: { delaySeconds?: number }) {
      m.retried = o ?? {};
    },
  };
  return m;
}

async function consume(messages: IngestMessage[], factory: DbFactory = t.factory) {
  const c = ctx();
  await consumePageViewBatch(TEST_ENV as Env, c.ctx, { messages }, factory);
  await Promise.all(c.promises);
}

const writeTags = () =>
  vi
    .mocked(submitCount)
    .mock.calls.filter((call) => call[3] === 'aeci.pageviews.write')
    .map((call) => (call[5] as string[])[0]);
const queueTags = () =>
  vi
    .mocked(submitCount)
    .mock.calls.filter((call) => call[3] === 'aeci.pageviews.queue')
    .map((call) => (call[5] as string[])[0]);

describe('the request path', () => {
  it('enqueues one message and does no D1 I/O', async () => {
    const q = fakeQueue();
    const dbFor = vi.fn(t.factory);
    const res = await postView(q, { factory: dbFor });
    expect(res.status).toBe(204);
    expect(q.queue.send).toHaveBeenCalledOnce();
    expect(dbFor).not.toHaveBeenCalled();
    const [m] = q.sent as PageViewViewMessage[];
    expect(m).toMatchObject({
      kind: 'view',
      v: 1,
      privacy: false,
      concretePath: '/products/revit',
    });
    expect(m!.row.cfRay).toBe(RAY);
    expect(m!.raw?.envelope.headers['user-agent']).toBe(CHROME_UA);
    expect(await t.db.select().from(pageViews)).toHaveLength(0);
  });

  it('minimises a privacy-signal view BEFORE it is queued', async () => {
    const q = fakeQueue();
    await postView(q, { headers: { 'sec-gpc': '1' }, now: Date.parse('2026-11-27T10:10:42.000Z') });
    const [m] = q.sent as PageViewViewMessage[];
    expect(m!.privacy).toBe(true);
    expect(m!.raw).toBeNull();
    expect(m!.dedupeKeys).toBeNull();
    expect(m!.row).toMatchObject({
      userAgentHash: null,
      cfRay: null,
      cfAsn: null,
      dedupeKey: null,
      createdAt: '2026-11-27T10:00:00.000Z',
    });
    expect(JSON.stringify(m)).not.toContain(CHROME_UA);
    expect(JSON.stringify(m)).not.toContain(RAY);
    // AECI-2260 review: no link token, no account id, and no exact time either.
    expect(m!.userId).toBeNull();
    expect(m!.capturedAt).toBe(Date.parse('2026-11-27T10:00:00.000Z'));
  });

  it('a privacy message carries no ref_token even when the body sent one', async () => {
    const q = fakeQueue();
    await postView(q, {
      headers: { 'sec-gpc': '1' },
      body: {
        route: '/products/:slug',
        path: '/products/revit',
        navigation: 'arrival',
        ref_source: 'welcome',
        ref_token: 'secret-link-token',
      },
    });
    const [m] = q.sent as PageViewViewMessage[];
    expect(JSON.stringify(m)).not.toContain('secret-link-token');
    expect(m!.payload.ref_source).toBe('welcome');
  });

  it('a failed send falls back to the inline write, so the view is not lost', async () => {
    const q = fakeQueue();
    q.queue.send.mockRejectedValueOnce(new Error('queue down'));
    await postView(q);
    expect(await t.db.select().from(pageViews)).toHaveLength(1);
    expect(queueTags()).toEqual(['outcome:send_failed']);
  });
});

describe('the consumer', () => {
  async function views(n: number, now = 1_000_000) {
    const q = fakeQueue();
    for (let i = 0; i < n; i += 1) {
      await postView(q, {
        now: now + i * 30_000,
        headers: { [PAGE_VIEW_CF_HEADERS.ray]: `8f00aa11bb22cc3${i}-IAD` },
      });
    }
    return q.sent;
  }

  it('inserts a batch in ONE db.batch, with created_at from the capture, not the insert', async () => {
    const sent = await views(3);
    const batchSpy = vi.spyOn(t.db, 'batch');
    vi.spyOn(Date, 'now').mockReturnValue(9_999_999_999);
    await consume(sent.map((b) => msg(b)));
    expect(batchSpy).toHaveBeenCalledOnce();
    const rows = await t.db.select().from(pageViews);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.createdAt).sort()).toEqual([
      new Date(1_000_000).toISOString(),
      new Date(1_030_000).toISOString(),
      new Date(1_060_000).toISOString(),
    ]);
    expect(rows[0]!.productId).toBe(u(1));
    expect(writeTags()).toEqual(['outcome:ok', 'outcome:ok', 'outcome:ok']);
  });

  it('resolves SPA rows by slug with one memoised read per distinct path (AECI-940)', async () => {
    const q = fakeQueue();
    const spa = (route: string, i: number) =>
      postView(q, {
        now: 2_000_000 + i * 30_000,
        body: { route, navigation: 'spa' },
        headers: {
          [PAGE_VIEW_WRITER_HEADER]: PAGE_VIEW_WRITERS.browserSpa,
          [PAGE_VIEW_CF_HEADERS.ray]: `9f00aa11bb22cc3${i}-IAD`,
        },
      });
    await spa('/products/revit', 0);
    await spa('/products/revit', 1);
    await spa('/products/revit', 2);
    await spa('/products/ghost', 3);
    // An arrival of the same page reads on its own key, as before.
    await postView(q, { now: 2_200_000 });

    const prepared: string[] = [];
    t.onStatement((sql) => {
      prepared.push(sql);
    });
    await consume(q.sent.map((b) => msg(b)));
    const slugReads = prepared
      .map((sql) => String(sql))
      .filter((sql) => /from "products".*"slug" = \?/i.test(sql));
    // `/products/revit` in-app, `/products/ghost` in-app, `/products/revit` arrival.
    expect(slugReads).toHaveLength(3);

    const rows = await t.db.select().from(pageViews).orderBy(pageViews.createdAt);
    expect(rows.map((r) => [r.navigation, r.concretePath, r.productId])).toEqual([
      ['spa', '/products/revit', u(1)],
      ['spa', '/products/revit', u(1)],
      ['spa', '/products/revit', u(1)],
      ['spa', '/products/ghost', null],
      ['arrival', '/products/revit', u(1)],
    ]);
  });

  it('dedupes within the batch as well as against D1', async () => {
    const q = fakeQueue();
    await postView(q, { now: 1_000_000 });
    await postView(q, { now: 1_000_500 }); // same document, 0.5 s later: one view
    await consume(q.sent.map((b) => msg(b)));
    expect(await t.db.select().from(pageViews)).toHaveLength(1);
    expect(writeTags()).toEqual(['outcome:ok', 'outcome:deduped']);

    vi.mocked(submitCount).mockClear();
    const again = fakeQueue();
    await postView(again, { now: 1_001_000 });
    await consume(again.sent.map((b) => msg(b)));
    expect(await t.db.select().from(pageViews)).toHaveLength(1);
    expect(writeTags()).toEqual(['outcome:deduped']);
  });

  it('a D1 overload retries the batch with backoff and drops nothing', async () => {
    const sent = await views(2);
    const overloaded: DbFactory = (env, o) => {
      const real = t.factory(env, o);
      const db = Object.create(real.db) as typeof real.db;
      (db as unknown as { batch: () => Promise<never> }).batch = async () => {
        throw new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed.');
      };
      return { ...real, db };
    };
    const messages = sent.map((b) => msg(b));
    await consume(messages, overloaded);
    for (const m of messages) {
      expect(m.acked).toBe(false);
      expect(m.retried).toEqual({ delaySeconds: 10 });
    }
    expect(writeTags()).toEqual([]);
    expect(queueTags()).toEqual(['outcome:retried', 'outcome:retried']);

    // The retry lands: each row counts once, as ok.
    vi.mocked(submitCount).mockClear();
    await consume(sent.map((b) => msg(b, 2)));
    expect(await t.db.select().from(pageViews)).toHaveLength(2);
    expect(writeTags()).toEqual(['outcome:ok', 'outcome:ok']);
  });

  it('the attempt after the last retry counts failed once and goes to the dead-letter queue', async () => {
    const [body] = await views(1);
    const broken: DbFactory = () => {
      throw new Error('D1 DB is overloaded');
    };
    const m = msg(body, PAGE_VIEW_MAX_RETRIES + 1);
    await consume([m], broken);
    expect(m.retried).toEqual({});
    expect(m.acked).toBe(false);
    expect(writeTags()).toEqual(['outcome:failed']);
    expect(queueTags()).toEqual(['outcome:dead_letter']);
  });

  it('acks as soon as the batch commits: a failing envelope write cannot re-insert', async () => {
    const [body] = await views(1);
    const stream = { send: vi.fn(async () => Promise.reject(new Error('pipeline down'))) };
    const m = msg(body);
    const c = ctx();
    await consumePageViewBatch(
      { ...TEST_ENV, PAGE_VIEW_RAW: stream } as unknown as Env,
      c.ctx,
      { messages: [m] },
      t.factory,
    );
    await Promise.all(c.promises);
    expect(m.acked).toBe(true);
    expect(m.retried).toBeNull();
    expect(await t.db.select().from(pageViews)).toHaveLength(1);
  });

  it('a failed role read retries the batch instead of storing an operator as a visitor', async () => {
    const [body] = await views(1);
    const withUser = { ...(body as PageViewViewMessage), userId: u(99) };
    const profileDown: DbFactory = (env, o) => {
      const real = t.factory(env, o);
      const db = Object.create(real.db) as typeof real.db;
      Object.defineProperty(db, 'query', {
        value: {
          ...real.db.query,
          profiles: {
            findFirst: async () => {
              throw new Error('D1 DB is overloaded');
            },
          },
        },
      });
      return { ...real, db };
    };
    const m = msg(withUser);
    await consume([m], profileDown);
    expect(m.acked).toBe(false);
    expect(m.retried).toEqual({ delaySeconds: 10 });
    expect(await t.db.select().from(pageViews)).toHaveLength(0);
  });

  it('from the third attempt, one bad message no longer fails its neighbours', async () => {
    const sent = await views(2);
    const bad = {
      ...(sent[0] as PageViewViewMessage),
      row: { ...(sent[0] as PageViewViewMessage).row, path: null },
    };
    const messages = [msg(bad, 3), msg(sent[1], 3)];
    await consume(messages as never);
    expect(messages[0]!.acked).toBe(false);
    expect(messages[1]!.acked).toBe(true);
    expect(await t.db.select().from(pageViews)).toHaveLength(1);
  });

  it('a verdict that arrives before its row waits on the queue, then lands', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(2_000_000);
    const verdict: PageViewQueueMessage = {
      kind: 'turnstile_verdict',
      v: 1,
      cfRay: RAY,
      verdict: 'pass',
      postedAt: 2_000_000,
    };
    const early = msg(verdict);
    await consume([early]);
    expect(early.acked).toBe(false);
    expect(early.retried).toEqual({ delaySeconds: 30 });

    // The arrival and the retried verdict in one batch: the view goes first.
    const q = fakeQueue();
    await postView(q, { now: 1_990_000 });
    vi.spyOn(Date, 'now').mockReturnValue(2_030_000);
    const late = msg(verdict, 2);
    await consume([late, msg(q.sent[0])]);
    expect(late.acked).toBe(true);
    const [row] = await t.db.select().from(pageViews);
    expect(row!.turnstileVerdict).toBe('pass');
  });

  it('a verdict whose window closed is counted no_row and acked', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(2_000_000 + 11 * 60_000);
    const m = msg({
      kind: 'turnstile_verdict',
      v: 1,
      cfRay: RAY,
      verdict: 'pass',
      postedAt: 2_000_000,
    });
    await consume([m]);
    expect(m.acked).toBe(true);
  });

  it('drops an unknown message shape loudly instead of retrying it forever', async () => {
    const m = msg({ kind: 'mystery', v: 9 });
    await consume([m]);
    expect(m.acked).toBe(true);
  });
});

describe('the verdict handler', () => {
  it('verifies on the request and queues only the verdict, never the token', async () => {
    const q = fakeQueue();
    const app = buildAppWithHandler({
      method: 'post',
      path: '/api/page-views/turnstile',
      handler: createTurnstileVerdictHandler(t.factory),
    });
    const c = ctx();
    await app.request(
      '/api/page-views/turnstile',
      {
        method: 'POST',
        body: JSON.stringify({ token: 'single-use-token', cf_ray: RAY }),
        headers: { 'content-type': 'application/json' },
      },
      { ...TEST_ENV, TURNSTILE_SECRET_KEY: 's', PAGE_VIEW_QUEUE: q.queue } as unknown as Env,
      c.ctx,
    );
    await Promise.all(c.promises);
    expect(q.sent).toEqual([
      {
        kind: 'turnstile_verdict',
        v: 1,
        cfRay: RAY,
        verdict: 'pass',
        postedAt: expect.any(Number),
      },
    ]);
    expect(JSON.stringify(q.sent)).not.toContain('single-use-token');
  });
});

describe('queue routing', () => {
  it('routes the ingest queue by name, and never its dead-letter queue', () => {
    expect(isPageViewQueue('aeci-page-view-ingest-production')).toBe(true);
    expect(isPageViewQueue('aeci-page-view-ingest-local')).toBe(true);
    expect(isPageViewQueue('aeci-page-view-ingest-dlq-production')).toBe(false);
    expect(isPageViewQueue('aeci-page-views-raw-production')).toBe(false);
  });
});
