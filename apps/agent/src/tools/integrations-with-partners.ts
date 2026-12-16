/**
 * `integrations_with_partners` — which of these products integrate with any of
 * these partners (AECI-2561).
 *
 * "Do any of these integrate with QuickBooks?" took the model twelve `get_pair`
 * calls, one per product and QuickBooks variant. The payroll follow-up took six
 * `list_integrations` calls. This is one call: a list of products, and a list
 * of partner slugs or a partner category, optionally one data object.
 *
 * ── WHY A NEW TOOL AND NOT A WIDER `list_integrations` ───────────────────────
 * `list_integrations` answers about ONE product: its result names that product,
 * counts its page's rows and cuts them at a limit. Taking a list would change
 * every field of that result, and the model reads one product's partners far
 * more often than it asks this question. So this is a second tool over the same
 * rows. It adds no rule of its own: each product's rows are `list_integrations`'
 * rows, built by the same functions.
 *
 * ── WHERE THE ROWS COME FROM ─────────────────────────────────────────────────
 * `GET /api/products/:slug` for each product, as `list_integrations` reads it.
 * That payload spans both delivered-tier tables, drops retired, vetoed and
 * hidden rows, masks fields under review and drops refuted flows. Ordering is
 * `orderedIntegrationRows` (`src/lib/integration-lanes.ts`), the product page's
 * own order. So the visibility and live-row rules are the shipped ones, read
 * once, and the data-object filter reads the same flows the page shows.
 *
 * A D1 query like `integrations_between_categories` would be cheaper per
 * product. It would also need the refuted-flow rule for the data-object filter,
 * which only the API applies today. A second copy of that rule is what this
 * avoids.
 *
 * ── BOUNDS ───────────────────────────────────────────────────────────────────
 * At most {@link MAX_PRODUCTS} products, one `find_products` page, and each is
 * one API read. The reads run {@link WORKER_CONNECTION_LIMIT} at a time
 * (`mapWithConcurrency`), so a Worker never holds more connections than it may.
 * At most {@link MAX_PARTNER_SLUGS} partner slugs. Each product lists at most
 * {@link MAX_PARTNERS} matching rows; `partner_count` is the true number.
 *
 * ── WHAT A ROW CARRIES ───────────────────────────────────────────────────────
 * The `list_integrations` row (`toIntegrationRow`): named fields only, no
 * vendor-written text (`src/lib/vendor-text.ts`).
 */
import { defineTool } from '@flue/runtime';
import * as v from 'valibot';

import { mapWithConcurrency, WORKER_CONNECTION_LIMIT } from '@aeci/shared/concurrency';
import { visibleProductSql } from '@aeci/shared/listing-visibility';

import { apiGetJson, pathSegment, type ApiCaller } from '../lib/api-client';
import { orderedIntegrationRows, type LaneRow } from '../lib/integration-lanes';
import { slugExists, type Facet } from '../lib/vocabulary';
import {
  asRows,
  ORDER_NOTE as PAGE_ORDER_NOTE,
  toIntegrationRow,
  type IntegrationRow,
  type ProductPayload,
} from './list-integrations';

/** Products one call checks: one `find_products` page. */
export const MAX_PRODUCTS = 25;

/** Partner slugs one call takes. */
export const MAX_PARTNER_SLUGS = 10;

/** Matching rows listed per product. `partner_count` still gives the true number. */
export const MAX_PARTNERS = 10;

/** `promotion_status` value that marks a row live on the public site. */
const PROMOTED = 'promoted';

const slugList = (max: number, what: string) =>
  v.pipe(
    v.array(v.pipe(v.string(), v.minLength(1))),
    v.minLength(1),
    v.maxLength(max),
    v.description(what),
  );

export const IntegrationsWithPartnersInput = v.object({
  productSlugs: slugList(
    MAX_PRODUCTS,
    `The products to check, as slugs from find_products. At most ${MAX_PRODUCTS}.`,
  ),
  partnerSlugs: v.optional(
    slugList(
      MAX_PARTNER_SLUGS,
      `The partner products, as slugs, e.g. every QuickBooks product. At most ${MAX_PARTNER_SLUGS}.`,
    ),
  ),
  partnerCategory: v.optional(
    v.pipe(v.string(), v.description('A partner category slug, e.g. "ai". From resolve_terms.')),
  ),
  dataObject: v.optional(
    v.pipe(v.string(), v.description('Data-object slug the integration moves, e.g. "employees".')),
  ),
});

