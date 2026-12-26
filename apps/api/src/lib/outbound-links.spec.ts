/**
 * AECI-1060 — the weekly outbound dead-link check.
 *
 * Covers the two-run rule for dead and failing links, the blocked and failing statuses, the
 * HEAD → GET fallback, body release on every response, the public-URL collector, the
 * enqueue chunking and the two digest checks.
 *
 * Budget, for the acceptance criterion: about 5,000 distinct URLs gives about 250
 * messages. The worst case per message is 20 URLs × 2 requests × 8 s / 6 connections
 * ≈ 54 s and at most 40 subrequests, inside one consumer invocation. The cron itself is
 * six D1 reads and about three `sendBatch` calls.
 */
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  connectorEvidencedPairs,
  fieldHides,
  integrations,
  outboundLinkChecks,
  productVendors,
  products,
  vendors,
} from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  checkOutboundLinksDead,
  checkOutboundLinksUnverifiable,
  checkUrl,
  classifyError,
  classifyStatus,
  collectPublicOutboundUrls,
  DEAD_STREAK_THRESHOLD,
  isLinkCheckMessage,
  isLinkCheckQueue,
  LINK_CHECK_CHUNK,
  LINK_CHECK_SEND_BATCH,
  linkCheckEnabled,
  MAX_STREAK_GAP_MS,
  nextLinkState,
  normalizeOutboundUrl,
  processLinkCheckMessage,
  runLinkCheckEnqueue,
  X_LOOKUP_INCONCLUSIVE,
  type LinkCheckMessage,
  type LinkCheckResult,
  type LinkCheckRow,
} from './outbound-links';

// ─── Fetch stubs ─────────────────────────────────────────────────────────────

/** A response whose body records whether it was released. */
function tracked(status: number, cancelled: { count: number }): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('x'.repeat(64)));
    },
    cancel() {
      cancelled.count += 1;
    },
  });
  return new Response(body, { status });
}

type Step = number | Error;

/** A fetch that answers each call from `steps` in order, recording the method. */
function scripted(steps: Step[]) {
  const cancelled = { count: 0 };
  const calls: string[] = [];
  let made = 0;
  const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    calls.push(init?.method ?? 'GET');
    const step = steps[Math.min(made, steps.length - 1)]!;
    made += 1;
    if (step instanceof Error) throw step;
    return tracked(step, cancelled);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, cancelled };
}

const timeoutError = (): Error => Object.assign(new Error('timed out'), { name: 'TimeoutError' });

// ─── Pure rules ──────────────────────────────────────────────────────────────

describe('classifyStatus', () => {
  it.each([
    [200, 'ok'],
    [204, 'ok'],
    [301, 'ok'],
    [404, 'dead'],
    [410, 'dead'],
    [530, 'dead'],
    // AECI-2515: a login wall or bot protection answered, so the site is up.
    [401, 'blocked'],
    [403, 'blocked'],
    [405, 'blocked'],
    [429, 'blocked'],
    [500, 'unverifiable'],
    [502, 'unverifiable'],
    [503, 'unverifiable'],
    [520, 'unverifiable'],
    [400, 'unverifiable'],
  ])('%i → %s', (status, outcome) => {
    expect(classifyStatus(status)).toBe(outcome);
  });
});

describe('classifyError', () => {
  it('a timeout is unverifiable', () => {
    expect(classifyError(timeoutError())).toEqual({ outcome: 'unverifiable', error: 'timeout' });
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    expect(classifyError(abort).outcome).toBe('unverifiable');
  });

  // The messages `workerd` throws, recorded under `wrangler dev` on 2026-12-07: a `.invalid`
  // host, a closed port and an expired certificate. Each is a plain `Error`, and a timeout
  // from `AbortSignal.timeout` is a `TimeoutError`.
  it.each([
    'Network connection failed: failed to lookup address information: Name or service not known',
    'Network connection lost.',
    'Network connection failed: TLS handshake failed: invalid peer certificate: certificate expired',
  ])('a failure to connect is dead: %s', (message) => {
    expect(classifyError(new Error(message))).toEqual({ outcome: 'dead', error: message });
  });
});

