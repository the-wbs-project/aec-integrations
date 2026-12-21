/**
 * POST /api/page-views on the Drizzle/D1 path (ADR 0016 / AECI-253), against the
 * in-memory D1 harness. The insert is deferred via waitUntil, so the test uses a
 * settling execution context.
 */

import { PAGE_VIEW_WRITER_HEADER, PAGE_VIEW_WRITERS } from '@aeci/shared';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  pageViews,
  products,
  productVendors,
  profiles,
  slugRedirects,
  taxonomyAudiences,
  taxonomyCategories,
  taxonomyPhases,
  taxonomyTrades,
  vendors,
} from '../db/schema';
import { makeTestJwks } from '../test/auth';
import { makeTestDb, type TestDb } from '../test/d1';
import { buildAppWithHandler, TEST_ENV } from '../test/helpers';
import { createPageViewsHandler } from './page-views';

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** A real Chrome 128 UA — enough to be classified human by `classifyTraffic`. */
const CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

/** Execution context that collects waitUntil promises so the deferred insert can
 *  be awaited before asserting. */
function settlingCtx() {
  const promises: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => promises.push(p),
    passThroughOnException: () => {},
    props: {},
  } as unknown as ExecutionContext;
  return { ctx, settle: () => Promise.all(promises) };
}

function post(body: unknown, headers: Record<string, string> = {}) {
  const app = buildAppWithHandler({
    method: 'post',
    path: '/api/page-views',
    handler: createPageViewsHandler(t.factory),
  });
  const { ctx, settle } = settlingCtx();
  return {
    res: app.request(
      '/api/page-views',
      {
        method: 'POST',
        body: typeof body === 'string' ? body : JSON.stringify(body),
        headers: { 'content-type': 'application/json', ...headers },
      },
      TEST_ENV,
      ctx,
    ),
    settle,
  };
}

describe('POST /api/page-views', () => {
  it('returns 204 and inserts a row resolving the product entity', async () => {
    await t.db
      .insert(products)
      .values({ id: u(1), slug: 'revit', name: 'Revit', promotionStatus: 'promoted' });

    const { res, settle } = post({
      route: '/products/revit',
      entity_type: 'product',
      entity_id: u(1),
    });
    expect((await res).status).toBe(204);
    await settle();

    const rows = await t.db.select().from(pageViews);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.path).toBe('/products/revit');
    expect(rows[0]!.productId).toBe(u(1));
  });

  it('stores null product_id for an unknown / non-UUID entity', async () => {
    const { res, settle } = post({
      route: '/products/ghost',
      entity_type: 'product',
      entity_id: u(999),
    });
    expect((await res).status).toBe(204);
    await settle();
    const rows = await t.db.select().from(pageViews);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.productId).toBeNull();
  });

  it('persists ref_source / ref_token campaign attribution (AECI-243)', async () => {
    const { res, settle } = post({
      route: '/',
      ref_source: 'waitlist',
      ref_token: 'tok-abc123',
    });
    expect((await res).status).toBe(204);
    await settle();

    const rows = await t.db.select().from(pageViews);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.refSource).toBe('waitlist');
    expect(rows[0]!.refToken).toBe('tok-abc123');
  });

  it('leaves ref_source / ref_token null for an ordinary view', async () => {
    const { res, settle } = post({ route: '/products/revit' });
    expect((await res).status).toBe(204);
    await settle();

    const rows = await t.db.select().from(pageViews);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.refSource).toBeNull();
    expect(rows[0]!.refToken).toBeNull();
  });

  it('classifies a crawler User-Agent as a bot at ingest (AECI-526)', async () => {
    const { res, settle } = post(
      { route: '/' },
      { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' },
    );
    expect((await res).status).toBe(204);
    await settle();

    const rows = await t.db.select().from(pageViews);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.isBot).toBe(true);
    expect(rows[0]!.botName).toBe('Googlebot');
  });

  it('classifies an ordinary browser view as human at ingest (AECI-526)', async () => {
    const { res, settle } = post(
      { route: '/' },
      {
        'user-agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
      },
    );
    expect((await res).status).toBe(204);
    await settle();

    const rows = await t.db.select().from(pageViews);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.isBot).toBe(false);
    expect(rows[0]!.botName).toBeNull();
  });

  it('classifies the traffic source + stores the referrer host from the Referer header (AECI-526)', async () => {
    const { res, settle } = post({ route: '/' }, { referer: 'https://www.linkedin.com/feed/' });
    expect((await res).status).toBe(204);
    await settle();

    const rows = await t.db.select().from(pageViews);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.referrerSource).toBe('LinkedIn');
    expect(rows[0]!.referrer).toBe('www.linkedin.com');
  });

  it('classifies a same-origin Referer as Direct (AECI-526)', async () => {
    const { res, settle } = post(
      { route: '/products/revit' },
      { referer: 'https://www.aecintegrations.com/products' },
    );
    expect((await res).status).toBe(204);
    await settle();

    const rows = await t.db.select().from(pageViews);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.referrerSource).toBe('Direct');
    expect(rows[0]!.referrer).toBeNull();
  });

  it('400s a malformed body and inserts nothing', async () => {
    const { res } = post('not json');
    expect((await res).status).toBe(400);
    expect(await t.db.select().from(pageViews)).toHaveLength(0);
  });
});

/**
 * AECI-585 (`ADMIN_PANEL_SPEC.md` §7.3). Everything here is about what the row can
 * still say a month later — none of it is derivable after the fact, which is why
 * each case asserts the stored column rather than the response.
 */
