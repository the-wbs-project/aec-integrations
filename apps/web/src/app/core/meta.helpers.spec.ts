import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type {
  ProductDetail,
  ProductIntegrationItem,
  ProductLink,
  ProductListItem,
  VendorDetail,
} from '@aeci/shared';

import {
  CANONICAL_QUERY_ALLOWLIST,
  DEFAULT_OG_IMAGE,
  HOME_OG_IMAGE,
  META_DESCRIPTION_MAX,
  META_DESCRIPTION_MAX_NAMES,
  SITE_ALTERNATE_NAMES,
  SITE_NAME,
  TITLE_MAX_LENGTH,
  buildOgTags,
  buildPairBreadcrumbLd,
  buildPairJsonLd,
  buildProductJsonLd,
  buildSiteOrganizationLd,
  buildVendorJsonLd,
  buildWebSiteJsonLd,
  composeEntityDescription,
  type PairSubjectLd,
  fitTitle,
  formatNameList,
  integrationPartnerNames,
  resolveOgImage,
  isBrowseKind,
  ogLocaleFor,
  ogTypeForKind,
  originOf,
  productLdId,
  stripQueryParams,
  stripQueryParamsExcept,
  truncateAtWordBoundary,
  vendorProductNames,
} from './meta.helpers';

/** A pair endpoint (`ProductListItem`, not `ProductDetail`). Defaults to Revit. */
function makePairProduct(overrides: Partial<PairSubjectLd> = {}): PairSubjectLd {
  const base: PairSubjectLd = {
    claim_status: 'claimed',
    id: '00000000-0000-0000-0000-000000000001',
    slug: 'revit',
    name: 'Revit',
    logo_url: 'https://cdn.example/revit.png',
    product_role: 'application',
    connector_kind: null,
    vendor: {
      id: '00000000-0000-0000-0000-0000000000a0',
      slug: 'autodesk',
      name: 'Autodesk',
      logo_url: 'https://cdn.example/autodesk.png',
    },
    integration_count: 12,
    review_count: 4,
    rating_overall_avg: 4.2,
    rating_onboarding_avg: 3.9,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-06-01T00:00:00.000Z',
  };
  return { ...base, ...overrides };
}

describe('truncateAtWordBoundary', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['empty string', ''],
    ['whitespace only', '   \n\t  '],
  ])('returns empty string for %s', (_label, input) => {
    expect(truncateAtWordBoundary(input)).toBe('');
  });

  it('passes short strings through unchanged', () => {
    expect(truncateAtWordBoundary('A summary.')).toBe('A summary.');
  });

  it('collapses internal whitespace', () => {
    expect(truncateAtWordBoundary('a  b\n\tc')).toBe('a b c');
  });

  it('passes strings of exactly max length through', () => {
    const exact = 'a'.repeat(META_DESCRIPTION_MAX);
    expect(truncateAtWordBoundary(exact)).toBe(exact);
    expect(truncateAtWordBoundary(exact).length).toBe(META_DESCRIPTION_MAX);
  });

  it('truncates at the last word boundary and appends an ellipsis', () => {
    // 5-char words separated by spaces: "aaaaa bbbbb ccccc ddddd …"
    // Build a string > 155 chars where word boundaries are predictable.
    const word = 'word ';
    const long = word.repeat(40).trim(); // 199 chars, plenty over 155
    const out = truncateAtWordBoundary(long);
    expect(out.endsWith('…')).toBe(true);
    expect(out.length).toBeLessThanOrEqual(META_DESCRIPTION_MAX);
    // No mid-word cut: the slice before the ellipsis must be whole "word" tokens.
    const body = out.slice(0, -1).trim();
    expect(body.split(' ').every((tok) => tok === 'word')).toBe(true);
  });

  it('hard-cuts when a single token exceeds max', () => {
    const giant = 'x'.repeat(META_DESCRIPTION_MAX + 50);
    const out = truncateAtWordBoundary(giant);
    expect(out.length).toBe(META_DESCRIPTION_MAX);
    expect(out.endsWith('…')).toBe(true);
    expect(out.slice(0, -1)).toBe('x'.repeat(META_DESCRIPTION_MAX - 1));
  });

  it('respects a custom max', () => {
    expect(truncateAtWordBoundary('one two three four five', 10)).toBe('one two…');
  });
});

describe('stripQueryParams', () => {
  it.each([
    [
      'https://aecintegrations.com/products/foo?utm_source=x',
      'https://aecintegrations.com/products/foo',
    ],
    [
      'https://aecintegrations.com/products/foo?utm_source=x&utm_medium=y#section',
      'https://aecintegrations.com/products/foo',
    ],
    ['https://aecintegrations.com/products/foo', 'https://aecintegrations.com/products/foo'],
    ['https://aecintegrations.com/', 'https://aecintegrations.com/'],
    // AECI-143 — facet filters are query params, so a filtered listing/browse URL
    // canonicalizes to its unfiltered base (§20.6).
    [
      'https://aecintegrations.com/products?category_id=abc&page=2',
      'https://aecintegrations.com/products',
    ],
    [
      'https://aecintegrations.com/categories/structural?audience_id=a',
      'https://aecintegrations.com/categories/structural',
    ],
  ])('strips %s → %s', (input, expected) => {
    expect(stripQueryParams(input)).toBe(expected);
  });

  it('returns input unchanged on parse failure', () => {
    expect(stripQueryParams('not a url')).toBe('not a url');
  });
});

// ── AECI-803 — the paginated-listing canonical ──────────────────────────────
// `stripQueryParams` above still governs every OTHER canonical path (404, /search,
// static pages, the JSON-LD @id). This allowlist variant governs `setEntityMeta`
// alone, so that `/products?page=2` can self-canonicalise instead of declaring
// itself a duplicate of page 1. Spec: STAGE_1_PHASE_2_SPEC.md §9.1a.

describe('CANONICAL_QUERY_ALLOWLIST', () => {
  it('contains page and nothing else', () => {
    // Pinned rather than merely asserted non-empty: adding a param here also
    // requires adding it to LISTING_CACHE_KEY_PARAMS in core/listing-cache-key-params.ts, or two
    // URLs differing only in that param share an edge entry and one canonical.
    expect([...CANONICAL_QUERY_ALLOWLIST]).toEqual(['page']);
  });
});

