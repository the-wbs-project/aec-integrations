/**
 * `similar_products` — the product page's "Similar products" list (AECI-2489).
 *
 * Decided 2026-12-10 (`docs/design/catalog-chat-plan.md` §0 item 11): "options
 * to replace X" is answered with the list the product page shows, in the same
 * order. So this builds nothing. It reads `related_products` from
 * `GET /api/products/:slug`, the payload the page renders, and keeps its
 * order. The list is built by `relatedProductsQuery` in
 * `apps/api/src/routes/products.ts`: up to six products that share a category
 * with this one, A to Z by name, id breaking a tie (ruling R1, AECI-1732).
 *
 * Each row is rebuilt from named fields. Nothing vendor-written is among them,
 * and no review count or rating (`src/lib/vendor-text.ts`, plan §9 question 6).
 * The connector kind is not among them either: the instruction names no use for
 * it, and `product_role` already says connector (AECI-2561).
 */
import { defineTool } from '@flue/runtime';
import * as v from 'valibot';

import { apiGetJson, pathSegment, type ApiCaller } from '../lib/api-client';
import { slugArg } from '../lib/slug';

export const SimilarProductsInput = v.object({
  slug: slugArg('The product slug, e.g. "bluebeam-revu".'),
});

export type SimilarProductsArgs = v.InferOutput<typeof SimilarProductsInput>;

export type SimilarProductRow = {
  slug: string;
  name: string;
  vendor_name: string | null;
  vendor_slug: string | null;
  product_role: string | null;
  integration_count: number | null;
};

export type SimilarProductsResult =
  | { found: false; slug: string; message: string }
  | {
      found: true;
      slug: string;
      name: string;
      /** How the list is built and ordered, so the answer can say so. */
      basis: string;
      count: number;
      products: SimilarProductRow[];
    };

/** The `related_products` card shape (`ProductListItem`), the fields read here. */
type RelatedCard = {
  slug?: unknown;
  name?: unknown;
  vendor?: { name?: unknown; slug?: unknown } | null;
  product_role?: unknown;
  integration_count?: unknown;
};

const BASIS =
  'The product page\'s "Similar products" list: up to six products that share a category ' +
  'with this one, A to Z by name. Not a ranking and not a recommendation.';

const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const num = (value: unknown): number | null => (typeof value === 'number' ? value : null);

function toRow(card: RelatedCard): SimilarProductRow | null {
  const slug = str(card.slug);
  const name = str(card.name);
  if (slug === null || name === null) return null;
  return {
    slug,
    name,
    vendor_name: str(card.vendor?.name),
    vendor_slug: str(card.vendor?.slug),
    product_role: str(card.product_role),
    integration_count: num(card.integration_count),
  };
}

export async function similarProducts(
  env: ApiCaller,
  args: SimilarProductsArgs,
): Promise<SimilarProductsResult> {
  const result = await apiGetJson<{ slug?: unknown; name?: unknown; related_products?: unknown }>(
    env,
    `/api/products/${pathSegment(args.slug)}`,
  );
  if (!result.ok) return { found: false, slug: args.slug, message: result.message };

  const cards = Array.isArray(result.data.related_products)
    ? (result.data.related_products as RelatedCard[])
    : [];
  // Kept in the API's order. Sorting here would make the list disagree with
  // the page (`similar-products.spec.ts` guards it).
  const products = cards.map(toRow).filter((row): row is SimilarProductRow => row !== null);
  return {
    found: true,
    slug: str(result.data.slug) ?? args.slug,
    name: str(result.data.name) ?? args.slug,
    basis: BASIS,
    count: products.length,
    products,
  };
}

export const similarProductsTool = (env: ApiCaller) =>
  defineTool({
    name: 'similar_products',
    description:
      'List the products the AECi product page shows as "Similar products" for one product: ' +
      "up to six products that share a category with it, in the page's order (A to Z by " +
      'name). Use it for "what could replace X" or "alternatives to X". It is not a ranking: ' +
      'never present the first one as the best. Takes a product slug.',
    input: SimilarProductsInput,
    async run({ data }) {
      return { output: await similarProducts(env, data) };
    },
  });
