import { describe, expect, it } from 'vitest';

import {
  DEFAULT_ROLES,
  findProducts,
  findProductsPage,
  MAX_ROWS,
  rolesFor,
  runFindProducts,
} from './find-products';
import { IDS, seedCatalog } from '../test/catalog-fixture';

describe('find_products', () => {
  it('returns the short row shape for every promoted product', async () => {
    // Guards: the documented output is slug/name/vendor_name/product_role and
    // nothing else — a `SELECT *` regression would widen this silently.
    const t = await seedCatalog();
    const rows = await findProducts(t.db, {});
    expect(rows.length).toBeGreaterThan(0);
    expect(Object.keys(rows[0]!).sort()).toEqual(['name', 'product_role', 'slug', 'vendor_name']);
    t.dispose();
  });

  it('excludes unpromoted products', async () => {
    // Guards: membership is the same rule the public site uses; an agent that
    // can read a pending row can answer from a record the site would not show.
    const t = await seedCatalog();
    const rows = await findProducts(t.db, {});
    expect(rows.map((r) => r.slug)).not.toContain('hidden-product');
    t.dispose();
  });

  it('orders case-insensitively with an id tiebreaker (AECI-825)', async () => {
    // Guards: under BINARY collation `ADP` beats `Access` on D vs c, and eSUB /
    // iSqFt / openBIM sort after Zoho. NOCASE also makes the two ADP rows EQUAL,
    // so the trailing `id ASC` is what stops a capped page dropping one.
    const t = await seedCatalog();
    const rows = await findProducts(t.db, { productRole: 'all' });
    expect(rows.map((r) => r.name)).toEqual([
      'Access Coins Evo',
      'ADP Workforce Now',
      'adp workforce now',
      'Agave ERP Sync',
      'eSUB',
      'iSqFt',
      'openBIM',
      'Zoho',
    ]);
    t.dispose();
  });

  it('keeps the NOCASE tie stable across a page boundary', async () => {
    // Guards: AECI-99. With `ADP Workforce Now` and `adp workforce now` EQUAL,
    // two successive limits must agree on which one comes first.
    const t = await seedCatalog();
    const first = await findProducts(t.db, { limit: 2 });
    const wider = await findProducts(t.db, { limit: 3 });
    expect(first.map((r) => r.slug)).toEqual(wider.slice(0, 2).map((r) => r.slug));
    expect(wider[1]!.slug).toBe('adp-workforce-now');
    expect(wider[2]!.slug).toBe('adp-workforce-now-eu');
    t.dispose();
  });

  it('filters by name substring, case-insensitively', async () => {
    const t = await seedCatalog();
    const rows = await findProducts(t.db, { name: 'coins' });
    expect(rows.map((r) => r.slug)).toEqual(['access-coins-evo']);
    t.dispose();
  });

  it('treats LIKE wildcards in the model-supplied name as literals', async () => {
    // Guards: an unescaped `%` from the model would match the whole catalog.
    const t = await seedCatalog();
    expect(await findProducts(t.db, { name: '%' })).toEqual([]);
    expect(await findProducts(t.db, { name: '_' })).toEqual([]);
    t.dispose();
  });

  it('filters by category slug, trade and product role', async () => {
    const t = await seedCatalog();
    expect((await findProducts(t.db, { category: 'estimating' })).map((r) => r.slug)).toEqual([
      'isqft',
    ]);
    expect((await findProducts(t.db, { trade: 'roofing' })).map((r) => r.slug)).toEqual(['esub']);
    expect((await findProducts(t.db, { productRole: 'connector' })).map((r) => r.slug)).toEqual([
      'agave-erp-sync',
    ]);
    t.dispose();
  });

  it('ANDs filters across dimensions', async () => {
    const t = await seedCatalog();
    expect(await findProducts(t.db, { category: 'estimating', productRole: 'connector' })).toEqual(
      [],
    );
    t.dispose();
  });

  it('returns an empty array when nothing matches', async () => {
    const t = await seedCatalog();
    expect(await findProducts(t.db, { name: 'no-such-product' })).toEqual([]);
    t.dispose();
  });

  it('names only a PROMOTED primary vendor', async () => {
    // Guards: eSUB's vendor is `pending`, so its name must not ride out on a
    // promoted product. Zoho's vendor is promoted and must.
    const t = await seedCatalog();
    const rows = await findProducts(t.db, {});
    const bySlug = new Map(rows.map((r) => [r.slug, r.vendor_name]));
    expect(bySlug.get('zoho')).toBe('Acme Software');
    expect(bySlug.get('esub')).toBeNull();
    t.dispose();
  });

  it('caps rows at MAX_ROWS regardless of the requested limit', async () => {
    // Guards: rule 3 — the model can ask for fewer, never for more.
    const t = await seedCatalog();
    const rows = await findProducts(t.db, { limit: 1000 as number });
    expect(rows.length).toBeLessThanOrEqual(MAX_ROWS);
    t.dispose();
  });

  it('never emits SELECT * ', async () => {
    // Guards: rule 1, asserted against the source rather than the result, because
    // a `SELECT *` only widens the output once a column is added upstream.
    const { readSourceWithoutComments } = await import('../test/source-scan');
    const src = readSourceWithoutComments(new URL('./find-products.ts', import.meta.url));
    expect(src).not.toMatch(/SELECT\s+\*/i);
  });
});