describe('stripQueryParamsExcept', () => {
  it.each([
    // The whole point: `page` survives, so page 2 self-references.
    ['https://aecintegrations.com/products?page=2', 'https://aecintegrations.com/products?page=2'],
    // Facets are stripped even alongside an allowed param. Facet controls emit no
    // `href`, so those URLs are not crawlable and must not be canonical targets.
    [
      'https://aecintegrations.com/products?category_id=abc&page=2',
      'https://aecintegrations.com/products?page=2',
    ],
    // Same for sort: the control is a <select>, so nothing links to this URL.
    [
      'https://aecintegrations.com/products?sort=name&page=2',
      'https://aecintegrations.com/products?page=2',
    ],
    // utm_* is absent from LISTING_CACHE_KEY_PARAMS, so `?utm_source=x&page=2`
    // SHARES an edge entry with `?page=2`. Both must emit the same canonical.
    [
      'https://aecintegrations.com/products?utm_source=x&page=2',
      'https://aecintegrations.com/products?page=2',
    ],
    ['https://aecintegrations.com/products?utm_source=x', 'https://aecintegrations.com/products'],
    // The email link tag (AECI-1209): `n` is unique per send, and it shares an edge
    // entry with the untagged URL, so the canonical must drop it with both utm params.
    [
      'https://aecintegrations.com/products?page=2&utm_source=email&utm_campaign=claim-approved&n=42',
      'https://aecintegrations.com/products?page=2',
    ],
    [
      'https://aecintegrations.com/products/foo/integrations/bar?utm_source=email&utm_campaign=attestation-digest&n=42',
      'https://aecintegrations.com/products/foo/integrations/bar',
    ],
    ['https://aecintegrations.com/vendor?n=42', 'https://aecintegrations.com/vendor'],
    // Fragments always go, allowed param or not.
    [
      'https://aecintegrations.com/categories/structural?page=3#grid',
      'https://aecintegrations.com/categories/structural?page=3',
    ],
    // A detail canonical is untouched, which is what keeps detail/pair routes
    // identical to their pre-AECI-803 behaviour.
    ['https://aecintegrations.com/products/foo', 'https://aecintegrations.com/products/foo'],
  ])('keeps only the allowlist: %s → %s', (input, expected) => {
    expect(stripQueryParamsExcept(input, CANONICAL_QUERY_ALLOWLIST)).toBe(expected);
  });

  it('normalizes param order to the allowlist, not the input', () => {
    const keep = new Set(['page', 'sort']);
    expect(stripQueryParamsExcept('https://aecintegrations.com/p?sort=name&page=2', keep)).toBe(
      'https://aecintegrations.com/p?page=2&sort=name',
    );
  });

  it('strips everything when the allowlist is empty', () => {
    expect(stripQueryParamsExcept('https://aecintegrations.com/products?page=2', new Set())).toBe(
      'https://aecintegrations.com/products',
    );
  });

  it('returns input unchanged on parse failure', () => {
    expect(stripQueryParamsExcept('not a url', CANONICAL_QUERY_ALLOWLIST)).toBe('not a url');
  });
});

describe('originOf', () => {
  it.each([
    ['https://aecintegrations.com/', 'https://aecintegrations.com'],
    ['https://aecintegrations.com', 'https://aecintegrations.com'],
    [
      'https://staging.aecintegrations.com/products/revit?q=1',
      'https://staging.aecintegrations.com',
    ],
    ['http://localhost:8788/', 'http://localhost:8788'],
  ])('extracts the origin of %s', (input, expected) => {
    expect(originOf(input)).toBe(expected);
  });

  it('returns input unchanged on parse failure', () => {
    expect(originOf('not a url')).toBe('not a url');
  });
});