describe('POST /api/page-views — AECI-585 ingest fixes', () => {
  describe('taxonomy entities (fix 1)', () => {
    /** All four facets, `trade` included — it is the fourth facet (§5.5a) and the
     *  one a product/vendor-shaped implementation forgets. */
    const FACETS = [
      { kind: 'category', segment: 'categories', seed: taxonomyCategories },
      { kind: 'audience', segment: 'audiences', seed: taxonomyAudiences },
      { kind: 'phase', segment: 'phases', seed: taxonomyPhases },
      { kind: 'trade', segment: 'trades', seed: taxonomyTrades },
    ] as const;

    it.each(FACETS)('records which $kind term was viewed', async ({ kind, segment, seed }) => {
      await t.db.insert(seed).values({
        id: u(10),
        slug: `${kind}-slug`,
        name: `A ${kind}`,
        // `taxonomy_trades.description` is NOT NULL (TRADES_VOCABULARY.md); the
        // other three accept it, so setting it unconditionally keeps one seed shape.
        description: `A ${kind} description`,
      });

      const { res, settle } = post({
        route: `/${segment}/:slug`,
        path: `/${segment}/${kind}-slug`,
        entity_type: kind,
        entity_id: u(10),
      });
      expect((await res).status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.taxonomyKind).toBe(kind);
      expect(rows[0]!.taxonomyId).toBe(u(10));
      // The taxonomy columns are additive: the product/vendor FKs stay null.
      expect(rows[0]!.productId).toBeNull();
      expect(rows[0]!.vendorId).toBeNull();
    });

    it('stores neither kind nor id for a term that does not exist', async () => {
      const { res, settle } = post({
        route: '/categories/:slug',
        entity_type: 'category',
        entity_id: u(999),
      });
      expect((await res).status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      expect(rows).toHaveLength(1);
      // Not `{ kind: 'category', id: null }` — a dangling kind would read as "some
      // category was viewed" and inflate every per-facet count with unattributable rows.
      expect(rows[0]!.taxonomyKind).toBeNull();
      expect(rows[0]!.taxonomyId).toBeNull();
    });

    it('ignores a non-UUID taxonomy id without failing the write', async () => {
      const { res, settle } = post({
        route: '/trades/:slug',
        entity_type: 'trade',
        entity_id: 'not-a-uuid',
      });
      expect((await res).status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.taxonomyKind).toBeNull();
      expect(rows[0]!.taxonomyId).toBeNull();
    });

    it('ignores an entity_type outside the known set', async () => {
      const { res, settle } = post({
        route: '/integrations/:slug',
        entity_type: 'integration',
        entity_id: u(10),
      });
      expect((await res).status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      expect(rows[0]!.taxonomyKind).toBeNull();
      expect(rows[0]!.taxonomyId).toBeNull();
      expect(rows[0]!.productId).toBeNull();
    });
  });

  describe('concrete path (fix 2)', () => {
    it('stores the concrete path alongside the route pattern', async () => {
      const { res, settle } = post({
        route: '/categories/:slug',
        path: '/categories/bim-coordination',
      });
      expect((await res).status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      // Both, not one replacing the other: grouping "top pages" wants the pattern,
      // naming the row wants the concrete path.
      expect(rows[0]!.path).toBe('/categories/:slug');
      expect(rows[0]!.concretePath).toBe('/categories/bim-coordination');
    });

    it('falls back to `route` when the writer sends no explicit path', async () => {
      // The browser tracker's shape: `route` is already concrete, so the fallback is
      // the right answer rather than a degraded one.
      const { res, settle } = post({ route: '/products/revit' });
      expect((await res).status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      expect(rows[0]!.path).toBe('/products/revit');
      expect(rows[0]!.concretePath).toBe('/products/revit');
    });
  });

  describe('navigation flag (fix 3)', () => {
    it.each(['spa', 'arrival'] as const)('stores navigation=%s as sent', async (navigation) => {
      const { res, settle } = post({ route: '/products/revit', navigation });
      expect((await res).status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      expect(rows[0]!.navigation).toBe(navigation);
    });

    it('leaves navigation null when the writer does not say', async () => {
      const { res, settle } = post({ route: '/products/revit' });
      expect((await res).status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      // Never inferred. Guessing would recreate the very conflation the column
      // exists to undo (a same-origin `Referer` classifies as `Direct`).
      expect(rows[0]!.navigation).toBeNull();
    });

    it('400s an unrecognized navigation value', async () => {
      const { res } = post({ route: '/', navigation: 'prefetch' });
      expect((await res).status).toBe(400);
      expect(await t.db.select().from(pageViews)).toHaveLength(0);
    });

    it('records an SPA hop as spa even though its same-origin Referer reads Direct', async () => {
      const { res, settle } = post(
        { route: '/products/revit', navigation: 'spa' },
        { referer: 'https://www.aecintegrations.com/products' },
      );
      expect((await res).status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      // This pair IS the fix: `Direct` was a mixed bucket precisely because these
      // two columns used to collapse into one.
      expect(rows[0]!.referrerSource).toBe('Direct');
      expect(rows[0]!.navigation).toBe('spa');
    });
  });

  describe('cf_as_organization (fix 5)', () => {
    it('stores the AS holder name from the trusted SSR header', async () => {
      const { res, settle } = post(
        { route: '/' },
        { 'x-aeci-cf-as-organization': 'Biznet Networks', 'x-aeci-cf-asn': '23700' },
      );
      expect((await res).status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      expect(rows[0]!.cfAsOrganization).toBe('Biznet Networks');
      expect(rows[0]!.cfAsn).toBe(23700);
    });

    it('leaves cf_as_organization null when the header is absent', async () => {
      const { res, settle } = post({ route: '/' });
      expect((await res).status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      expect(rows[0]!.cfAsOrganization).toBeNull();
    });

    it('does not let the AS organization influence bot classification', async () => {
      // §13 D10 constraint 1: the holder name is a READ-side label. It must never
      // reach `is_bot`, which is written once and permanently.
      const { res, settle } = post(
        { route: '/' },
        {
          'x-aeci-cf-as-organization': 'Amazon.com, Inc.',
          'user-agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
        },
      );
      expect((await res).status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      expect(rows[0]!.cfAsOrganization).toBe('Amazon.com, Inc.');
      expect(rows[0]!.isBot).toBe(false);
    });
  });

  // AECI-1301. The Ray ID and Cloudflare's verified-bot category reach the API on
  // trusted SSR headers only. Unlike the fields above there is no `request.cf`
  // fallback, because the API's own `cf` describes the service-binding hop.
  // `cf_verified_bot` is retired (AECI-1348) and always NULL.
  describe('cf_ray + cf_verified_bot_category (AECI-1301)', () => {
    it('stores the ray and category from the trusted SSR headers', async () => {
      const { res, settle } = post(
        { route: '/' },
        {
          'x-aeci-cf-ray': '8f1e2d3c4b5a6978-SJC',
          'x-aeci-cf-verified-bot-category': 'Search Engine Crawler',
        },
      );
      expect((await res).status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      expect(rows[0]!.cfRay).toBe('8f1e2d3c4b5a6978-SJC');
      expect(rows[0]!.cfVerifiedBotCategory).toBe('Search Engine Crawler');
    });

    // AECI-1348. Bot Management is absent (AECI-1300), so no Worker writes the
    // boolean. A stray `x-aeci-cf-verified-bot` header, '1' or '0', is ignored.
    it('never writes cf_verified_bot, whatever the retired header says', async () => {
      for (const value of ['1', '0']) {
        await t.db.delete(pageViews);
        const { res, settle } = post({ route: '/' }, { 'x-aeci-cf-verified-bot': value });
        expect((await res).status).toBe(204);
        await settle();

        const rows = await t.db.select().from(pageViews);
        expect(rows[0]!.cfVerifiedBot).toBeNull();
      }
    });

    it('leaves all three columns null when the headers are absent', async () => {
      const { res, settle } = post({ route: '/' });
      expect((await res).status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      expect(rows[0]!.cfRay).toBeNull();
      expect(rows[0]!.cfVerifiedBot).toBeNull();
      expect(rows[0]!.cfVerifiedBotCategory).toBeNull();
    });

    it('stores null for a malformed ray and an oversized category', async () => {
      const { res, settle } = post(
        { route: '/' },
        {
          'x-aeci-cf-ray': 'not-a-ray-id',
          'x-aeci-cf-verified-bot-category': 'x'.repeat(65),
        },
      );
      expect((await res).status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      expect(rows[0]!.cfRay).toBeNull();
      expect(rows[0]!.cfVerifiedBot).toBeNull();
      expect(rows[0]!.cfVerifiedBotCategory).toBeNull();
    });

    it("never falls back to the API Worker's own cf-ray or request.cf", async () => {
      const app = buildAppWithHandler({
        method: 'post',
        path: '/api/page-views',
        handler: createPageViewsHandler(t.factory),
      });
      const { ctx, settle } = settlingCtx();
      // The hop's own context: a `cf-ray` header and a `request.cf` carrying the
      // verified-bot fields, with none of the trusted `x-aeci-cf-*` headers.
      const request = new Request('http://localhost/api/page-views', {
        method: 'POST',
        body: JSON.stringify({ route: '/' }),
        headers: { 'content-type': 'application/json', 'cf-ray': '1a2b3c4d5e6f7081-IAD' },
      });
      Object.defineProperty(request, 'cf', {
        value: {
          country: 'US',
          botManagement: { verifiedBot: true },
          verifiedBotCategory: 'Search Engine Crawler',
        },
      });
      const res = await app.request(request, undefined, TEST_ENV, ctx);
      expect(res.status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      // Proves `request.cf` reached the handler: the older field still falls back.
      expect(rows[0]!.cfCountry).toBe('US');
      expect(rows[0]!.cfRay).toBeNull();
      expect(rows[0]!.cfVerifiedBot).toBeNull();
      expect(rows[0]!.cfVerifiedBotCategory).toBeNull();
    });
  });

  describe('is_operator (§13 D13)', () => {
    const ADMIN_ID = '00000000-0000-4000-8000-00000000ad11';
    const SUPABASE_URL = 'https://test-project.supabase.co';

    let jwks: Awaited<ReturnType<typeof makeTestJwks>>;
    beforeAll(async () => {
      jwks = await makeTestJwks();
    });

    /** Same `post()` as above, plus the offline-JWKS seam and a `SUPABASE_URL`
     *  so the operator check can actually run. */
    function postAs(headers: Record<string, string>) {
      const app = buildAppWithHandler({
        method: 'post',
        path: '/api/page-views',
        handler: createPageViewsHandler(t.factory, { getKey: jwks.getKey }),
      });
      const { ctx, settle } = settlingCtx();
      return {
        res: app.request(
          '/api/page-views',
          {
            method: 'POST',
            body: JSON.stringify({ route: '/products/revit' }),
            headers: { 'content-type': 'application/json', ...headers },
          },
          { ...TEST_ENV, SUPABASE_URL },
          ctx,
        ),
        settle,
      };
    }

    it('flags a view made by a verified admin session', async () => {
      await t.db.insert(profiles).values({ id: ADMIN_ID, role: 'admin' });
      const token = await jwks.mintToken({ sub: ADMIN_ID, supabaseUrl: SUPABASE_URL });

      const { res, settle } = postAs({ Authorization: `Bearer ${token}` });
      expect((await res).status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      // Recorded, not dropped — the read side excludes it (`NOT_INTERNAL`).
      expect(rows).toHaveLength(1);
      expect(rows[0]!.isOperator).toBe(true);
    });

    it('leaves is_operator false for a signed-in NON-admin', async () => {
      const userId = '00000000-0000-4000-8000-000000000042';
      await t.db.insert(profiles).values({ id: userId, role: 'reviewer' });
      const token = await jwks.mintToken({ sub: userId, supabaseUrl: SUPABASE_URL });

      const { res, settle } = postAs({ Authorization: `Bearer ${token}` });
      expect((await res).status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      expect(rows[0]!.isOperator).toBe(false);
    });

    it('leaves is_operator false for an anonymous view', async () => {
      const { res, settle } = postAs({});
      expect((await res).status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      expect(rows[0]!.isOperator).toBe(false);
    });

    it('still writes the row when the session cannot be verified', async () => {
      // Fail-open: an auth hiccup must cost the flag, never the page view.
      const { res, settle } = postAs({ Authorization: 'Bearer not-a-jwt' });
      expect((await res).status).toBe(204);
      await settle();

      const rows = await t.db.select().from(pageViews);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.isOperator).toBe(false);
    });
  });
});

/**
 * AECI-743 — one full-document load writes exactly one row.
 *
 * Production held two byte-identical `arrival` rows 83 ms apart for a single
 * visit, and those two rows were the whole "Google — 2 views" traffic-source
 * table in that day's digest. The guard is a `dedupe_key` carrying a floored time
 * bucket, backed by a UNIQUE index.
 */
describe('pair-page attribution (AECI-929 / §13 D25)', () => {
  const PAIR_ROUTE = '/products/:contextSlug/integrations/:otherSlug';
  // u(1) < u(2) in a BINARY order, so u(1) is always side A.
  beforeEach(async () => {
    await t.db.insert(products).values([
      { id: u(1), slug: 'procore', name: 'Procore', promotionStatus: 'promoted' },
      { id: u(2), slug: 'autodesk-docs', name: 'Autodesk Docs', promotionStatus: 'promoted' },
    ]);
  });

  async function onlyRow() {
    const rows = await t.db.select().from(pageViews);
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  it.each([
    ['/products/procore/integrations/autodesk-docs'],
    ['/products/autodesk-docs/integrations/procore'],
  ])('stores both endpoints in canonical order for an SSR arrival at %s', async (path) => {
    const { res, settle } = post({ route: PAIR_ROUTE, path, navigation: 'arrival' });
    expect((await res).status).toBe(204);
    await settle();
    const row = await onlyRow();
    expect([row.pairProductAId, row.pairProductBId]).toEqual([u(1), u(2)]);
    // `product_id` stays NULL, so the product/vendor XOR readers are unchanged.
    expect(row.productId).toBeNull();
    expect(row.path).toBe(PAIR_ROUTE);
  });

  it.each([
    ['/products/procore/integrations/autodesk-docs'],
    ['/products/autodesk-docs/integrations/procore'],
  ])('stores both endpoints for an SPA hop to %s, which sends only the route', async (route) => {
    const { res, settle } = post({ route, navigation: 'spa' });
    expect((await res).status).toBe(204);
    await settle();
    const row = await onlyRow();
    expect([row.pairProductAId, row.pairProductBId]).toEqual([u(1), u(2)]);
    expect(row.navigation).toBe('spa');
  });

  it('stores both endpoints for a pair with no delivered edge', async () => {
    // No `integrations` or `connector_evidenced_pairs` row exists for this pair at
    // all. The page still renders (noindex, not 404), so the view still counts.
    const { res, settle } = post({
      route: PAIR_ROUTE,
      path: '/products/procore/integrations/autodesk-docs',
    });
    expect((await res).status).toBe(204);
    await settle();
    const row = await onlyRow();
    expect([row.pairProductAId, row.pairProductBId]).toEqual([u(1), u(2)]);
  });

  it('stores NULL for a slug that does not resolve, and still writes the row', async () => {
    const { res, settle } = post({
      route: PAIR_ROUTE,
      path: '/products/ghost/integrations/autodesk-docs',
    });
    expect((await res).status).toBe(204);
    await settle();
    const row = await onlyRow();
    // The lone resolved id takes side A; readers probe both sides.
    expect([row.pairProductAId, row.pairProductBId]).toEqual([u(2), null]);
    expect(row.concretePath).toBe('/products/ghost/integrations/autodesk-docs');
  });

  it('attributes a crawler fetch of a pair page, beside is_bot and bot_name', async () => {
    const { res, settle } = post(
      {
        route: PAIR_ROUTE,
        path: '/products/autodesk-docs/integrations/procore',
        navigation: 'arrival',
      },
      { 'user-agent': 'Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)' },
    );
    expect((await res).status).toBe(204);
    await settle();
    const row = await onlyRow();
    expect(row.isBot).toBe(true);
    expect(row.botName).toBe('GPTBot (OpenAI)');
    expect(row.botPurpose).toBe('training');
    expect([row.pairProductAId, row.pairProductBId]).toEqual([u(1), u(2)]);
  });

  it('stores an assistant fetch under its own label and purpose (AECI-762)', async () => {
    const { res, settle } = post(
      { route: '/products/procore', navigation: 'arrival' },
      {
        'user-agent':
          'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot',
      },
    );
    expect((await res).status).toBe(204);
    await settle();
    const row = await onlyRow();
    expect(row.isBot).toBe(true);
    expect(row.botName).toBe('ChatGPT-User (OpenAI)');
    expect(row.botPurpose).toBe('assistant_fetch');
  });

  it('stores no purpose for a row that is not a bot (AECI-762)', async () => {
    const { res, settle } = post(
      { route: '/products/procore', navigation: 'arrival' },
      {
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    );
    expect((await res).status).toBe(204);
    await settle();
    const row = await onlyRow();
    expect(row.isBot).toBe(false);
    expect(row.botPurpose).toBeNull();
  });

  it('leaves both NULL on a non-pair path and reads no slug for it', async () => {
    // No UA (so no duplicate probe), no entity, no cookie: with the pair lookup
    // skipped too, ingest issues no SELECT at all before its insert.
    const select = vi.spyOn(t.db, 'select');
    const { res, settle } = post({ route: '/products/procore' });
    expect((await res).status).toBe(204);
    await settle();
    expect(select).not.toHaveBeenCalled();
    select.mockRestore();
    const row = await onlyRow();
    expect([row.pairProductAId, row.pairProductBId]).toEqual([null, null]);
  });
});

describe('is_owner_visit (AECI-934 / §13 D26)', () => {
  const SUPABASE_URL = 'https://test-project.supabase.co';
  const VENDOR_ADMIN_ID = '00000000-0000-4000-8000-0000000000a1';
  const ADMIN_ID = '00000000-0000-4000-8000-00000000ad11';
  const OURS = u(101);
  const THEIRS = u(102);
  const PAIR_ROUTE = '/products/:contextSlug/integrations/:otherSlug';

  let jwks: Awaited<ReturnType<typeof makeTestJwks>>;
  beforeAll(async () => {
    jwks = await makeTestJwks();
  });

  beforeEach(async () => {
    await t.db.insert(vendors).values([
      { id: OURS, slug: 'ours', companyName: 'Ours' },
      { id: THEIRS, slug: 'theirs', companyName: 'Theirs' },
    ]);
    await t.db.insert(products).values([
      { id: u(1), slug: 'ours-app', name: 'Ours App', promotionStatus: 'promoted' },
      { id: u(2), slug: 'theirs-app', name: 'Theirs App', promotionStatus: 'promoted' },
    ]);
    await t.db.insert(productVendors).values([
      { productId: u(1), vendorId: OURS, isPrimary: true },
      { productId: u(2), vendorId: THEIRS, isPrimary: true },
    ]);
    await t.db.insert(profiles).values([
      { id: VENDOR_ADMIN_ID, role: 'vendor_admin', vendorId: OURS },
      { id: ADMIN_ID, role: 'admin' },
    ]);
  });

  /** `post()` with the offline-JWKS seam, `SUPABASE_URL`, and the browser
   *  session cookie, which is how both the SPA POST and the forwarded arrival
   *  carry the session. */
  async function postAs(sub: string | null, body: Record<string, unknown>) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (sub) {
      const token = await jwks.mintToken({ sub, supabaseUrl: SUPABASE_URL });
      headers.cookie = `sb-test-project-auth-token=base64-${btoa(JSON.stringify({ access_token: token }))}`;
    }
    const app = buildAppWithHandler({
      method: 'post',
      path: '/api/page-views',
      handler: createPageViewsHandler(t.factory, { getKey: jwks.getKey }),
    });
    const { ctx, settle } = settlingCtx();
    const res = await app.request(
      '/api/page-views',
      { method: 'POST', body: JSON.stringify(body), headers },
      { ...TEST_ENV, SUPABASE_URL },
      ctx,
    );
    expect(res.status).toBe(204);
    await settle();
    const rows = await t.db.select().from(pageViews);
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  it('flags an SSR arrival at the vendor’s own product page', async () => {
    const row = await postAs(VENDOR_ADMIN_ID, {
      route: '/products/:slug',
      path: '/products/ours-app',
      navigation: 'arrival',
      entity_type: 'product',
      entity_id: u(1),
    });
    expect(row.isOwnerVisit).toBe(true);
    expect(row.isOperator).toBe(false);
  });

  it('flags an SPA hop to the vendor’s own product page, which sends only the route', async () => {
    const row = await postAs(VENDOR_ADMIN_ID, { route: '/products/ours-app', navigation: 'spa' });
    expect(row.isOwnerVisit).toBe(true);
    // AECI-940: the hop now names its product too, by the same slug.
    expect(row.productId).toBe(u(1));
  });

  it('flags an SPA hop to the vendor’s own vendor page, and not to another’s', async () => {
    const own = await postAs(VENDOR_ADMIN_ID, { route: '/vendors/ours', navigation: 'spa' });
    expect(own).toMatchObject({ isOwnerVisit: true, vendorId: OURS });
    await t.db.delete(pageViews);
    const other = await postAs(VENDOR_ADMIN_ID, { route: '/vendors/theirs', navigation: 'spa' });
    expect(other).toMatchObject({ isOwnerVisit: false, vendorId: THEIRS });
  });

  it('stores false for an SPA hop to another vendor’s product page', async () => {
    const row = await postAs(VENDOR_ADMIN_ID, {
      route: '/products/theirs-app',
      navigation: 'spa',
    });
    expect(row).toMatchObject({ isOwnerVisit: false, productId: u(2) });
  });

  it('flags the vendor’s own vendor page', async () => {
    const row = await postAs(VENDOR_ADMIN_ID, {
      route: '/vendors/:slug',
      path: '/vendors/ours',
      entity_type: 'vendor',
      entity_id: OURS,
    });
    expect(row.isOwnerVisit).toBe(true);
  });

  it.each([
    ['/products/ours-app/integrations/theirs-app'],
    ['/products/theirs-app/integrations/ours-app'],
  ])('flags a pair page with the vendor’s product on either side: %s', async (path) => {
    const row = await postAs(VENDOR_ADMIN_ID, { route: PAIR_ROUTE, path });
    expect(row.isOwnerVisit).toBe(true);
  });

  it('stores false when the vendor admin views another vendor’s page', async () => {
    const row = await postAs(VENDOR_ADMIN_ID, {
      route: '/products/:slug',
      path: '/products/theirs-app',
      entity_type: 'product',
      entity_id: u(2),
    });
    expect(row.isOwnerVisit).toBe(false);
  });

  it('stores false for an anonymous view of the same page', async () => {
    const row = await postAs(null, {
      route: '/products/:slug',
      path: '/products/ours-app',
      entity_type: 'product',
      entity_id: u(1),
    });
    expect(row.isOwnerVisit).toBe(false);
  });

  it('keeps the operator and the owner flags apart', async () => {
    const row = await postAs(ADMIN_ID, { route: '/products/ours-app', navigation: 'spa' });
    expect(row.isOperator).toBe(true);
    expect(row.isOwnerVisit).toBe(false);
  });
});

describe('writer provenance (AECI-871 / \u00a713 D18)', () => {
  /** What the browser tracker's POST looks like once the SSR passthrough has
   *  stamped it: the browser's own same-origin fetch headers plus our stamp. */
  const SPA_WRITE = {
    'user-agent': CHROME_UA,
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'accept-language': 'en-US,en;q=0.9',
    accept: 'application/json, text/plain, */*',
    [PAGE_VIEW_WRITER_HEADER]: PAGE_VIEW_WRITERS.browserSpa,
  };

  const oneRow = async () => {
    const rows = await t.db.select().from(pageViews);
    expect(rows).toHaveLength(1);
    return rows[0]!;
  };

  it('stores the provenance the SSR Worker stamped, on both writers', async () => {
    const spa = post({ route: '/products/revit', navigation: 'spa' }, SPA_WRITE);
    expect((await spa.res).status).toBe(204);
    await spa.settle();
    expect((await oneRow()).writerProvenance).toBe('browser-spa');
  });

  it('leaves provenance null when no trusted header arrives', async () => {
    // Every row written before this shipped, and any caller reaching the API by
    // some path the SSR Worker does not stamp. Null = no evidence, never "no
    // writer" — the \u00a713 D16 rule for a null `client_verdict`, which this gates.
    const { res, settle } = post({ route: '/products/revit', navigation: 'spa' });
    expect((await res).status).toBe(204);
    await settle();
    expect((await oneRow()).writerProvenance).toBeNull();
  });

  it('never takes provenance from the body — only the header writes the column', async () => {
    // The body is client-controlled, which is the whole defect. A payload that
    // names a writer must reach the column through nothing.
    const { res, settle } = post({
      route: '/products/revit',
      navigation: 'spa',
      writer_provenance: 'browser-spa',
      writer: 'browser-spa',
    });
    expect((await res).status).toBe(204);
    await settle();
    expect((await oneRow()).writerProvenance).toBeNull();
  });

  it('refuses a body-claimed SPA hop the strongest verdict (the AECI-871 defect)', async () => {
    // Before this issue the row below read `client_verdict: 'browser'` — the
    // strongest verdict the system issues, from a body field, with every header
    // check skipped. `unknown` keeps it counted (AECI-744 flags only
    // `inconsistent` / `non-browser`) while granting it no standing.
    const { res, settle } = post(
      { route: '/products/revit', navigation: 'spa' },
      { 'user-agent': CHROME_UA },
    );
    expect((await res).status).toBe(204);
    await settle();

    const row = await oneRow();
    expect(row.clientVerdict).toBe('unknown');
    expect(row.writerProvenance).toBeNull();
  });

  it('earns browser only when provenance AND the same-origin headers are both there', async () => {
    const good = post({ route: '/products/revit', navigation: 'spa' }, SPA_WRITE);
    await good.res;
    await good.settle();
    expect((await oneRow()).clientVerdict).toBe('browser');
  });

  it('downgrades a provenanced write with no same-origin headers to unknown', async () => {
    const { res, settle } = post(
      { route: '/products/revit', navigation: 'spa' },
      { 'user-agent': CHROME_UA, [PAGE_VIEW_WRITER_HEADER]: PAGE_VIEW_WRITERS.browserSpa },
    );
    await res;
    await settle();

    const row = await oneRow();
    expect(row.clientVerdict).toBe('unknown');
    // The provenance still stored: it IS true that our Worker proxied this write.
    expect(row.writerProvenance).toBe('browser-spa');
  });

  it('keeps the arrival rules under ssr-arrival provenance', async () => {
    const { res, settle } = post(
      { route: '/products/:slug', path: '/products/revit', navigation: 'arrival' },
      {
        'user-agent': CHROME_UA,
        'sec-fetch-dest': 'document',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-site': 'none',
        'accept-language': 'en-US,en;q=0.9',
        accept: 'text/html,application/xhtml+xml',
        'sec-ch-ua': '"Chromium";v="128"',
        [PAGE_VIEW_WRITER_HEADER]: PAGE_VIEW_WRITERS.ssrArrival,
      },
    );
    await res;
    await settle();

    const row = await oneRow();
    expect(row.clientVerdict).toBe('browser');
    expect(row.writerProvenance).toBe('ssr-arrival');
  });

  it('leaves is_bot untouched — provenance is an annotation, like the verdict', async () => {
    const { res, settle } = post({ route: '/products/revit', navigation: 'spa' }, SPA_WRITE);
    await res;
    await settle();
    // \u00a713 D14(a): nothing in this family may move `is_bot`.
    expect((await oneRow()).isBot).toBe(false);
  });

  it('cannot mint a second browser row by replaying the same POST (AECI-743)', async () => {
    // The dedupe key is (concrete_path, user_agent_hash, cf_asn, 10s bucket) and
    // does NOT include `navigation` or provenance, so a replay inside the window
    // collapses into the row already written rather than adding a second
    // `browser`-verdict row to the count.
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const headers = { ...SPA_WRITE, 'x-aeci-cf-asn': '22773' };

    const first = post({ route: '/products/revit', navigation: 'spa' }, headers);
    await first.res;
    await first.settle();

    now.mockReturnValue(1_000_120);
    const replay = post({ route: '/products/revit', navigation: 'spa' }, headers);
    expect((await replay.res).status).toBe(204);
    await replay.settle();

    const row = await oneRow();
    expect(row.clientVerdict).toBe('browser');
    expect(row.dedupeKey).not.toBeNull();
    vi.restoreAllMocks();
  });
});

describe('duplicate suppression (AECI-743)', () => {
  const BROWSER_UA =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
  const GOOGLE = {
    'user-agent': BROWSER_UA,
    referer: 'https://www.google.com/',
    'x-aeci-cf-asn': '22773',
  };

  /** Pin wall-clock time so a bucket boundary is a test input, not a race. */
  function at(ms: number) {
    return vi.spyOn(Date, 'now').mockReturnValue(ms);
  }
  afterEach(() => vi.restoreAllMocks());

  const arrival = (headers: Record<string, string> = GOOGLE) =>
    post({ route: '/products/:slug', path: '/products/leap-crm', navigation: 'arrival' }, headers);

  it('writes one row for the production double-fire: two identical arrivals 83 ms apart', async () => {
    at(1_000_000);
    const first = arrival();
    expect((await first.res).status).toBe(204);
    await first.settle();

    at(1_000_083);
    const second = arrival();
    // Still 204 — the caller is fire-and-forget and must never learn it was a
    // duplicate; suppression is an ingest concern.
    expect((await second.res).status).toBe(204);
    await second.settle();

    const rows = await t.db.select().from(pageViews);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.referrerSource).toBe('Google');
    expect(rows[0]!.dedupeKey).not.toBeNull();
  });

  it('does not suppress a genuine second view of the same path later in the session', async () => {
    at(1_000_000);
    const first = arrival();
    await first.res;
    await first.settle();

    // Past the current AND previous bucket, which is the effective window.
    at(1_000_000 + 3 * 10_000);
    const second = arrival();
    await second.res;
    await second.settle();

    expect(await t.db.select().from(pageViews)).toHaveLength(2);
  });

  it('collapses a pair that straddles a bucket boundary, via the previous-bucket probe', async () => {
    at(19_999);
    const first = arrival();
    await first.res;
    await first.settle();

    at(20_020); // next bucket, 21 ms later
    const second = arrival();
    await second.res;
    await second.settle();

    expect(await t.db.select().from(pageViews)).toHaveLength(1);
  });

  it('collapses an SSR arrival and the browser tracker spa row for the same document', async () => {
    // `navigation` is deliberately absent from the key: these are one view seen
    // twice, which was the issue's second named suspect.
    at(1_000_000);
    const first = arrival();
    await first.res;
    await first.settle();

    at(1_000_400);
    const second = post({ route: '/products/leap-crm', navigation: 'spa' }, GOOGLE);
    await second.res;
    await second.settle();

    const rows = await t.db.select().from(pageViews);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.navigation).toBe('arrival');
  });

  it('leaves bot rows unconstrained — crawler volume stays a raw count', async () => {
    const bot = {
      'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    };
    at(1_000_000);
    const first = arrival(bot);
    await first.res;
    await first.settle();

    at(1_000_083);
    const second = arrival(bot);
    await second.res;
    await second.settle();

    const rows = await t.db.select().from(pageViews);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.dedupeKey === null)).toBe(true);
  });

  it('leaves rows with no user-agent unconstrained — two strangers must not collide', async () => {
    at(1_000_000);
    const first = arrival({ 'x-aeci-cf-asn': '22773' });
    await first.res;
    await first.settle();

    at(1_000_083);
    const second = arrival({ 'x-aeci-cf-asn': '22773' });
    await second.res;
    await second.settle();

    const rows = await t.db.select().from(pageViews);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.dedupeKey === null)).toBe(true);
  });

  it('keys on the concrete path, so two different pages in the same instant both count', async () => {
    at(1_000_000);
    const first = arrival();
    await first.res;
    await first.settle();

    const second = post(
      { route: '/products/:slug', path: '/products/procore', navigation: 'arrival' },
      GOOGLE,
    );
    await second.res;
    await second.settle();

    expect(await t.db.select().from(pageViews)).toHaveLength(2);
  });

  it('backs the probe with a UNIQUE constraint, which is what settles the race', async () => {
    // The probe above is for the metric; the failure this issue is named for had
    // both inserts in flight from `waitUntil`, so the second SELECT can run before
    // the first INSERT commits. Only the index can refuse that, so assert it exists
    // and bites — a plain (non-unique) index would let both rows through.
    at(1_000_000);
    const first = arrival();
    await first.res;
    await first.settle();

    const [row] = await t.db.select().from(pageViews);
    await expect(
      t.run(
        'insert into page_views (path, created_at, dedupe_key) values (?, ?, ?)',
        '/products/leap-crm',
        '2026-09-01T00:00:00.000Z',
        row!.dedupeKey,
      ),
    ).rejects.toThrow(/UNIQUE/i);
  });

  it('keys on the visitor, so two people on the same page in one bucket both count', async () => {
    at(1_000_000);
    const first = arrival();
    await first.res;
    await first.settle();

    const second = arrival({ ...GOOGLE, 'user-agent': `${BROWSER_UA} Mobile` });
    await second.res;
    await second.settle();

    expect(await t.db.select().from(pageViews)).toHaveLength(2);
  });
});

describe('arrival entity from the path (AECI-1297)', () => {
  beforeEach(async () => {
    await t.db.insert(products).values([
      { id: u(1), slug: 'revit', name: 'Revit', promotionStatus: 'promoted' },
      { id: u(2), slug: 'procore', name: 'Procore', promotionStatus: 'promoted' },
    ]);
    await t.db.insert(vendors).values({ id: u(3), slug: 'autodesk', companyName: 'Autodesk' });
    await t.db
      .insert(taxonomyTrades)
      .values({ id: u(4), slug: 'electrical', name: 'Electrical', description: 'Wiring' });
  });

  async function arrive(body: Record<string, unknown>) {
    const { res, settle } = post(body);
    expect((await res).status).toBe(204);
    await settle();
    const rows = await t.db.select().from(pageViews);
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  it('resolves the product id from the path of an arrival', async () => {
    const row = await arrive({
      route: '/products/:slug',
      path: '/products/revit',
      navigation: 'arrival',
    });
    expect(row.productId).toBe(u(1));
    expect(row.vendorId).toBeNull();
    expect(row.path).toBe('/products/:slug');
  });

  it('resolves the vendor id from the path of an arrival', async () => {
    const row = await arrive({
      route: '/vendors/:slug',
      path: '/vendors/autodesk',
      navigation: 'arrival',
    });
    expect(row.vendorId).toBe(u(3));
    expect(row.productId).toBeNull();
  });

  it('resolves a taxonomy term from the path of an arrival', async () => {
    const row = await arrive({
      route: '/trades/:slug',
      path: '/trades/electrical',
      navigation: 'arrival',
    });
    expect(row.taxonomyKind).toBe('trade');
    expect(row.taxonomyId).toBe(u(4));
  });

  it('keeps the row with null ids when the slug is unknown', async () => {
    const row = await arrive({
      route: '/products/:slug',
      path: '/products/ghost',
      navigation: 'arrival',
    });
    expect(row.productId).toBeNull();
    expect(row.concretePath).toBe('/products/ghost');
  });

  it('lets an explicit entity_type win over the path', async () => {
    const row = await arrive({
      route: '/products/:slug',
      path: '/products/revit',
      navigation: 'arrival',
      entity_type: 'product',
      entity_id: u(2),
    });
    expect(row.productId).toBe(u(2));
  });

  // AECI-940 (Chris, 2026-12-16): in-app navigation counts toward product and profile
  // views. The tracker sends `{ route, navigation: 'spa' }`, `route` being the concrete
  // path, and ingest resolves it with the same slug lookup an arrival uses.
  it('resolves the product id of an SPA row from its route', async () => {
    const row = await arrive({ route: '/products/revit', navigation: 'spa' });
    expect(row.productId).toBe(u(1));
    expect(row.vendorId).toBeNull();
    expect(row.navigation).toBe('spa');
    expect(row.path).toBe('/products/revit');
    expect(row.concretePath).toBe('/products/revit');
    expect([row.pairProductAId, row.pairProductBId]).toEqual([null, null]);
  });

  it('resolves the vendor id of an SPA row from its route', async () => {
    const row = await arrive({ route: '/vendors/autodesk', navigation: 'spa' });
    expect(row.vendorId).toBe(u(3));
    expect(row.productId).toBeNull();
  });

  it.each([
    ['an unknown slug', '/products/ghost'],
    ['a retired slug, which 301s before it renders', '/products/revit-old'],
    ['a product sub-page', '/products/revit/review'],
    ['a vendor sub-page', '/vendors/autodesk/claim'],
    ['a non-entity page', '/products'],
  ])('keeps an SPA row on %s with null ids', async (_label, route) => {
    // A retired slug is not looked up through `slug_redirects`, as for an arrival.
    await t.db
      .insert(slugRedirects)
      .values({ entity: 'product', fromSlug: 'revit-old', toSlug: 'revit' });
    const row = await arrive({ route, navigation: 'spa' });
    expect([row.productId, row.vendorId]).toEqual([null, null]);
    expect(row.concretePath).toBe(route);
  });

  it('leaves a taxonomy page reached in-app without a term, as before', async () => {
    // The ruling covers product and profile views only.
    const row = await arrive({ route: '/trades/electrical', navigation: 'spa' });
    expect([row.taxonomyKind, row.taxonomyId]).toEqual([null, null]);
  });

  it('leaves a row that states no navigation unattributed, as before', async () => {
    const row = await arrive({ route: '/products/revit' });
    expect(row.productId).toBeNull();
    expect(row.navigation).toBeNull();
  });

  it('resolves a DNT/GPC SPA row the same way and still minimises it', async () => {
    const { res, settle } = post({ route: '/products/revit', navigation: 'spa' }, { dnt: '1' });
    expect((await res).status).toBe(204);
    await settle();
    const [row] = await t.db.select().from(pageViews);
    expect(row).toMatchObject({ productId: u(1), privacySignal: true, userAgentHash: null });
  });
});

describe('privacy signal (AECI-1386)', () => {
  /** Every header that feeds a column a privacy row must leave NULL, plus the ones
   *  whose verdict it keeps. A real arrival shape, so `client_verdict` is `browser`. */
  const FULL_ARRIVAL = {
    'user-agent': CHROME_UA,
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'none',
    'accept-language': 'en-US,en;q=0.9',
    accept: 'text/html,application/xhtml+xml',
    'sec-ch-ua': '"Chromium";v="128"',
    referer: 'https://www.google.com/search?q=revit',
    'x-aeci-cf-country': 'FR',
    'x-aeci-cf-colo': 'CDG',
    'x-aeci-cf-asn': '3215',
    'x-aeci-cf-as-organization': 'Orange',
    'x-aeci-cf-bot-score': '88',
    'x-aeci-cf-tls-version': 'TLSv1.3',
    'x-aeci-cf-http-protocol': 'HTTP/2',
    'x-aeci-cf-ray': '8f1e2d3c4b5a6978-CDG',
    'x-aeci-cf-verified-bot-category': 'Search Engine Crawler',
    [PAGE_VIEW_WRITER_HEADER]: PAGE_VIEW_WRITERS.ssrArrival,
  };
  const ARRIVAL_BODY = {
    route: '/products/:slug',
    path: '/products/revit',
    navigation: 'arrival',
    ref_source: 'waitlist',
    ref_token: 'tok-123',
  };

  afterEach(() => vi.restoreAllMocks());

  async function rows() {
    return t.db.select().from(pageViews);
  }

  it('GPC: writes an anonymous counter row with the raw inputs NULL', async () => {
    // 14:37:12.345 UTC, so the hour cut is visible.
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-23T14:37:12.345Z'));
    await t.db
      .insert(products)
      .values({ id: u(1), slug: 'revit', name: 'Revit', promotionStatus: 'promoted' });
    const { res, settle } = post(ARRIVAL_BODY, { ...FULL_ARRIVAL, 'sec-gpc': '1' });
    expect((await res).status).toBe(204);
    await settle();

    const [row] = await rows();
    expect(row).toMatchObject({
      privacySignal: true,
      // Kept: the page, the coarse verdicts, the country.
      path: '/products/:slug',
      concretePath: '/products/revit',
      productId: u(1),
      navigation: 'arrival',
      writerProvenance: 'ssr-arrival',
      locale: 'en-US',
      cfCountry: 'FR',
      cfBotScore: 88,
      cfVerifiedBot: null,
      cfVerifiedBotCategory: 'Search Engine Crawler',
      referrerSource: 'Google',
      refSource: 'waitlist',
      isBot: false,
      clientVerdict: 'browser',
      isOperator: false,
      isOwnerVisit: false,
      // Never stored.
      userAgentHash: null,
      cfAsn: null,
      cfAsOrganization: null,
      cfColo: null,
      cfRay: null,
      referrer: null,
      refToken: null,
      secFetchDest: null,
      hasAcceptLanguage: null,
      hasSecChUa: null,
      tlsVersion: null,
      httpProtocol: null,
      dedupeKey: null,
      // Cut to the UTC hour.
      createdAt: '2026-10-23T14:00:00.000Z',
    });
  });

  it('DNT: a padded value still counts as the signal', async () => {
    const { res, settle } = post(ARRIVAL_BODY, { ...FULL_ARRIVAL, dnt: ' 1 ' });
    await res;
    await settle();

    const [row] = await rows();
    expect(row!.privacySignal).toBe(true);
    expect(row!.userAgentHash).toBeNull();
  });

  it('an ordinary view stores false and keeps every column', async () => {
    const { res, settle } = post(ARRIVAL_BODY, { ...FULL_ARRIVAL, dnt: '0' });
    await res;
    await settle();

    const [row] = await rows();
    expect(row!.privacySignal).toBe(false);
    expect(row!.userAgentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.cfAsn).toBe(3215);
    expect(row!.referrer).toBe('www.google.com');
    expect(row!.dedupeKey).not.toBeNull();
  });

  it('still classifies a crawler from the UA it then discards', async () => {
    const { res, settle } = post(
      { route: '/' },
      { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)', 'sec-gpc': '1' },
    );
    await res;
    await settle();

    const [row] = await rows();
    expect(row!.isBot).toBe(true);
    expect(row!.botName).not.toBeNull();
    expect(row!.userAgentHash).toBeNull();
  });

  it('still classifies a datacenter ASN it then discards', async () => {
    const { res, settle } = post(
      { route: '/' },
      { 'user-agent': CHROME_UA, 'x-aeci-cf-asn': '16509', 'sec-gpc': '1' },
    );
    await res;
    await settle();

    const [row] = await rows();
    expect(row!.isBot).toBe(true);
    expect(row!.cfAsn).toBeNull();
  });

  it('is never deduplicated: no UA hash means no key', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    for (let i = 0; i < 2; i++) {
      const { res, settle } = post(ARRIVAL_BODY, { ...FULL_ARRIVAL, 'sec-gpc': '1' });
      await res;
      await settle();
    }
    expect(await rows()).toHaveLength(2);
  });
});
