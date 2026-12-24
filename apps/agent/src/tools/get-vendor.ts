/**
 * `get_vendor` — the public vendor record, fetched from the API Worker.
 *
 * Same contract as `get_product`: `GET /api/vendors/:slug` owns the allowlist,
 * so `vendors.contact_email` and the other internal columns cannot reach the
 * model through this tool. See `src/lib/api-client.ts`.
 *
 * Vendor-written text is then removed (AECI-2487, `src/lib/vendor-text.ts`):
 * the description, the headquarters and the parent company.
 *
 * ── NAMED FIELDS ONLY (AECI-2561) ────────────────────────────────────────────
 * The result is rebuilt from the fields the instruction names
 * (`vendor.company_facts`, `vendor.products`, `record.claim_status`) and the
 * slug and name the record list reads. The company facts keep their values,
 * which the API has already put through the §6.23 display rule; their source
 * lines stay on the vendor page. Ids, logos, social links, timestamps and
 * every product card's review and logo fields are left behind.
 */
import { defineTool } from '@flue/runtime';
import * as v from 'valibot';

import { apiGetJson, pathSegment, type ApiCaller } from '../lib/api-client';
import { isRecord, list, num, slugName, str, type Json } from '../lib/pick';
import { withoutVendorText } from '../lib/vendor-text';
import { slugArg } from '../lib/slug';

export const GetVendorInput = v.object({
  slug: slugArg('The vendor slug, e.g. "autodesk".'),
});

export type GetVendorArgs = v.InferOutput<typeof GetVendorInput>;

export type VendorRecord = {
  slug: string | null;
  company_name: string | null;
  website: string | null;
  claim_status: string | null;
  /** The public facts' values. A fact the display rule hides is `null`. */
  company_facts: {
    founded_year: number | null;
    company_size: string | null;
    ownership_type: string | null;
    funding_stage: string | null;
  };
  products: { slug: string; name: string | null; product_role: string | null }[];
};

export type GetVendorResult =
  | { found: false; slug: string; message: string }
  | { found: true; vendor: VendorRecord };

/** A fact's value, `{ value, source }` on the wire. */
function factValue(facts: Json, key: string): unknown {
  const fact = facts[key];
  return isRecord(fact) ? fact.value : null;
}

/** The record, from the payload with vendor text already removed. */
export function toVendorRecord(payload: Json): VendorRecord {
  const facts = isRecord(payload.company_facts) ? payload.company_facts : {};
  return {
    slug: str(payload.slug),
    company_name: str(payload.company_name),
    website: str(payload.website),
    claim_status: str(payload.claim_status),
    company_facts: {
      founded_year: num(factValue(facts, 'founded_year')),
      company_size: str(factValue(facts, 'company_size')),
      ownership_type: str(factValue(facts, 'ownership_type')),
      funding_stage: str(factValue(facts, 'funding_stage')),
    },
    products: list(payload.products).flatMap((card) => {
      const ref = slugName(card);
      if (!ref || !isRecord(card)) return [];
      return [{ ...ref, product_role: str(card.product_role) }];
    }),
  };
}

export async function getVendor(env: ApiCaller, args: GetVendorArgs): Promise<GetVendorResult> {
  const result = await apiGetJson<unknown>(env, `/api/vendors/${pathSegment(args.slug)}`);
  if (!result.ok) {
    return { found: false, slug: args.slug, message: result.message };
  }
  const payload = withoutVendorText('get_vendor', result.data);
  if (!isRecord(payload)) {
    return { found: false, slug: args.slug, message: 'Upstream returned a malformed response.' };
  }
  return { found: true, vendor: toVendorRecord(payload) };
}

export const getVendorTool = (env: ApiCaller) =>
  defineTool({
    name: 'get_vendor',
    description:
      'Fetch the public record for one AECi vendor (software company) by slug: its website, ' +
      'claim status, company facts (founding year, company size, ownership type and funding ' +
      'stage, each null when the site shows none), and its products with their roles. Text the ' +
      'vendor wrote, such as the description, is left out. Takes a vendor slug, not a company ' +
      'name; find_products rows carry it.',
    input: GetVendorInput,
    async run({ data }) {
      return { output: await getVendor(env, data) };
    },
  });
