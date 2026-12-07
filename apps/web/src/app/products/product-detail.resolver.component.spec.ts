/**
 * Resolver test. Named `.component.spec.ts` so it runs under `ng test`
 * (Angular's vitest unit-test runner) — needs Angular's `inject()` /
 * `TestBed` to exercise the resolver's DI surface. Plain `*.spec.ts`
 * is Vitest-only and excludes Angular per `apps/web/vitest.config.ts`.
 *
 * The six cases shared with the vendor + integration resolvers live in
 * `detail-resolver.harness.ts` (AECI-113); only the product fixture and the
 * product-specific embedded-tag case live here.
 */
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProductDetail, ProductIntegrationItem } from '@aeci/shared';

import { createRequestContext } from '../../server/request-context';
import {
  buildClient,
  createSetup,
  registerDetailResolverSuite,
} from '../core/testing/detail-resolver.harness';
import type { MetaService, SetEntityMetaInput } from '../core/meta.service';

import { productDetailResolver } from './product-detail.resolver';

function buildProduct(overrides: Partial<ProductDetail> = {}): ProductDetail {
  return {
    claim_status: 'claimed',
    id: '00000000-0000-4000-8000-000000020001',
    slug: 'procore',
    name: 'Procore',
    logo_url: 'https://example.com/procore.png',
    vendor_facts: { company_size: null, ownership_type: null },
    product_role: 'application',
    connector_kind: null,
    vendor: {
      id: '00000000-0000-4000-8000-000000010001',
      slug: 'procore',
      name: 'Procore Technologies',
      logo_url: 'https://example.com/procore-logo.png',
    },
    integration_count: 2,
    review_count: 0,
    rating_overall_avg: null,
    rating_onboarding_avg: null,
    created_at: '2024-06-01T00:00:00.000Z',
    updated_at: '2024-06-01T00:00:00.000Z',
    summary: null,
    description: 'Construction management platform.',
    website: 'https://www.procore.com',
    tool_integrations_url: null,
    api_docs_url: null,
    categories: [],
    audiences: [],
    phases: [],
    trades: [],
    usefulness: null,
    usefulness_source: null,
    integrations_as_source: [],
    integrations_as_target: [],
    integrations_as_connector: [],
    related_products: [],
    extension_of: [],
    extensions: [],
    module_of: null,
    modules: [],
    sibling_module_slugs: [],
    data_objects_held: [],
    platform_shared_data_objects: [],
    integrations_through_platform: [],
    reviews: [],
    reachable_pair_count: 0,
    // The unreviewed baseline (AECI-616): bare attribution, no date.
    maintenance: { maintained_by: 'aeci', last_reviewed_at: null },
    ...overrides,
  };
}