describe('fitTitle', () => {
  const suffix = ' · AEC Integrations';

  it('composes detail titles', () => {
    expect(fitTitle('Revit', suffix)).toBe('Revit · AEC Integrations');
  });

  it('composes browse titles', () => {
    expect(fitTitle('Scheduling tools', suffix)).toBe('Scheduling tools · AEC Integrations');
  });

  it('does not strip or normalise the name', () => {
    expect(fitTitle('  Padded  ', '')).toBe('  Padded  ');
  });

  it('budgets 60 characters', () => {
    expect(TITLE_MAX_LENGTH).toBe(60);
  });

  // Rung 1 to rung 2: the brand goes first.
  it('keeps the suffix at exactly TITLE_MAX_LENGTH and drops it one over', () => {
    const at = 'x'.repeat(TITLE_MAX_LENGTH - suffix.length);
    expect(fitTitle(at, suffix)).toHaveLength(TITLE_MAX_LENGTH);
    const over = 'x'.repeat(TITLE_MAX_LENGTH - suffix.length + 1);
    expect(fitTitle(over, suffix)).toBe(over);
  });

  it('prefers the full name over any shorter wording once the suffix is gone', () => {
    const name = 'Procore Project Management and Trimble Connect integrations';
    expect(fitTitle(name, suffix, ['shorter'])).toBe(name);
  });

  // Rung 3: the caller's shorter wordings, in order.
  it('takes the first shorter wording that fits', () => {
    const name = 'Arcoro Workforce Management and Procore Project Management integrations';
    expect(
      fitTitle(name, suffix, [
        'Arcoro Workforce Management + Procore integration',
        'Arcoro Workforce Management + Procore',
      ]),
    ).toBe('Arcoro Workforce Management + Procore integration');
  });

  it('falls through to the second shorter wording when the first is over budget', () => {
    const name = 'Arcoro Workforce Management and Procore Project Management integrations';
    expect(
      fitTitle(name, suffix, [
        'Arcoro Workforce Management + Procore Project Management integration',
        'Arcoro Workforce Management + Procore Project Management',
      ]),
    ).toBe('Arcoro Workforce Management + Procore Project Management');
  });

  // Rung 4: nothing fits, so the shortest wording goes out whole.
  it('emits the last wording whole, never cut, when every rung is over budget', () => {
    const last = 'z'.repeat(TITLE_MAX_LENGTH + 5);
    expect(fitTitle(`${last} integrations`, suffix, [last])).toBe(last);
  });

  it('returns an over-long name whole when there are no shorter wordings', () => {
    const name = 'y'.repeat(TITLE_MAX_LENGTH + 5);
    expect(fitTitle(name, suffix)).toBe(name);
  });

  it('honours an explicit max', () => {
    expect(fitTitle('Revit', suffix, [], 10)).toBe('Revit');
  });

  // Every surface template the resolvers and MetaService compose, with long
  // product names from the live catalog (review app, 2026-11-09). The vendor
  // and browse rows are illustrative; the vendor template is also run over the
  // product names, which are longer than any company name. These mirror the
  // `$localize` source strings; a template that grows past the budget without
  // a shorter rung fails here. The pair rungs are the ones the issue exists for.
  describe('realistic long names (AECI-1055)', () => {
    const LONG_PRODUCTS = [
      'Arcoro Workforce Management',
      'Procore Project Management',
      'Causeway Project Accounting',
      'Be.Smart Connector for Autodesk Forma and Bluebeam',
      'Box (Two Way Sync - Documents & Photos) by SyncEzy',
      // 61 characters on its own: over budget before any wording is added.
      'BIMLauncher Connector for Autodesk Construction Cloud/BIM 360',
    ];
    const LONG_VENDORS = ['Bentley Systems, Incorporated'];
    const LONG_TERMS = ['Construction Management and Project Controls'];

    const pairTitle = (c: string, o: string): string =>
      fitTitle(`${c} and ${o} integrations`, suffix, [`${c} + ${o} integration`, `${c} + ${o}`]);

    const pairs = LONG_PRODUCTS.flatMap((c) =>
      LONG_PRODUCTS.filter((o) => o !== c).map((o) => [c, o] as const),
    );

    it.each(pairs)('pair %s / %s fits unless the two names alone do not', (c, o) => {
      const title = pairTitle(c, o);
      // Both product names are always present, whole.
      expect(title).toContain(c);
      expect(title).toContain(o);
      if (`${c} + ${o}`.length <= TITLE_MAX_LENGTH) {
        expect(title.length).toBeLessThanOrEqual(TITLE_MAX_LENGTH);
      } else {
        expect(title).toBe(`${c} + ${o}`);
      }
    });

    it('lands the issue example on the bare-names rung', () => {
      expect(pairTitle('Arcoro Workforce Management', 'Procore Project Management')).toBe(
        'Arcoro Workforce Management + Procore Project Management',
      );
    });

    it.each(LONG_PRODUCTS)('product %s fits unless its name alone does not', (name) => {
      const title = fitTitle(`${name} integrations`, suffix, [name]);
      expect(title).toContain(name);
      if (name.length <= TITLE_MAX_LENGTH)
        expect(title.length).toBeLessThanOrEqual(TITLE_MAX_LENGTH);
      else expect(title).toBe(name);
    });

    it.each([...LONG_VENDORS, ...LONG_PRODUCTS])(
      'vendor %s fits unless its name alone does not',
      (name) => {
        const title = fitTitle(`${name} products and integrations`, suffix, [
          `${name} integrations`,
          name,
        ]);
        expect(title).toContain(name);
        if (name.length <= TITLE_MAX_LENGTH)
          expect(title.length).toBeLessThanOrEqual(TITLE_MAX_LENGTH);
        else expect(title).toBe(name);
      },
    );

    it.each(LONG_TERMS)('browse term %s fits', (term) => {
      const title = fitTitle(`${term} tools`, suffix, [term]);
      expect(title.length).toBeLessThanOrEqual(TITLE_MAX_LENGTH);
      expect(title).toContain(term);
    });
  });
});

describe('buildOgTags', () => {
  const input = {
    title: 'Revit · AEC Integrations',
    description: 'A BIM authoring tool used across the AEC industry.',
    url: 'https://aecintegrations.com/products/revit',
    type: 'article',
    image: 'https://aecintegrations.com/branding/monogram-light.svg',
    locale: 'en-US',
  };

  it('emits every required OG property', () => {
    const tags = buildOgTags(input);
    const properties = tags.flatMap((t) => ('property' in t ? [t.property] : []));
    expect(properties).toEqual(
      expect.arrayContaining([
        'og:title',
        'og:description',
        'og:url',
        'og:type',
        'og:image',
        'og:locale',
      ]),
    );
  });

  it('emits the full Twitter card siblings', () => {
    const tags = buildOgTags(input);
    const names = tags.flatMap((t) => ('name' in t ? [t.name] : []));
    expect(names).toEqual(
      expect.arrayContaining([
        'twitter:card',
        'twitter:title',
        'twitter:description',
        'twitter:image',
      ]),
    );
    const card = tags.find((t) => 'name' in t && t.name === 'twitter:card');
    expect(card).toEqual({ name: 'twitter:card', content: 'summary_large_image' });
  });

  it('binds content to the input', () => {
    const tags = buildOgTags(input);
    const get = (key: 'property' | 'name', val: string): string | undefined =>
      tags.find((t) => key in t && (t as Record<string, string>)[key] === val)?.content;
    expect(get('property', 'og:title')).toBe(input.title);
    expect(get('property', 'og:description')).toBe(input.description);
    expect(get('property', 'og:url')).toBe(input.url);
    expect(get('property', 'og:image')).toBe(input.image);
    expect(get('name', 'twitter:image')).toBe(input.image);
    expect(get('property', 'og:locale')).toBe('en_US');
  });

  it('does not emit og:site_name (static in index.html) or a twitter:site placeholder', () => {
    const tags = buildOgTags(input);
    const keys = tags.map((t) => ('property' in t ? t.property : t.name));
    expect(keys).not.toContain('og:site_name');
    expect(keys).not.toContain('twitter:site');
  });
});

describe('ogLocaleFor', () => {
  it.each([
    ['en-US', 'en_US'],
    ['fr', 'fr'],
    ['zh-Hant-TW', 'zh_TW'],
    ['es-419', 'es_419'],
    ['pt_br', 'pt_BR'],
  ])('maps %s to %s', (localeId, expected) => {
    expect(ogLocaleFor(localeId)).toBe(expected);
  });
});

describe('index.html og:site_name', () => {
  it('carries the static og:site_name, identical to SITE_NAME', () => {
    const html = readFileSync(join(__dirname, '..', '..', 'index.html'), 'utf8');
    const match = html.match(/<meta\s+property="og:site_name"\s+content="([^"]*)"/);
    expect(match?.[1]).toBe(SITE_NAME);
  });
});

describe('DEFAULT_OG_IMAGE', () => {
  it('points at the rendered PNG default card, not the SVG monogram (AECI-783)', () => {
    expect(DEFAULT_OG_IMAGE).toBe('/branding/default-og.png');
  });
});

