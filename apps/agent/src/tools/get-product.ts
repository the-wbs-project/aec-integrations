/**
 * `get_product` — the public product detail record, fetched from the API Worker.
 *
 * It does NOT query D1. `GET /api/products/:slug` already applies the shipped
 * column allowlist and mappers in `apps/api/src/lib/drizzle-helpers.ts`, so the
 * agent gets exactly the payload the public product page renders and nothing
 * else. See `src/lib/api-client.ts` for why that seam exists and for the
 * AECI-666 body-release rule every call through it obeys.
 *
 * Vendor-written text is then removed from that payload (AECI-2487,
 * `src/lib/vendor-text.ts`): the description, the summary, vendor-edited
 * "How teams use it" and integration names. Reviews and ratings are removed
 * too: the plan leaves them to a later phase (§9 question 6).
 */
import { defineTool, type JsonValue } from '@flue/runtime';
import * as v from 'valibot';

import { apiGetJson, pathSegment, type ApiCaller } from '../lib/api-client';
import { withoutVendorText } from '../lib/vendor-text';

export const GetProductInput = v.object({
  slug: v.pipe(v.string(), v.description('The product slug, e.g. "procore".')),
});

export type GetProductArgs = v.InferOutput<typeof GetProductInput>;

export async function getProduct(env: ApiCaller, args: GetProductArgs): Promise<JsonValue> {
  const result = await apiGetJson<JsonValue>(env, `/api/products/${pathSegment(args.slug)}`);
  if (!result.ok) {
    return { found: false, slug: args.slug, message: result.message };
  }
  return { found: true, product: withoutVendorText('get_product', result.data) };
}

export const getProductTool = (env: ApiCaller) =>
  defineTool({
    name: 'get_product',
    description:
      'Fetch the public record for one AECi product by slug: website, vendor, taxonomy ' +
      '(categories, audiences, phases, trades), integration partners and counts, and the ' +
      '"how teams use it" points when AECi wrote them. Text the vendor wrote, such as the ' +
      'description, is left out, and so are reviews and ratings. Use find_products first if ' +
      'you do not already have a slug.',
    input: GetProductInput,
    async run({ data }) {
      return { output: await getProduct(env, data) };
    },
  });
