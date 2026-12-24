import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_ROLES,
  FindProductsInput,
  findProducts,
  findProductsPage,
  MAX_ROWS,
  rolesFor,
  runFindProducts,
} from './find-products';
import { FIXTURE_TIMESTAMP, IDS, seedCatalog } from '../test/catalog-fixture';
import type { ShimHandle } from '../test/d1';

describe('find_products', () => {
  it('returns the short row shape for every promoted product', async () => {
    // Guards: the documented output is these seven keys and nothing else — a
    // `SELECT *` regression, or a provenance column the display rule reads,
    // would widen this silently (AECI-2560).
    const t = await seedCatalog();
    const rows = await findProducts(t.db, {});
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual([
        'company_size',
        'name',
        'ownership_type',
        'product_role',
        'slug',
        'vendor_name',
        'vendor_slug',
      ]);
    }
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
    expect(out.note).toContain('1 to 2 of 8');
    expect(out.note).toContain('offset 2');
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

/** Give vendor `id` the stored facts and provenance a test needs. */
function setVendorFacts(
  raw: ShimHandle['raw'],
  id: string,
  facts: {
    ownership_type?: string | null;
    public_private?: string | null;
    public_private_source_url?: string | null;
    company_size?: string | null;
    company_size_source_url?: string | null;
    owned_at?: string | null;
  },
): void {
  for (const [column, value] of Object.entries(facts)) {
    raw.prepare(`UPDATE vendors SET ${column} = ? WHERE id = ?`).run(value, id);
  }
}

/** A promoted vendor as primary vendor of `productId`. */
function addVendor(raw: ShimHandle['raw'], id: string, slug: string, productId: string): void {
  raw
    .prepare(
      `INSERT INTO vendors (id, slug, company_name, promotion_status, created_at, updated_at)
       VALUES (?, ?, ?, 'promoted', '${FIXTURE_TIMESTAMP}', '${FIXTURE_TIMESTAMP}')`,
    )
    .run(id, slug, `${slug} Inc.`);
  raw
    .prepare(
      `INSERT INTO product_vendors (product_id, vendor_id, is_primary, created_at) VALUES (?, ?, 1, '${FIXTURE_TIMESTAMP}')`,
    )
    .run(productId, id);
}

/** An active hide on one vendor field, with or without its value snapshot. */
function hideVendorField(
  raw: ShimHandle['raw'],
  vendorId: string,
  field: string,
  hiddenValue: string | null,
): void {
  raw
    .prepare(
      `INSERT INTO field_hides (id, entity_type, entity_id, field, reason, source_url, received_at, set_at, hidden_value)
       VALUES (?, 'vendor', ?, ?, 'inaccurate', 'https://example.com', '${FIXTURE_TIMESTAMP}', '${FIXTURE_TIMESTAMP}', ?)`,
    )
    .run(`h-${vendorId}-${field}`, vendorId, field, hiddenValue);
}

describe('find_products paging (AECI-2560)', () => {
  it('pages through every match in the site order, with no gap and no repeat', async () => {
    // Guards: Chris's "ERPs built by a public company" session. 86 matched, the
    // model saw 25 and could not page. Pages of 3 must join into the full list.
    const t = await seedCatalog();
    const whole = await findProducts(t.db, { productRole: 'all' });
    const seen: string[] = [];
    let offset: number | null = 0;
    let calls = 0;
    while (offset !== null) {
      const out = await runFindProducts({ DB: t.db }, { productRole: 'all', limit: 3, offset });
      expect(out.total).toBe(whole.length);
      expect(out.offset).toBe(offset);
      seen.push(...out.products.map((p) => p.slug));
      offset = out.next_offset;
      calls += 1;
    }
    expect(seen).toEqual(whole.map((r) => r.slug));
    expect(calls).toBe(Math.ceil(whole.length / 3));
    t.dispose();
  });

  it('keeps the NOCASE tie on the right side of a page boundary', async () => {
    // Guards: `ADP Workforce Now` and `adp workforce now` are EQUAL under NOCASE.
    // The `id ASC` tiebreaker must split them the same way on both pages.
    const t = await seedCatalog();
    const first = await findProducts(t.db, { productRole: 'all', limit: 2 });
    const second = await findProducts(t.db, { productRole: 'all', limit: 2, offset: 2 });
    expect(first.map((r) => r.slug)).toEqual(['access-coins-evo', 'adp-workforce-now']);
    expect(second[0]!.slug).toBe('adp-workforce-now-eu');
    t.dispose();
  });

  it('says the last page is the last, and an offset past the end is past the end', async () => {
    const t = await seedCatalog();
    const last = await runFindProducts({ DB: t.db }, { productRole: 'all', limit: 5, offset: 5 });
    expect(last).toMatchObject({ count: 3, total: 8, truncated: true, next_offset: null });
    expect(last.note).toContain('last page');
    const past = await runFindProducts({ DB: t.db }, { productRole: 'all', offset: 40 });
    expect(past).toMatchObject({ count: 0, total: 8, next_offset: null });
    expect(past.note).toContain('past the end');
    const whole = await runFindProducts({ DB: t.db }, { productRole: 'all' });
    expect(whole).toMatchObject({ truncated: false, next_offset: null, offset: 0 });
    expect(whole.note).toBeUndefined();
    t.dispose();
  });

  it('rejects a negative or fractional offset at the schema', () => {
    expect(v.safeParse(FindProductsInput, { offset: -1 }).success).toBe(false);
    expect(v.safeParse(FindProductsInput, { offset: 1.5 }).success).toBe(false);
    expect(v.safeParse(FindProductsInput, { offset: 25 }).success).toBe(true);
  });
});

describe('find_products company facts (AECI-2560, §6.23 display rule)', () => {
  it('carries the vendor slug, and a sourced fact', async () => {
    const t = await seedCatalog();
    setVendorFacts(t.raw, IDS.vendorAcme, {
      ownership_type: 'public',
      public_private: 'public',
      public_private_source_url: 'https://acme.test/investors',
      company_size: '201-1000',
      company_size_source_url: 'https://acme.test/about',
    });
    const [zoho] = await findProducts(t.db, { name: 'Zoho' });
    expect(zoho).toEqual({
      slug: 'zoho',
      name: 'Zoho',
      product_role: 'application',
      vendor_name: 'Acme Software',
      vendor_slug: 'acme',
      ownership_type: 'public',
      company_size: '201-1000',
    });
    t.dispose();
  });

  it('shows nothing for an unsourced fact on a vendor that does not own its record', async () => {
    // Guards: the rule's last row. A value with no source and no owner shows nowhere.
    const t = await seedCatalog();
    setVendorFacts(t.raw, IDS.vendorAcme, { ownership_type: 'public', company_size: '11-50' });
    const [zoho] = await findProducts(t.db, { name: 'Zoho' });
    expect(zoho).toMatchObject({ ownership_type: null, company_size: null });
    t.dispose();
  });

  it('shows an unsourced fact once the vendor owns its record', async () => {
    const t = await seedCatalog();
    setVendorFacts(t.raw, IDS.vendorAcme, {
      ownership_type: 'private',
      owned_at: FIXTURE_TIMESTAMP,
    });
    const [zoho] = await findProducts(t.db, { name: 'Zoho' });
    expect(zoho).toMatchObject({ ownership_type: 'private' });
    t.dispose();
  });

  it('reads ownership from public_private on a row written before ownership_type', async () => {
    const t = await seedCatalog();
    setVendorFacts(t.raw, IDS.vendorAcme, {
      public_private: 'public',
      public_private_source_url: 'https://acme.test/investors',
    });
    const [zoho] = await findProducts(t.db, { name: 'Zoho' });
    expect(zoho).toMatchObject({ ownership_type: 'public' });
    t.dispose();
  });

  it('nulls a fact AECi hid, while its snapshot still matches', async () => {
    // Guards: `maskProductDetail` nulls the vendor's hidden facts in `vendor_facts`.
    const t = await seedCatalog();
    setVendorFacts(t.raw, IDS.vendorAcme, {
      ownership_type: 'public',
      public_private_source_url: 'https://acme.test/investors',
      company_size: '201-1000',
      company_size_source_url: 'https://acme.test/about',
    });
    hideVendorField(t.raw, IDS.vendorAcme, 'ownership_type', '"public"');
    let [zoho] = await findProducts(t.db, { name: 'Zoho' });
    expect(zoho).toMatchObject({ ownership_type: null, company_size: '201-1000' });
    // A later value no longer matches the snapshot, so the hide stops masking.
    setVendorFacts(t.raw, IDS.vendorAcme, { ownership_type: 'private' });
    [zoho] = await findProducts(t.db, { name: 'Zoho' });
    expect(zoho).toMatchObject({ ownership_type: 'private' });
    t.dispose();
  });

  it('never carries an unpromoted vendor', async () => {
    const t = await seedCatalog();
    const [esub] = await findProducts(t.db, { name: 'eSUB' });
    expect(esub).toMatchObject({ vendor_name: null, vendor_slug: null, ownership_type: null });
    t.dispose();
  });
});

describe('find_products ownership filter (AECI-2560)', () => {
  async function seeded() {
    const t = await seedCatalog();
    // Zoho: public and sourced. Access: public but unsourced and not owned, so
    // the page shows nothing. iSqFt: private and sourced. ADP: public, owned.
    setVendorFacts(t.raw, IDS.vendorAcme, {
      ownership_type: 'public',
      public_private_source_url: 'https://acme.test/investors',
    });
    addVendor(t.raw, 'v-access', 'access-co', IDS.access);
    setVendorFacts(t.raw, 'v-access', { ownership_type: 'public' });
    addVendor(t.raw, 'v-isqft', 'isqft-co', IDS.isqft);
    setVendorFacts(t.raw, 'v-isqft', {
      ownership_type: 'private',
      public_private_source_url: 'https://isqft.test/about',
    });
    addVendor(t.raw, 'v-adp', 'adp', IDS.adpUpper);
    setVendorFacts(t.raw, 'v-adp', { ownership_type: 'public', owned_at: FIXTURE_TIMESTAMP });
    return t;
  }

  it('matches the ownership a reader would see, not the stored value', async () => {
    const t = await seeded();
    const out = await runFindProducts({ DB: t.db }, { ownershipType: 'public' });
    expect(out.products.map((p) => p.slug)).toEqual(['adp-workforce-now', 'zoho']);
    expect(out.total).toBe(2);
    expect(out.products.every((p) => p.ownership_type === 'public')).toBe(true);
    t.dispose();
  });

  it('pages a filtered list and counts it after the rule', async () => {
    const t = await seeded();
    const first = await runFindProducts({ DB: t.db }, { ownershipType: 'public', limit: 1 });
    expect(first).toMatchObject({ total: 2, count: 1, truncated: true, next_offset: 1 });
    const second = await runFindProducts(
      { DB: t.db },
      { ownershipType: 'public', limit: 1, offset: 1 },
    );
    expect(second).toMatchObject({ total: 2, count: 1, next_offset: null });
    expect([...first.products, ...second.products].map((p) => p.slug)).toEqual([
      'adp-workforce-now',
      'zoho',
    ]);
    t.dispose();
  });

  it('combines with the category filter', async () => {
    const t = await seeded();
    const out = await runFindProducts(
      { DB: t.db },
      { ownershipType: 'private', category: 'estimating' },
    );
    expect(out.products.map((p) => p.slug)).toEqual(['isqft']);
    t.dispose();
  });

  it('takes only the four ownership values', () => {
    for (const value of ['public', 'private', 'subsidiary', 'nonprofit']) {
      expect(v.safeParse(FindProductsInput, { ownershipType: value }).success).toBe(true);
    }
    expect(v.safeParse(FindProductsInput, { ownershipType: 'listed' }).success).toBe(false);
  });
});