describe('normalizeOutboundUrl', () => {
  it('keeps absolute http(s) URLs, trimmed', () => {
    expect(normalizeOutboundUrl('  https://vendor.example/a ')).toBe('https://vendor.example/a');
    expect(normalizeOutboundUrl('http://vendor.example')).toBe('http://vendor.example');
  });

  it('drops blanks, non-URLs, other schemes and our own hosts', () => {
    expect(normalizeOutboundUrl(null)).toBeNull();
    expect(normalizeOutboundUrl('   ')).toBeNull();
    expect(normalizeOutboundUrl('vendor.example')).toBeNull();
    expect(normalizeOutboundUrl('mailto:a@vendor.example')).toBeNull();
    expect(normalizeOutboundUrl('ftp://vendor.example')).toBeNull();
    expect(normalizeOutboundUrl('https://www.aecintegrations.com/products/x')).toBeNull();
    expect(normalizeOutboundUrl('https://aecintegrations.com')).toBeNull();
  });

  it('drops login-walled hosts, which can never be verified (AECI-2513)', () => {
    expect(normalizeOutboundUrl('https://www.instagram.com/acme/')).toBeNull();
    expect(normalizeOutboundUrl('https://instagram.com/acme')).toBeNull();
    expect(normalizeOutboundUrl('https://www.linkedin.com/company/acme')).toBeNull();
    expect(normalizeOutboundUrl('https://ca.linkedin.com/company/acme')).toBeNull();
    // A look-alike host is still checked.
    expect(normalizeOutboundUrl('https://notinstagram.com/acme')).toBe(
      'https://notinstagram.com/acme',
    );
  });
});

describe('normalizeOutboundUrl on X (AECI-2687)', () => {
  it.each([
    'https://x.com/autodesk',
    'https://www.x.com/autodesk/',
    'https://twitter.com/Procore_Tech?lang=en',
    'http://mobile.twitter.com/@autodesk',
    // Not the profile hosts: ordinary sites with real statuses.
    'https://help.x.com/en/rules',
    'https://notx.com/a/status/1',
  ])('keeps %s', (url) => {
    expect(normalizeOutboundUrl(url)).toBe(url);
  });

  it.each([
    'https://x.com/autodesk/status/123',
    'https://twitter.com/intent/tweet?text=a',
    'https://x.com/search?q=revit',
    'https://x.com/Home',
    'https://x.com/i/lists/1',
    'https://x.com/',
    'https://twitter.com/#!/autodesk',
    'https://x.com/longer_than_fifteen',
  ])('drops %s, which is not a profile and answers 200 regardless', (url) => {
    expect(normalizeOutboundUrl(url)).toBeNull();
  });
});

describe('queue routing and the switch', () => {
  it('routes the queue by name, never its dead-letter queue', () => {
    expect(isLinkCheckQueue('aeci-link-check-production')).toBe(true);
    expect(isLinkCheckQueue('aeci-link-check-dlq-production')).toBe(false);
    expect(isLinkCheckQueue('aeci-reconcile-production')).toBe(false);
  });

  it('only "true" enables the check', () => {
    expect(linkCheckEnabled({ LINK_CHECK_ENABLED: 'true' })).toBe(true);
    expect(linkCheckEnabled({ LINK_CHECK_ENABLED: 'false' })).toBe(false);
    expect(linkCheckEnabled({})).toBe(false);
  });

  it('recognises a link-check body and nothing else', () => {
    expect(isLinkCheckMessage({ kind: 'link_check', v: 1, runId: 'r', urls: ['https://a'] })).toBe(
      true,
    );
    expect(isLinkCheckMessage({ job: 'stats' })).toBe(false);
    expect(isLinkCheckMessage({ kind: 'link_check', runId: 'r', urls: [1] })).toBe(false);
    expect(isLinkCheckMessage(null)).toBe(false);
  });
});

// ─── checkUrl ────────────────────────────────────────────────────────────────

