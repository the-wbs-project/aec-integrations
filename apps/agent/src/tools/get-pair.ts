/**
 * `get_pair` — the integration between two named products.
 *
 * ── THE ENDPOINT ─────────────────────────────────────────────────────────────
 * `GET /api/products/:slug/integrations/:otherSlug`
 * (`apps/api/src/routes/product-pair.ts`, mounted in `apps/api/src/index.ts`).
 * The first slug is the CONTEXT product: the response orients every direction
 * and every attestation to it, so swapping the two arguments is a different,
 * equally valid request rather than an error.
 *
 * ── WHY IT IS NOT A D1 QUERY ─────────────────────────────────────────────────
 * The pair payload is the most mapper-dense surface in the product, and it is
 * where AECI-779 leaked: `attestations.note` is never reader-facing (AECI-779
 * for the AECi seed, AECI-1139 for vendor notes), and the shipped handler is what
 * withholds it. Going through that handler is how the agent inherits the rule
 * instead of re-deriving it. See `src/lib/api-client.ts`.
 *
 * Vendor-written text is then removed (AECI-2487, `src/lib/vendor-text.ts`):
 * each mechanism's name, description, pricing and maturity text, and every
 * vendor-typed release label.
 *
 * ── NAMED FIELDS ONLY (AECI-2561) ────────────────────────────────────────────
 * The result is rebuilt from the fields the instruction names: each
 * mechanism's kind and connector (`integration.mechanism_kind`), its
 * direction, each claim's data object, direction and agreement, and who
 * attested it (`integration.attestations`), and who maintains the page
 * (`record.maintained_by`). The two products keep the slug and name the record
 * list reads, and their vendor's name. Ids, logos, links, captions, the sync
 * headline and the two products' full cards are left behind.
 *
 * A pair with no edge is a 200 with an empty mechanism list, not a 404 — so
 * "found" here means the route resolved, and the caller should read `mechanisms`
 * to decide whether an integration actually exists. `moved_to` is kept: an empty
 * pair whose integration moved to another product would otherwise read as "no
 * integration on record".
 */
import { defineTool } from '@flue/runtime';
import * as v from 'valibot';

import { apiGetJson, pathSegment, type ApiCaller } from '../lib/api-client';
import { bool, isRecord, list, slugName, str, type Json } from '../lib/pick';
import { withoutVendorText } from '../lib/vendor-text';

export const GetPairInput = v.object({
  slug: v.pipe(v.string(), v.description('The context product slug, e.g. "procore".')),
  otherSlug: v.pipe(v.string(), v.description('The other product slug, e.g. "sage-intacct".')),
});

export type GetPairArgs = v.InferOutput<typeof GetPairInput>;

type PairProduct = { slug: string; name: string | null; vendor_name: string | null };

type PairClaim = {
  data_object_slug: string | null;
  data_object_name: string | null;
  direction: string | null;
  agreement: string | null;
  /** True when every company that voted on the flow denies it. */
  refuted?: true;
  attestations: { attestor: string | null; asserted: boolean | null }[];
};

export type PairMechanism = {
  mechanism_kind: string | null;
  /** The connector that delivers it, when it is delivered through one. */
  via: { slug: string; name: string | null } | null;
  direction: string | null;
  claims: PairClaim[];
};

export type PairRecord = {
  context_product: PairProduct | null;
  other_product: PairProduct | null;
  maintained_by: string | null;
  mechanisms: PairMechanism[];
  moved_to?: { context_slug: string | null; other_slug: string | null };
};

export type GetPairResult =
  | { found: false; slug: string; other_slug: string; message: string }
  | { found: true; pair: PairRecord };

function pairProduct(value: unknown): PairProduct | null {
  const ref = slugName(value);
  if (!ref || !isRecord(value)) return null;
  const vendor = isRecord(value.vendor) ? value.vendor : {};
  return { ...ref, vendor_name: str(vendor.name) };
}

function toClaim(value: unknown): PairClaim[] {
  if (!isRecord(value)) return [];
  return [
    {
      data_object_slug: str(value.data_object_slug),
      data_object_name: str(value.data_object_name),
      direction: str(value.direction),
      agreement: str(value.agreement),
      ...(value.refuted === true ? { refuted: true as const } : {}),
      attestations: list(value.attestations).flatMap((a) =>
        isRecord(a) ? [{ attestor: str(a.attestor), asserted: bool(a.asserted) }] : [],
      ),
    },
  ];
}

function toMechanism(value: unknown): PairMechanism[] {
  if (!isRecord(value)) return [];
  return [
    {
      mechanism_kind: str(value.mechanism_kind),
      via: slugName(value.via),
      direction: str(value.effective_direction) ?? str(value.direction),
      claims: list(value.claims).flatMap(toClaim),
    },
  ];
}

/** The record, from the payload with vendor text already removed. */
export function toPairRecord(payload: Json): PairRecord {
  const maintenance = isRecord(payload.maintenance) ? payload.maintenance : {};
  const moved = isRecord(payload.moved_to) ? payload.moved_to : null;
  return {
    context_product: pairProduct(payload.context_product),
    other_product: pairProduct(payload.other_product),
    maintained_by: str(maintenance.maintained_by),
    mechanisms: list(payload.mechanisms).flatMap(toMechanism),
    ...(moved
      ? { moved_to: { context_slug: str(moved.context_slug), other_slug: str(moved.other_slug) } }
      : {}),
  };
}

export async function getPair(env: ApiCaller, args: GetPairArgs): Promise<GetPairResult> {
  const path = `/api/products/${pathSegment(args.slug)}/integrations/${pathSegment(args.otherSlug)}`;
  const result = await apiGetJson<unknown>(env, path);
  if (!result.ok) {
    return { found: false, slug: args.slug, other_slug: args.otherSlug, message: result.message };
  }
  const payload = withoutVendorText('get_pair', result.data);
  if (!isRecord(payload)) {
    return {
      found: false,
      slug: args.slug,
      other_slug: args.otherSlug,
      message: 'Upstream returned a malformed response.',
    };
  }
  return { found: true, pair: toPairRecord(payload) };
}

export const getPairTool = (env: ApiCaller) =>
  defineTool({
    name: 'get_pair',
    description:
      'Fetch what is known about the integration between two AECi products, by their two slugs: ' +
      'each delivery mechanism (its kind, and the connector when one delivers it), which data ' +
      "objects flow and in which direction, each flow's agreement state and who attested it " +
      "(aeci, context = the first product's vendor, other = the second's), and who maintains " +
      'the record. Text the vendor wrote, such as a mechanism description, is left out. The ' +
      'first slug is the context product and the answer is oriented to it. An empty mechanism ' +
      'list means no integration is on record between the two; "moved_to" then names the pair ' +
      'it moved to, if it moved. To check several products against one partner, use ' +
      'integrations_with_partners instead.',
    input: GetPairInput,
    async run({ data }) {
      return { output: await getPair(env, data) };
    },
  });