export type IntegrationsWithPartnersArgs = v.InferOutput<typeof IntegrationsWithPartnersInput>;

export type CheckedProduct = {
  slug: string;
  name: string;
  /** Every matching row on the product's page, not just the ones listed. */
  partner_count: number;
  integrations: IntegrationRow[];
};

export type IntegrationsWithPartnersResult =
  | { found: false; message: string; unknown_filters?: { facet: Facet; slug: string }[] }
  | {
      found: true;
      partner_slugs: string[];
      partner_category: string | null;
      data_object: string | null;
      /** Products checked: every requested product the catalog has. */
      checked: number;
      /** Products with at least one matching integration. */
      with_match: number;
      order: string;
      /** Products with a match, in the order asked. */
      products: CheckedProduct[];
      /** Products checked that have no matching integration, in the order asked. */
      without_match: { slug: string; name: string }[];
      /** Product slugs the catalog does not have. Nothing was checked for them. */
      not_found?: string[];
      /** Products whose record could not be read just now. Not checked; never "no match". */
      not_checked?: string[];
      /** Partner slugs the catalog does not have. They matched nothing. */
      unknown_partners?: string[];
      note?: string;
    };

export const ORDER_NOTE =
  'Products in the order asked. Within a product, ' +
  PAGE_ORDER_NOTE.charAt(0).toLowerCase() +
  PAGE_ORDER_NOTE.slice(1);

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function uniqueSlugs(values: readonly string[] | undefined): string[] {
  return [...new Set((values ?? []).map((value) => value.trim()).filter(Boolean))];
}

/** The partner slugs the public catalog has: promoted and not hidden. */
async function knownProductSlugs(db: D1Database, slugs: readonly string[]): Promise<Set<string>> {
  if (slugs.length === 0) return new Set();
  const { results } = await db
    .prepare(
      `SELECT p.slug AS slug FROM products p WHERE p.slug IN (${slugs.map(() => '?').join(', ')}) ` +
        `AND p.promotion_status = ? AND ${visibleProductSql('p')}`,
    )
    .bind(...slugs, PROMOTED)
    .all<{ slug: string }>();
  return new Set(results.map((row) => row.slug));
}

type ProductRead =
  | { ok: true; slug: string; name: string; rows: LaneRow[] }
  | { ok: false; slug: string; missing: boolean };

async function readProduct(deps: ApiCaller, slug: string): Promise<ProductRead> {
  const result = await apiGetJson<ProductPayload>(deps, `/api/products/${pathSegment(slug)}`);
  if (!result.ok) return { ok: false, slug, missing: result.status === 404 };
  return {
    ok: true,
    slug,
    name: typeof result.data.name === 'string' ? result.data.name : slug,
    rows: orderedIntegrationRows(
      asRows(result.data.integrations_as_source),
      asRows(result.data.integrations_as_target),
    ),
  };
}

