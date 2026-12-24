import { defineTool } from '@flue/runtime';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import {
  catalogUseOf,
  CatalogRecordsPartSchema,
  mergeRecords,
  RECORD_EXTRACTORS,
  recordsFromToolResult,
  SITE_ORIGIN,
  withOutputObserver,
  type CatalogRecord,
} from './catalog-records';
import { getPair } from '../tools/get-pair';
import { getProduct } from '../tools/get-product';
import { getVendor } from '../tools/get-vendor';
import { createCatalogTools } from '../tools/index';
import { makeApiStub } from '../test/api-stub';
import { seedCatalog } from '../test/catalog-fixture';
import {
  typicalPairPayload,
  typicalProductPayload,
  typicalVendorPayload,
} from '../test/payload-fixtures';

/**
 * AECI-2491: the record list and the catalog-use label come from what the
 * lookups returned, never from the model's text.
 *
 * The three cases the issue names: lookups with records, lookups with none,
 * and no lookups at all.
 */

const CATALOG_TOOLS = new Set([
  'find_products',
  'count_integrations',
  'get_product',
  'get_vendor',
  'get_pair',
]);

const product = (slug: string, name: string | null): CatalogRecord => ({
  type: 'product',
  name,
  slug,
  href: `${SITE_ORIGIN}/products/${slug}`,
});

const subject = (slug: string, name: string) => ({ id: `${slug}-id`, slug, name });