describe('checkUrl: HEAD, then GET, and every body released', () => {
  const URL_ = 'https://vendor.example/page';

  it('a 2xx HEAD is ok with no GET, and its body is released', async () => {
    const s = scripted([200]);
    expect(await checkUrl(URL_, s.fetchImpl)).toEqual({
      url: URL_,
      outcome: 'ok',
      status: 200,
      error: null,
    });
    expect(s.calls).toEqual(['HEAD']);
    expect(s.cancelled.count).toBe(1);
  });

  it.each([
    [405, 200, 'ok'],
    [501, 200, 'ok'],
    [403, 200, 'ok'],
    [404, 200, 'ok'],
    [404, 404, 'dead'],
    [410, 410, 'dead'],
    [405, 403, 'blocked'],
    [429, 429, 'blocked'],
    [403, 404, 'dead'],
    [503, 503, 'unverifiable'],
  ] as const)('HEAD %i then GET %i → %s, the GET decides', async (head, get, outcome) => {
    const s = scripted([head, get]);
    const result = await checkUrl(URL_, s.fetchImpl);
    expect(result.outcome).toBe(outcome);
    expect(result.status).toBe(get);
    expect(s.calls).toEqual(['HEAD', 'GET']);
    // Both bodies released: the HEAD that was followed by a GET, and the GET.
    expect(s.cancelled.count).toBe(2);
  });

  it('a HEAD that throws falls back to GET', async () => {
    const s = scripted([new TypeError('HEAD refused'), 200]);
    expect((await checkUrl(URL_, s.fetchImpl)).outcome).toBe('ok');
    expect(s.calls).toEqual(['HEAD', 'GET']);
    expect(s.cancelled.count).toBe(1);
  });

  it('a GET that times out is unverifiable', async () => {
    const s = scripted([timeoutError(), timeoutError()]);
    expect(await checkUrl(URL_, s.fetchImpl)).toEqual({
      url: URL_,
      outcome: 'unverifiable',
      status: null,
      error: 'timeout',
    });
  });

  it('a GET that cannot connect is dead', async () => {
    const s = scripted([new TypeError('DNS lookup failed'), new TypeError('DNS lookup failed')]);
    expect(await checkUrl(URL_, s.fetchImpl)).toEqual({
      url: URL_,
      outcome: 'dead',
      status: null,
      error: 'DNS lookup failed',
    });
    expect(s.cancelled.count).toBe(0);
  });

  it('a 530 (Cloudflare origin DNS error) is dead, and released', async () => {
    const s = scripted([530, 530]);
    expect((await checkUrl(URL_, s.fetchImpl)).outcome).toBe('dead');
    expect(s.cancelled.count).toBe(2);
  });

  it('sends HEAD with redirect follow and a timeout signal', async () => {
    const s = scripted([200]);
    await checkUrl(URL_, s.fetchImpl);
    const init = (s.fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }).mock
      .calls[0]![1];
    expect(init.method).toBe('HEAD');
    expect(init.redirect).toBe('follow');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });
});

// ─── The bad streak ──────────────────────────────────────────────────────────

describe('checkUrl on an X profile (AECI-2687)', () => {
  const URL_ = 'https://x.com/rivetsai';

  function api(answer: () => Response) {
    return vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => answer());
  }
  const check = (f: ReturnType<typeof api>, url = URL_) =>
    checkUrl(url, f as unknown as typeof fetch);

  it('an existing account is ok, asked of the API and never of x.com', async () => {
    const f = api(() =>
      Response.json({ code: 200, message: 'OK', user: { screen_name: 'autodesk' } }),
    );
    expect(await check(f, 'https://twitter.com/autodesk/?lang=en')).toEqual({
      url: 'https://twitter.com/autodesk/?lang=en',
      outcome: 'ok',
      status: 200,
      error: null,
    });
    expect(f.mock.calls.map((c) => c[0])).toEqual(['https://api.fxtwitter.com/autodesk']);
    expect(f.mock.calls[0]![1]).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect(f.mock.calls[0]![1]!.signal).toBeInstanceOf(AbortSignal);
  });

  it.each(['User not found', 'User is suspended'])('"%s" is dead', async (message) => {
    const f = api(() => Response.json({ code: 404, message }, { status: 404 }));
    expect(await check(f)).toEqual({ url: URL_, outcome: 'dead', status: 404, error: message });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a route 404', () => Response.json({ code: 404, message: 'Not found' }, { status: 404 }), 404],
    ['an HTML 404', () => new Response('<html>', { status: 404 }), 404],
    ['a 200 with no user', () => Response.json({ code: 200, message: 'OK' }), 200],
    ['a null body', () => Response.json(null), 200],
  ])('%s is inconclusive, never dead or alive', async (_name, answer, status) => {
    expect(await check(api(answer))).toEqual({
      url: URL_,
      outcome: 'blocked',
      status,
      error: X_LOOKUP_INCONCLUSIVE,
    });
  });

  it.each([302, 429, 500, 503])('an API %i is inconclusive, and released', async (status) => {
    const s = scripted([status]);
    expect(await checkUrl(URL_, s.fetchImpl)).toEqual({
      url: URL_,
      outcome: 'blocked',
      status,
      error: X_LOOKUP_INCONCLUSIVE,
    });
    expect(s.calls).toEqual(['GET']);
    expect(s.cancelled.count).toBe(1);
  });

  it.each([timeoutError(), new TypeError('DNS lookup failed')])(
    'an API that cannot be reached is inconclusive: %s',
    async (error) => {
      expect(await checkUrl(URL_, scripted([error]).fetchImpl)).toEqual({
        url: URL_,
        outcome: 'blocked',
        status: null,
        error: X_LOOKUP_INCONCLUSIVE,
      });
    },
  );
});