registerDetailResolverSuite<ProductDetail>({
  name: 'productDetailResolver',
  resolver: productDetailResolver,
  paramKey: 'slug',
  paramValue: 'procore',
  url: 'https://aecintegrations.com/products/procore',
  apiPath: '/api/products/procore',
  stateKey: 'aeci.product-detail:procore',
  buildFixture: () =>
    buildProduct({
      integrations_as_source: [
        // Minimal ProductIntegrationItem shape — only id is read by the resolver.
        {
          id: 'int-a',
          name: 'A → B',
          mechanism_kind: 'native',
          mechanism_name: null,
          direction: null,
          context_direction: null,
          source: { id: 's1', name: 'A', slug: 'a', logo_url: null },
          target: { id: 't1', name: 'B', slug: 'b', logo_url: null },
          via: null,
          powered_by_product: null,
          data_object_slugs: [],
          data_objects: [],
          partner_categories: [],
          agreement: null,
          created_at: '2024-01-01T00:00:00.000Z',
          updated_at: '2024-01-01T00:00:00.000Z',
        },
        // A connector-delivered edge. The linked "Via {connector}" heading makes
        // the connector a RENDERED entity on this endpoint's page, so §13.4(3)
        // requires its own product tag — otherwise editing the connector leaves
        // every endpoint page naming it stale until the TTL.
        {
          id: 'int-v',
          name: 'Procore ↔ F',
          mechanism_kind: null,
          mechanism_name: null,
          direction: null,
          context_direction: null,
          source: { id: 's4', name: 'Procore', slug: 'procore', logo_url: null },
          target: { id: 't4', name: 'F', slug: 'f', logo_url: null },
          via: { id: 'v1', name: 'Agave ERP Sync', slug: 'agave-erp-sync', logo_url: null },
          powered_by_product: null,
          data_object_slugs: [],
          data_objects: [],
          partner_categories: [],
          agreement: null,
          created_at: '2024-01-01T00:00:00.000Z',
          updated_at: '2024-01-01T00:00:00.000Z',
        },
      ],
      integrations_as_target: [
        {
          id: 'int-b',
          name: 'C → procore',
          mechanism_kind: 'native',
          mechanism_name: null,
          direction: null,
          context_direction: null,
          source: { id: 's2', name: 'C', slug: 'c', logo_url: null },
          target: { id: 't2', name: 'Procore', slug: 'procore', logo_url: null },
          via: null,
          powered_by_product: null,
          data_object_slugs: [],
          data_objects: [],
          partner_categories: [],
          agreement: null,
          created_at: '2024-01-01T00:00:00.000Z',
          updated_at: '2024-01-01T00:00:00.000Z',
        },
      ],
      // Powered edge (this product is the connector) — list item + data_object_slugs,
      // no `context_direction`. Both endpoints render, so both get tagged.
      integrations_as_connector: [
        {
          id: 'int-c',
          name: 'D ↔ E',
          mechanism_kind: 'iPaaS',
          mechanism_name: null,
          direction: null,
          source: { id: 's3', name: 'D', slug: 'd', logo_url: null },
          target: { id: 't3', name: 'E', slug: 'e', logo_url: null },
          via: null,
          data_object_slugs: [],
          created_at: '2024-01-01T00:00:00.000Z',
          updated_at: '2024-01-01T00:00:00.000Z',
        },
      ],
    }),
  // AECI-802: the title carries the intent modifier and the description is
  // composed from the fixture's own integration data, not the vendor blurb.
  // Partner names come from BOTH endpoints of every row (so `int-a`, whose
  // endpoints are A and B, contributes both) and are capped at the claimed
  // count of 2.
  expectedMeta: {
    entity: 'product',
    name: 'Procore integrations',
    titleFallbacks: ['Procore'],
    description:
      'Procore has 2 integrations in the AEC stack, including A and B. ' +
      'Independent data, compiled and curated by AEC Integrations.',
    canonical: 'https://aecintegrations.com/products/procore',
    ogImage: 'https://example.com/procore.png',
  },
  jsonLdMethod: 'setProductJsonLd',
  // Vendor tag + integration tag + partner product tag for each shown
  // integration (both source and target lists). Partner product tags are
  // required per CACHE_STRATEGY.md §3 so edits to those products purge this page.
  // Powered edges (Addendum B) tag BOTH endpoints — this product is the
  // connector, so neither endpoint is "self".
  expectedEmbedded: [
    { type: 'vendor', slug: 'procore', lead: true }, // AECI-2025: its logo renders in the facts card
    { type: 'integration', id: 'int-a' },
    { type: 'product', slug: 'b' }, // target of integrations_as_source[0]
    { type: 'integration', id: 'int-v' },
    { type: 'product', slug: 'f' }, // partner of the connector-delivered edge
    { type: 'product', slug: 'agave-erp-sync' }, // the connector its heading names (§13.4(3))
    { type: 'integration', id: 'int-b' },
    { type: 'product', slug: 'c' }, // source of integrations_as_target[0]
    { type: 'integration', id: 'int-c' },
    { type: 'product', slug: 'd' }, // source of integrations_as_connector[0]
    { type: 'product', slug: 'e' }, // target of integrations_as_connector[0]
  ],
  notFound: {
    kind: 'product',
    slug: 'procore',
    canonical: 'https://aecintegrations.com/products/procore',
  },
  // AECI-978 — this route IS the entity's canonical page, so it opts in to the
  // retired-slug 301 and the harness registers that suite.
  slugRedirect: { entity: 'product', pathSegment: 'products' },
});

