import { COMPANY_SIZE_BANDS, FUNDING_STAGES, OWNERSHIP_TYPES } from './company-fact-vocabularies';
import { z } from 'zod';

import { CLAIM_DIRECTIONS, type ClaimDirection } from './integrations';
import { ProductSummarySchema } from './summary';
import type { PromoteConnectorPageResponse } from './promote-connector';

/**
 * `POST /api/promote` — push-based review app → app-DB promotion (supersedes the
 * pull-based `scripts/airtable-to-supabase-bulk-migrate.ts`, retired). The review
 * application sends one product plus its dependencies (vendors, taxonomy,
 * integrations) and the API upserts them, returning the created/updated IDs so
 * the review app can persist the mapping and re-push edits later.
 *
 * Idempotency model (locked decision): the review app holds the IDs. An entity
 * with `supabaseId` present is UPDATED by that ID; absent → CREATED and its new
 * ID is returned. There is no `external_id` column on Supabase — the review app
 * is the system of record for the rec-ID ↔ Supabase-UUID mapping.
 *
 * **Async since AECI-563.** The endpoint validates synchronously and returns
 * `202` {@link PromoteKickoffResponse}; the upsert runs in a Cloudflare Workflow
 * and the ID map arrives via `GET /api/promote/jobs/:id`
 * ({@link PromoteJobResponse}). The caller-supplied {@link PromoteJobIdSchema}
 * `jobId` is the *kick-off* idempotency key — a replay attaches to the existing
 * Workflow instance and can never commit twice. That is orthogonal to the
 * `supabaseId` model above, which remains the row-level create-vs-update key.
 *
 * Intra-payload links use a client-local `ref` (unique within the request).
 * The product references its vendors implicitly (every entry in `vendors[]`
 * becomes a `product_vendor`); integrations reference their endpoints by `ref`
 * (only the product in this bundle) or by `supabaseId` (an already-promoted
 * product). Slugs are server-generated — the review app never sends them.
 *
 * Enum values mirror the DB CHECK constraints in `docs/DATABASE_SCHEMA.md`.
 * Contract source of truth; no codegen (see `docs/API_CONTRACTS.md` §2).
 */

/**
 * The maintenance-marker review signal (AECI-616 / `STAGE_2_ATTESTATIONS_SPEC.md`
 * §13), accepted on vendors, products, and integrations alike.
 *
 * **Absence is load-bearing.** Omit the field and the stored `last_reviewed_at` is
 * left exactly as it was — that is what makes a plain re-promote (which re-asserts
 * `promotion_status` on every push) leave the record's advertised freshness alone.
 * Send it ONLY when a human actually re-checked the record. Send `null` to clear it.
 *
 * Deliberately stricter than the loose-string rule the rest of this contract follows
 * (`introducedAt` / `deprecatedAt` / the URL-ish fields, which stay loose because
 * over-strict validation would reject legitimate curated values). Here an unparseable
 * value would render as *no date at all* — silently, and indistinguishably from "never
 * reviewed" — so a 400 is strictly better than the lie.
 */
const ReviewSignalSchema = z
  .string()
  .refine((v) => Number.isFinite(Date.parse(v)), {
    message: 'lastReviewedAt must be a parseable date (ISO-8601)',
  })
  .nullish();

/** Enum vocabularies — kept in sync with the Postgres CHECK constraints. */
export const PRODUCT_ROLES = ['application', 'connector', 'hybrid'] as const;
export const RESEARCH_STATUSES = ['pending', 'in_progress', 'done', 'blocked'] as const;
export const PRIORITY_TIERS = ['tier_1', 'tier_2', 'tier_3', 'tier_4', 'tier_5'] as const;
export const PUBLIC_PRIVATE = ['public', 'private'] as const;

export * from './company-fact-vocabularies';

/**
 * The page a company fact was read from. It becomes a public link, so a URL that is
 * not `http` or `https` is refused here rather than at render.
 */