describe('resolveOgImage (AECI-783)', () => {
  const origin = 'https://www.aecintegrations.com';
  const fallback = `${origin}/branding/default-og.png`;

  it.each([
    ['no image', undefined, fallback],
    ['an empty string', '', fallback],
    ['a site-relative card', '/branding/home-og.png', `${origin}/branding/home-og.png`],
    ['an uploaded logo', '/api/logos/abc123', `${origin}/api/logos/abc123`],
    ['an absolute PNG', 'https://cdn.example/logo.png', 'https://cdn.example/logo.png'],
    ['a protocol-relative URL', '//cdn.example/logo.png', 'https://cdn.example/logo.png'],
    ['an absolute SVG', 'https://cdn.example/logo.svg', fallback],
    ['an SVG with a query and upper case', 'https://cdn.example/LOGO.SVG?v=2', fallback],
    ['a relative SVG', '/branding/monogram-light.svg', fallback],
    ['a data URL', 'data:image/png;base64,AAAA', fallback],
    ['a bare relative path', 'logo.png', fallback],
  ])('resolves %s', (_label, image, expected) => {
    expect(resolveOgImage(image, origin)).toBe(expected);
  });

  it('never returns a relative or SVG image', () => {
    for (const image of [undefined, '/x.svg', 'x.svg', '//h/x.SVG', '/x.png', 'ftp://h/x.png']) {
      const out = resolveOgImage(image, origin);
      expect(out).toMatch(/^https?:\/\//);
      expect(out.toLowerCase()).not.toMatch(/\.svg(\?|$)/);
    }
  });
});

describe('HOME_OG_IMAGE', () => {
  it('points at the dedicated rendered home share card (not the monogram)', () => {
    expect(HOME_OG_IMAGE).toBe('/branding/home-og.png');
    expect(HOME_OG_IMAGE).not.toBe(DEFAULT_OG_IMAGE);
  });
});

describe('buildProductJsonLd', () => {
  function makeProduct(overrides: Partial<ProductDetail> = {}): ProductDetail {
    const base: ProductDetail = {
      id: '00000000-0000-0000-0000-000000000001',
      slug: 'revit',
      name: 'Revit',
      logo_url: 'https://cdn.example/revit.png',
      product_role: 'application',
      connector_kind: null,
      vendor: {
        id: '00000000-0000-0000-0000-0000000000a0',
        slug: 'autodesk',
        name: 'Autodesk',
        logo_url: 'https://cdn.example/autodesk.png',
      },
      vendor_facts: { company_size: null, ownership_type: null },
      claim_status: 'claimed',
      integration_count: 12,
      review_count: 4,
      rating_overall_avg: 4.2,
      rating_onboarding_avg: 3.9,
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-06-01T00:00:00.000Z',
      summary: null,
      description: 'BIM authoring tool for architects and engineers.',
      website: 'https://www.autodesk.com/products/revit',
      tool_integrations_url: null,
      api_docs_url: null,
      categories: [
        { id: 'c1', name: 'BIM Authoring', slug: 'bim-authoring' },
        { id: 'c2', name: 'Design', slug: 'design' },
      ],
      audiences: [{ id: 'd1', name: 'Architecture', slug: 'architecture' }],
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
      maintenance: { maintained_by: 'aeci', last_reviewed_at: null },
    };
    return { ...base, ...overrides };
  }

  const PRODUCT_CANONICAL = 'https://www.aecintegrations.com/products/revit';

  it('produces the canonical SoftwareApplication shape', () => {
    const ld = buildProductJsonLd(makeProduct(), PRODUCT_CANONICAL);
    expect(ld).toEqual({
      '@context': 'https://schema.org',
      '@type': 'SoftwareApplication',
      '@id': 'https://www.aecintegrations.com/products/revit#product',
      name: 'Revit',
      description: 'BIM authoring tool for architects and engineers.',
      url: 'https://www.autodesk.com/products/revit',
      applicationCategory: 'BIM Authoring',
      applicationSubCategory: 'Architecture',
    });
  });

  it('omits offers entirely (deferred to AECI-68)', () => {
    const ld = buildProductJsonLd(makeProduct(), PRODUCT_CANONICAL);
    expect(ld).not.toHaveProperty('offers');
  });

  it('omits null / empty source fields, but never @id', () => {
    const ld = buildProductJsonLd(
      makeProduct({
        description: null,
        website: null,
        categories: [],
        audiences: [],
      }),
      PRODUCT_CANONICAL,
    );
    expect(ld).toEqual({
      '@context': 'https://schema.org',
      '@type': 'SoftwareApplication',
      '@id': 'https://www.aecintegrations.com/products/revit#product',
      name: 'Revit',
    });
    expect(ld).not.toHaveProperty('description');
    expect(ld).not.toHaveProperty('url');
    expect(ld).not.toHaveProperty('applicationCategory');
    expect(ld).not.toHaveProperty('applicationSubCategory');
  });

  // The whole point of the AECI-518 `@id`: the node this page publishes and the
  // node the pair page references must be ONE entity. If these two ever drift,
  // the `about[]` reference dangles and the entity graph silently comes apart.
  it('publishes the same @id the pair page references in about[]', () => {
    const ld = buildProductJsonLd(makeProduct(), PRODUCT_CANONICAL);
    const pair = buildPairJsonLd({
      canonical: 'https://www.aecintegrations.com/products/procore/integrations/revit',
      origin: 'https://www.aecintegrations.com',
      name: 'Procore and Revit integrations',
      description: 'How Procore and Revit exchange data.',
      context: makePairProduct({ slug: 'procore', name: 'Procore' }),
      other: makePairProduct(),
    });
    expect(pair.about[1]['@id']).toBe(ld['@id']);
  });

  // The canonical is self-referential against the SERVING origin (ADR 0011), so
  // a preview / staging host must produce host-matched ids rather than baking in
  // the apex.
  it('derives @id from the serving origin, not a hardcoded host', () => {
    const ld = buildProductJsonLd(
      makeProduct(),
      'https://staging.aecintegrations.com/products/revit',
    );
    expect(ld['@id']).toBe('https://staging.aecintegrations.com/products/revit#product');
  });
});

describe('buildVendorJsonLd', () => {
  const SOURCED = {
    set_by: 'aeci' as const,
    date: '2026-11-01T00:00:00.000Z',
    url: 'https://www.autodesk.com/company',
  };
  function makeVendor(overrides: Partial<VendorDetail> = {}): VendorDetail {
    const base: VendorDetail = {
      id: '00000000-0000-0000-0000-0000000000a0',
      slug: 'autodesk',
      company_name: 'Autodesk',
      logo_url: 'https://cdn.example/autodesk.png',
      product_count: 8,
      integration_count: 30,
      review_count: 10,
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-06-01T00:00:00.000Z',
      description: 'Software for designers, engineers, and builders.',
      website: 'https://www.autodesk.com',
      claim_status: 'claimed',
      linkedin_url: null,
      x_url: null,
      facebook_url: null,
      instagram_url: null,
      youtube_url: null,
      headquarters: 'San Francisco, CA, USA',
      founded_year: 1982,
      products: [],
      maintenance: { maintained_by: 'aeci', last_reviewed_at: null },
      company_facts: {
        headquarters: { value: 'San Francisco, CA, USA', source: SOURCED },
        founded_year: { value: 1982, source: SOURCED },
        company_size: null,
        ownership_type: null,
        parent_company: null,
        funding_stage: null,
      },
    };
    return { ...base, ...overrides };
  }

  it('produces the canonical Organization shape', () => {
    const ld = buildVendorJsonLd(makeVendor());
    expect(ld).toEqual({
      '@context': 'https://schema.org',
      '@type': 'Organization',
      name: 'Autodesk',
      url: 'https://www.autodesk.com',
      logo: 'https://cdn.example/autodesk.png',
      foundingDate: '1982',
      address: 'San Francisco, CA, USA',
    });
  });

  // AECI-1618, ruled 2026-11-06: structured data carries no "not affiliated" wording,
  // so an unclaimed listing's Organization node drops the logo.
  it('keeps the logo on a claimed listing', () => {
    const ld = buildVendorJsonLd(makeVendor({ claim_status: 'claimed' }));
    expect(ld.logo).toBe('https://cdn.example/autodesk.png');
  });

  it('drops the logo on an unclaimed listing', () => {
    const ld = buildVendorJsonLd(makeVendor({ claim_status: 'unclaimed' }));
    expect(ld).not.toHaveProperty('logo');
    expect(ld.name).toBe('Autodesk');
  });

  it('stringifies founded_year for schema.org foundingDate (YYYY)', () => {
    const base = makeVendor();
    const ld = buildVendorJsonLd(
      makeVendor({
        company_facts: { ...base.company_facts, founded_year: { value: 1999, source: SOURCED } },
      }),
    );
    expect(ld.foundingDate).toBe('1999');
    expect(typeof ld.foundingDate).toBe('string');
  });

  it('omits null source fields', () => {
    const ld = buildVendorJsonLd(
      makeVendor({
        website: null,
        logo_url: null,
        company_facts: {
          ...makeVendor().company_facts,
          headquarters: null,
          founded_year: null,
        },
      }),
    );
    expect(ld).toEqual({
      '@context': 'https://schema.org',
      '@type': 'Organization',
      name: 'Autodesk',
    });
    expect(ld).not.toHaveProperty('url');
    expect(ld).not.toHaveProperty('logo');
    expect(ld).not.toHaveProperty('address');
    expect(ld).not.toHaveProperty('foundingDate');
  });
});

// AECI-1635 (§6.23): JSON-LD shows what the Company facts panel shows, never the raw
// top-level fields. The API nulls a fact no visitor may see, such as an unsourced value
// on a vendor that does not own its record.
describe('buildVendorJsonLd and the company-facts display rule', () => {
  const base = (): VendorDetail =>
    ({
      id: '00000000-0000-0000-0000-0000000000a1',
      slug: 'acme',
      company_name: 'Acme',
      logo_url: null,
      claim_status: 'unclaimed',
      website: null,
      headquarters: 'Raw City',
      founded_year: 1950,
      company_facts: {
        headquarters: null,
        founded_year: null,
        company_size: null,
        ownership_type: null,
        parent_company: null,
        funding_stage: null,
      },
    }) as unknown as VendorDetail;

  it('omits foundingDate and address when company_facts hides them', () => {
    const ld = buildVendorJsonLd(base());
    expect(ld).not.toHaveProperty('foundingDate');
    expect(ld).not.toHaveProperty('address');
  });
});

describe('buildWebSiteJsonLd', () => {
  it('produces the canonical WebSite shape with a SearchAction', () => {
    const ld = buildWebSiteJsonLd({
      origin: 'https://aecintegrations.com',
      name: SITE_NAME,
      alternateNames: SITE_ALTERNATE_NAMES,
    });
    expect(ld).toEqual({
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: 'AEC Integrations',
      alternateName: ['AECi'],
      url: 'https://aecintegrations.com/',
      potentialAction: {
        '@type': 'SearchAction',
        target: 'https://aecintegrations.com/search?q={search_term_string}',
        'query-input': 'required name=search_term_string',
      },
    });
  });

  it('composes the homepage url and search target from the serving origin', () => {
    const ld = buildWebSiteJsonLd({
      origin: 'https://staging.aecintegrations.com',
      name: SITE_NAME,
      alternateNames: SITE_ALTERNATE_NAMES,
    });
    expect(ld.url).toBe('https://staging.aecintegrations.com/');
    expect(ld.potentialAction.target).toBe(
      'https://staging.aecintegrations.com/search?q={search_term_string}',
    );
  });
});

describe('buildSiteOrganizationLd', () => {
  it('produces the publisher Organization shape with an absolute logo', () => {
    const ld = buildSiteOrganizationLd({
      origin: 'https://aecintegrations.com',
      name: SITE_NAME,
      logo: 'https://aecintegrations.com/branding/monogram-light.svg',
    });
    expect(ld).toEqual({
      '@context': 'https://schema.org',
      '@type': 'Organization',
      name: 'AEC Integrations',
      url: 'https://aecintegrations.com/',
      logo: 'https://aecintegrations.com/branding/monogram-light.svg',
    });
  });

  it('omits logo when not supplied', () => {
    const ld = buildSiteOrganizationLd({ origin: 'https://aecintegrations.com', name: SITE_NAME });
    expect(ld).not.toHaveProperty('logo');
    expect(ld.url).toBe('https://aecintegrations.com/');
  });
});

describe('isBrowseKind', () => {
  it('returns true for category / audience / phase / trade', () => {
    expect(isBrowseKind('category')).toBe(true);
    expect(isBrowseKind('audience')).toBe(true);
    expect(isBrowseKind('phase')).toBe(true);
    expect(isBrowseKind('trade')).toBe(true);
  });

  it('returns false for index pages (no "tools" infix in title)', () => {
    expect(isBrowseKind('index')).toBe(false);
  });

  it('returns false for detail kinds', () => {
    expect(isBrowseKind('product')).toBe(false);
    expect(isBrowseKind('vendor')).toBe(false);
    expect(isBrowseKind('integration')).toBe(false);
  });
});

describe('ogTypeForKind', () => {
  it('returns "article" for detail kinds', () => {
    expect(ogTypeForKind('product')).toBe('article');
    expect(ogTypeForKind('vendor')).toBe('article');
    expect(ogTypeForKind('integration')).toBe('article');
  });

  it('returns "website" for browse kinds', () => {
    expect(ogTypeForKind('category')).toBe('website');
    expect(ogTypeForKind('audience')).toBe('website');
    expect(ogTypeForKind('phase')).toBe('website');
    expect(ogTypeForKind('trade')).toBe('website');
  });

  it('returns "website" for index kind — index is not an article', () => {
    expect(ogTypeForKind('index')).toBe('website');
  });
});

// ── AECI-518 — product-PAIR structured data (§9.2's deferral, resolved) ──────
// The decision record is `STAGE_2_SPEC.md` §8.7: `WebPage` + `about`, plus a
// sibling `BreadcrumbList`. These are the pure builders; the emission gate
// (indexable pairs only) is asserted in `products-pair.resolver.component.spec.ts`.

const PAIR_ORIGIN = 'https://www.aecintegrations.com';
const PAIR_CANONICAL = `${PAIR_ORIGIN}/products/procore/integrations/revit`;

describe('buildPairJsonLd', () => {
  function build(overrides: Partial<Parameters<typeof buildPairJsonLd>[0]> = {}) {
    return buildPairJsonLd({
      canonical: PAIR_CANONICAL,
      origin: PAIR_ORIGIN,
      name: 'Procore and Revit integrations',
      description: 'How Procore and Revit exchange data across their integrations.',
      context: makePairProduct({
        id: '00000000-0000-0000-0000-000000000002',
        slug: 'procore',
        name: 'Procore',
        logo_url: 'https://cdn.example/procore.png',
        vendor: {
          id: '00000000-0000-0000-0000-0000000000b0',
          slug: 'procore-technologies',
          name: 'Procore Technologies',
          logo_url: null,
        },
      }),
      other: makePairProduct(),
      ...overrides,
    });
  }

  it('produces a WebPage whose about names both endpoint products', () => {
    expect(build()).toEqual({
      '@context': 'https://schema.org',
      '@type': 'WebPage',
      '@id': `${PAIR_CANONICAL}#webpage`,
      url: PAIR_CANONICAL,
      name: 'Procore and Revit integrations',
      description: 'How Procore and Revit exchange data across their integrations.',
      breadcrumb: { '@id': `${PAIR_CANONICAL}#breadcrumb` },
      about: [
        {
          '@type': 'SoftwareApplication',
          '@id': `${PAIR_ORIGIN}/products/procore#product`,
          name: 'Procore',
          url: `${PAIR_ORIGIN}/products/procore`,
          image: 'https://cdn.example/procore.png',
          publisher: { '@type': 'Organization', name: 'Procore Technologies' },
        },
        {
          '@type': 'SoftwareApplication',
          '@id': `${PAIR_ORIGIN}/products/revit#product`,
          name: 'Revit',
          url: `${PAIR_ORIGIN}/products/revit`,
          image: 'https://cdn.example/revit.png',
          publisher: { '@type': 'Organization', name: 'Autodesk' },
        },
      ],
    });
  });

  it('omits every optional about field when the source is null', () => {
    const bare = makePairProduct({ logo_url: null, vendor: null });
    const ld = build({ context: bare, other: bare });
    expect(ld.about[0]).toEqual({
      '@type': 'SoftwareApplication',
      '@id': `${PAIR_ORIGIN}/products/revit#product`,
      name: 'Revit',
      url: `${PAIR_ORIGIN}/products/revit`,
    });
  });

  // AECI-1618, ruled 2026-11-06: an unclaimed endpoint keeps its node but loses the image.
  it('drops the image of an unclaimed endpoint and keeps a claimed one', () => {
    const ld = build({
      context: {
        ...makePairProduct({ slug: 'procore', name: 'Procore' }),
        claim_status: 'unclaimed',
      },
      other: { ...makePairProduct(), claim_status: 'claimed' },
    });
    expect(ld.about[0]).not.toHaveProperty('image');
    expect(ld.about[0]?.name).toBe('Procore');
    expect(ld.about[1]?.image).toBe('https://cdn.example/revit.png');
  });

  // AECI-1851: the rule fails closed. An endpoint with no `claim_status` (an API that
  // predates the field) carries no image.
  it('drops the image of an endpoint whose claim status is missing', () => {
    const { claim_status: _dropped, ...bare } = makePairProduct();
    const ld = build({ context: bare as PairSubjectLd, other: makePairProduct() });
    expect(ld.about[0]).not.toHaveProperty('image');
    expect(ld.about[1]?.image).toBe('https://cdn.example/revit.png');
  });

  // Nested nodes inherit the enclosing document's @context; repeating it is
  // legal but noisy, and Google's own examples omit it.
  it('carries no @context on the nested about nodes', () => {
    for (const node of build().about) expect(node).not.toHaveProperty('@context');
  });

  // `about` is ordered by the URL, not alphabetically: the page is framed from
  // its context product, and the non-default orientation is a real, rendered URL.
  it('orders about by URL orientation, context first', () => {
    const ld = build();
    expect(ld.about.map((n) => n.name)).toEqual(['Procore', 'Revit']);
  });

  it('composes about @ids through productLdId so the graph cannot drift', () => {
    const ld = build();
    expect(ld.about[0]['@id']).toBe(productLdId(PAIR_ORIGIN, 'procore'));
    expect(ld.about[1]['@id']).toBe(productLdId(PAIR_ORIGIN, 'revit'));
  });
});

describe('buildPairBreadcrumbLd', () => {
  function build() {
    return buildPairBreadcrumbLd({
      canonical: PAIR_CANONICAL,
      origin: PAIR_ORIGIN,
      homeLabel: 'Home',
      integrationsLabel: 'Integrations',
      context: makePairProduct({ slug: 'procore', name: 'Procore' }),
      other: makePairProduct(),
    });
  }

  // Mirrors the trail `products-pair.ts` renders:
  // Home › {context} › Integrations › {other}. Google requires breadcrumb markup
  // to match visible content, so the shape is dictated by the template —
  // including the last crumb being the OTHER product's name rather than the pair
  // title, and the "Integrations" crumb resolving to the context product's
  // `#integrations` section rather than to a route of its own.
  it('mirrors the visible trail', () => {
    expect(build()).toEqual({
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      '@id': `${PAIR_CANONICAL}#breadcrumb`,
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: `${PAIR_ORIGIN}/` },
        {
          '@type': 'ListItem',
          position: 2,
          name: 'Procore',
          item: `${PAIR_ORIGIN}/products/procore`,
        },
        {
          '@type': 'ListItem',
          position: 3,
          name: 'Integrations',
          item: `${PAIR_ORIGIN}/products/procore#integrations`,
        },
        { '@type': 'ListItem', position: 4, name: 'Revit' },
      ],
    });
  });

  // Omitting `item` on the final crumb is schema.org convention for "this page",
  // and it is what keeps the payload honest on the NON-default orientation,
  // whose canonical points at the other URL.
  it('omits item on the final crumb', () => {
    const last = build().itemListElement.at(-1);
    expect(last).not.toHaveProperty('item');
  });

  it('numbers positions from 1, contiguously', () => {
    expect(build().itemListElement.map((i) => i.position)).toEqual([1, 2, 3, 4]);
  });

  it('resolves back to the WebPage that references it', () => {
    const crumbs = build();
    const page = buildPairJsonLd({
      canonical: PAIR_CANONICAL,
      origin: PAIR_ORIGIN,
      name: 'Procore and Revit integrations',
      description: 'How Procore and Revit exchange data.',
      context: makePairProduct({ slug: 'procore', name: 'Procore' }),
      other: makePairProduct(),
    });
    expect(page.breadcrumb['@id']).toBe(crumbs['@id']);
  });
});