describe('nextLinkState: dead on two consecutive weekly runs', () => {
  const url = 'https://vendor.example/gone';
  const dead: LinkCheckResult = { url, outcome: 'dead', status: 404, error: null };
  const ok: LinkCheckResult = { url, outcome: 'ok', status: 200, error: null };
  const blocked: LinkCheckResult = { url, outcome: 'blocked', status: 403, error: null };
  const unverifiable: LinkCheckResult = { url, outcome: 'unverifiable', status: 503, error: null };

  it('one dead run starts a streak of 1, below the threshold', () => {
    const row = nextLinkState(undefined, dead, 'run-1', '2026-12-08T02:45:00.000Z');
    expect(row).toMatchObject({ deadStreak: 1, firstDeadAt: '2026-12-08T02:45:00.000Z' });
    expect(row.deadStreak).toBeLessThan(DEAD_STREAK_THRESHOLD);
  });

  it('a second consecutive dead run reaches the threshold and keeps the first-seen date', () => {
    const first = nextLinkState(undefined, dead, 'run-1', '2026-12-08T02:45:00.000Z');
    const second = nextLinkState(first, dead, 'run-2', '2026-12-15T02:45:00.000Z');
    expect(second).toMatchObject({
      deadStreak: 2,
      firstDeadAt: '2026-12-08T02:45:00.000Z',
      lastRunId: 'run-2',
    });
    expect(second.deadStreak).toBeGreaterThanOrEqual(DEAD_STREAK_THRESHOLD);
  });

  it.each([
    ['ok', ok],
    ['blocked', blocked],
  ])('a run that finds it %s in between resets the streak', (_label, between) => {
    const first = nextLinkState(undefined, dead, 'run-1', '2026-12-08T00:00:00.000Z');
    const reset = nextLinkState(first, between, 'run-2', '2026-12-15T00:00:00.000Z');
    expect(reset).toMatchObject({ deadStreak: 0, firstDeadAt: null });
    const third = nextLinkState(reset, dead, 'run-3', '2026-12-22T00:00:00.000Z');
    expect(third).toMatchObject({ deadStreak: 1, firstDeadAt: '2026-12-22T00:00:00.000Z' });
  });

  it('a failing link (5xx, timeout) builds its own streak, reportable at 2 (AECI-2515)', () => {
    const first = nextLinkState(undefined, unverifiable, 'run-1', '2026-12-08T00:00:00.000Z');
    expect(first).toMatchObject({ deadStreak: 1, firstDeadAt: '2026-12-08T00:00:00.000Z' });
    const second = nextLinkState(first, unverifiable, 'run-2', '2026-12-15T00:00:00.000Z');
    expect(second).toMatchObject({ deadStreak: 2, firstDeadAt: '2026-12-08T00:00:00.000Z' });
  });

  it('a switch between dead and failing starts a new streak at 1', () => {
    const first = nextLinkState(undefined, dead, 'run-1', '2026-12-08T00:00:00.000Z');
    const switched = nextLinkState(first, unverifiable, 'run-2', '2026-12-15T00:00:00.000Z');
    expect(switched).toMatchObject({ deadStreak: 1, firstDeadAt: '2026-12-15T00:00:00.000Z' });
    const back = nextLinkState(switched, dead, 'run-3', '2026-12-22T00:00:00.000Z');
    expect(back).toMatchObject({ deadStreak: 1, firstDeadAt: '2026-12-22T00:00:00.000Z' });
  });

  it('a blocked link never starts a streak', () => {
    const first = nextLinkState(undefined, blocked, 'run-1', '2026-12-08T00:00:00.000Z');
    const second = nextLinkState(first, blocked, 'run-2', '2026-12-15T00:00:00.000Z');
    expect(second).toMatchObject({ deadStreak: 0, firstDeadAt: null, lastStatus: 403 });
  });

  it('a queue retry of the same run does not count twice', () => {
    const first = nextLinkState(undefined, dead, 'run-1', '2026-12-08T00:00:00.000Z');
    const retry = nextLinkState(first, dead, 'run-1', '2026-12-08T00:05:00.000Z');
    expect(retry.deadStreak).toBe(1);
    expect(retry.firstDeadAt).toBe('2026-12-08T00:00:00.000Z');
  });

  it('a missed week starts a new streak instead of extending the old one', () => {
    // Dead on 12-08, then no check on 12-15 (failed enqueue, DLQ, or the URL left the
    // catalog for a week), then dead again on 12-22: one run, not two consecutive.
    const first = nextLinkState(undefined, dead, 'run-1', '2026-12-08T02:46:00.000Z');
    const afterGap = nextLinkState(first, dead, 'run-3', '2026-12-22T02:46:00.000Z');
    expect(afterGap).toMatchObject({ deadStreak: 1, firstDeadAt: '2026-12-22T02:46:00.000Z' });
  });

  it('a late run inside the gap allowance still counts as the next week', () => {
    const first = nextLinkState(undefined, dead, 'run-1', '2026-12-08T02:46:00.000Z');
    const late = nextLinkState(first, dead, 'run-2', '2026-12-16T10:00:00.000Z');
    expect(late.deadStreak).toBe(2);
    expect(Date.parse('2026-12-08T02:46:00.000Z') + MAX_STREAK_GAP_MS).toBeGreaterThan(
      Date.parse('2026-12-16T10:00:00.000Z'),
    );
  });
});