describe('productDetailResolver — product-specific', () => {
  const setup = createSetup<ProductDetail>(productDetailResolver, 'slug', 'procore');
  beforeEach(() => TestBed.resetTestingModule());

  it('omits the vendor cache tag when the product has no vendor (AECI-115)', async () => {
    const product = buildProduct({ vendor: null });
    const ctx = createRequestContext(buildClient(async () => product));

    const { run } = setup({
      platform: 'server',
      ctx,
      responseInit: { status: 200 },
      request: new Request('https://aecintegrations.com/products/procore'),
      meta: { setEntityMeta: vi.fn(), setProductJsonLd: vi.fn() } as Partial<MetaService>,
    });

    await run();

    // No vendor link → no `vendor:*` tag (and no fabricated `vendor:unknown`).
    // This product has no embedded integrations either, so the list is empty.
    expect(ctx.embedded).toEqual([]);
  });

  it('tags every host and every extension the §13.3b sections render (AECI-710)', async () => {
    // Both directions render a product's name and logo, so each is an embedded
    // entity under CACHE_STRATEGY.md §3 rule 2. The host tag is also what purges
    // this page when the host is renamed; the extension tag is what purges a
    // host page that still lists an extension whose relation was dropped.
    const item = (slug: string) => ({ ...buildProduct(), slug, name: slug });
    const product = buildProduct({
      vendor: null,
      extension_of: [item('revit')],
      extensions: [item('augmenta'), item('ideatura')],
    });
    const ctx = createRequestContext(buildClient(async () => product));

    const { run } = setup({
      platform: 'server',
      ctx,
      responseInit: { status: 200 },
      request: new Request('https://aecintegrations.com/products/procore'),
      meta: { setEntityMeta: vi.fn(), setProductJsonLd: vi.fn() } as Partial<MetaService>,
    });

    await run();

    expect(ctx.embedded).toEqual([
      { type: 'product', slug: 'revit' },
      { type: 'product', slug: 'augmenta' },
      { type: 'product', slug: 'ideatura' },
    ]);
  });

  it('tags every similar product the page renders (AECI-1785)', async () => {
    // Each card renders that product's name and logo (CACHE_STRATEGY.md §3 rule 9).
    const item = (slug: string) => ({ ...buildProduct(), slug, name: slug });
    const product = buildProduct({
      vendor: null,
      related_products: [item('bluebeam'), item('plangrid')],
    });
    const ctx = createRequestContext(buildClient(async () => product));

    const { run } = setup({
      platform: 'server',
      ctx,
      responseInit: { status: 200 },
      request: new Request('https://aecintegrations.com/products/procore'),
      meta: { setEntityMeta: vi.fn(), setProductJsonLd: vi.fn() } as Partial<MetaService>,
    });

    await run();

    expect(ctx.embedded).toEqual([
      { type: 'product', slug: 'bluebeam' },
      { type: 'product', slug: 'plangrid' },
    ]);
  });

  it('does NOT tag the connector of a Convention-A edge, which renders no heading', async () => {
    // §13.2(a) keeps a self-referential powered edge in the DIRECT lane, so the
    // page never names the connector. Tagging on the raw FK instead of on the
    // routing decision would tag an entity that is not rendered — a tag the
    // §3 embedded-entity rule does not license, and one that makes every
    // Aquifer edit purge pages that never mention it.
    const aquifer = { id: 'v2', name: 'Aquifer', slug: 'aquifer', logo_url: null };
    const product = buildProduct({
      vendor: null,
      integrations_as_source: [
        {
          id: 'int-conv-a',
          name: 'Procore ↔ Aquifer',
          mechanism_kind: 'iPaaS',
          mechanism_name: null,
          direction: null,
          context_direction: null,
          source: { id: 's5', name: 'Procore', slug: 'procore', logo_url: null },
          target: aquifer,
          via: null,
          powered_by_product: aquifer, // the connector is also an ENDPOINT
          data_object_slugs: [],
          data_objects: [],
          partner_categories: [],
          agreement: null,
          created_at: '2024-01-01T00:00:00.000Z',
          updated_at: '2024-01-01T00:00:00.000Z',
        },
      ],
    });
    const ctx = createRequestContext(buildClient(async () => product));

    const { run } = setup({
      platform: 'server',
      ctx,
      responseInit: { status: 200 },
      request: new Request('https://aecintegrations.com/products/procore'),
      meta: { setEntityMeta: vi.fn(), setProductJsonLd: vi.fn() } as Partial<MetaService>,
    });

    await run();

    // The partner IS the connector here, so its slug appears exactly once — as
    // the partner link, not a second time as a group heading.
    expect(ctx.embedded).toEqual([
      { type: 'integration', id: 'int-conv-a' },
      { type: 'product', slug: 'aquifer' },
    ]);
  });

  it('adds no cache tag when a Convention-A edge is also in the raw powered list (AECI-2051)', async () => {
    // §13.4(2): on the connector's own page the API sends the edge in an endpoint
    // bucket AND in `integrations_as_connector`. The powered walk then pushes the
    // integration, the partner and the page product again. `buildCacheTags` keeps a
    // set, and the page product is already the response's own entity tag, so the
    // header is the same as it was with the edge in the endpoint bucket alone.
    const self = { id: 's5', name: 'Procore', slug: 'procore', logo_url: null };
    const adp = { id: 's6', name: 'ADP', slug: 'adp-workforce-now', logo_url: null };
    const powered = {
      id: 'int-conv-a',
      name: 'ADP ↔ Procore',
      mechanism_kind: 'iPaaS' as const,
      mechanism_name: null,
      direction: null,
      source: adp,
      target: self,
      via: null,
      data_object_slugs: [],
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z',
    };
    const endpointRow = {
      ...powered,
      context_direction: null,
      powered_by_product: self,
      data_objects: [],
      partner_categories: [],
      agreement: null,
    };
    const tagsFor = async (product: ProductDetail): Promise<string[]> => {
      TestBed.resetTestingModule();
      const ctx = createRequestContext(buildClient(async () => product));
      const { run } = setup({
        platform: 'server',
        ctx,
        responseInit: { status: 200 },
        request: new Request('https://aecintegrations.com/products/procore'),
        meta: { setEntityMeta: vi.fn(), setProductJsonLd: vi.fn() } as Partial<MetaService>,
      });
      await run();
      // The page's own entity tag, then every embedded one, as a set: what the header
      // builder emits.
      const tags = new Set(
        [{ type: 'product', slug: 'procore' }, ...ctx.embedded].map((e) => JSON.stringify(e)),
      );
      return [...tags].sort();
    };
    const base = {
      vendor: null,
      product_role: 'connector' as const,
      connector_kind: null,
      integrations_as_target: [endpointRow],
    };

    const withoutPowered = await tagsFor(buildProduct({ ...base, integrations_as_connector: [] }));
    const withPowered = await tagsFor(
      buildProduct({ ...base, integrations_as_connector: [powered] }),
    );

    expect(withPowered).toEqual(withoutPowered);
    expect(withPowered).toHaveLength(3);
  });

  it("tags each row's partner vendor, whose name the row prints (AECI-1720)", async () => {
    // A vendor rename purges `vendor:{slug}` only, so a page printing "by {vendor}"
    // must carry that tag. A partner with no vendor on record adds none.
    const row = (id: string, slug: string, vendorSlug: string | null) => ({
      id,
      name: `Procore ↔ ${slug}`,
      mechanism_kind: 'native' as const,
      mechanism_name: null,
      direction: null,
      context_direction: null,
      source: { id: 's1', name: 'Procore', slug: 'procore', logo_url: null },
      target: { id: `t-${slug}`, name: slug, slug, logo_url: null },
      via: null,
      powered_by_product: null,
      data_object_slugs: [],
      data_objects: [],
      partner_categories: [],
      partner_vendor_name: vendorSlug ? 'Some Vendor' : null,
      partner_vendor_slug: vendorSlug,
      agreement: null,
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z',
    });
    const product = buildProduct({
      vendor: null,
      integrations_as_source: [row('i1', 'sage', 'sage-group'), row('i2', 'bare', null)],
    });
    const ctx = createRequestContext(buildClient(async () => product));
    const { run } = setup({
      platform: 'server',
      ctx,
      responseInit: { status: 200 },
      request: new Request('https://aecintegrations.com/products/procore'),
      meta: { setEntityMeta: vi.fn(), setProductJsonLd: vi.fn() } as Partial<MetaService>,
    });

    await run();

    expect(ctx.embedded).toEqual([
      { type: 'integration', id: 'i1' },
      { type: 'product', slug: 'sage' },
      { type: 'vendor', slug: 'sage-group' },
      { type: 'integration', id: 'i2' },
      { type: 'product', slug: 'bare' },
    ]);
  });

  // AECI-518 — the second argument the shared harness deliberately does not
  // assert. The canonical is what gives the node a stable `@id`, and it is the
  // URI the product-PAIR page references in `about[]`; passing the wrong URL (or
  // dropping the argument) silently disconnects the entity graph rather than
  // failing anything.
  it('passes the canonical to setProductJsonLd so the node gets a stable @id', async () => {
    const product = buildProduct();
    const setProductJsonLd = vi.fn();
    const ctx = createRequestContext(buildClient(async () => product));

    const { run } = setup({
      platform: 'server',
      ctx,
      responseInit: { status: 200 },
      request: new Request('https://aecintegrations.com/products/procore'),
      meta: { setEntityMeta: vi.fn(), setProductJsonLd } as Partial<MetaService>,
    });

    await run();

    expect(setProductJsonLd).toHaveBeenCalledWith(
      product,
      'https://aecintegrations.com/products/procore',
    );
  });

  /**
   * Stage 1.5 Addendum C §13.6 (AECI-707) — the role-varied meta description.
   * Every role but `connector` keeps the Phase 2 §9.1 default (the entity's own
   * description); a connector page targets "«connector» for construction"-class
   * queries instead, which its vendor-written description almost never does.
   */
  const poweredEdge = (sourceSlug: string, targetSlug: string) => ({
    id: `int-${sourceSlug}-${targetSlug}`,
    name: `${sourceSlug} ↔ ${targetSlug}`,
    mechanism_kind: 'iPaaS' as const,
    mechanism_name: null,
    direction: null,
    source: { id: `s-${sourceSlug}`, name: sourceSlug, slug: sourceSlug, logo_url: null },
    target: { id: `t-${targetSlug}`, name: targetSlug, slug: targetSlug, logo_url: null },
    via: null,
    powered_by_product: null,
    data_object_slugs: [],
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
  });

  const resolvedDescription = async (product: ProductDetail): Promise<unknown> => {
    const setEntityMeta = vi.fn();
    const ctx = createRequestContext(buildClient(async () => product));
    const { run } = setup({
      platform: 'server',
      ctx,
      responseInit: { status: 200 },
      request: new Request('https://aecintegrations.com/products/procore'),
      meta: { setEntityMeta, setProductJsonLd: vi.fn() } as Partial<MetaService>,
    });
    await run();
    return setEntityMeta.mock.calls[0]![0].description;
  };

  it('gives a connector page a reach-shaped meta description', async () => {
    expect(
      await resolvedDescription(
        buildProduct({
          product_role: 'connector',
          connector_kind: null,
          integrations_as_connector: [poweredEdge('d', 'e'), poweredEdge('d', 'f')],
        }),
      ),
    ).toBe(
      'Procore connects 3 construction and AEC products. See the integrations it powers and reviews from the teams using them.',
    );
  });

  // AECI-2037: the variant names the kind. NULL keeps the sentence above.
  it.each([
    [
      'integration_platform',
      'Procore is an integration platform for 3 construction and AEC products. See the integrations it powers and reviews from the teams using them.',
    ],
    [
      'sync_service',
      'Procore is a Sync Service that syncs 3 construction and AEC products. See the integrations it delivers and reviews from the teams using them.',
    ],
  ] as const)('names the %s kind in the connector meta description', async (kind, text) => {
    expect(
      await resolvedDescription(
        buildProduct({
          product_role: 'connector',
          connector_kind: kind,
          integrations_as_connector: [poweredEdge('d', 'e'), poweredEdge('d', 'f')],
        }),
      ),
    ).toBe(text);
  });

  it('counts reach from the RAW edge list, so a Convention-A connector is not zero', () => {
    // §13.4(2) excludes these edges from the rendered section, but the page
    // product IS reaching those three products; the snippet must say so.
    return expect(
      resolvedDescription(
        buildProduct({
          product_role: 'connector',
          connector_kind: null,
          integrations_as_connector: [
            poweredEdge('d', 'procore'),
            poweredEdge('e', 'procore'),
            poweredEdge('f', 'procore'),
          ],
        }),
      ),
    ).resolves.toBe(
      'Procore connects 3 construction and AEC products. See the integrations it powers and reviews from the teams using them.',
    );
  });

  it('falls back to the product description for a connector with no reach', async () => {
    // Nothing to count, so the variant would assert less than the real
    // description does.
    expect(await resolvedDescription(buildProduct({ product_role: 'connector' }))).toBe(
      'Construction management platform.',
    );
  });

  it('leaves hybrid and application pages on the default description', async () => {
    for (const role of ['hybrid', 'application'] as const) {
      expect(
        await resolvedDescription(
          buildProduct({
            product_role: role,
            connector_kind: null,
            integrations_as_connector: [poweredEdge('d', 'e')],
          }),
        ),
      ).toBe('Construction management platform.');
      TestBed.resetTestingModule();
    }
  });
});