describe('find_products totals and roles (AECI-2554)', () => {
  it('returns the true total alongside a smaller page', async () => {
    // Guards: Chris's "How many ERPs?" test. The page stopped at 25 and the
    // model could only report the page size. The total is counted before LIMIT.
    const t = await seedCatalog();
    const page = await findProductsPage(t.db, { productRole: 'all', limit: 2 });
    expect(page.rows).toHaveLength(2);
    expect(page.total).toBe(8);
    const out = await runFindProducts({ DB: t.db }, { productRole: 'all', limit: 2 });
    expect(out).toMatchObject({ count: 2, total: 8, truncated: true });
    expect(out.note).toContain('first 2 of 8');
    t.dispose();
  });

  it('counts a product with two primary vendors once', async () => {
    // Guards: `product_vendors.is_primary` has no unique index. A JOIN on it
    // listed a co-owned product twice and the window counted it twice.
    const t = await seedCatalog();
    t.raw
      .prepare(
        `INSERT INTO vendors (id, slug, company_name, promotion_status, created_at, updated_at)
         VALUES ('v-beta', 'beta', 'Beta Corp', 'promoted', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run();
    t.raw
      .prepare(
        `INSERT INTO product_vendors (product_id, vendor_id, is_primary, created_at)
         VALUES (?, 'v-beta', 1, '2026-01-01T00:00:00.000Z')`,
      )
      .run(IDS.zoho);
    const out = await runFindProducts({ DB: t.db }, { name: 'zoho' });
    expect(out.total).toBe(1);
    expect(out.products).toHaveLength(1);
    // A to Z by company name: Acme Software before Beta Corp.
    expect(out.products[0]!.vendor_name).toBe('Acme Software');
    t.dispose();
  });

  it('reports a total of 0 and no note when nothing matches', async () => {
    const t = await seedCatalog();
    const out = await runFindProducts({ DB: t.db }, { name: 'no-such-product' });
    expect(out).toMatchObject({ count: 0, total: 0, truncated: false, products: [] });
    expect(out.note).toBeUndefined();
    t.dispose();
  });

  it('keeps the window total out of the row shape', async () => {
    const t = await seedCatalog();
    const page = await findProductsPage(t.db, {});
    for (const row of page.rows) expect(Object.keys(row)).not.toContain('total_count');
    t.dispose();
  });

  it('counts applications and hybrids by default, not connectors', async () => {
    // Guards: "Accounting & ERP" holds Celigo and Agave ERP Sync. A count of
    // ERPs must not count a connector. openBIM is a hybrid and stays in.
    const t = await seedCatalog();
    const out = await runFindProducts({ DB: t.db }, {});
    expect(out.roles_counted).toEqual(['application', 'hybrid']);
    expect(out.products.map((p) => p.slug)).not.toContain('agave-erp-sync');
    expect(out.products.map((p) => p.slug)).toContain('openbim');
    expect(out.total).toBe(7);
    t.dispose();
  });

  it('counts every role when asked for "all", and one role when named', async () => {
    const t = await seedCatalog();
    const all = await runFindProducts({ DB: t.db }, { productRole: 'all' });
    expect(all.roles_counted).toEqual(['application', 'connector', 'hybrid']);
    expect(all.total).toBe(8);
    const connectors = await runFindProducts({ DB: t.db }, { productRole: 'connector' });
    expect(connectors.roles_counted).toEqual(['connector']);
    expect(connectors.products.map((p) => p.slug)).toEqual(['agave-erp-sync']);
    t.dispose();
  });

  it('matches every role on a typed name, so a connector still resolves', async () => {
    // Guards: find_products is also the name-to-slug resolver, and the stack
    // resolver uses it. "Agave" must find the connector.
    const t = await seedCatalog();
    const out = await runFindProducts({ DB: t.db }, { name: 'agave' });
    expect(out.roles_counted).toEqual(['application', 'connector', 'hybrid']);
    expect(out.products.map((p) => p.slug)).toEqual(['agave-erp-sync']);
    t.dispose();
  });

  it('resolves the role choice in one place', () => {
    expect(rolesFor(undefined, false)).toEqual([...DEFAULT_ROLES]);
    expect(rolesFor(undefined, true)).toEqual(['application', 'connector', 'hybrid']);
    expect(rolesFor('hybrid', true)).toEqual(['hybrid']);
    expect(rolesFor('all', false)).toEqual(['application', 'connector', 'hybrid']);
  });

  it('leaves out a hidden product, from the rows and the total', async () => {
    // Guards: AECI-1238. A hidden listing is not on the public site, so the
    // total must not count it (the rule count_integrations already applies).
    const t = await seedCatalog();
    t.raw
      .prepare(`UPDATE products SET hidden_at = '2026-01-02T00:00:00.000Z' WHERE id = ?`)
      .run(IDS.zoho);
    const out = await runFindProducts({ DB: t.db }, {});
    expect(out.products.map((p) => p.slug)).not.toContain('zoho');
    expect(out.total).toBe(6);
    t.dispose();
  });

  it('says a guessed category or trade slug is unknown, not a false 0', async () => {
    const t = await seedCatalog();
    const out = await runFindProducts({ DB: t.db }, { category: 'erp', trade: 'roofing' });
    expect(out.unknown_filters).toEqual([{ facet: 'category', slug: 'erp' }]);
    expect(out.total).toBe(0);
    expect(out.note).toContain('resolve_terms');
    t.dispose();
  });
});

/** A stubbed Algolia. No spec reaches the network. */
function algolia(respond: () => Response) {
  const calls: string[] = [];
  return {
    calls,
    env: {
      ALGOLIA_APP_ID: 'APPID123',
      ALGOLIA_SEARCH_KEY: 'search-only-key',
      ALGOLIA_PRODUCTS_INDEX: 'production_products',
      algoliaFetch: (async (url: string) => {
        calls.push(url);
        return respond();
      }) as unknown as typeof fetch,
    },
  };
}

describe('find_products name matching through Algolia (AECI-2489)', () => {
  it('finds a misspelt name Algolia matched, in A to Z order', async () => {
    // Guards: a typo the substring match misses. Algolia's hit order is
    // reversed here, and the rows still come out A to Z by name.
    const t = await seedCatalog();
    const a = algolia(() => Response.json({ hits: [{ slug: 'zoho' }, { slug: 'esub' }] }));
    const out = await runFindProducts({ DB: t.db, ...a.env }, { name: 'zohoo' });
    expect(a.calls).toHaveLength(1);
    expect(out.name_match).toBe('typo-tolerant');
    expect(out.products.map((p) => p.slug)).toEqual(['esub', 'zoho']);
    t.dispose();
  });

  it('keeps the substring match alongside Algolia hits', async () => {
    const t = await seedCatalog();
    const a = algolia(() => Response.json({ hits: [{ slug: 'zoho' }] }));
    const out = await runFindProducts({ DB: t.db, ...a.env }, { name: 'coins' });
    expect(out.products.map((p) => p.slug)).toEqual(['access-coins-evo', 'zoho']);
    t.dispose();
  });

  it('never returns a slug Algolia names that is not promoted', async () => {
    // Guards: D1 stays the membership rule. The index can lag a retraction.
    const t = await seedCatalog();
    const a = algolia(() => Response.json({ hits: [{ slug: 'hidden-product' }] }));
    const out = await runFindProducts({ DB: t.db, ...a.env }, { name: 'hiden' });
    expect(out.products).toEqual([]);
    t.dispose();
  });

  it('applies the other filters to Algolia hits too', async () => {
    const t = await seedCatalog();
    const a = algolia(() => Response.json({ hits: [{ slug: 'zoho' }, { slug: 'esub' }] }));
    const out = await runFindProducts({ DB: t.db, ...a.env }, { name: 'x', trade: 'roofing' });
    expect(out.products.map((p) => p.slug)).toEqual(['esub']);
    t.dispose();
  });

  it('falls back to the substring match when Algolia fails', async () => {
    const t = await seedCatalog();
    const a = algolia(() => new Response('{}', { status: 503 }));
    const out = await runFindProducts({ DB: t.db, ...a.env }, { name: 'coins' });
    expect(out.name_match).toBe('exact-substring');
    expect(out.products.map((p) => p.slug)).toEqual(['access-coins-evo']);
    t.dispose();
  });

  it('does not call Algolia without credentials or without a name', async () => {
    const t = await seedCatalog();
    const a = algolia(() => Response.json({ hits: [] }));
    const none = await runFindProducts(
      { DB: t.db, algoliaFetch: a.env.algoliaFetch },
      { name: 'coins' },
    );
    expect(none.name_match).toBe('exact-substring');
    const noName = await runFindProducts({ DB: t.db, ...a.env }, { trade: 'roofing' });
    expect(noName.name_match).toBeUndefined();
    expect(a.calls).toEqual([]);
    t.dispose();
  });
});