// ─── D1-backed ───────────────────────────────────────────────────────────────

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

async function seedCatalog(): Promise<void> {
  await t.db.insert(vendors).values([
    {
      id: 'v1',
      slug: 'acme',
      companyName: 'Acme',
      website: 'https://acme.example',
      linkedinUrl: 'https://linkedin.example/acme',
      ownedAt: '2026-10-01T00:00:00.000Z',
    },
    { id: 'v2', slug: 'hidden-co', companyName: 'Hidden', website: 'https://hidden.example' },
    { id: 'v3', slug: 'beta', companyName: 'Beta', website: 'https://shared.example' },
  ]);
  await t.db
    .update(vendors)
    .set({ hiddenAt: '2026-11-01T00:00:00.000Z' })
    .where(eq(vendors.id, 'v2'));
  await t.db.insert(products).values([
    {
      id: 'p1',
      slug: 'acme-build',
      name: 'Acme Build',
      website: 'https://shared.example',
      apiDocsUrl: 'https://docs.acme.example',
    },
    {
      id: 'p2',
      slug: 'beta-plan',
      name: 'Beta Plan',
      toolIntegrationsUrl: 'mailto:x@beta.example',
    },
    { id: 'conn', slug: 'zapier', name: 'Zapier' },
  ]);
  await t.db.insert(productVendors).values({ productId: 'p1', vendorId: 'v1' });
  await t.db.insert(integrations).values([
    {
      id: 'i1',
      sourceProductId: 'p1',
      targetProductId: 'p2',
      listingUrl: 'https://market.example/acme-beta',
      pricingUrl: 'https://acme.example/pricing',
      docsUrl: 'https://docs.example/hidden-by-hide',
    },
    {
      id: 'i-retired',
      sourceProductId: 'p2',
      targetProductId: 'p1',
      listingUrl: 'https://market.example/retired',
      retiredAt: '2026-11-01T00:00:00.000Z',
    },
  ]);
  await t.db.insert(connectorEvidencedPairs).values({
    id: 'pair1',
    productAId: 'p1',
    productBId: 'p2',
    connectorProductId: 'conn',
    listingUrl: 'https://zapier.example/acme-beta',
  });
  await t.db.insert(fieldHides).values({
    id: '00000000-0000-4000-8000-000000000001',
    entityType: 'integration',
    entityId: 'i1',
    field: 'docs_url',
    reason: 'R',
    sourceUrl: 'https://source.example',
    receivedAt: '2026-11-02',
    setAt: '2026-11-03T00:00:00.000Z',
  });
}