// ---------------------------------------------------------------------------
// AECI-802 — composed entity descriptions (Phase 2 Spec §9.1)
// ---------------------------------------------------------------------------

function makeLink(slug: string, name: string): ProductLink {
  return { id: `id-${slug}`, slug, name, logo_url: null };
}

/** One `ProductIntegrationItem` between two products, in the page's frame. */
function makeEdge(source: ProductLink, target: ProductLink): ProductIntegrationItem {
  return {
    id: `edge-${source.slug}-${target.slug}`,
    name: `${source.name} to ${target.name}`,
    mechanism_kind: 'native',
    mechanism_name: null,
    direction: 'a_to_b',
    source,
    target,
    via: null,
    context_direction: 'outbound',
    powered_by_product: null,
    data_object_slugs: [],
    data_objects: [],
    partner_categories: [],
    agreement: null,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-06-01T00:00:00.000Z',
  };
}

function makeDescribedProduct(overrides: Partial<ProductDetail> = {}): ProductDetail {
  const base: ProductDetail = {
    id: '00000000-0000-0000-0000-0000000000f1',
    slug: 'connecteam',
    name: 'Connecteam',
    logo_url: null,
    product_role: 'application',
    connector_kind: null,
    vendor: null,
    vendor_facts: { company_size: null, ownership_type: null },
    claim_status: 'claimed',
    integration_count: 0,
    review_count: 0,
    rating_overall_avg: null,
    rating_onboarding_avg: null,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-06-01T00:00:00.000Z',
    summary: null,
    description: null,
    website: null,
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
    maintenance: { maintained_by: 'aeci', last_reviewed_at: null },
  };
  return { ...base, ...overrides };
}