/**
 * The §9.1 description ladder (AECI-802). Each rung is asserted end-to-end
 * through the resolver rather than against the composer, because the ladder's
 * order is the behaviour and it lives in the resolver.
 */
describe('productDetailResolver — title and description (AECI-802)', () => {
  const setup = createSetup<ProductDetail>(productDetailResolver, 'slug', 'procore');
  const TRUST = 'Independent data, compiled and curated by AEC Integrations.';

  beforeEach(() => TestBed.resetTestingModule());

  async function metaFor(product: ProductDetail): Promise<SetEntityMetaInput> {
    const setEntityMeta = vi.fn();
    const { run } = setup({
      platform: 'server',
      ctx: createRequestContext(buildClient(async () => product)),
      responseInit: { status: 200 },
      request: new Request('https://aecintegrations.com/products/procore'),
      meta: { setEntityMeta, setProductJsonLd: vi.fn() } as Partial<MetaService>,
    });
    await run();
    expect(setEntityMeta).toHaveBeenCalledTimes(1);
    return setEntityMeta.mock.calls[0][0] as SetEntityMetaInput;
  }

  function partnerEdge(slug: string, name: string): ProductIntegrationItem {
    return {
      id: `int-${slug}`,
      name: `Procore to ${name}`,
      mechanism_kind: 'native',
      mechanism_name: null,
      direction: null,
      context_direction: null,
      source: { id: 'self', name: 'Procore', slug: 'procore', logo_url: null },
      target: { id: slug, name, slug, logo_url: null },
      via: null,
      powered_by_product: null,
      data_object_slugs: [],
      data_objects: [],
      partner_categories: [],
      agreement: null,
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z',
    };
  }

  it('titles the page with the intent modifier, not the bare product name', async () => {
    // The defect AECI-802 exists to fix: `<title>Procore · AEC Integrations</title>`
    // competes with procore.com for the query "procore" and wins nothing else.
    const meta = await metaFor(buildProduct());
    expect(meta.name).toBe('Procore integrations');
  });

  it('composes the description from integration data, not the vendor blurb', async () => {
    const product = buildProduct({
      integration_count: 5,
      description: 'Construction management platform.',
      integrations_as_source: [
        partnerEdge('xero', 'Xero'),
        partnerEdge('jobber', 'Jobber'),
        partnerEdge('quickbooks-online', 'QuickBooks Online'),
      ],
    });
    const meta = await metaFor(product);
    expect(meta.description).toBe(
      `Procore has 5 integrations in the AEC stack, including Jobber, QuickBooks Online and Xero. ${TRUST}`,
    );
    expect(meta.description).not.toContain('Construction management platform.');
  });

  it('uses the singular message id at a count of one', async () => {
    const product = buildProduct({
      integration_count: 1,
      integrations_as_source: [partnerEdge('xero', 'Xero')],
    });
    const meta = await metaFor(product);
    expect(meta.description).toBe(
      `Procore has 1 integration in the AEC stack, with Xero. ${TRUST}`,
    );
  });

  it('never claims verification, which no vendor holds today', async () => {
    // `/methodology` states AECi is the source of every claim on the site. A
    // snippet saying "vendor-verified" would contradict it on every indexed URL.
    const product = buildProduct({
      integration_count: 1,
      integrations_as_source: [partnerEdge('xero', 'Xero')],
    });
    const meta = await metaFor(product);
    expect(meta.description).not.toMatch(/verified/i);
  });

  it('keeps the connector variant ahead of the composed sentence (§13.6)', async () => {
    const product = buildProduct({
      product_role: 'connector',
      connector_kind: null,
      integration_count: 4,
      integrations_as_source: [partnerEdge('xero', 'Xero')],
      integrations_as_connector: [
        {
          id: 'powered-1',
          name: 'D to E',
          mechanism_kind: 'iPaaS',
          mechanism_name: null,
          direction: null,
          source: { id: 'd', name: 'D', slug: 'd', logo_url: null },
          target: { id: 'e', name: 'E', slug: 'e', logo_url: null },
          via: null,
          data_object_slugs: [],
          created_at: '2024-01-01T00:00:00.000Z',
          updated_at: '2024-01-01T00:00:00.000Z',
        },
      ],
    });
    const meta = await metaFor(product);
    expect(meta.description).toContain('connects 2 construction and AEC products');
  });

  it('falls back to the vendor blurb when the product has no integrations', async () => {
    const meta = await metaFor(buildProduct({ integration_count: 0 }));
    expect(meta.description).toBe('Construction management platform.');
  });

  it('falls back to the blurb when the count is non-zero but names nothing', async () => {
    // A drifted `integration_count`, or a connector whose count is all powered
    // edges. A sentence promising integrations it cannot name is worse than the
    // blurb it would replace.
    const meta = await metaFor(buildProduct({ integration_count: 3 }));
    expect(meta.description).toBe('Construction management platform.');
  });

  // AECI-2198 (ruling 3): rung 3 is `summary ?? description`.
  it('prefers the summary over the blurb when there are no integrations', async () => {
    const meta = await metaFor(
      buildProduct({
        integration_count: 0,
        summary: 'Run every jobsite on one platform.',
      }),
    );
    expect(meta.description).toBe('Run every jobsite on one platform.');
  });

  it('keeps the composed sentence above the summary', async () => {
    const meta = await metaFor(
      buildProduct({
        integration_count: 1,
        summary: 'Run every jobsite on one platform.',
        integrations_as_source: [partnerEdge('revit', 'Revit')],
      }),
    );
    expect(meta.description).toContain('Procore has 1 integration in the AEC stack, with Revit');
  });

  it('falls back to the description when AECi hid the summary', async () => {
    // The API masks a hidden value to null and names it in `under_review` (§11d.7).
    const meta = await metaFor(
      buildProduct({
        integration_count: 0,
        summary: null,
        under_review: ['summary'],
      }),
    );
    expect(meta.description).toBe('Construction management platform.');
  });

  it('returns null for the generic fallback only when there is nothing at all', async () => {
    const meta = await metaFor(buildProduct({ integration_count: 0, description: null }));
    expect(meta.description).toBeNull();
  });

  // AECI-1618, ruled 2026-11-06: a share card carries no "not affiliated" wording, so an
  // unclaimed listing's card falls back to the site default image.
  it('shares the product logo while the listing is claimed', async () => {
    const meta = await metaFor(buildProduct({ claim_status: 'claimed' }));
    expect(meta.ogImage).toBe('https://example.com/procore.png');
  });

  it('shares the site default, not the logo, on an unclaimed listing', async () => {
    const meta = await metaFor(buildProduct({ claim_status: 'unclaimed' }));
    expect(meta.ogImage).toBeUndefined();
  });
});