const FactSourceUrlSchema = z
  .string()
  .url()
  .refine((u) => /^https?:\/\//i.test(u), 'Must be an http or https URL')
  .nullish();
/** When the fact was checked, as the review app stored it. Loose like the rest of the wire. */
const FactCheckedAtSchema = z.string().min(1).nullish();
// This list must stay in lockstep with `IntegrationMechanismKindSchema`
// (`./integrations`), `MECHANISM_RANK` (`../algolia`), `VALID_MECHANISM_KINDS`
// (`apps/api/src/lib/drizzle-helpers.ts`), `MECHANISM_ORDER`
// (`apps/web/.../powered-hub-grouping.ts`) and the D1 CHECK. Nothing derives one
// from another, so `integrations.spec.ts` asserts the five agree (AECI-735).
//
// `integrator` (AECI-698) replaces `partner`: an SI or consultancy built and
// maintains the edge, neither endpoint vendor did. `partner` stays on the wire
// until the review app has re-keyed its 117 rows and re-promoted them (AECI-712,
// not yet run) — dropping it here would make the very push that carries the re-key
// fail validation. `iPaaS` stays PERMANENTLY, not pending anything: AECI-735
// settled that it is the marker behind the attestation gate, the Via lane and the
// powered hub, over edges whose connector is unpromoted. (AECI-700 parked Zapier and
// Workato until AECI-1064 reversed it on 2026-09-23; Make, n8n and Boomi remain.)
//
// One DEPLOYMENT caveat on `integrator`: it reaches
// `integrations_mechanism_kind_check` in `0027_powerful_killraven.sql`, so a
// payload carrying it passes Zod and then fails the CHECK in any environment that
// migration has not been applied to — production, until `stage-2` merges. See
// `docs/REVIEW_APP_PROMOTE_API.md` §3.4.
export const MECHANISM_KINDS = [
  'native',
  'iPaaS',
  'marketplace-app',
  'api',
  'webhook',
  'partner',
  'integrator',
] as const;
/**
 * Claim / attestation vocabularies (Stage 1.5 — `STAGE_1_5_SPEC.md` §3.2/§3.3).
 * A claim's `direction` is anchored to the integration's endpoints, where
 * **A = the integration's `sourceProduct`** and **B = its `targetProduct`**
 * (§3.1). That is the WIRE frame. A claim on a connector-evidenced pair is stored
 * re-anchored to the pair's id-sorted A/B instead, flipped when the source is B
 * (AECI-996, `apps/api/src/lib/claim-frame.ts`). Otherwise the stored value is
 * canonical and never rewritten; the
 * context-relative view (`inbound`/`outbound`) is a pure translation that lives
 * with the pair-page helpers (§7).
 *
 * **Since AECI-921 this is also the mechanism row's vocabulary.** It used to be
 * the *contrast* — `INTEGRATION_DIRECTIONS` was `one-way | bidirectional`, and
 * this comment opened by saying a claim's direction was "NOT" that. The two are
 * now the same three values with the same A/B anchoring, because a two-value
 * row-level direction could not say "flows target → source" and a whole class of
 * edges needs to (AECI-920).
 */
export { CLAIM_DIRECTIONS };

/**
 * The mechanism row's stored direction on the promote wire, anchored to the
 * payload's own `sourceProduct` / `targetProduct` exactly as `CLAIM_DIRECTIONS`
 * is (AECI-921). Identical to `CLAIM_DIRECTIONS` by construction, and aliased
 * rather than re-spelled so the two can never drift.
 */
export const INTEGRATION_DIRECTIONS = CLAIM_DIRECTIONS;

/** A claim's stored direction, relative to the integration row's own endpoints (§3.2). */
export type { ClaimDirection };

/**
 * The pre-AECI-921 wire spelling, still accepted. **Do not delete this without a
 * decision**, and do not read the array's presence as a deprecation in progress:
 * the review app is a separate repo on a separate deploy, so there is no moment
 * at which both sides change spelling together. A promote that arrives mid-window
 * carrying `one-way` must land, not 400.
 *
 * `docs/REVIEW_APP_PROMOTE_API.md` §3.4 states the window and what closes it.
 */
export const LEGACY_INTEGRATION_DIRECTIONS = ['one-way', 'bidirectional'] as const;

export type LegacyIntegrationDirection = (typeof LEGACY_INTEGRATION_DIRECTIONS)[number];

/**
 * Fold a wire direction — either spelling — into the stored vocabulary.
 *
 * `one-way` becomes `a_to_b` and `bidirectional` becomes `both`. That mapping is
 * lossless in this direction only: every legacy value has exactly one new
 * spelling, while `b_to_a` has no legacy one. Which is the point — the legacy
 * vocabulary could not express a reverse flow, so a payload that means `b_to_a`
 * has been arriving as `one-way` and rendering backwards (AECI-920).
 *
 * It anchors to the PAYLOAD's `sourceProduct` → `targetProduct`, not to any
 * canonical ordering. The connector-evidenced-pair arm of promote re-anchors from
 * here to its own id-sorted A/B; see `planConnectorEvidencedPairWrite`.
 */
export function normalizePromoteDirection(
  direction: ClaimDirection | LegacyIntegrationDirection,
): ClaimDirection {
  if (direction === 'one-way') return 'a_to_b';
  if (direction === 'bidirectional') return 'both';
  return direction;
}

/**
 * Who attests a claim. In Stage 1.5 only `aeci` is ever written; `vendor_a` /
 * `vendor_b` are additive-and-dormant — present in the contract, produced by no
 * 1.5 code path (§1.1/§3.3), reserved for the Stage 2 vendor portal.
 */
export const ATTESTATION_SOURCES = ['aeci', 'vendor_a', 'vendor_b'] as const;

/** Who attests a claim (§3.3). */
export type AttestationSource = (typeof ATTESTATION_SOURCES)[number];

/**
 * A reference to one entity, resolved at write time. Exactly one of `ref`
 * (points at another entity declared in this same payload) or `supabaseId`
 * (an entity already promoted in a prior request) must be set.
 */
export const EntityRefSchema = z
  .object({
    ref: z.string().min(1).optional(),
    supabaseId: z.string().uuid().optional(),
  })
  .refine((v) => (v.ref ? 1 : 0) + (v.supabaseId ? 1 : 0) === 1, {
    message: 'Provide exactly one of `ref` or `supabaseId`',
  });

export type EntityRef = z.infer<typeof EntityRefSchema>;

/**
 * A vendor of the product being promoted. `ref` is required so integrations in
 * the same payload can name it as their `builtByVendor`. URL-ish fields are
 * loose strings (curated upstream data is trusted; over-strict validation would
 * reject legitimate-but-unusual values).
 */
export const PromoteVendorSchema = z.object({
  ref: z.string().min(1),
  supabaseId: z.string().uuid().nullish(),
  companyName: z.string().min(1),
  /** When omitted, the first vendor in the array is treated as primary. */
  isPrimary: z.boolean().optional(),
  description: z.string().nullish(),
  website: z.string().nullish(),
  headquarters: z.string().nullish(),
  foundedYear: z.number().int().nullish(),
  publicPrivate: z.enum(PUBLIC_PRIVATE).nullish(),
  parentCompany: z.string().nullish(),
  companySize: z.enum(COMPANY_SIZE_BANDS).nullish(),
  fundingStage: z.enum(FUNDING_STAGES).nullish(),
  ownershipType: z.enum(OWNERSHIP_TYPES).nullish(),
  headquartersSourceUrl: FactSourceUrlSchema,
  headquartersCheckedAt: FactCheckedAtSchema,
  foundedYearSourceUrl: FactSourceUrlSchema,
  foundedYearCheckedAt: FactCheckedAtSchema,
  companySizeSourceUrl: FactSourceUrlSchema,
  companySizeCheckedAt: FactCheckedAtSchema,
  publicPrivateSourceUrl: FactSourceUrlSchema,
  publicPrivateCheckedAt: FactCheckedAtSchema,
  parentCompanySourceUrl: FactSourceUrlSchema,
  parentCompanyCheckedAt: FactCheckedAtSchema,
  fundingSourceUrl: FactSourceUrlSchema,
  fundingCheckedAt: FactCheckedAtSchema,
  linkedinUrl: z.string().nullish(),
  xUrl: z.string().nullish(),
  facebookUrl: z.string().nullish(),
  instagramUrl: z.string().nullish(),
  youtubeUrl: z.string().nullish(),
  /** Accepted and ignored (AECI-2513): the column is retired and promote no longer stores
   *  it. Kept so an existing review-app build keeps validating. */
  crunchbaseUrl: z.string().nullish(),
  wikiUrl: z.string().nullish(),
  /** Accepted and ignored (AECI-533): promote no longer stores it. */
  sourceUrl: z.string().nullish(),
  githubOrg: z.string().nullish(),
  phoneNumber: z.string().nullish(),
  contactEmail: z.string().nullish(),
  logoUrl: z.string().nullish(),
  /**
   * ACCEPTED AND IGNORED since AECI-520. `vendors.verified` is the paid
   * entitlement bit: it is set by the claim→account grant
   * (`STAGE_2_VENDOR_PORTAL_SPEC.md` §3) and cleared only by a deliberate
   * entitlement action, so a routine promote push must not be able to flip it
   * (which previously could silently un-verify a paying vendor). Kept in the
   * schema rather than removed so an existing review-app build keeps validating
   * — the server simply drops it.
   */
  verified: z.boolean().optional(),
  /** See {@link ReviewSignalSchema}. Absent leaves the stored value untouched. */
  lastReviewedAt: ReviewSignalSchema,
  // `maintainedBy` is deliberately NOT accepted here, on any entity. It flips to
  // `'vendor'` only via a live vendor attestation (AECI-301), and a routine
  // promote push carrying `'aeci'` would silently un-vendor a record the vendor
  // maintains — the same failure mode as `verified` above (AECI-520) and as the
  // wholesale claim replacement AECI-604 removed.
});

export type PromoteVendor = z.infer<typeof PromoteVendorSchema>;

/**
 * A usefulness group on the promote INPUT — looser than the stored
 * `UsefulnessGroup` (`./products`), which requires both `slug` AND `name`. The
 * review app identifies the audience/phase term by `slug` OR `name` (it carries
 * the review app's name, not the AECi slug — the Disciplines/Project-Phases tables
 * have no slug field), so exactly one is required here. The server resolves each
 * group to an EXISTING term and stores the canonical `{ slug, name }` it
 * resolved to — usefulness groups NEVER find-or-create (`REVIEW_APP_PROMOTE_API.md`
 * §3.3). `points` holds ≥ 1 bullet, in display order.
 */
const PromoteUsefulnessGroupSchema = z
  .object({
    slug: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    points: z.array(z.string().min(1)).min(1),
  })
  .refine((g) => Boolean(g.slug ?? g.name), {
    message: 'Provide `slug` or `name`',
  });

export type PromoteUsefulnessGroup = z.infer<typeof PromoteUsefulnessGroupSchema>;

/**
 * Promote-input usefulness: per-audience / per-phase narrative value. Each facet
 * array defaults to empty so a partial block (`{ audiences: [...] }`) is valid;
 * send `usefulness: null` (or omit it) when there is no value for either facet.
 */
export const PromoteUsefulnessSchema = z.object({
  audiences: z.array(PromoteUsefulnessGroupSchema).default([]),
  phases: z.array(PromoteUsefulnessGroupSchema).default([]),
});

export type PromoteUsefulness = z.infer<typeof PromoteUsefulnessSchema>;

/**
 * The product being promoted. Taxonomy is sent as names or slugs, matched
 * find-only by stored slug, then stored name (AECI-970). A value that matches
 * nothing is reported in `skipped[]` and never created (AECI-1048; trades
 * always were find-only). `extensionOf` lists host products this product
 * extends — host products must already be promoted (use `supabaseId`).
 */
export const PromoteProductSchema = z.object({
  ref: z.string().min(1),
  supabaseId: z.string().uuid().nullish(),
  name: z.string().min(1),
  productRole: z.enum(PRODUCT_ROLES).default('application'),
  description: z.string().nullish(),
  /**
   * The one-line hero summary (AECI-2198, `REVIEW_APP_PROMOTE_API.md` §3.3). Omitted
   * leaves the stored value untouched, `null` clears it. Trimmed and collapsed to one
   * line; over 155 characters after that refuses the whole payload with
   * `400 VALIDATION_FAILED` before any job starts.
   */
  summary: ProductSummarySchema.optional(),
  website: z.string().nullish(),
  toolIntegrationsUrl: z.string().nullish(),
  apiDocsUrl: z.string().nullish(),
  // Accepted and ignored since AECI-534: the column left the product. Kept so an
  // older review-app payload still validates (as AECI-520 did for `verified`).
  hasApiDocs: z.boolean().optional(),
  /** Accepted and ignored (AECI-533): promote no longer stores it. */
  toolIntegrationCheckNotes: z.string().nullish(),
  logoUrl: z.string().nullish(),
  researchStatus: z.enum(RESEARCH_STATUSES).nullish(),
  /** Accepted and ignored (AECI-533): promote no longer stores it. */
  researchNotes: z.string().nullish(),
  priorityTier: z.enum(PRIORITY_TIERS).nullish(),
  /** Accepted and ignored (AECI-533): promote no longer stores it. */
  priorityScore: z.number().nullish(),
  googleTrendsIndex: z.number().int().min(0).max(100).nullish(),
  /** Accepted and ignored (AECI-533): promote no longer stores it. */
  searchVolumeMonthly: z.number().int().nullish(),
  /** Accepted and ignored (AECI-533): promote no longer stores it. */
  redditMentions24mo: z.number().int().nullish(),
  /** Accepted and ignored (AECI-533): promote no longer stores it. */
  adminNotes: z.string().nullish(),
  // Per-audience / per-phase narrative value. Resolved server-side against
  // existing terms (find-only) and stored as slug-based jsonb;
  // `null` clears the column, absent leaves it untouched. See the route's
  // `resolveUsefulnessFacet` and `REVIEW_APP_PROMOTE_API.md` §3.3.
  usefulness: PromoteUsefulnessSchema.nullish(),
  // Closed vocabularies, resolved server-side **find-only** by stored slug, then
  // stored name (AECI-970, AECI-1048). An unmatched value is dropped and reported
  // in `skipped[]` with `kind: 'category' | 'audience' | 'phase'`; it is never
  // created. Adding a term is a PR to `apps/api/seed/taxonomy.sql`.
  categories: z.array(z.string().min(1)).default([]),
  audiences: z.array(z.string().min(1)).default([]),
  phases: z.array(z.string().min(1)).default([]),
  // The fourth taxonomy facet — "what work does the buyer's company sell?"
  // (`STAGE_1_SPEC.md` §5.5a, `docs/TRADES_VOCABULARY.md`). Values are trade
  // slugs, names, OR aliases, resolved server-side **find-only** against the
  // seeded closed vocabulary by slug → name → alias, case-insensitively. As with
  // the three facets above, an unmatched value is never created: it is
  // dropped and reported in `skipped[]` with `kind: 'trade'` (a typo minting
  // `paving-contractors` alongside `paving-asphalt` would split a trade page's
  // products across two permanent URLs). Sparse by design — send trades only for
  // products with trade-SPECIFIC value; horizontal platforms send none.
  trades: z.array(z.string().min(1)).default([]),
  extensionOf: z.array(EntityRefSchema).default([]),
  /**
   * The platform this product is a module of (AECI-2343, `STAGE_1_5_SPEC.md` §14.6).
   * Absent leaves the stored link untouched, `null` deletes it, a value sets it. The
   * platform must already be promoted, so it is named by `supabaseId` (the
   * `superRefine` refuses a `ref`), and it may not also be in `extensionOf`: one pair
   * holds one kind. A value that does not resolve, names this product, names a module,
   * or is sent for a product that has modules goes to `skipped[]` with
   * `kind: 'module'`, and the stored link stays (the AECI-730 rule).
   */
  moduleOf: EntityRefSchema.nullish(),
  /**
   * The data objects this module or platform holds (AECI-2343, §14.4 and §14.6). Slugs
   * or aliases of the closed `taxonomy_data_objects` vocabulary, resolved find-only as a
   * claim's `dataObject` is. Absent leaves the list untouched; a value replaces it with
   * the values that resolve. `null` is not accepted. Fenced by
   * `products.data_objects_source`: once a vendor or AECi edits the list, promote stops
   * writing it and reports `preserved[]` with `kind: 'data_objects'`.
   */
  dataObjects: z.array(z.string().min(1)).optional(),
  /** See {@link ReviewSignalSchema}. Absent leaves the stored value untouched — so
   *  a re-promote that changed a description does not re-advertise the record as
   *  freshly reviewed. */
  lastReviewedAt: ReviewSignalSchema,
});

export type PromoteProduct = z.infer<typeof PromoteProductSchema>;

/**
 * What `product_proposals.payload` holds (AECI-1416; ruled 2026-10-19, "accept means
 * exactly what was sent"). The whole product as the review app sent it, frozen, with
 * every vendor the payload named, owned and unowned. Accept (AECI-1417) creates the
 * product from this and links every vendor here, nothing else.
 *
 * Payload `ref`s are throwaway labels, so every vendor carries the AECi `vendorId` it
 * resolved to in the proposing promote: the stored row for a vendor with a live
 * `supabaseId`, or the row that same batch created for a new one. `isPrimary` is the
 * resolved flag (the payload's, or `true` for the first vendor). `sent` is the vendor
 * object exactly as validated. Integrations are not stored (ruling Q4).
 */
export interface ProductProposalVendor {
  vendorId: string;
  isPrimary: boolean;
  /** Whether the vendor owned its record when the proposal was stored. */
  owned: boolean;
  sent: PromoteVendor;
}
export interface ProductProposalPayload {
  version: 1;
  product: PromoteProduct;
  vendors: ProductProposalVendor[];
}

/**
 * One attestation on a claim: who asserts it and whether they affirm it
 * (`STAGE_1_5_SPEC.md` §3.3). In Stage 1.5 AECi writes exactly one attestation
 * per claim (`source: 'aeci', asserted: true`). `introducedAt` / `deprecatedAt`
 * are **dormant** version stamps for the Stage 2 timeline (AECI-303) — accepted
 * by the contract but written by no 1.5 code path; kept as loose ISO date strings
 * (the review app emits JSON, and over-strict validation would reject legitimate
 * values, consistent with the rest of this contract).
 */
export const PromoteAttestationSchema = z.object({
  source: z.enum(ATTESTATION_SOURCES),
  asserted: z.boolean(),
  introducedAt: z.string().nullish(),
  deprecatedAt: z.string().nullish(),
  note: z.string().nullish(),
});

export type PromoteAttestation = z.infer<typeof PromoteAttestationSchema>;

/**
 * One claim: a `dataObject` flowing in a `direction` through the enclosing
 * integration (mechanism) row — the claim's identity is anchored to that row
 * (`STAGE_1_5_SPEC.md` §3.1). `dataObject` is a slug OR a name/alias; the server
 * resolves it **find-only** against the seeded `taxonomy_data_objects` (§2). A
 * miss is reported in the promote response's `skipped[]` with `kind: 'claim'` —
 * never a 500 (§5.1, §6.2). Claims are nested under each integration; a claim is
 * only ingested when its integration is (the §5.1 withhold rule).
 */
export const PromoteClaimSchema = z.object({
  dataObject: z.string().min(1),
  direction: z.enum(CLAIM_DIRECTIONS),
  attestations: z.array(PromoteAttestationSchema).default([]),
});

export type PromoteClaim = z.infer<typeof PromoteClaimSchema>;

/**
 * An integration incident to the product being promoted. One endpoint is the
 * product in this bundle (`{ ref: <product.ref> }`); the other must already be
 * promoted (`{ supabaseId }`). Integrations whose other endpoint isn't promoted
 * yet should simply be omitted — they migrate when that product is promoted.
 */
export const PromoteIntegrationSchema = z.object({
  ref: z.string().min(1),
  supabaseId: z.string().uuid().nullish(),
  name: z.string().nullish(),
  sourceProduct: EntityRefSchema,
  targetProduct: EntityRefSchema,
  builtByVendor: EntityRefSchema.nullish(),
  poweredByProduct: EntityRefSchema.nullish(),
  mechanismKind: z.enum(MECHANISM_KINDS).nullish(),
  mechanismName: z.string().nullish(),
  // AECI-921: accepts BOTH spellings, and `.transform` normalises the legacy one
  // in place so every downstream reader sees `a_to_b | b_to_a | both` and no
  // ingest code has to know the window exists. `one-way` maps to `a_to_b` because
  // the wire value has always been anchored to this payload's own
  // `sourceProduct` → `targetProduct`, which is exactly what `a_to_b` means.
  direction: z
    .enum([...INTEGRATION_DIRECTIONS, ...LEGACY_INTEGRATION_DIRECTIONS])
    .nullish()
    .transform((d) => (d === null || d === undefined ? d : normalizePromoteDirection(d))),
  description: z.string().nullish(),
  listingUrl: z.string().nullish(),
  docsUrl: z.string().nullish(),
  website: z.string().nullish(),
  mechanismUrl: z.string().nullish(),
  pricingModel: z.string().nullish(),
  maturity: z.string().nullish(),
  notes: z.string().nullish(),
  // Claims attach to THIS mechanism row (§3.1) and ride with it: a claim is
  // emitted/ingested only when the integration is (both endpoints promoted —
  // the §5.1 withhold rule). Optional; defaults to []. An unresolved `dataObject`
  // lands in the response's `skipped[]` with `kind: 'claim'` (§5.1, §6.2).
  claims: z.array(PromoteClaimSchema).default([]),
  /** See {@link ReviewSignalSchema}. Absent leaves the stored value untouched. */
  lastReviewedAt: ReviewSignalSchema,
});

export type PromoteIntegration = z.infer<typeof PromoteIntegrationSchema>;

/**
 * Full promote payload: one product, its vendors, its integrations. The
 * `superRefine` enforces structural integrity that can't be expressed per-field:
 * globally-unique `ref`s, and `ref`-form links pointing at a declared entity.
 */
/**
 * Caller-supplied promote **job id** — the idempotency key of the async ingest
 * (AECI-563). It becomes the Cloudflare Workflow *instance id* verbatim, so the
 * charset and the 100-character ceiling are the platform's, not ours: instance
 * ids are capped at 100 chars, and a replayed kick-off with the same id attaches
 * to the existing instance instead of starting a second one (`create({ id })`
 * throws on a duplicate → the handler returns the same `jobId`, never a second
 * commit).
 *
 * The floor of 8 characters is ours: a 1–2 character id is almost certainly a
 * caller bug (a loop index, a truthiness accident) and would silently collide
 * across products, folding two different promotes onto one instance.
 */
export const PromoteJobIdSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9_-]{8,100}$/,
    'jobId must be 8–100 characters of [A-Za-z0-9_-] (it becomes the Workflow instance id)',
  );

