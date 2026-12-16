/**
 * `list_integrations` — one product's integration partners, filtered (AECI-2488).
 *
 * ── WHERE THE ROWS COME FROM ─────────────────────────────────────────────────
 * `GET /api/products/:slug` over the `API` service binding: the payload the
 * product page renders. Its `integrations_as_source` / `integrations_as_target`
 * already span both delivered-tier tables (`integrations` and
 * `connector_evidenced_pairs`, `STAGE_1_5_SPEC.md` §13.1), drop retired and
 * hidden rows, mask fields AECi holds under review, and drop refuted flows. So
 * the agent lists exactly the rows the page lists, under the shipped rules,
 * with no second copy of them here (the reason `get_product` uses the API too).
 *
 * ── ORDER ────────────────────────────────────────────────────────────────────
 * The page's own order, from `src/lib/integration-lanes.ts`: direct partners A
 * to Z by name, then each "Via {connector}" group. Filters remove rows and
 * never reorder them, as on the page. Case never decides the order (AECI-825).
 *
 * ── FILTERS ──────────────────────────────────────────────────────────────────
 * Category and data object read the row itself (`partner_categories`,
 * `data_objects`), as the page's filter chips do. Trade is not on the payload,
 * so the partners carrying that trade are read from D1 by slug, a bound value.
 * Every filter slug is checked against its vocabulary first, so a guessed slug
 * gets "unknown" and not a false "none".
 *
 * ── WHAT A ROW CARRIES ───────────────────────────────────────────────────────
 * Named fields only, each picked one at a time. Partner categories and data
 * objects travel as names: the answer quotes names, and a filter takes its
 * slug from resolve_terms (AECI-2561). The integration's own name,
 * mechanism name and description are vendor-editable and are never read into
 * the output (`src/lib/vendor-text.ts`). No review counts or ratings.
 */
import { defineTool } from '@flue/runtime';
import * as v from 'valibot';

import type { ProductIntegrationItem } from '@aeci/shared';

import { apiGetJson, pathSegment, type ApiCaller } from '../lib/api-client';
import { orderedIntegrationRows, type Lane, type LaneRow } from '../lib/integration-lanes';
import { slugExists, type Facet } from '../lib/vocabulary';

/** Rows returned when the model does not ask for a number. */
export const DEFAULT_ROWS = 25;

/** Hard ceiling on rows returned, whatever the model asks for. */
export const MAX_ROWS = 50;

const DELIVERY = ['direct', 'connector'] as const;

/** Said in every result, so the answer can keep the site's order and say what it is. */
export const ORDER_NOTE =
  "The product page's order: products it integrates with directly, A to Z by name, then " +
  'products reached through a connector, grouped by connector.';

const PARTNERS_WITH_TRADE_SQL =
  'SELECT pt.product_id AS product_id FROM product_trades pt ' +
  'JOIN taxonomy_trades tt ON tt.id = pt.trade_id WHERE tt.slug = ?';

export const ListIntegrationsInput = v.object({
  productSlug: v.pipe(
    v.string(),
    v.description('The product slug, e.g. "procore". Get one from find_products.'),
  ),
  category: v.optional(
    v.pipe(v.string(), v.description('Partner\'s category slug, e.g. "accounting".')),
  ),
  trade: v.optional(v.pipe(v.string(), v.description('Partner\'s trade slug, e.g. "electrical".'))),
  dataObject: v.optional(
    v.pipe(v.string(), v.description('Data-object slug the integration moves, e.g. "rfis".')),
  ),
  delivery: v.optional(
    v.pipe(
      v.picklist(DELIVERY),
      v.description(
        '"direct" for integrations the products make themselves, "connector" for ones ' +
          'delivered through a connector such as Zapier.',
      ),
    ),
  ),
  limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(MAX_ROWS))),
});

export type ListIntegrationsArgs = v.InferOutput<typeof ListIntegrationsInput>;

export type IntegrationRow = {
  partner: { slug: string; name: string; vendor_name: string | null };
  /** The partner's category names (AECI-2561: names only; filters take slugs from resolve_terms). */
  partner_categories: string[];
  delivery: {
    lane: Lane;
    connector: { slug: string; name: string } | null;
    mechanism_kinds: string[];
  };
  /** Relative to the asked-about product: `outbound` = from it to the partner. */
  direction: string | null;
  /** The names of the data objects it moves (AECI-2561: names only). */
  data_objects: string[];
  /** The page's agreement state for the row's data flows. */
  attestation: string | null;
};

export type ListIntegrationsResult =
  | { product_slug: string; found: false; message: string }
  | {
      product_slug: string;
      unknown_filters: { facet: Facet; slug: string }[];
      message: string;
    }
  | {
      product_slug: string;
      found: true;
      product_name: string;
      order: string;
      /** Rows on the product page before any filter. */
      total_on_record: number;
      /** Rows that pass the filters. */
      matched: number;
      returned: number;
      truncated: boolean;
      note?: string;
      integrations: IntegrationRow[];
    };