describe('collectPublicOutboundUrls', () => {
  it('reads every public URL field and skips hidden rows, retired edges and masked fields', async () => {
    await seedCatalog();
    const links = await collectPublicOutboundUrls(t.db);
    const keys = links.map((l) => `${l.entityType}:${l.entityId}:${l.field}:${l.url}`).sort();
    expect(keys).toEqual(
      [
        'connector_pair:pair1:listing_url:https://zapier.example/acme-beta',
        'integration:i1:listing_url:https://market.example/acme-beta',
        'integration:i1:pricing_url:https://acme.example/pricing',
        'product:p1:api_docs_url:https://docs.acme.example',
        'product:p1:website:https://shared.example',
        'vendor:v1:linkedin_url:https://linkedin.example/acme',
        'vendor:v1:website:https://acme.example',
        'vendor:v3:website:https://shared.example',
      ].sort(),
    );
    expect(links.find((l) => l.entityType === 'integration')?.label).toBe('acme-build ↔ beta-plan');
  });

  it('marks the rows promote refuses as vendor-held, by the promote fence rules', async () => {
    await seedCatalog();
    // v4 owned its records, then its claim ended: `owned_at` stays, so promote still
    // refuses it and the product it holds.
    await t.db.insert(vendors).values({
      id: 'v4',
      slug: 'ended',
      companyName: 'Ended',
      website: 'https://ended.example',
      ownedAt: '2026-09-01T00:00:00.000Z',
      claimEndedAt: '2026-11-01T00:00:00.000Z',
    });
    await t.db.insert(products).values([
      { id: 'p4', slug: 'ended-app', name: 'Ended App', website: 'https://ended-app.example' },
      { id: 'p5', slug: 'free-a', name: 'Free A' },
      { id: 'p6', slug: 'free-b', name: 'Free B' },
    ]);
    await t.db.insert(productVendors).values({ productId: 'p4', vendorId: 'v4' });
    await t.db.insert(integrations).values([
      // Both endpoints unowned: held only by its own claim or origin.
      {
        id: 'i-aeci',
        sourceProductId: 'p5',
        targetProductId: 'p6',
        listingUrl: 'https://l.example/aeci',
      },
      {
        id: 'i-claimed',
        sourceProductId: 'p6',
        targetProductId: 'p5',
        listingUrl: 'https://l.example/claimed',
        claimedAt: '2026-10-01T00:00:00.000Z',
      },
      {
        id: 'i-vendor-made',
        sourceProductId: 'p5',
        targetProductId: 'p2',
        listingUrl: 'https://l.example/vendor-made',
        origin: 'vendor',
      },
    ]);
    await t.db.insert(connectorEvidencedPairs).values({
      id: 'pair-claimed',
      productAId: 'p5',
      productBId: 'p6',
      connectorProductId: 'conn',
      listingUrl: 'https://zapier.example/claimed',
      claimedAt: '2026-10-01T00:00:00.000Z',
    });

    const links = await collectPublicOutboundUrls(t.db);
    const held = (type: string, id: string) =>
      links.find((l) => l.entityType === type && l.entityId === id)?.vendorHeld;
    expect(held('vendor', 'v1')).toBe(true);
    expect(held('vendor', 'v4')).toBe(true);
    expect(held('vendor', 'v3')).toBe(false);
    expect(held('product', 'p1')).toBe(true);
    expect(held('product', 'p4')).toBe(true);
    // i1's source product p1 is owned: the owned-endpoint fence refuses it.
    expect(held('integration', 'i1')).toBe(true);
    expect(held('integration', 'i-aeci')).toBe(false);
    expect(held('integration', 'i-claimed')).toBe(true);
    expect(held('integration', 'i-vendor-made')).toBe(true);
    // A pair with an owned endpoint is not fenced by that (the Sync Service exception),
    // only by its own claim.
    expect(held('connector_pair', 'pair1')).toBe(false);
    expect(held('connector_pair', 'pair-claimed')).toBe(true);
  });
});