export const PromotePayloadSchema = z
  .object({
    /**
     * Optional idempotency key for the kick-off (AECI-563). Supply it — the review
     * app stamps `promote_job_id` on its own product row BEFORE pushing (AECI-567), so
     * a retry replays the same id and can never double-commit. Omitted → the server
     * generates one, which still returns a pollable job but gives the caller no
     * replay protection.
     */
    jobId: PromoteJobIdSchema.optional(),
    vendors: z.array(PromoteVendorSchema).default([]),
    // Optional: a vendor-only or integration-only push (e.g. "I edited just the
    // vendor on review and want it live") omits `product`. When present, it
    // drives taxonomy + join rows as the product-centric promote.
    product: PromoteProductSchema.optional(),
    integrations: z.array(PromoteIntegrationSchema).default([]),
  })
  .superRefine((payload, ctx) => {
    const product = payload.product;
    const vendorRefs = new Set<string>();
    const allRefs = new Map<string, string>(); // ref → owner path (for dup detection)

    // A completely empty payload is a no-op mistake — reject it.
    if (!payload.vendors.length && !product && !payload.integrations.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Payload must include at least one of `vendors`, `product`, or `integrations`',
        path: [],
      });
      return;
    }

    const claim = (ref: string, path: (string | number)[]) => {
      if (allRefs.has(ref)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate ref "${ref}" — refs must be unique across the payload`,
          path,
        });
      }
      allRefs.set(ref, path.join('.'));
    };

    payload.vendors.forEach((v, i) => {
      vendorRefs.add(v.ref);
      claim(v.ref, ['vendors', i, 'ref']);
    });
    if (product) claim(product.ref, ['product', 'ref']);
    payload.integrations.forEach((intg, i) => claim(intg.ref, ['integrations', i, 'ref']));

    // `extensionOf` cannot use `ref`: the only product in the payload is this
    // product, and a product can't be an extension of itself. Hosts are
    // promoted separately → reference them by `supabaseId`.
    product?.extensionOf.forEach((host, i) => {
      if (host.ref) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'extensionOf must reference a host product by `supabaseId`, not `ref`',
          path: ['product', 'extensionOf', i, 'ref'],
        });
      }
    });

    // AECI-2343 (§14.6): the same rule for the platform, and one kind per pair. A
    // `moduleOf` that is also in `extensionOf` would ask for two rows on one primary key.
    if (product?.moduleOf) {
      if (product.moduleOf.ref) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'moduleOf must reference a platform product by `supabaseId`, not `ref`',
          path: ['product', 'moduleOf', 'ref'],
        });
      }
      const platformId = product.moduleOf.supabaseId;
      if (platformId && product.extensionOf.some((host) => host.supabaseId === platformId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'moduleOf names a product that extensionOf also names; one pair holds one kind',
          path: ['product', 'moduleOf', 'supabaseId'],
        });
      }
    }

    payload.integrations.forEach((intg, i) => {
      const checkProductRef = (endpoint: EntityRef, field: string) => {
        if (!endpoint.ref) return;
        if (!product) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${field} uses a \`ref\` but this payload has no product; reference products by \`supabaseId\``,
            path: ['integrations', i, field, 'ref'],
          });
        } else if (endpoint.ref !== product.ref) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${field} \`ref\` must be the product being promoted ("${product.ref}"); reference other products by \`supabaseId\``,
            path: ['integrations', i, field, 'ref'],
          });
        }
      };
      checkProductRef(intg.sourceProduct, 'sourceProduct');
      checkProductRef(intg.targetProduct, 'targetProduct');
      if (intg.poweredByProduct) checkProductRef(intg.poweredByProduct, 'poweredByProduct');
      if (intg.builtByVendor?.ref && !vendorRefs.has(intg.builtByVendor.ref)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `builtByVendor \`ref\` "${intg.builtByVendor.ref}" is not a vendor declared in this payload`,
          path: ['integrations', i, 'builtByVendor', 'ref'],
        });
      }
    });
  });