export type ProductPayload = {
  name?: unknown;
  integrations_as_source?: unknown;
  integrations_as_target?: unknown;
};

/** The two endpoint buckets of a product payload, or `[]` when absent. */
export function asRows(value: unknown): ProductIntegrationItem[] {
  return Array.isArray(value) ? (value as ProductIntegrationItem[]) : [];
}

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** One output row, built from named fields one at a time. Shared with `integrations_with_partners`. */
export function toIntegrationRow(row: LaneRow): IntegrationRow {
  return {
    partner: {
      slug: row.partner.slug,
      name: row.partner.name,
      vendor_name: row.partnerVendorName,
    },
    partner_categories: row.partnerCategories.map((term) => term.name),
    delivery: {
      lane: row.lane,
      connector: row.connector ? { slug: row.connector.slug, name: row.connector.name } : null,
      mechanism_kinds: [...row.mechanismKinds],
    },
    direction: row.direction,
    data_objects: row.dataObjects.map((term) => term.name),
    attestation: row.agreement,
  };
}

export async function listIntegrations(
  deps: { DB: D1Database } & ApiCaller,
  args: ListIntegrationsArgs,
): Promise<ListIntegrationsResult> {
  const category = clean(args.category);
  const trade = clean(args.trade);
  const dataObject = clean(args.dataObject);

  const asked: { facet: Facet; slug: string }[] = [
    ...(category ? [{ facet: 'category' as const, slug: category }] : []),
    ...(trade ? [{ facet: 'trade' as const, slug: trade }] : []),
    ...(dataObject ? [{ facet: 'data_object' as const, slug: dataObject }] : []),
  ];
  const unknown: { facet: Facet; slug: string }[] = [];
  for (const filter of asked) {
    if (!(await slugExists(deps.DB, filter.facet, filter.slug))) unknown.push(filter);
  }
  if (unknown.length > 0) {
    return {
      product_slug: args.productSlug,
      unknown_filters: unknown,
      message: 'No such term in the catalog vocabulary. Use resolve_terms to find a real slug.',
    };
  }

  const result = await apiGetJson<ProductPayload>(
    deps,
    `/api/products/${pathSegment(args.productSlug)}`,
  );
  if (!result.ok) {
    return { product_slug: args.productSlug, found: false, message: result.message };
  }

  const all = orderedIntegrationRows(
    asRows(result.data.integrations_as_source),
    asRows(result.data.integrations_as_target),
  );

  let tradePartners: Set<string> | null = null;
  if (trade) {
    const { results } = await deps.DB.prepare(PARTNERS_WITH_TRADE_SQL)
      .bind(trade)
      .all<{ product_id: string }>();
    tradePartners = new Set(results.map((r) => r.product_id));
  }

  const matched = all.filter(
    (row) =>
      (!category || row.partnerCategories.some((t) => t.slug === category)) &&
      (!dataObject || row.dataObjects.some((t) => t.slug === dataObject)) &&
      (!tradePartners || tradePartners.has(row.partner.id)) &&
      (!args.delivery || row.lane === args.delivery),
  );

  const limit = Math.min(args.limit ?? DEFAULT_ROWS, MAX_ROWS);
  const returned = matched.slice(0, limit);
  const truncated = matched.length > returned.length;

  return {
    product_slug: args.productSlug,
    found: true,
    product_name: typeof result.data.name === 'string' ? result.data.name : args.productSlug,
    order: ORDER_NOTE,
    total_on_record: all.length,
    matched: matched.length,
    returned: returned.length,
    truncated,
    ...(truncated
      ? {
          note: `Showing the first ${returned.length} of ${matched.length} in the page's order. Say the list was cut.`,
        }
      : {}),
    integrations: returned.map(toIntegrationRow),
  };
}

export const listIntegrationsTool = (deps: { DB: D1Database } & ApiCaller) =>
  defineTool({
    name: 'list_integrations',
    description:
      "List one product's integration partners, as its AECi product page lists them. " +
      "Optional filters: the partner's category slug, the partner's trade slug, a data-object " +
      'slug the integration moves, and delivery ("direct" or "connector"). Get slugs from ' +
      'resolve_terms, never guess them. Each row gives the partner, how it is delivered, the ' +
      'direction relative to the asked product (outbound = from it to the partner, inbound = ' +
      'to it, both), the data objects it moves, and the attestation state (unverified, ' +
      'single_source, owner_confirmed, confirmed or conflict). Use get_pair for the direction ' +
      `of each data object. Keep the returned order. Default ${DEFAULT_ROWS} rows, at most ` +
      `${MAX_ROWS}; "truncated" says when the list was cut. A connector's own page also lists ` +
      'pairs it powers; this tool does not.',
    input: ListIntegrationsInput,
    async run({ data }) {
      return { output: await listIntegrations(deps, data) };
    },
  });