function makeListedProduct(slug: string, name: string, integrationCount: number): ProductListItem {
  return {
    id: `id-${slug}`,
    slug,
    name,
    logo_url: null,
    product_role: 'application',
    connector_kind: null,
    vendor: null,
    integration_count: integrationCount,
    review_count: 0,
    rating_overall_avg: null,
    rating_onboarding_avg: null,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-06-01T00:00:00.000Z',
  };
}

function makeProductVendor(overrides: Partial<VendorDetail> = {}): VendorDetail {
  const base: VendorDetail = {
    id: '00000000-0000-0000-0000-0000000000b0',
    slug: 'autodesk',
    company_name: 'Autodesk',
    logo_url: null,
    headquarters: null,
    founded_year: null,
    product_count: 0,
    integration_count: 0,
    review_count: 0,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-06-01T00:00:00.000Z',
    description: null,
    website: null,
    linkedin_url: null,
    x_url: null,
    facebook_url: null,
    instagram_url: null,
    youtube_url: null,
    products: [],
    maintenance: { maintained_by: 'aeci', last_reviewed_at: null },
    claim_status: 'claimed',
    company_facts: {
      headquarters: null,
      founded_year: null,
      company_size: null,
      ownership_type: null,
      parent_company: null,
      funding_stage: null,
    },
  };
  return { ...base, ...overrides };
}