export type PromotePayload = z.infer<typeof PromotePayloadSchema>;

// ─── Response shapes ─────────────────────────────────────────────────────────
export type PromoteOperation = 'created' | 'updated';
/**
 * `'created'` is historical. Since AECI-1048 promote resolves every taxonomy facet
 * find-only, so a new job only ever reports `'reused'`. The value stays because a
 * replayed job (AECI-571) returns its stored response verbatim, and jobs from before
 * AECI-1048 recorded `'created'` for a minted term.
 */
export type PromoteTaxonomyOperation = 'created' | 'reused';

export interface PromoteEntityResult {
  ref: string;
  id: string;
  slug: string;
  operation: PromoteOperation;
}

export interface PromoteIntegrationResult {
  ref: string;
  id: string;
  operation: PromoteOperation;
  /**
   * Source / target product slugs of the promoted integration. Present so the
   * cache-tag + IndexNow derivers can purge BOTH pair-page orientations
   * (`/products/:a/integrations/:b` and its 301 twin — §7.1) without a DB read.
   * Optional here — this contract-only change (AECI-291) lands the shape; the
   * ingest handler populates and consumes them (§6.2, AECI-297). Consumers must
   * tolerate their absence.
   */
  sourceSlug?: string;
  targetSlug?: string;
  /**
   * Slug of the connector product whose page this promote invalidated
   * (`integrations.powered_by_product_id`, or the connector of the
   * `connector_evidenced_pairs` row). Present so the cache-tag deriver can purge
   * the connector's own product detail page — its "Integrations it powers" hub
   * view (Stage 1.5 Addendum B) renders this edge, and without the tag it would
   * sit stale until the TTL. Absent when the integration has no powered-by
   * product, and older responses omit it entirely, so consumers must tolerate
   * its absence.
   *
   * **It is a purge target, not a read-back of what was stored (AECI-888).** On a
   * DE-ROUTE — an explicit `poweredByProduct: null` that moves an edge out of
   * `connector_evidenced_pairs` — the stored column ends up NULL and this field
   * carries the connector the edge moved AWAY from, because that is the page that
   * just went stale. Do not treat it as the edge's current connector.
   */
  poweredBySlug?: string;
  /**
   * The two endpoint product slugs this edge moved **away from** (AECI-953), when this
   * promote re-pointed an endpoint. Absent otherwise, and absent on responses from an
   * API Worker that predates the field — consumers must tolerate that.
   *
   * **A purge target, not state.** Nothing stores these; they name the pair page whose
   * content just vanished. The edge's row moved in place and keeps its id, but the pair
   * page is keyed by two product slugs, so the OLD URL is the one that went stale and
   * no other rule reaches it: it is not the promoted product, not a current endpoint,
   * and not the new pair. `cacheTagsForPromote` turns them into `pair:{min}__{max}`
   * plus a `product:` tag per slug. The durable half of the same event is the
   * `integration_endpoint_moves` row the ingest writes, which is what makes the old URL
   * 301 rather than merely repaint.
   *
   * Unordered — `pairCacheTag` sorts them.
   */
  movedFromSlugs?: [string, string];
  /**
   * The connector product this edge moved **away from** (AECI-1897), when this promote
   * re-pointed the connector to a different product. Absent otherwise. A de-route
   * (connector cleared) already names the old connector in {@link poweredBySlug}, so
   * this field is absent there too.
   *
   * **A purge and re-index target, not state.** The old connector's page still lists
   * the edge, and its vendor's reach count moved. Optional, and consumers must
   * tolerate its absence, like every slug on this result.
   */
  movedFromConnectorSlug?: string;
}