describe('recordsFromToolResult: lookups with records', () => {
  it('find_products lists every product row, in the order returned', () => {
    const output = {
      count: 2,
      products: [
        { slug: 'zoho', name: 'Zoho', vendor_name: 'Acme', product_role: 'application' },
        { slug: 'esub', name: 'eSUB', vendor_name: null, product_role: 'application' },
      ],
    };
    expect(recordsFromToolResult('find_products', output)).toEqual([
      product('zoho', 'Zoho'),
      product('esub', 'eSUB'),
    ]);
  });

  it('integrations_between_categories gives each product, then its listed pairs', () => {
    const output = {
      category: 'erp',
      partner_category: 'ai',
      found: true,
      total: 2,
      products: [
        {
          slug: 'zoho',
          name: 'Zoho',
          partner_count: 2,
          partners: [
            { slug: 'esub', name: 'eSUB', delivery: 'both' },
            { slug: 'isqft', name: 'iSqFt', delivery: 'direct' },
          ],
        },
        { slug: 'access-coins-evo', name: 'Access Coins Evo', partner_count: 0, partners: [] },
      ],
    };
    const pair = (a: string, an: string, b: string, bn: string): CatalogRecord => ({
      type: 'integration',
      name: `${an} and ${bn}`,
      slug: `${a}/${b}`,
      href: `${SITE_ORIGIN}/products/${a}/integrations/${b}`,
    });
    expect(recordsFromToolResult('integrations_between_categories', output)).toEqual([
      product('zoho', 'Zoho'),
      pair('zoho', 'Zoho', 'esub', 'eSUB'),
      pair('zoho', 'Zoho', 'isqft', 'iSqFt'),
      product('access-coins-evo', 'Access Coins Evo'),
    ]);
  });

  it('integrations_with_partners gives each matched product and its pairs, then the rest (AECI-2561)', () => {
    const output = {
      found: true,
      products: [
        {
          slug: 'zoho',
          name: 'Zoho',
          partner_count: 1,
          integrations: [{ partner: { slug: 'esub', name: 'eSUB', vendor_name: null } }],
        },
      ],
      without_match: [{ slug: 'isqft', name: 'iSqFt' }],
    };
    expect(recordsFromToolResult('integrations_with_partners', output)).toEqual([
      product('zoho', 'Zoho'),
      {
        type: 'integration',
        name: 'Zoho and eSUB',
        slug: 'zoho/esub',
        href: `${SITE_ORIGIN}/products/zoho/integrations/esub`,
      },
      product('isqft', 'iSqFt'),
    ]);
    expect(recordsFromToolResult('integrations_with_partners', { found: false })).toEqual([]);
  });

  it('the trimmed entity lookups still give their records (AECI-2561)', async () => {
    // Guards: the trim must keep what each extractor reads. Run over the real
    // tools and typical payloads, not hand-written outputs.
    const stub = makeApiStub((path) => {
      if (path.includes('/integrations/')) return { status: 200, body: typicalPairPayload() };
      if (path.startsWith('/api/vendors/')) return { status: 200, body: typicalVendorPayload() };
      return { status: 200, body: typicalProductPayload() };
    });
    const env = { API: stub.fetcher as unknown as Fetcher };
    expect(
      recordsFromToolResult('get_product', await getProduct(env, { slug: 'acme-erp' })),
    ).toEqual([product('acme-erp', 'Acme ERP')]);
    expect(recordsFromToolResult('get_vendor', await getVendor(env, { slug: 'acme' }))).toEqual([
      { type: 'vendor', name: 'Acme Software', slug: 'acme', href: `${SITE_ORIGIN}/vendors/acme` },
    ]);
    expect(
      recordsFromToolResult(
        'get_pair',
        await getPair(env, { slug: 'acme-erp', otherSlug: 'partner-1' }),
      ),
    ).toEqual([
      {
        type: 'integration',
        name: 'Acme ERP and Partner 1',
        slug: 'acme-erp/partner-1',
        href: `${SITE_ORIGIN}/products/acme-erp/integrations/partner-1`,
      },
    ]);
  });

  it('get_product gives the product, not its integration partners', () => {
    const output = {
      found: true,
      product: {
        slug: 'zoho',
        name: 'Zoho',
        integrations_as_source: [
          { source: subject('zoho', 'Zoho'), target: subject('esub', 'eSUB') },
        ],
        related_products: [subject('other', 'Other')],
      },
    };
    expect(recordsFromToolResult('get_product', output)).toEqual([product('zoho', 'Zoho')]);
  });

  it('get_vendor gives the vendor under its company name, linked to its page', () => {
    const output = { found: true, vendor: { slug: 'acme', company_name: 'Acme Software' } };
    expect(recordsFromToolResult('get_vendor', output)).toEqual([
      {
        type: 'vendor',
        name: 'Acme Software',
        slug: 'acme',
        href: `${SITE_ORIGIN}/vendors/acme`,
      },
    ]);
  });

  it('get_pair with mechanisms gives the integration and its pair page', () => {
    const output = {
      found: true,
      pair: {
        context_product: subject('zoho', 'Zoho'),
        other_product: subject('esub', 'eSUB'),
        mechanisms: [{ id: 'm1', mechanism: 'api' }],
      },
    };
    expect(recordsFromToolResult('get_pair', output)).toEqual([
      {
        type: 'integration',
        name: 'Zoho and eSUB',
        slug: 'zoho/esub',
        href: `${SITE_ORIGIN}/products/zoho/integrations/esub`,
      },
    ]);
  });

  it('get_pair with no mechanisms gives the two products, since no integration is on record', () => {
    const output = {
      found: true,
      pair: {
        context_product: subject('zoho', 'Zoho'),
        other_product: subject('esub', 'eSUB'),
        mechanisms: [],
      },
    };
    expect(recordsFromToolResult('get_pair', output)).toEqual([
      product('zoho', 'Zoho'),
      product('esub', 'eSUB'),
    ]);
  });

  it('count_integrations gives the product by slug, with no name to give', () => {
    const output = { product_slug: 'zoho', found: true, total: 3, by_mechanism: [] };
    expect(recordsFromToolResult('count_integrations', output)).toEqual([product('zoho', null)]);
  });

  it('encodes a slug into the link', () => {
    const output = { found: true, product: { slug: 'a b', name: 'A B' } };
    expect(recordsFromToolResult('get_product', output)[0]?.href).toBe(
      `${SITE_ORIGIN}/products/a%20b`,
    );
  });

  it('list_integrations gives the product, then one integration per row in order', () => {
    const output = {
      product_slug: 'zoho',
      found: true,
      product_name: 'Zoho',
      total_on_record: 2,
      matched: 2,
      returned: 2,
      truncated: false,
      integrations: [
        { partner: { slug: 'esub', name: 'eSUB', vendor_name: null } },
        { partner: { slug: 'isqft', name: 'iSqFt', vendor_name: null } },
      ],
    };
    expect(recordsFromToolResult('list_integrations', output)).toEqual([
      product('zoho', 'Zoho'),
      {
        type: 'integration',
        name: 'Zoho and eSUB',
        slug: 'zoho/esub',
        href: `${SITE_ORIGIN}/products/zoho/integrations/esub`,
      },
      {
        type: 'integration',
        name: 'Zoho and iSqFt',
        slug: 'zoho/isqft',
        href: `${SITE_ORIGIN}/products/zoho/integrations/isqft`,
      },
    ]);
  });

  it('list_integrations with no matching rows still gives the product', () => {
    const output = { product_slug: 'zoho', found: true, product_name: 'Zoho', integrations: [] };
    expect(recordsFromToolResult('list_integrations', output)).toEqual([product('zoho', 'Zoho')]);
  });

  it('resolve_terms gives each term, linked when the site has a page for it', () => {
    const output = {
      term: 'electrical',
      count: 3,
      truncated: false,
      candidates: [
        { facet: 'trade', slug: 'electrical', name: 'Electrical', match: 'exact', matched_on: 'x' },
        {
          facet: 'category',
          slug: 'estimating',
          name: 'Estimating',
          match: 'partial',
          matched_on: 'x',
        },
        { facet: 'data_object', slug: 'rfi', name: 'RFIs', match: 'partial', matched_on: 'x' },
      ],
    };
    expect(recordsFromToolResult('resolve_terms', output)).toEqual([
      {
        type: 'trade',
        name: 'Electrical',
        slug: 'electrical',
        href: `${SITE_ORIGIN}/trades/electrical`,
      },
      {
        type: 'category',
        name: 'Estimating',
        slug: 'estimating',
        href: `${SITE_ORIGIN}/categories/estimating`,
      },
      // A data object has no page on the site.
      { type: 'data_object', name: 'RFIs', slug: 'rfi', href: null },
    ]);
  });

  it('resolve_terms skips a candidate with an unknown facet', () => {
    const output = { candidates: [{ facet: 'audience', slug: 'gc', name: 'GCs' }] };
    expect(recordsFromToolResult('resolve_terms', output)).toEqual([]);
  });

  it('similar_products gives the product asked about, then the list in its order', () => {
    const output = {
      found: true,
      slug: 'zoho',
      name: 'Zoho',
      basis: 'x',
      count: 2,
      products: [
        { slug: 'isqft', name: 'iSqFt' },
        { slug: 'esub', name: 'eSUB' },
      ],
    };
    expect(recordsFromToolResult('similar_products', output)).toEqual([
      product('zoho', 'Zoho'),
      product('isqft', 'iSqFt'),
      product('esub', 'eSUB'),
    ]);
  });

  it('every record passes the data part schema', () => {
    const records = [
      ...recordsFromToolResult('find_products', {
        count: 1,
        products: [{ slug: 'zoho', name: 'Zoho' }],
      }),
      ...recordsFromToolResult('resolve_terms', {
        candidates: [{ facet: 'data_object', slug: 'rfi', name: 'RFIs' }],
      }),
    ];
    expect(v.is(CatalogRecordsPartSchema, { records })).toBe(true);
  });
});