describe('runLinkCheckEnqueue', () => {
  it('dedupes URLs and sends chunks of 20 in sendBatch groups of at most 100', async () => {
    const urlCount = LINK_CHECK_CHUNK * LINK_CHECK_SEND_BATCH + 5; // 2,005 URLs → 101 messages
    await t.db.insert(vendors).values(
      Array.from({ length: urlCount }, (_, i) => ({
        id: `v${i}`,
        slug: `v${i}`,
        companyName: `V${i}`,
        website: `https://v${i}.example`,
        // A duplicate of the first vendor's site on every row: deduped to one URL.
        linkedinUrl: 'https://v0.example',
      })),
    );
    const sent: LinkCheckMessage[][] = [];
    const sendBatch = vi.fn(async (messages: Iterable<MessageSendRequest<LinkCheckMessage>>) => {
      sent.push([...messages].map((m) => m.body));
    });
    const result = await runLinkCheckEnqueue({ db: t.db, runId: 'run-1', queue: { sendBatch } });
    expect(result).toEqual({ links: urlCount * 2, urls: urlCount, messages: 101 });
    expect(sent.map((group) => group.length)).toEqual([100, 1]);
    const bodies = sent.flat();
    expect(bodies.every((b) => b.urls.length <= LINK_CHECK_CHUNK && b.runId === 'run-1')).toBe(
      true,
    );
    expect(new Set(bodies.flatMap((b) => b.urls)).size).toBe(urlCount);
  });

  it('runs each chunk inline when no queue is bound', async () => {
    await t.db.insert(vendors).values({
      id: 'v1',
      slug: 'a',
      companyName: 'A',
      website: 'https://a.example',
    });
    const seen: LinkCheckMessage[] = [];
    await runLinkCheckEnqueue({
      db: t.db,
      runId: 'run-1',
      consumeInline: async (m) => {
        seen.push(m);
      },
    });
    expect(seen).toEqual([
      { kind: 'link_check', v: 1, runId: 'run-1', urls: ['https://a.example'] },
    ]);
  });
});

describe('processLinkCheckMessage', () => {
  const message = (runId: string, urls: string[]): LinkCheckMessage => ({
    kind: 'link_check',
    v: 1,
    runId,
    urls,
  });

  /** A fetch answering by URL: `gone` 404s, `slow` times out, `walled` 403s, anything else
   *  200. */
  function byUrl() {
    const cancelled = { count: 0 };
    let responses = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('slow')) throw timeoutError();
      responses += 1;
      return tracked(url.includes('gone') ? 404 : url.includes('walled') ? 403 : 200, cancelled);
    }) as typeof fetch;
    return { fetchImpl, cancelled, responses: () => responses };
  }

  it('upserts one row per URL and releases every body', async () => {
    const f = byUrl();
    const counts = await processLinkCheckMessage({
      db: t.db,
      message: message('run-1', [
        'https://ok.example',
        'https://gone.example',
        'https://slow.example',
        'https://walled.example',
      ]),
      fetchImpl: f.fetchImpl,
      now: () => new Date('2026-12-08T02:46:00.000Z'),
    });
    expect(counts).toEqual({ ok: 1, blocked: 1, dead: 1, unverifiable: 1 });
    expect(f.cancelled.count).toBe(f.responses());
    const rows = await t.db.select().from(outboundLinkChecks);
    expect(rows.map((r) => [r.url, r.lastOutcome, r.deadStreak]).sort()).toEqual([
      ['https://gone.example', 'dead', 1],
      ['https://ok.example', 'ok', 0],
      ['https://slow.example', 'unverifiable', 1],
      ['https://walled.example', 'blocked', 0],
    ]);
  });

  it('a second weekly run makes the dead link reportable; a retry of one run does not', async () => {
    const f = byUrl();
    const run = (runId: string, at: string) =>
      processLinkCheckMessage({
        db: t.db,
        message: message(runId, ['https://gone.example']),
        fetchImpl: f.fetchImpl,
        now: () => new Date(at),
      });
    await run('run-1', '2026-12-08T02:46:00.000Z');
    await run('run-1', '2026-12-08T02:50:00.000Z'); // queue retry
    let [row] = await t.db.select().from(outboundLinkChecks);
    expect(row!.deadStreak).toBe(1);
    await run('run-2', '2026-12-15T02:46:00.000Z');
    [row] = await t.db.select().from(outboundLinkChecks);
    expect(row).toMatchObject({ deadStreak: 2, firstDeadAt: '2026-12-08T02:46:00.000Z' });
  });

  it('throws when D1 fails, so the queue retries the message', async () => {
    const f = byUrl();
    // Reads and statement builders work; only the write batch fails.
    const failing = new Proxy(t.db, {
      get: (target, prop, receiver) =>
        prop === 'batch'
          ? () => Promise.reject(new Error('D1 down'))
          : (Reflect.get(target, prop, receiver) as unknown),
    });
    await expect(
      processLinkCheckMessage({
        db: failing,
        message: message('run-1', ['https://ok.example']),
        fetchImpl: f.fetchImpl,
      }),
    ).rejects.toThrow('D1 down');
  });

  it('checks at most one chunk, and nothing for an empty message', async () => {
    const f = byUrl();
    const many = Array.from({ length: LINK_CHECK_CHUNK + 5 }, (_, i) => `https://ok${i}.example`);
    const counts = await processLinkCheckMessage({
      db: t.db,
      message: message('run-1', many),
      fetchImpl: f.fetchImpl,
    });
    expect(counts.ok).toBe(LINK_CHECK_CHUNK);
    expect(
      await processLinkCheckMessage({
        db: t.db,
        message: message('run-1', []),
        fetchImpl: f.fetchImpl,
      }),
    ).toEqual({ ok: 0, blocked: 0, dead: 0, unverifiable: 0 });
  });
});

