/**
 * `create_claim_offer`, the admin MCP server's first tool (AECI-2574). It makes the same
 * offer the admin form makes, through the same shared function (`createClaimOffer`), with
 * every refusal the form has. Only the vendor lookup is new: the tool takes a slug or an
 * id, where the form already knows the vendor's id.
 */

import {
  ApiErrorCode,
  ClaimOfferBasisSchema,
  ClaimOfferModeSchema,
  CreateClaimOfferSchema,
  type CreateClaimOfferResponse,
} from '@aeci/shared';
import { eq, or } from 'drizzle-orm';
import { z } from 'zod';

import type { Db } from '../../db/client';
import { vendors } from '../../db/schema';
import type { Env } from '../../env';
import { ApiError } from '../../errors';
import { enforceRateLimit } from '../../rate-limit-middleware';
import { createClaimOffer } from '../claim-offer-create';
import { CLAIM_OFFER_MCP_SOURCE } from '../claim-offers';
import type { resolveClaimantIdentity } from '../claimant-identity';
import type { ForwardContext } from '../moderation-forward';

export const CREATE_CLAIM_OFFER_TOOL = 'create_claim_offer';

export const CREATE_CLAIM_OFFER_DESCRIPTION = [
  'Make a claim offer: a link that lets one email address claim one vendor (company) on AEC Integrations.',
  'Returns the link once. Only a hash is stored, so copy it into the invitation email now.',
  'Before calling, check that we may email this address and that the person works for this company and may speak for it (docs/runbooks/claim-offers.md, "Who may be sent an offer").',
  'mode "approve" is a pre-approval: the claim is approved the moment it is sent. Use it only for someone already checked. mode "queue" sends the claim to the admin queue.',
  'basis is why we may email the address: "us" a United States work address, "group_b" a group B country with its condition met, "contacted" they wrote to us first. There is no default.',
  'Refusals write nothing: the vendor has a parent company and parent_ack is not true; the address is staff or holds a seat at another company; the address opted out (allowed only with basis "contacted" and opt_out_override_note); the address already has a live offer at this vendor.',
].join(' ');

/** The tool's input, as the MCP client sees it. Re-parsed with the form's schema. */
export const createClaimOfferInputShape = {
  vendor: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('The vendor, by its slug (as in /vendors/:slug) or its id.'),
  email: z.string().trim().min(1).max(200).describe('The address the offer is for.'),
  mode: ClaimOfferModeSchema.describe(
    '"approve" approves the claim on submit. "queue" sends it to the admin queue.',
  ),
  basis: ClaimOfferBasisSchema.describe(
    'Why we may email this address: "us", "group_b" or "contacted".',
  ),
  label: z
    .string()
    .max(40)
    .optional()
    .describe(
      'Optional label for comparing invitation wordings, for example "A". The vendor never sees it.',
    ),
  parent_ack: z
    .boolean()
    .optional()
    .describe('Set true only after checking who should claim a company that has a parent company.'),
  opt_out_override_note: z
    .string()
    .max(1000)
    .optional()
    .describe(
      'Only when the address opted out and the person asked to claim: what they said. Needs basis "contacted".',
    ),
};

export type CreateClaimOfferToolInput = z.infer<z.ZodObject<typeof createClaimOfferInputShape>>;

/** The vendor by slug or id, or `404 NOT_FOUND` with no guess. */
export async function resolveVendor(
  db: Db,
  ref: string,
): Promise<{ id: string; slug: string; companyName: string }> {
  const needle = ref.trim();
  const rows = await db
    .select({ id: vendors.id, slug: vendors.slug, companyName: vendors.companyName })
    .from(vendors)
    .where(or(eq(vendors.id, needle), eq(vendors.slug, needle.toLowerCase())))
    .limit(2);
  const byId = rows.find((r) => r.id === needle);
  const vendor = byId ?? rows[0];
  if (!vendor) {
    throw new ApiError(
      404,
      ApiErrorCode.NOT_FOUND,
      `No vendor has the slug or id "${needle}". Use the slug from the vendor's page address, /vendors/:slug.`,
      { details: { resource: 'vendor', ref: needle } },
    );
  }
  return vendor;
}

export interface CreateClaimOfferToolResult extends CreateClaimOfferResponse {
  vendor: { id: string; slug: string; name: string };
}

/** Run the tool for a caller the server has already verified as an admin. */
export async function runCreateClaimOffer(
  db: Db,
  env: Env,
  input: CreateClaimOfferToolInput,
  caller: {
    userId: string;
    siteOrigin: string;
    forward: ForwardContext;
    path: string;
    resolveIdentity?: typeof resolveClaimantIdentity;
  },
): Promise<CreateClaimOfferToolResult> {
  // A write, so the write bucket, keyed by the admin. A refusal past the limit writes nothing.
  await enforceRateLimit(
    'write',
    {},
    {
      env,
      executionCtx: caller.forward.executionCtx,
      request: caller.forward.req.raw,
      path: caller.path,
      userId: caller.userId,
      vendorId: null,
    },
  );
  const vendor = await resolveVendor(db, input.vendor);
  // The form's own schema: the same trimming, lowercasing and defaults.
  const payload = CreateClaimOfferSchema.parse({
    email: input.email,
    mode: input.mode,
    basis: input.basis,
    label: input.label,
    parent_ack: input.parent_ack,
    opt_out_override_note: input.opt_out_override_note,
  });
  const created = await createClaimOffer(db, env, payload, {
    vendorId: vendor.id,
    actorId: caller.userId,
    source: CLAIM_OFFER_MCP_SOURCE,
    siteOrigin: caller.siteOrigin,
    forward: caller.forward,
    resolveIdentity: caller.resolveIdentity,
  });
  return { ...created, vendor: { id: vendor.id, slug: vendor.slug, name: vendor.companyName } };
}