describe('recordsFromToolResult: lookups with none', () => {
  it.each([
    ['find_products', { count: 0, products: [] }],
    ['count_integrations', { product_slug: 'nope', found: false, total: 0, by_mechanism: [] }],
    ['get_product', { found: false, slug: 'nope', message: 'Not found' }],
    ['get_vendor', { found: false, slug: 'nope', message: 'Not found' }],
    ['get_pair', { found: false, slug: 'a', other_slug: 'b', message: 'Not found' }],
    ['list_integrations', { product_slug: 'nope', found: false, message: 'Not found' }],
    [
      'list_integrations',
      { product_slug: 'zoho', unknown_filters: [{ facet: 'trade', slug: 'x' }], message: 'x' },
    ],
    ['resolve_terms', { term: 'zzz', count: 0, truncated: false, candidates: [] }],
    ['similar_products', { found: false, slug: 'nope', message: 'Not found' }],
    [
      'integrations_between_categories',
      {
        category: 'erp',
        partner_category: 'x',
        unknown_filters: [{ facet: 'category', slug: 'x' }],
        message: 'x',
      },
    ],
  ])('%s with a not-found result gives no records', (tool, output) => {
    expect(recordsFromToolResult(tool, output)).toEqual([]);
  });

  it.each([null, undefined, 'text', 42, [], { found: true }])(
    'a malformed output (%j) gives no records rather than throwing',
    (output) => {
      for (const tool of Object.keys(RECORD_EXTRACTORS)) {
        expect(recordsFromToolResult(tool, output)).toEqual([]);
      }
    },
  );

  it('a tool with no extractor gives no records', () => {
    expect(recordsFromToolResult('list_integrations', { found: true })).toEqual([]);
  });

  it('has an extractor for every tool the agent mounts today', () => {
    // Guards: a mounted lookup with no extractor still counts toward the label,
    // but its records never reach the list. A new tool needs an entry here.
    const api = makeApiStub(() => ({ status: 404, body: {} }));
    const names = createCatalogTools({
      DB: {} as D1Database,
      API: api.fetcher as unknown as Fetcher,
    }).map((tool) => tool.name);
    for (const name of names) expect(Object.keys(RECORD_EXTRACTORS)).toContain(name);
  });
});

