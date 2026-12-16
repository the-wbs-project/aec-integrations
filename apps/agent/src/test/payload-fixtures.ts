/**
 * Typical API Worker payloads, for the lookup-size measurement (AECI-2561) and the
 * trimmed-shape specs.
 *
 * Each payload is parsed by the shared Zod schema the API Worker answers with
 * (`packages/shared/src/api/products.ts`, `vendors.ts`, `product-pairs.ts`), so the
 * shape is the real one, defaults included. The sizes are "typical", not worst
 * case: a product with 24 integrations (a catalog product page lists from none to
 * several hundred), six similar products and no reviews.
 */
import {
  ProductDetailSchema,
  ProductPairResponseSchema,
  VendorDetailSchema,
  type ProductDetail,
  type ProductPairResponse,
  type VendorDetail,
} from '@aeci/shared';

const STAMP = '2026-11-01T00:00:00.000Z';

/** A stable UUID per number. */
export function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
}

const logo = (slug: string) => `https://logos.aecintegrations.com/products/${slug}.png`;

function link(n: number, slug: string, name: string) {
  return { id: uuid(n), slug, name, logo_url: logo(slug) };
}

function card(n: number, slug: string, name: string) {
  return {
    ...link(n, slug, name),
    product_role: 'application' as const,
    connector_kind: null,
    vendor: link(n + 5000, `${slug}-inc`, `${name} Inc.`),
    integration_count: 12,
    review_count: 0,
    rating_overall_avg: null,
    rating_onboarding_avg: null,
    created_at: STAMP,
    updated_at: STAMP,
  };
}

const DATA_OBJECTS = [
  { slug: 'rfis', name: 'RFIs' },
  { slug: 'budgets', name: 'Budgets' },
  { slug: 'cost-codes', name: 'Cost codes' },
  { slug: 'employees', name: 'Employees' },
];

const PARTNER_CATEGORIES = [
  { slug: 'accounting-erp', name: 'Accounting & ERP' },
  { slug: 'project-management', name: 'Project management' },
];

/** The subject product of {@link typicalProductPayload}. */
export const SUBJECT = link(1, 'acme-erp', 'Acme ERP');

/** A connector the via rows go through. */
export const VIA = link(2, 'zapier', 'Zapier');

/** One integration row on the product page, partner `n`. */
function integrationRow(n: number, asSource: boolean, via: boolean) {
  const partner = link(100 + n, `partner-${n}`, `Partner ${n}`);
  return {
    id: uuid(1000 + n),
    name: `Acme ERP and Partner ${n}`,
    mechanism_kind: via ? null : ('native' as const),
    mechanism_name: via ? null : 'Partner connector',
    direction: 'a_to_b' as const,
    source: asSource ? SUBJECT : partner,
    target: asSource ? partner : SUBJECT,
    via: via ? VIA : null,
    created_at: STAMP,
    updated_at: STAMP,
    context_direction: asSource ? ('outbound' as const) : ('inbound' as const),
    powered_by_product: null,
    data_object_slugs: DATA_OBJECTS.slice(n % 3, (n % 3) + 2).map((d) => d.slug),
    data_objects: DATA_OBJECTS.slice(n % 3, (n % 3) + 2),
    partner_categories: [PARTNER_CATEGORIES[n % 2]!],
    partner_vendor_name: `Partner ${n} Inc.`,
    partner_vendor_slug: `partner-${n}-inc`,
    agreement: 'unverified' as const,
    caption: null,
    corrections: [],
  };
}

/** `GET /api/products/:slug` for a product with 24 integrations. */
export function typicalProductPayload(): ProductDetail {
  const asSource = Array.from({ length: 14 }, (_, i) => integrationRow(i + 1, true, i >= 10));
  const asTarget = Array.from({ length: 10 }, (_, i) => integrationRow(i + 15, false, i >= 8));
  return ProductDetailSchema.parse({
    ...card(1, SUBJECT.slug, SUBJECT.name),
    integration_count: 24,
    vendor: link(9, 'acme', 'Acme Software'),
    vendor_facts: { company_size: '201-1000', ownership_type: 'public' },
    claim_status: 'unclaimed',
    description: 'Acme ERP is a construction ERP.',
    summary: 'Construction accounting for contractors.',
    website: 'https://acme.example',
    tool_integrations_url: 'https://acme.example/integrations',
    api_docs_url: 'https://developer.acme.example',
    categories: [
      { id: uuid(20), slug: 'accounting-erp', name: 'Accounting & ERP' },
      { id: uuid(21), slug: 'payroll', name: 'Payroll' },
    ],
    audiences: [
      { id: uuid(22), slug: 'general-contractors', name: 'General contractors' },
      { id: uuid(23), slug: 'subcontractors', name: 'Subcontractors' },
      { id: uuid(24), slug: 'owners', name: 'Owners' },
    ],
    phases: [
      { id: uuid(25), slug: 'construction', name: 'Construction' },
      { id: uuid(26), slug: 'closeout', name: 'Closeout' },
    ],
    trades: [],
    usefulness: {
      audiences: [
        {
          slug: 'general-contractors',
          name: 'General contractors',
          points: ['Job cost reports by cost code.', 'Payroll for union crews.'],
        },
      ],
      phases: [{ slug: 'construction', name: 'Construction', points: ['Monthly WIP schedules.'] }],
    },
    usefulness_source: null,
    integrations_as_source: asSource,
    integrations_as_target: asTarget,
    wheel_marks: [...asSource, ...asTarget].map((row, i) => ({
      product_id: uuid(100 + i + 1),
      logo_url: row.source.logo_url,
      claim_status: 'unclaimed',
    })),
    integrations_as_connector: [],
    related_products: Array.from({ length: 6 }, (_, i) =>
      card(200 + i, `similar-${i + 1}`, `Similar ${i + 1}`),
    ),
    reviews: [],
    reachable_pair_count: 140,
    maintenance: { maintained_by: 'aeci', last_reviewed_at: null },
    captions: {
      description: null,
      profile: null,
      usefulness: null,
      managed: null,
      corrections: [],
    },
  });
}