export interface PromoteTaxonomyResult {
  slug: string;
  id: string;
  operation: PromoteTaxonomyOperation;
}

/**
 * Something in the payload that was accepted but not written.
 *
 * `vendor` / `product` are the AECI-520 claimed-vendor block: once a vendor has
 * a granted `vendor_admin` seat, its row and every product it owns are
 * vendor-owned and the review app may not overwrite them. Those two and
 * `review-signal` (AECI-981) mean "this WOULD have been written but policy said
 * no"; the connector-lane four mean "this could not be resolved".
 * `category` / `audience` / `phase` (AECI-1048) and `trade` mean the value did
 * not resolve to the seeded closed vocabulary. Re-sending will not clear them:
 * the sender's vocabulary has drifted from `apps/api/seed/taxonomy.sql`.
 */
export interface PromoteSkipped {
  ref: string;
  kind:
    | 'integration'
    | 'extension'
    | 'usefulness'
    | 'claim'
    | 'trade'
    // ── Find-only taxonomy facets (AECI-1048) ─────────────────────────────
    // `ref` is the product's `ref`; `reason` quotes the value that missed.
    | 'category'
    | 'audience'
    | 'phase'
    | 'vendor'
    | 'product'
    // ── Connector lane (AECI-714) ──────────────────────────────────────────
    // All four mean "this could not be RESOLVED" — the majority meaning of this
    // type — and never "policy said no". They exist because the connector sync is
    // PAGED and pages are not atomic with each other, so a page can legitimately
    // reference a row that a later page carries.
    //
    // AECI-891 note: that reading covers these four and NOT the reach-pair claims
    // that ride the same endpoint under `kind: 'claim'`. Five of a claim's six skip
    // reasons ARE "policy said no" and are not cleared by re-sending — see
    // `REVIEW_APP_PROMOTE_API.md` §3a. Do not generalise the sentence above to
    // every skip this endpoint emits. Widened here rather than given
    // their own array because `logPromoteSkips` is already generic over `kind` and
    // the review app's §4 skip handling is one code path on both sides.
    | 'connector-catalog'
    | 'connector-stub'
    | 'connector-mapping'
    | 'connector-pair'
    // ── The maintenance fence (AECI-981) ───────────────────────────────────
    // A THIRD meaning, and the one closest to `vendor` / `product` above:
    // "policy said no". The row itself WAS written — only the `lastReviewedAt`
    // you sent was refused, because the record is vendor-maintained and the
    // marker's vendor branch renders `Vendor maintained · Updated <date>`.
    // Letting an AECi review date fill that slot would attribute AECi's work to
    // the vendor, which is the mis-attribution `STAGE_2_ATTESTATIONS_SPEC.md`
    // §13.5 branch-scopes the pair page to prevent.
    //
    // `ref` is the entity's own payload `ref`; `reason` names which entity type
    // it was, because refs are only unique within their own array.
    //
    // **Actionable, not an error.** Re-sending will not clear it. If the record
    // genuinely needs an AECi review date, the vendor has to stop maintaining it
    // first. See `REVIEW_APP_PROMOTE_API.md` §3.6a.
    | 'review-signal'
    // ── Product relations (AECI-2343, `STAGE_1_5_SPEC.md` §14.6) ──────────────
    // `ref` is the product's `ref`. `module`: a `moduleOf` value promote refused (it
    // did not resolve, named the product itself or a module, or the product has
    // modules); the stored link is unchanged. `data_object`: a `dataObjects` value that
    // did not resolve to the vocabulary, or that is in the platform's own list (the
    // "platform-wide" reason), or the whole field when the product has no family.
    | 'module'
    | 'data_object';
  reason: string;
  /**
   * The EXISTING app-DB row that caused the skip, when there is one to name.
   * Only the twin guards set it today: on `kind: 'integration'` with
   * `reason: 'VENDOR_OWNED_TWIN'` it is the vendor-held row the payload edge would
   * have twinned. That is an `integrations` row the edge strongly matches (AECI-1011),
   * or a `connector_evidenced_pairs` row holding the same connector and pair
   * (AECI-1088). `REVIEW_APP_PROMOTE_API.md` §4c. Absent otherwise.
   */
  existingId?: string;
  /**
   * The `product_proposals` row this skip is about (AECI-1416), on `kind: 'product'`
   * only. Set when a NEW product for a vendor that owns its record was stored as a
   * proposal to the owner instead of being created, and when a re-send of a ref that
   * already has a proposal (open, accepted or declined) was refused.
   * `REVIEW_APP_PROMOTE_API.md` §4a. **Optional and additive**: a result written by an
   * API Worker that predates AECI-1416 has no such key, so read it as possibly absent.
   */
  proposalId?: string;
}