describe('mergeRecords', () => {
  it('keeps first-seen order and drops a repeat of the same type and slug', () => {
    const merged = mergeRecords(
      [product('zoho', 'Zoho'), product('esub', 'eSUB')],
      [product('esub', 'eSUB'), product('isqft', 'iSqFt')],
    );
    expect(merged.map((r) => r.slug)).toEqual(['zoho', 'esub', 'isqft']);
  });

  it('fills in a missing name from a later sighting', () => {
    const merged = mergeRecords([product('zoho', null)], [product('zoho', 'Zoho')]);
    expect(merged).toEqual([product('zoho', 'Zoho')]);
  });

  it('keeps a product and a vendor with one slug apart', () => {
    const vendor: CatalogRecord = { type: 'vendor', name: 'Zoho Corp', slug: 'zoho', href: 'x' };
    expect(mergeRecords([product('zoho', 'Zoho')], [vendor])).toHaveLength(2);
  });

  it('treats both orders of a pair as one integration, keeping the first link (AECI-2495)', () => {
    // Guards: list_integrations from Zoho, then get_pair asked from eSUB's side,
    // listed the one integration twice.
    const listed = recordsFromToolResult('list_integrations', {
      found: true,
      product_slug: 'zoho',
      product_name: 'Zoho',
      integrations: [{ partner: { slug: 'esub', name: 'eSUB' } }],
    });
    const pair = recordsFromToolResult('get_pair', {
      found: true,
      pair: {
        context_product: { slug: 'esub', name: 'eSUB' },
        other_product: { slug: 'zoho', name: 'Zoho' },
        mechanisms: [{ mechanism_kind: 'api' }],
      },
    });
    const integrations = mergeRecords(listed, pair).filter((r) => r.type === 'integration');
    expect(integrations).toEqual([
      {
        type: 'integration',
        name: 'Zoho and eSUB',
        slug: 'zoho/esub',
        href: `${SITE_ORIGIN}/products/zoho/integrations/esub`,
      },
    ]);
  });

  it('keeps two different pairs that share a product apart', () => {
    const pair = (slug: string): CatalogRecord => ({
      type: 'integration',
      name: null,
      slug,
      href: null,
    });
    expect(mergeRecords([pair('zoho/esub')], [pair('zoho/isqft'), pair('esub/zoho')])).toEqual([
      pair('zoho/esub'),
      pair('zoho/isqft'),
    ]);
  });

  it('does not change its inputs', () => {
    const previous = [product('zoho', null)];
    mergeRecords(previous, [product('zoho', 'Zoho')]);
    expect(previous[0]?.name).toBeNull();
  });
});