const SELF = makeLink('connecteam', 'Connecteam');
const JOBBER = makeLink('jobber', 'Jobber');
const XERO = makeLink('xero', 'Xero');

describe('integrationPartnerNames', () => {
  it('returns an empty list when the product has no integrations', () => {
    expect(integrationPartnerNames(makeDescribedProduct())).toEqual([]);
  });

  it('collects partners from both relation arrays and excludes the page product', () => {
    const product = makeDescribedProduct({
      integrations_as_source: [makeEdge(SELF, XERO)],
      integrations_as_target: [makeEdge(JOBBER, SELF)],
    });
    expect(integrationPartnerNames(product)).toEqual(['Jobber', 'Xero']);
  });

  it('reads the partner from whichever endpoint is not the page product', () => {
    // A connector-evidenced pair is mapped in by endpoint (a/b), not by
    // direction, so the page product can sit on either side of a row filed
    // under `integrations_as_source`.
    const product = makeDescribedProduct({
      integrations_as_source: [makeEdge(JOBBER, SELF)],
    });
    expect(integrationPartnerNames(product)).toEqual(['Jobber']);
  });

  it('deduplicates a partner reached by several edges', () => {
    const product = makeDescribedProduct({
      integrations_as_source: [makeEdge(SELF, JOBBER)],
      integrations_as_target: [makeEdge(JOBBER, SELF)],
    });
    expect(integrationPartnerNames(product)).toEqual(['Jobber']);
  });

  it('returns nothing for a product whose only edge points at itself', () => {
    const product = makeDescribedProduct({
      integrations_as_source: [makeEdge(SELF, SELF)],
    });
    expect(integrationPartnerNames(product)).toEqual([]);
  });

  it('sorts case-insensitively so the rendered snippet is deterministic', () => {
    // The API applies no `orderBy` to these relations, so the sort here is the
    // only thing keeping a cached description stable across requests.
    const product = makeDescribedProduct({
      integrations_as_source: [
        makeEdge(SELF, makeLink('zoho', 'zoho Books')),
        makeEdge(SELF, makeLink('asana', 'Asana')),
        makeEdge(SELF, makeLink('bluebeam', 'bluebeam Revu')),
      ],
    });
    expect(integrationPartnerNames(product)).toEqual(['Asana', 'bluebeam Revu', 'zoho Books']);
  });

  it('breaks a case-only tie on a stable key rather than on arrival order', () => {
    // `compareText` calls a case-only pair a tie (AECI-1840), so the slug has to
    // settle it. Without that term the pair keeps the API's unordered relation
    // order, and a cached description could differ between two identical requests.
    const forward = makeDescribedProduct({
      integrations_as_source: [
        makeEdge(SELF, makeLink('revu', 'Revu')),
        makeEdge(SELF, makeLink('revu-lower', 'revu')),
      ],
    });
    const reversed = makeDescribedProduct({
      integrations_as_source: [
        makeEdge(SELF, makeLink('revu-lower', 'revu')),
        makeEdge(SELF, makeLink('revu', 'Revu')),
      ],
    });
    expect(integrationPartnerNames(forward)).toEqual(integrationPartnerNames(reversed));
  });

  it('ignores the connector that delivers an edge', () => {
    // `via` names the iPaaS in the middle, not a tool the product connects to.
    const edge = { ...makeEdge(SELF, JOBBER), via: makeLink('agave', 'Agave') };
    const product = makeDescribedProduct({ integrations_as_source: [edge] });
    expect(integrationPartnerNames(product)).toEqual(['Jobber']);
  });
});