/**
 * An EXISTING row this promote deliberately left alive (AECI-604 /
 * `STAGE_2_ATTESTATIONS_SPEC.md` §3.3).
 *
 * Deliberately a separate array from {@link PromoteSkipped} rather than more
 * `kind`s on it, because the two carry opposite signals. `skipped` is "something
 * you sent was not written" — the review app is told to inspect it and act
 * (`REVIEW_APP_PROMOTE_API.md` §4). `preserved` is "something you did NOT send
 * survived anyway", which is never actionable for the caller and never an error:
 * it is the operator's receipt that replace-by-origin worked. Folding them
 * together would make every claimed product's re-promote look like it had
 * problems.
 *
 * `ref` is the enclosing **integration**'s `ref`, matching how `kind: 'claim'`
 * entries in `skipped` are addressed — claims have no `ref` of their own. The
 * one exception is `kind: 'usefulness'`, whose `ref` is the PRODUCT's `ref`,
 * because that is the entity the field hangs off.
 *
 * Entries are aggregated per `(ref, kind, reason)` with a `count`, so a mechanism
 * retaining nine vendor claims reports one row saying nine, not nine rows.
 *
 * **`kind: 'usefulness'` is advisory in a way the other two are not (AECI-963).**
 * The claim/attestation kinds are computed from the same plan that writes them,
 * so they are exact. The usefulness fence is enforced INSIDE the SQL UPDATE (so
 * a vendor edit landing mid-promote still wins), while this receipt comes from
 * the planning read a moment earlier. In the narrow window between the two, the
 * receipt can be absent for a value that was in fact preserved. The SQL is
 * authoritative; this is the notification. It can never report the opposite
 * error — a preserved receipt with no fence — because nothing clears
 * `usefulness_source`. (AECI-1407 briefly lifted the fence when a license ended;
 * removed 2026-10-19, AECI-1414, ruling on AECI-1341.)
 */