describe('catalogUseOf: the "not from the catalog" label', () => {
  it('no lookups at all: not from the catalog', () => {
    expect(catalogUseOf([], CATALOG_TOOLS)).toEqual({
      lookups: 0,
      failedLookups: 0,
      fromCatalog: false,
    });
  });

  it('lookups that found nothing still count as using the catalog', () => {
    // A lookup that ran and found no record is a catalog answer: "the catalog
    // has no record of it". The record list is empty, and there is no label.
    expect(
      catalogUseOf([{ tool: 'find_products', isError: false }], CATALOG_TOOLS).fromCatalog,
    ).toBe(true);
  });

  it('only failed lookups: not from the catalog', () => {
    expect(catalogUseOf([{ tool: 'get_pair', isError: true }], CATALOG_TOOLS)).toEqual({
      lookups: 1,
      failedLookups: 1,
      fromCatalog: false,
    });
  });

  it('a tool that is not a catalog lookup does not count', () => {
    expect(catalogUseOf([{ tool: 'task', isError: false }], CATALOG_TOOLS)).toEqual({
      lookups: 0,
      failedLookups: 0,
      fromCatalog: false,
    });
  });

  it('counts every lookup, failed ones included', () => {
    const use = catalogUseOf(
      [
        { tool: 'find_products', isError: false },
        { tool: 'get_product', isError: true },
        { tool: 'get_pair', isError: false },
      ],
      CATALOG_TOOLS,
    );
    expect(use).toEqual({ lookups: 3, failedLookups: 1, fromCatalog: true });
  });
});

describe('withOutputObserver', () => {
  it('hands the observer the output the tool returned, and returns it unchanged', async () => {
    const tool = defineTool({
      name: 'probe',
      description: 'probe',
      async run() {
        return { output: { count: 1, products: [{ slug: 'zoho', name: 'Zoho' }] } };
      },
    });
    const seen: unknown[] = [];
    const wrapped = withOutputObserver(tool, (name, output) => seen.push([name, output]));
    const returned = await wrapped.run({ toolCallId: 't1' } as never);
    expect(returned).toEqual({ output: { count: 1, products: [{ slug: 'zoho', name: 'Zoho' }] } });
    expect(seen).toEqual([['probe', { count: 1, products: [{ slug: 'zoho', name: 'Zoho' }] }]]);
    expect(wrapped.name).toBe('probe');
    expect(wrapped.description).toBe('probe');
  });

  it('a tool that throws reaches the model as before, and adds nothing', async () => {
    const tool = defineTool({
      name: 'broken',
      description: 'broken',
      async run(): Promise<{ output: string }> {
        throw new Error('down');
      },
    });
    const seen: unknown[] = [];
    const wrapped = withOutputObserver(tool, (name) => seen.push(name));
    await expect(wrapped.run({ toolCallId: 't1' } as never)).rejects.toThrow('down');
    expect(seen).toEqual([]);
  });

  it('end to end over the real find_products: records come from the D1 result', async () => {
    // Guards: the list is built from the rows the query returned, so a product
    // the model names without looking it up can never appear on it.
    const t = await seedCatalog();
    const api = makeApiStub(() => ({ status: 404, body: {} }));
    const tools = createCatalogTools({ DB: t.db, API: api.fetcher as unknown as Fetcher });
    const find = tools.find((tool) => tool.name === 'find_products')!;
    let records: CatalogRecord[] = [];
    const wrapped = withOutputObserver(find, (name, output) => {
      records = mergeRecords(records, recordsFromToolResult(name, output));
    });
    await wrapped.run({ toolCallId: 't1', data: { name: 'zoho' } } as never);
    expect(records).toEqual([product('zoho', 'Zoho')]);
    t.dispose();
  });
});
