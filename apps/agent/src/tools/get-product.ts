/**
 * `get_product` — the public product profile, fetched from the API Worker.
 *
 * It does NOT query D1. `GET /api/products/:slug` already applies the shipped
 * column allowlist and mappers in `apps/api/src/lib/drizzle-helpers.ts`, so the
 * agent starts from exactly the payload the public product page renders. See
 * `src/lib/api-client.ts` for why that seam exists and for the AECI-666
 * body-release rule every call through it obeys.
 *
 * Vendor-written text is then removed from that payload (AECI-2487,
 * `src/lib/vendor-text.ts`): the description, the summary, vendor-edited
 * "How teams use it" and integration names. Reviews and ratings are removed
 * too: the plan leaves them to a later phase (§9 question 6).
 *
 * ── NAMED FIELDS ONLY (AECI-2561) ────────────────────────────────────────────
 * The page payload carries ids, logo URLs, timestamps, captions, the wheel's
 * marks and every integration row in full. The model used none of them, and
 * they were most of the tokens. So the result is rebuilt from named fields,
 * each one a profile field the instruction names (`PROFILE_FIELDS` in
 * `src/lib/instruction.ts`) or the slug and name the record list reads
 * (`src/lib/catalog-records.ts`). The integration rows become a list of
 * partners in the page's order, at most {@link MAX_PARTNERS_LISTED};
 * `list_integrations` has the detail.
 */
import { defineTool } from '@flue/runtime';
import * as v from 'valibot';

import type { ProductIntegrationItem } from '@aeci/shared';

import { apiGetJson, pathSegment, type ApiCaller } from '../lib/api-client';
import { orderedIntegrationRows, type Lane } from '../lib/integration-lanes';
import { isRecord, list, num, slugName, slugNames, str, type Json } from '../lib/pick';
import { withoutVendorText } from '../lib/vendor-text';
import { slugArg } from '../lib/slug';

/** Partners listed on the profile. `integrations.rows_on_page` is the full number. */
export const MAX_PARTNERS_LISTED = 25;

export const GetProductInput = v.object({
  slug: slugArg('The product slug, e.g. "procore".'),
});

export type GetProductArgs = v.InferOutput<typeof GetProductInput>;

type Term = { slug: string; name: string | null };

type UsefulnessGroup = { slug: string; name: string | null; points: string[] };

export type ProductProfile = {
  slug: string | null;
  name: string | null;
  product_role: string | null;
  vendor: Term | null;
  /** The product page's vendor line, already under the §6.23 display rule. */
  vendor_facts: { company_size: string | null; ownership_type: string | null };
  claim_status: string | null;
  maintained_by: string | null;
  website: string | null;
  tool_integrations_url: string | null;
  api_docs_url: string | null;
  categories: Term[];
  audiences: Term[];
  phases: Term[];
  trades: Term[];
  /** Present only when AECi wrote it (`src/lib/vendor-text.ts`). */
  usefulness?: { audiences: UsefulnessGroup[]; phases: UsefulnessGroup[] };
  integration_count: number | null;
  integrations: {
    /** Rows in the page's Integrations section. Quote `integration_count` as the count. */
    rows_on_page: number;
    /** The first partners in the page's order. */
    partners: { slug: string; name: string; delivery: Lane }[];
    note?: string;
  };
};

export type GetProductResult =
  | { found: false; slug: string; message: string }
  | { found: true; product: ProductProfile };

function usefulnessGroups(value: unknown): UsefulnessGroup[] {
  return list(value).flatMap((group) => {
    const ref = slugName(group);
    if (!ref || !isRecord(group)) return [];
    const points = list(group.points).flatMap((point) => str(point) ?? []);
    return [{ ...ref, points }];
  });
}

/** The profile, from the payload with vendor text already removed. */
export function toProductProfile(payload: Json): ProductProfile {
  const facts = isRecord(payload.vendor_facts) ? payload.vendor_facts : {};
  const maintenance = isRecord(payload.maintenance) ? payload.maintenance : {};
  const rows = orderedIntegrationRows(
    list(payload.integrations_as_source) as ProductIntegrationItem[],
    list(payload.integrations_as_target) as ProductIntegrationItem[],
  );
  const listed = rows.slice(0, MAX_PARTNERS_LISTED);
  const usefulness = isRecord(payload.usefulness) ? payload.usefulness : null;
  return {
    slug: str(payload.slug),
    name: str(payload.name),
    product_role: str(payload.product_role),
    vendor: slugName(payload.vendor),
    vendor_facts: {
      company_size: str(facts.company_size),
      ownership_type: str(facts.ownership_type),
    },
    claim_status: str(payload.claim_status),
    maintained_by: str(maintenance.maintained_by),
    website: str(payload.website),
    tool_integrations_url: str(payload.tool_integrations_url),
    api_docs_url: str(payload.api_docs_url),
    categories: slugNames(payload.categories),
    audiences: slugNames(payload.audiences),
    phases: slugNames(payload.phases),
    trades: slugNames(payload.trades),
    ...(usefulness
      ? {
          usefulness: {
            audiences: usefulnessGroups(usefulness.audiences),
            phases: usefulnessGroups(usefulness.phases),
          },
        }
      : {}),
    integration_count: num(payload.integration_count),
    integrations: {
      rows_on_page: rows.length,
      partners: listed.map((row) => ({
        slug: row.partner.slug,
        name: row.partner.name,
        delivery: row.lane,
      })),
      ...(rows.length > listed.length
        ? {
            note:
              `The first ${listed.length} of ${rows.length} in the page's order. Use ` +
              'list_integrations for the rest, or to filter them.',
          }
        : {}),
    },
  };
}

export async function getProduct(env: ApiCaller, args: GetProductArgs): Promise<GetProductResult> {
  const result = await apiGetJson<unknown>(env, `/api/products/${pathSegment(args.slug)}`);
  if (!result.ok) {
    return { found: false, slug: args.slug, message: result.message };
  }
  const payload = withoutVendorText('get_product', result.data);
  if (!isRecord(payload)) {
    return { found: false, slug: args.slug, message: 'Upstream returned a malformed response.' };
  }
  return { found: true, product: toProductProfile(payload) };
}

export const getProductTool = (env: ApiCaller) =>
  defineTool({
    name: 'get_product',
    description:
      'Fetch the public profile of one AECi product by slug: its role, vendor (name and slug) ' +
      "with the company's size and ownership type as the page shows them, claim status, who " +
      'maintains the record, website, integrations page and API docs links, taxonomy ' +
      '(categories, audiences, phases, trades), the "how teams use it" points when AECi wrote ' +
      `them, its integration count, and its first ${MAX_PARTNERS_LISTED} integration partners ` +
      "in the page's order. Text the vendor wrote, such as the description, is left out, and " +
      'so are reviews and ratings. Use find_products first if you do not already have a slug, ' +
      'and list_integrations for integration detail.',
    input: GetProductInput,
    async run({ data }) {
      return { output: await getProduct(env, data) };
    },
  });