export interface PromotePreserved {
  ref: string;
  /** `data_objects` (AECI-2343, §14.6): the product's data-object list is vendor- or
   *  admin-authored (`products.data_objects_source`), so the `dataObjects` sent was not
   *  written. `ref` is the product's `ref`. Advisory exactly as `usefulness` is: the
   *  fence is enforced inside the SQL. */
  kind: 'claim' | 'attestation' | 'usefulness' | 'data_objects';
  reason: string;
  count: number;
}

/**
 * One optional FK an integration named that AECi could **not** resolve, so the
 * column was left out of the write entirely (AECI-730).
 *
 * **This is not `skipped[]`, and the difference is the whole point.** A `skipped`
 * entry means the row was never written. An entry here means the integration row
 * DID land — it is simply missing this one link. Before AECI-730 an unresolvable
 * `poweredByProduct` produced neither: the edge was written with a NULL FK and the
 * only signal was the *absence* of `poweredBySlug` from the result.
 *
 * **Expect a steady, non-zero stream of these, and do not treat them as errors.**
 * The commonest cause is a connector AECi has not promoted (Make, n8n, Boomi), so
 * for those edges this is the expected state, not a backlog that drains. Re-pushing
 * will not change it. Zapier and Workato were the largest source while AECI-700
 * parked them; AECI-1064 reversed that on 2026-09-23. The actionable case is the other one: a connector that *is* meant to be in
 * the directory but hasn't been promoted yet — promote it, then re-push this edge.
 */