export async function integrationsWithPartners(
  deps: { DB: D1Database } & ApiCaller,
  args: IntegrationsWithPartnersArgs,
): Promise<IntegrationsWithPartnersResult> {
  const productSlugs = uniqueSlugs(args.productSlugs).slice(0, MAX_PRODUCTS);
  const partnerSlugs = uniqueSlugs(args.partnerSlugs).slice(0, MAX_PARTNER_SLUGS);
  const partnerCategory = clean(args.partnerCategory);
  const dataObject = clean(args.dataObject);

  if (partnerSlugs.length === 0 && !partnerCategory) {
    return {
      found: false,
      message: 'Name the partners: give partnerSlugs, a partnerCategory, or both.',
    };
  }

  const asked: { facet: Facet; slug: string }[] = [
    ...(partnerCategory ? [{ facet: 'category' as const, slug: partnerCategory }] : []),
    ...(dataObject ? [{ facet: 'data_object' as const, slug: dataObject }] : []),
  ];
  const unknown: { facet: Facet; slug: string }[] = [];
  for (const filter of asked) {
    if (!(await slugExists(deps.DB, filter.facet, filter.slug))) unknown.push(filter);
  }
  if (unknown.length > 0) {
    return {
      found: false,
      unknown_filters: unknown,
      message: 'No such term in the catalog vocabulary. Use resolve_terms to find a real slug.',
    };
  }

  const known = await knownProductSlugs(deps.DB, partnerSlugs);
  const unknownPartners = partnerSlugs.filter((slug) => !known.has(slug));
  if (!partnerCategory && unknownPartners.length === partnerSlugs.length) {
    return {
      found: false,
      message:
        'None of the partner slugs is in the catalog. Use find_products to get real slugs: ' +
        unknownPartners.join(', '),
    };
  }

  const settled = await mapWithConcurrency(productSlugs, WORKER_CONNECTION_LIMIT, (slug) =>
    readProduct(deps, slug),
  );
  const reads: ProductRead[] = settled.map((outcome, i) =>
    outcome.status === 'fulfilled'
      ? outcome.value
      : { ok: false, slug: productSlugs[i]!, missing: false },
  );

  const isPartner = (row: LaneRow) =>
    known.has(row.partner.slug) ||
    (partnerCategory !== undefined &&
      row.partnerCategories.some((t) => t.slug === partnerCategory));
  const movesObject = (row: LaneRow) =>
    !dataObject || row.dataObjects.some((term) => term.slug === dataObject);

  const products: CheckedProduct[] = [];
  const withoutMatch: { slug: string; name: string }[] = [];
  const notFound: string[] = [];
  const unread: string[] = [];
  let cut = false;
  for (const read of reads) {
    if (!read.ok) {
      (read.missing ? notFound : unread).push(read.slug);
      continue;
    }
    const matched = read.rows.filter((row) => isPartner(row) && movesObject(row));
    if (matched.length === 0) {
      withoutMatch.push({ slug: read.slug, name: read.name });
      continue;
    }
    if (matched.length > MAX_PARTNERS) cut = true;
    products.push({
      slug: read.slug,
      name: read.name,
      partner_count: matched.length,
      integrations: matched.slice(0, MAX_PARTNERS).map(toIntegrationRow),
    });
  }

  return {
    found: true,
    partner_slugs: partnerSlugs,
    partner_category: partnerCategory ?? null,
    data_object: dataObject ?? null,
    checked: reads.length - notFound.length - unread.length,
    with_match: products.length,
    order: ORDER_NOTE,
    products,
    without_match: withoutMatch,
    ...(notFound.length > 0 ? { not_found: notFound } : {}),
    ...(unread.length > 0 ? { not_checked: unread } : {}),
    ...(unknownPartners.length > 0 ? { unknown_partners: unknownPartners } : {}),
    ...(cut
      ? {
          note:
            `A product lists at most ${MAX_PARTNERS} matching integrations; "partner_count" is ` +
            'the full number. Use list_integrations for the rest.',
        }
      : {}),
  };
}

export const integrationsWithPartnersTool = (deps: { DB: D1Database } & ApiCaller) =>
  defineTool({
    name: 'integrations_with_partners',
    description:
      'Check several products at once: which of them integrate with any of the named partners. ' +
      `Takes up to ${MAX_PRODUCTS} product slugs, and partner slugs (up to ` +
      `${MAX_PARTNER_SLUGS}, such as every QuickBooks product), a partner category slug, or ` +
      'both; a partner matches when it is one of the slugs or in the category. Optionally a ' +
      'data-object slug the integration must move. Get slugs from find_products and ' +
      'resolve_terms, never guess them. Returns the products with a match, each with its ' +
      'matching integrations as list_integrations gives them, and "without_match", the products ' +
      'checked that have none. "not_found" lists product slugs the catalog lacks, and ' +
      '"unknown_partners" partner slugs it lacks, and "not_checked" products that could not be ' +
      'read just now. Use it instead of one get_pair or ' +
      'list_integrations call per product.',
    input: IntegrationsWithPartnersInput,
    async run({ data }) {
      return { output: await integrationsWithPartners(deps, data) };
    },
  });