describe('the digest checks', () => {
  const row = (url: string, over: Partial<LinkCheckRow>): LinkCheckRow => ({
    url,
    lastOutcome: 'dead',
    lastStatus: 404,
    lastError: null,
    deadStreak: 2,
    firstDeadAt: '2026-12-08T02:46:00.000Z',
    lastCheckedAt: '2026-12-15T02:46:00.000Z',
    lastRunId: 'run-2',
    ...over,
  });

  it('are empty with no stored results, as on a seeded database', async () => {
    await seedCatalog();
    expect((await checkOutboundLinksDead(t.db)).lines).toEqual([]);
    expect((await checkOutboundLinksUnverifiable(t.db)).lines).toEqual([]);
  });

  it('list dead and failing links (streak ≥ 2) apart, only while still public', async () => {
    await seedCatalog();
    await t.db.insert(outboundLinkChecks).values([
      row('https://acme.example', {}),
      // One dead run only: not reported yet.
      row('https://docs.acme.example', { deadStreak: 1 }),
      // Dead, but no longer on any public page (a retired edge).
      row('https://market.example/retired', {}),
      row('https://zapier.example/acme-beta', { lastOutcome: 'unverifiable', lastStatus: 503 }),
      row('https://shared.example', {
        lastOutcome: 'unverifiable',
        lastStatus: null,
        lastError: 'timeout',
      }),
      // Failing on one run only: not reported yet (AECI-2515).
      row('https://beta.example/flaky', {
        lastOutcome: 'unverifiable',
        lastStatus: 500,
        deadStreak: 1,
      }),
      // A bot block is never reported, whatever its streak column holds.
      row('https://beta.example/walled', {
        lastOutcome: 'blocked',
        lastStatus: 403,
        deadStreak: 0,
      }),
    ]);

    const dead = await checkOutboundLinksDead(t.db);
    expect(dead.lines).toEqual([
      'vendor acme · website · https://acme.example · 404 · first seen 2026-12-08 · vendor-held',
    ]);
    expect(dead.links).toEqual(['/admin/vendors/v1']);

    const unverifiable = await checkOutboundLinksUnverifiable(t.db);
    expect(unverifiable.lines.sort()).toEqual(
      [
        'connector_pair acme-build ↔ beta-plan · listing_url · https://zapier.example/acme-beta · 503 · first seen 2026-12-08',
        // One URL on two public rows: one line per row.
        'product acme-build · website · https://shared.example · timeout · first seen 2026-12-08 · vendor-held',
        'vendor beta · website · https://shared.example · timeout · first seen 2026-12-08',
      ].sort(),
    );
  });
});