describe('vendorProductNames', () => {
  it('returns an empty list for a vendor with no products', () => {
    expect(vendorProductNames(makeProductVendor())).toEqual([]);
  });

  // AECI-636 PR-B: the integration count no longer decides which products a
  // vendor snippet names first. Revit carries the most integrations and still
  // lands last, alphabetically.
  it('orders by name, case-insensitively, never by integration count', () => {
    const vendor = makeProductVendor({
      products: [
        makeListedProduct('civil-3d', 'Civil 3D', 0),
        makeListedProduct('revit', 'Revit', 40),
        makeListedProduct('autocad', 'AutoCAD', 0),
        makeListedProduct('bim-360', 'bim 360', 3),
      ],
    });
    expect(vendorProductNames(vendor)).toEqual(['AutoCAD', 'bim 360', 'Civil 3D', 'Revit']);
  });

  it('deduplicates by slug', () => {
    const vendor = makeProductVendor({
      products: [makeListedProduct('revit', 'Revit', 1), makeListedProduct('revit', 'Revit', 1)],
    });
    expect(vendorProductNames(vendor)).toEqual(['Revit']);
  });

  it('does not mutate the payload it was given', () => {
    const products = [
      makeListedProduct('autocad', 'AutoCAD', 0),
      makeListedProduct('revit', 'Revit', 40),
    ];
    const vendor = makeProductVendor({ products });
    vendorProductNames(vendor);
    expect(products.map((p) => p.slug)).toEqual(['autocad', 'revit']);
  });
});

describe('formatNameList', () => {
  it('returns an empty string for no names', () => {
    expect(formatNameList([], 3)).toBe('');
    expect(formatNameList(['Jobber'], 0)).toBe('');
  });

  it('renders one, two, and three names', () => {
    expect(formatNameList(['Jobber'], 3)).toBe('Jobber');
    expect(formatNameList(['Jobber', 'Xero'], 3)).toBe('Jobber and Xero');
    expect(formatNameList(['Jobber', 'QuickBooks Online', 'Xero'], 3)).toBe(
      'Jobber, QuickBooks Online and Xero',
    );
  });

  it('caps at `max` rather than rendering every name', () => {
    expect(formatNameList(['A', 'B', 'C', 'D'], 2)).toBe('A and B');
  });

  it('treats a negative max as zero', () => {
    expect(formatNameList(['Jobber'], -1)).toBe('');
  });
});

describe('composeEntityDescription', () => {
  const TRUST = 'Independent data, compiled and curated by AEC Integrations.';
  const render = (list: string) =>
    `Connecteam has 5 integrations in the AEC stack, including ${list}.`;

  it('returns null when there is nothing to name', () => {
    expect(composeEntityDescription({ names: [], render, trustLine: TRUST })).toBeNull();
  });

  it('names up to META_DESCRIPTION_MAX_NAMES and appends the trust line', () => {
    const out = composeEntityDescription({
      names: ['Jobber', 'QuickBooks Online', 'Xero', 'Asana'],
      render,
      trustLine: TRUST,
    });
    expect(out).toBe(
      'Connecteam has 5 integrations in the AEC stack, including Jobber, QuickBooks Online and Xero. ' +
        TRUST,
    );
    expect(out!.length).toBeLessThanOrEqual(META_DESCRIPTION_MAX);
    expect(META_DESCRIPTION_MAX_NAMES).toBe(3);
  });

  it('drops names before it drops the trust line', () => {
    // A named partner is worth more in a snippet than boilerplate that is
    // byte-identical on every page, so the list shrinks first.
    const long = ['Autodesk Construction Cloud', 'Procore Project Management', 'Bluebeam Revu'];
    const out = composeEntityDescription({ names: long, render, trustLine: TRUST });
    expect(out).toBe(
      `Connecteam has 5 integrations in the AEC stack, including ${long[0]}.` + ` ${TRUST}`,
    );
    expect(out!.length).toBeLessThanOrEqual(META_DESCRIPTION_MAX);
  });

  it('drops the trust line when even one name leaves no room for it', () => {
    const out = composeEntityDescription({
      names: ['Jobber'],
      render: (list) => `${'x'.repeat(120)} ${list}.`,
      trustLine: TRUST,
    });
    expect(out).toBe(`${'x'.repeat(120)} Jobber.`);
    expect(out).not.toContain(TRUST);
  });

  it('truncates at a word boundary when the one-name sentence still overflows', () => {
    const out = composeEntityDescription({
      names: ['Jobber'],
      render: (list) => `${'word '.repeat(40)}${list}.`,
      trustLine: TRUST,
    });
    expect(out!.length).toBeLessThanOrEqual(META_DESCRIPTION_MAX);
    expect(out!.endsWith('…')).toBe(true);
  });

  it('honours an explicit max', () => {
    const out = composeEntityDescription({
      names: ['Jobber', 'Xero'],
      render: (list) => `Tools: ${list}.`,
      trustLine: TRUST,
      max: 30,
    });
    expect(out).toBe('Tools: Jobber and Xero.');
  });
});