// AECI-2344 (`STAGE_1_5_SPEC.md` §14.11, §14.12(a)): the module relation's cache tags, and
// the meta description that must not count a shared row.
describe('productDetailResolver — the module relation (AECI-2344)', () => {
  const setup = createSetup<ProductDetail>(productDetailResolver, 'slug', 'procore');
  beforeEach(() => TestBed.resetTestingModule());

  const link = (slug: string) => ({ id: `id-${slug}`, name: slug, slug, logo_url: null });
  const sharedRow = (id: string, filedOn: string, partner: string, vendorSlug: string | null) => ({
    id,
    name: `${filedOn} ↔ ${partner}`,
    mechanism_kind: 'native' as const,
    mechanism_name: null,
    direction: null,
    context_direction: null,
    source: link(partner),
    target: link(filedOn),
    via: null,
    powered_by_product: null,
    data_object_slugs: ['photos'],
    data_objects: [{ slug: 'photos', name: 'Photos' }],
    partner_categories: [],
    partner_vendor_name: vendorSlug ? 'Vendor' : null,
    partner_vendor_slug: vendorSlug,
    agreement: null,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
    filed_on: link(filedOn),
  });

  async function run(product: ProductDetail) {
    const ctx = createRequestContext(buildClient(async () => product));
    const setEntityMeta = vi.fn();
    const { run: go } = setup({
      platform: 'server',
      ctx,
      responseInit: { status: 200 },
      request: new Request('https://aecintegrations.com/products/procore'),
      meta: { setEntityMeta, setProductJsonLd: vi.fn() } as Partial<MetaService>,
    });
    await go();
    return {
      ctx,
      description: (setEntityMeta.mock.calls[0]![0] as SetEntityMetaInput).description,
    };
  }

  it('tags the platform, every sibling and every shared row with its partner and vendor', async () => {
    const { ctx } = await run(
      buildProduct({
        vendor: null,
        module_of: { ...buildProduct(), slug: 'keystone', name: 'Keystone' },
        sibling_module_slugs: ['keystone-financials'],
        integrations_through_platform: [
          sharedRow('s1', 'keystone', 'sitecam', 'fieldware'),
          sharedRow('s2', 'keystone-financials', 'closeout', null),
        ],
      }),
    );
    expect(ctx.embedded).toEqual([
      { type: 'product', slug: 'keystone' },
      { type: 'product', slug: 'keystone-financials' },
      { type: 'integration', id: 's1' },
      { type: 'product', slug: 'keystone' },
      { type: 'product', slug: 'sitecam' },
      { type: 'vendor', slug: 'fieldware' },
      { type: 'integration', id: 's2' },
      { type: 'product', slug: 'keystone-financials' },
      { type: 'product', slug: 'closeout' },
    ]);
  });

  it('tags the connector of a connector endpoint row as its partner (AECI-2406)', async () => {
    // Keystone → DataBlend, powered by DataBlend (Convention A): the connector is the
    // partner, so its product tag and its vendor's tag carry the page.
    const row = {
      ...sharedRow('s1', 'datablend', 'keystone', 'datablend-inc'),
      mechanism_kind: 'iPaaS' as const,
      powered_by_product: link('datablend'),
      filed_on: link('keystone'),
    };
    const { ctx } = await run(
      buildProduct({
        vendor: null,
        module_of: { ...buildProduct(), slug: 'keystone', name: 'Keystone' },
        integrations_through_platform: [row],
      }),
    );
    expect(ctx.embedded).toEqual([
      { type: 'product', slug: 'keystone' },
      { type: 'integration', id: 's1' },
      { type: 'product', slug: 'keystone' },
      { type: 'product', slug: 'datablend' },
      { type: 'vendor', slug: 'datablend-inc' },
    ]);
  });

  it('tags the connector a connector-delivered pair is grouped under (AECI-2407)', async () => {
    // FieldSnap → Keystone by RelaySync: the lane's "Via RelaySync" group names and links
    // the connector, so its product tag carries the page, as on a Via lane.
    const row = {
      ...sharedRow('s1', 'fieldsnap', 'keystone', 'fieldware'),
      via: link('relaysync'),
      filed_on: link('keystone'),
    };
    const { ctx } = await run(
      buildProduct({
        vendor: null,
        module_of: { ...buildProduct(), slug: 'keystone', name: 'Keystone' },
        integrations_through_platform: [row],
      }),
    );
    expect(ctx.embedded).toEqual([
      { type: 'product', slug: 'keystone' },
      { type: 'integration', id: 's1' },
      { type: 'product', slug: 'keystone' },
      { type: 'product', slug: 'fieldsnap' },
      { type: 'vendor', slug: 'fieldware' },
      { type: 'product', slug: 'relaysync' },
    ]);
  });

  it('tags every "Products on" tile on a platform page', async () => {
    const tile = (slug: string) => ({ ...buildProduct(), slug, name: slug });
    const { ctx } = await run(
      buildProduct({
        vendor: null,
        modules: [tile('keystone-financials'), tile('keystone-quality')],
      }),
    );
    expect(ctx.embedded).toEqual([
      { type: 'product', slug: 'keystone-financials' },
      { type: 'product', slug: 'keystone-quality' },
    ]);
  });

  it('never counts or names a shared row in the meta description (§14.11)', async () => {
    const product = buildProduct({
      integration_count: 0,
      integrations_as_source: [],
      integrations_as_target: [],
      summary: null,
      description: 'Inspections on Keystone.',
      module_of: { ...buildProduct(), slug: 'keystone', name: 'Keystone' },
      integrations_through_platform: [sharedRow('s1', 'keystone', 'sitecam', null)],
    });
    const { description } = await run(product);
    expect(description).toBe('Inspections on Keystone.');
    expect(description).not.toContain('sitecam');
  });
});