/** `GET /api/vendors/:slug` for a company with three products and four sourced facts. */
export function typicalVendorPayload(): VendorDetail {
  const fact = <T>(value: T) => ({
    value,
    source: { set_by: 'aeci' as const, date: STAMP, url: 'https://acme.example/about' },
  });
  return VendorDetailSchema.parse({
    id: uuid(9),
    slug: 'acme',
    company_name: 'Acme Software',
    logo_url: logo('acme'),
    headquarters: 'Denver, Colorado',
    founded_year: 1998,
    product_count: 3,
    integration_count: 40,
    review_count: 0,
    created_at: STAMP,
    updated_at: STAMP,
    claim_status: 'unclaimed',
    description: 'Acme builds construction software.',
    website: 'https://acme.example',
    linkedin_url: 'https://www.linkedin.com/company/acme',
    x_url: 'https://x.com/acme',
    facebook_url: null,
    instagram_url: null,
    youtube_url: 'https://www.youtube.com/@acme',
    products: [
      card(1, 'acme-erp', 'Acme ERP'),
      card(3, 'acme-payroll', 'Acme Payroll'),
      card(4, 'acme-field', 'Acme Field'),
    ],
    maintenance: { maintained_by: 'aeci', last_reviewed_at: null },
    company_facts: {
      headquarters: fact('Denver, Colorado'),
      founded_year: fact(1998),
      company_size: fact('201-1000'),
      ownership_type: fact('public'),
      parent_company: null,
      funding_stage: fact('Public'),
    },
    corrections: [],
  });
}

function subject(n: number, slug: string, name: string) {
  return {
    ...card(n, slug, name),
    claim_status: 'unclaimed' as const,
    categories: [{ id: uuid(20), slug: 'accounting-erp', name: 'Accounting & ERP' }],
    audiences: [{ id: uuid(22), slug: 'general-contractors', name: 'General contractors' }],
    phases: [{ id: uuid(25), slug: 'construction', name: 'Construction' }],
    trades: [],
    api_docs_url: null,
    tool_integrations_url: null,
    listed_integration_count: 12,
  };
}

function claim(n: number, slug: string, name: string) {
  return {
    id: uuid(3000 + n),
    data_object_slug: slug,
    data_object_name: name,
    direction: 'outbound' as const,
    agreement: 'unverified' as const,
    attestations: [
      {
        source: 'aeci' as const,
        attestor: 'aeci' as const,
        asserted: true,
        note: null,
        introduced_at: null,
        deprecated_at: null,
      },
    ],
  };
}

/** `GET /api/products/:slug/integrations/:otherSlug` for a pair with two mechanisms. */
export function typicalPairPayload(): ProductPairResponse {
  const mechanism = {
    mechanism_name: 'Acme connector for Partner 1',
    description: 'Syncs jobs and costs.',
    listing_url: 'https://acme.example/integrations/partner-1',
    docs_url: 'https://docs.acme.example/partner-1',
    pricing_model: 'Included',
    maturity: 'GA',
    last_reviewed_at: null,
    vendor_links: { context: null, other: null },
    built_by_vendor: link(9, 'acme', 'Acme Software'),
    powered_by_product: null,
    origin: 'aeci' as const,
    caption: null,
    corrections: [],
  };
  return ProductPairResponseSchema.parse({
    context_product: subject(1, 'acme-erp', 'Acme ERP'),
    other_product: subject(101, 'partner-1', 'Partner 1'),
    mechanisms: [
      {
        ...mechanism,
        id: uuid(1001),
        mechanism_kind: 'native',
        direction: 'outbound',
        effective_direction: 'outbound',
        via: null,
        claims: [
          claim(1, 'budgets', 'Budgets'),
          claim(2, 'cost-codes', 'Cost codes'),
          claim(3, 'employees', 'Employees'),
        ],
      },
      {
        ...mechanism,
        id: uuid(1002),
        mechanism_kind: null,
        direction: 'both',
        effective_direction: 'both',
        built_by_vendor: null,
        via: VIA,
        connector_kind: 'integration_platform',
        claims: [claim(4, 'rfis', 'RFIs')],
      },
    ],
    sync_headline: { total: 4, confirmed: 0, single_source: 0 },
    maintenance: { maintained_by: 'aeci', last_reviewed_at: null },
    version_diff: null,
    moved_to: null,
  });
}