export interface PromoteUnresolvedLink {
  /** The enclosing integration's payload `ref`. */
  ref: string;
  /**
   * Which link failed to resolve. `powered_by` ← the payload's `poweredByProduct`
   * (DB column `integrations.powered_by_product_id`); `built_by` ← `builtByVendor`
   * (`integrations.built_by_vendor_id`).
   */
  field: 'powered_by' | 'built_by';
  /**
   * The id the payload carried. `null` only for the `{ ref }` form, which resolves
   * within the bundle and therefore effectively never lands here.
   */
  supabaseId: string | null;
  /**
   * What the stored column holds as a result.
   *
   * - `unset` — the integration was **created**, so the column is NULL.
   * - `preserved` — the integration was **updated** and the column was left exactly
   *   as it already was, which may itself be NULL. This is the AECI-730 clobber
   *   guard: before it, an unresolvable link on an update actively *cleared* a
   *   correct FK that an earlier promote had set.
   */
  outcome: 'unset' | 'preserved';
  reason: string;
}

/**
 * The ID map the review app persists. `product` is `null` for a vendor-only or
 * integration-only push (no `product` was sent) — and, since AECI-520, also when
 * the product was BLOCKED because a claimed vendor owns it; the two are told
 * apart by a `{ ref: <product.ref>, kind: 'product' }` entry in `skipped`, whose
 * `ref` only ever appears when a product was actually sent. A blocked vendor is
 * likewise absent from `vendors[]`. Omission (rather than an `operation:
 * 'blocked'`) is deliberate: every post-commit deriver — cache-tag purge,
 * IndexNow, Algolia — iterates these arrays unconditionally, so
 * omitting the entity excludes it from all of them by default rather than by
 * remembering to guard six call sites.
 *
 * `skipped` also lists integrations/extensions that couldn't be linked because an
 * endpoint wasn't resolvable (e.g. the other product isn't promoted yet),
 * usefulness groups that didn't resolve to an existing audience/phase term,
 * claims whose `dataObject` failed find-only resolution against the seeded
 * vocabulary (`kind: 'claim'`), and categories / audiences / phases / trades that
 * failed find-only resolution against their seeded vocabulary (`kind: 'category'`,
 * `'audience'`, `'phase'`, `'trade'`) — surfaced rather than silently dropped.
 *
 * `preserved` is the mirror image, added by AECI-604: rows that were NOT in the
 * payload and were kept anyway because a vendor owns them — extended by AECI-963
 * to the `usefulness` COLUMN, which is preserved even though it WAS in the
 * payload. See {@link PromotePreserved}.
 */
export interface PromoteResponse {
  vendors: PromoteEntityResult[];
  product: PromoteEntityResult | null;
  integrations: PromoteIntegrationResult[];
  taxonomy: {
    categories: PromoteTaxonomyResult[];
    audiences: PromoteTaxonomyResult[];
    phases: PromoteTaxonomyResult[];
    /**
     * Trades the product resolved to. Always `operation: 'reused'` — the `trade`
     * vocabulary is closed and resolves find-only (`STAGE_1_SPEC.md` §5.5a), so
     * promote can only ever match an existing term, never mint one. Since
     * AECI-1048 the three facets above behave the same way. Always
     * present; empty for a push with no product or no resolvable trades.
     */
    trades: PromoteTaxonomyResult[];
  };
  skipped: PromoteSkipped[];
  /**
   * Existing claims/attestations this promote left alive because they are
   * vendor-owned (AECI-604), plus the product's `usefulness` column when a vendor
   * has authored it (AECI-963). Always present; empty for the ordinary promote of
   * an unclaimed product, which is still the overwhelming majority.
   */
  preserved: PromotePreserved[];

  /**
   * Integrations that WERE written but whose `poweredByProduct` / `builtByVendor`
   * link could not be resolved, so that column was left out of the write (AECI-730).
   * Distinct from `skipped[]` — see {@link PromoteUnresolvedLink}.
   *
   * Always emitted (as `[]` when clean) by any AECi build carrying AECI-730. It is
   * declared **optional** only for backward compatibility: a promote job whose
   * `promote_jobs` ledger row or `promote:result:{jobId}` KV mirror was written by
   * an older build has no such key, and that stored `PromoteResponse` is replayed
   * verbatim. Consumers must tolerate its absence — read it as `?? []`.
   */
  unresolvedLinks?: PromoteUnresolvedLink[];
}

// ─── Async job protocol (AECI-563) ───────────────────────────────────────────
/**
 * `POST /api/promote` no longer commits inline. It validates synchronously, starts
 * a Cloudflare Workflow carrying the bundle, and returns this `202` immediately —
 * so the commit's durability no longer depends on the caller's HTTP connection
 * surviving (the stranding bug of AECI-561: the batch committed, the response with
 * the assigned IDs was lost, and the Airtable write-back never ran).
 *
 * `jobId` is the caller's own id when they supplied one, otherwise the
 * server-generated fallback. Either way it is the ONLY handle to the result —
 * persist it before pushing. The response also carries a `Location` header
 * pointing at the poll endpoint.
 */
export interface PromoteKickoffResponse {
  jobId: string;
  status: 'queued';
}

/**
 * Lifecycle of a promote job as `GET /api/promote/jobs/:id` reports it. Deliberately
 * four values, not the nine the Workflows platform exposes: `paused` / `waiting` /
 * `waitingForPause` / `unknown` all collapse to `running` (they mean "not finished,
 * not failed" to a poller) and `terminated` collapses to `errored`.
 */
export type PromoteJobStatus = 'queued' | 'running' | 'complete' | 'errored';

/**
 * Poll response. `result` is the full {@link PromoteResponse} — the same ID map the
 * synchronous endpoint used to return — and is present exactly when
 * `status === 'complete'`. `error` is present exactly when `status === 'errored'`,
 * and carries the structured code the failed call would have returned inline
 * (`SLUG_CONFLICT` for a racing duplicate slug, `INTERNAL_ERROR` for a fault).
 *
 * IDs stay fetchable for the Workflow instance's retention window, and past it via
 * the result mirror the ingest writes to KV — so a lost response is no longer a
 * lost ID.
 */
export interface PromoteJobResponse {
  jobId: string;
  status: PromoteJobStatus;
  /**
   * `PromoteResponse` for a product bundle; `PromoteConnectorPageResponse` for a
   * connector-catalogue page (AECI-714). Told apart by `'kind' in result` —
   * `PromoteResponse` deliberately carries no `kind`, so absence means product and
   * no existing producer or consumer moved.
   */
  result?: PromoteResponse | PromoteConnectorPageResponse;
  error?: { code: string; message: string };
}
