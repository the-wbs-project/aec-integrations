/**
 * Drizzle query configs + mappers for the READ paths (ADR 0016 / AECI-253).
 * The D1 successor to the read surface of `prisma-helpers.ts`:
 *
 *   1. **Query configs** — `productListConfig`, `vendorListConfig`, … objects
 *      spread into `db.query.<table>.findMany({ ...config, where, orderBy })`.
 *      `columns`/`with` mirror the old Prisma `select`; `_count` becomes an
 *      `extras` correlated-subquery so list rows carry their counts without
 *      over-fetching join rows.
 *
 *   2. **Mappers** — `toProductListItem`, … convert the Drizzle row to the public
 *      `@aeci/shared` wire shape. Two old conversions are now near-identity and
 *      gone: D1 `real` columns are already `number` (no Prisma `Decimal`), and
 *      `*_at` columns are already ISO-8601 `text` (no `Date`). The fail-loud
 *      coalescing rules (AECI-115) are preserved verbatim.
 *
 * Raw row shapes are explicit interfaces (not `GetPayload`): the `findMany`
 * result is structurally checked against them at each call site, so dropping a
 * needed column from a config breaks the build — the same lockstep the Prisma
 * `select` discipline gave us.
 */

import {
  attestorForContext,
  claimDirectionForContext,
  computeAgreement,
  computeSyncHeadline,
  CONNECTOR_KIND_ROLES,
  connectorKindFor,
  countListedIntegrationRows,
  distinctDataObjectSlugs,
  effectiveContextDirection,
  integrationAgreement,
  integrationDirectionForContext,
  isClaimPubliclyBacked,
  isClaimRefuted,
  ProductUsefulnessSchema,
  RATING_VISIBILITY_MIN_REVIEWS,
  isHttpUrl,
  isSyncService,
  storedFoundVia,
  type ListedEndpointEdge,
} from '@aeci/shared';
import { visibleProductSql } from '@aeci/shared/listing-visibility';
import { compareText } from '@aeci/shared/text-sort';
import type {
  AgreementState,
  ConnectorKind,
  FieldCaption,
  FieldCorrection,
  AccountReview,
  AdminClaim,
  AdminClaimantSeat,
  AdminReview,
  AdminVendorRequest,
  AdminVendorSeat,
  ClaimDirection,
  ClaimTimeline,
  ClaimTimelineEntry,
  IntegrationDetail,
  IntegrationListItem,
  IntegrationMechanismKind,
  LinkRef,
  RequestRecordVendor,
  Maintenance,
  PairClaimAttestation,
  PairVersionDiff,
  PoweredIntegrationItem,
  ProductDetail,
  ProductIntegrationItem,
  PairAlternativeLane,
  PairAlternativeMatch,
  PairAlternatives,
  IntegrationTerm,
  ContextDirection,
  ProductLink,
  ProductListItem,
  ProductPairClaim,
  ProductPairMechanism,
  ProductPairResponse,
  ProductPairSubject,
  ProductRole,
  ProductUsefulness,
  PublicReview,
  RelatedRequestRef,
  ReviewStatus,
  TaxonomyTermWithCount,
  VendorDetail,
  VendorLink,
  VendorListItem,
  VendorOwnedIntegrations,
  VendorProductRoles,
  SyncFacts,
  WhatItSyncs,
  WheelMark,
} from '@aeci/shared';
import {
  claimVersionStatus,
  isClaimPresentAt,
  type ClaimVersionWindow,
  type VersionPairSelection,
} from '@aeci/shared/version-diff';
import { and, asc, eq, inArray, isNull, like, sql, type SQL } from 'drizzle-orm';

import type { Db } from '../db/client';
import {
  attestations,
  claimAeciCorrections,
  productAudiences,
  productCategories,
  productPhases,
  products,
  productTrades,
  productVendors,
  productVersions,
  taxonomyAudiences,
  taxonomyCategories,
  taxonomyPhases,
  taxonomyTrades,
  vendors,
} from '../db/schema';

import {
  companyFactColumns,
  publicCompanyFact,
  toCompanyFacts,
  type CompanyFactRow,
} from './company-facts';
import { claimedProductExtra, claimStatusOf, isVendorClaimed } from './claimed-vendors';
import { isConnectorPoweredEdge } from './connector-powered';
import {
  isOwnerVote,
  ownerAnswersRelationConfig,
  ownerFlowContextOf,
  ownerMaintainsFlows,
  withOwnerVote,
  withOwnerVotes,
  type OwnerFlowConnectorFacts,
  type OwnerFlowContext,
  type RawAeciCorrection,
  type RawOwnerAnswer,
} from './owner-flows';
import { orderPairMechanisms } from './pair-mechanism-order';
import {
  flowCorrections,
  productGroupCaptions,
  rowCaption,
  toFieldCorrections,
  type CorrectionRow,
  type FlowCorrectionCaptionRow,
} from './field-captions';
import { isVendorHeld } from './integration-claims';
import { hasAuthAccount, type AuthAccountRef } from './supabase-admin';
import { reachOnlyPartnerCount } from './connector-reach';
import {
  liveEvidencedPairWhere,
  liveIntegrationWhere,
  vendorReachCountSql,
} from './live-integration';
import { noHiddenEndpointOn, visibleProductWhere } from './listing-visibility';
import { toPairVendorLinks, type StoredVendorLink } from './integration-vendor-links';
import { compareTermsByDisplayOrder, compareTermsByName } from './taxonomy-order';
import { rollUpWhatItSyncs, type WhatItSyncsFlow, type WhatItSyncsRow } from './what-it-syncs';

// ---------------------------------------------------------------------------
// Shared read orderings
// ---------------------------------------------------------------------------

/**
 * The ordered `product_versions` read (§8.2). `sort_key` first; `created_at` then
 * `id` break a tie, which is possible because the unique index is on
 * `(product_id, label)`, not on `sort_key`, and every digit-free label derives 0.
 * The tiebreak deliberately does NOT fall back to `label` — that would
 * reintroduce exactly the lexical ordering the column exists to avoid.
 *
 * Mirrors `compareProductVersions` (`@aeci/shared/version-sort`) — **change both
 * together.** Lives here rather than beside either reader because there are now
 * two: `routes/vendor-product-versions.ts` (the authoring list, AECI-607) and the
 * product-PAIR read (the §9 selectors, AECI-303). One `ORDER BY`, one comment.
 */
export const VERSION_ORDER = [
  asc(productVersions.sortKey),
  asc(productVersions.createdAt),
  asc(productVersions.id),
];

// ---------------------------------------------------------------------------
// Leaf column sets (reused by several parents)
// ---------------------------------------------------------------------------

/** `verified` is selected for INTERNAL use only: the §9.3 version-diff gate reads
 *  the plan mirror off this raw row via `pickPrimaryVendorRow`. `toVendorLink`
 *  never emits it (AECI-1266), because a public payload must not say who pays. */
const vendorLinkColumns = {
  id: true,
  companyName: true,
  slug: true,
  logoUrl: true,
  verified: true,
  // AECI-1618: the claimed test. Internal, like `verified`: `toVendorLink` never emits it.
  ownedAt: true,
  claimEndedAt: true,
} as const;
/** Exported for `routes/vendor-attestations.ts` (AECI-301), whose hydration
 *  embeds the same `ProductLink` shape. These bare columns are the PORTAL and ADMIN
 *  read, mapped by {@link toOwnedProductLink}, which keeps the stored logo (AECI-1618).
 *  `toProductLink` given a row without `claimed` hides the logo (AECI-1851). */
export const productLinkColumns = { id: true, name: true, slug: true, logoUrl: true } as const;
/**
 * A product link on a PUBLIC read (AECI-1618). `toProductLink` shows the logo only when
 * `claimed` is truthy, so without this config every logo is hidden (AECI-1851). Every
 * public config uses this one.
 */
export const publicProductLinkConfig = {
  columns: productLinkColumns,
  extras: claimedProductExtra,
} as const;
const taxonomyLinkColumns = { id: true, name: true, slug: true } as const;
/**
 * A connector product link on a public row read, plus its role and stored kind
 * (AECI-2039). `ownerFlowContextOf` reads them to decide whether the row's owner
 * answers for its flows. Never serialised: `toProductLink` builds the link field by field.
 */
const connectorProductLinkConfig = {
  ...publicProductLinkConfig,
  columns: { ...productLinkColumns, productRole: true, connectorKind: true },
} as const;
/**
 * A connector product as the pair read hydrates it (AECI-933): the `ProductLink`
 * columns plus the vendor links `pickPrimaryVendor` reads, so the mapper can set
 * `ProductPairMechanism.connector_vendor_id`. Pair reads only. The list and detail
 * configs keep the bare {@link publicProductLinkConfig} and do not pay for the join.
 */
const pairConnectorProductConfig = {
  ...publicProductLinkConfig,
  // AECI-2043: the role and the stored kind, for `ProductPairMechanism.connector_kind`
  // (`connectorKindFor`). Never serialised as columns: the mapper keeps the kind only.
  columns: {
    ...productLinkColumns,
    productRole: true,
    connectorKind: true,
    // AECI-2046: the connector's own rating, for `ProductPairMechanism.connector_rating`.
    reviewCount: true,
    ratingOverallAvg: true,
  },
  with: { productVendors: { with: { vendor: { columns: vendorLinkColumns } } } },
} as const;
const taxonomyLinkWithOrderColumns = { ...taxonomyLinkColumns, displayOrder: true } as const;
/**
 * An endpoint of a product-detail integration row, with its categories (AECI-1781).
 * The mapper reads them off the partner, the endpoint that is not the page product,
 * as `ProductIntegrationItem.partner_categories`. A nested relation, so the row read
 * stays one statement however many rows the product has. `productDetailConfig` puts it
 * on the partner slot of each endpoint relation only, so the page product's own
 * categories are not reloaded per row. The powered hub and the pair read keep the
 * bare {@link publicProductLinkConfig}.
 */
export const partnerProductLinkConfig = {
  ...publicProductLinkConfig,
  // AECI-2018: which logo the integrations wheel may show (`publicLogoOf`). Internal:
  // `toProductLink` never emits either column.
  columns: { ...productLinkColumns, logoSource: true, sourcedLogoUrl: true },
  with: {
    // AECI-1720: the partner's vendor, for the card's "by {vendor}" byline. The same
    // join and primary pick as the product list card's vendor.
    productVendors: {
      columns: { isPrimary: true },
      with: { vendor: { columns: vendorLinkColumns } },
    },
    productCategories: {
      columns: {},
      with: { category: { columns: taxonomyLinkWithOrderColumns } },
    },
  },
} as const;
/** What a row's caption needs of its owner (AECI-1614): the name. Never serialised:
 *  `rowCaption` reads it. `hiddenAt` (AECI-1238) lets {@link visibleBuilder} drop a
 *  hidden owner from the caption. The plan-end mirror is no longer read here: since
 *  AECI-1663 no row caption takes the `until` form. */
const captionOwnerConfig = {
  columns: { companyName: true, hiddenAt: true },
} as const;
/** The row columns `rowCaption` and the lane read beside the list config (AECI-1614). */
const rowCaptionColumns = { vendorEditedAt: true, claimedAt: true, origin: true } as const;
/** AECI-2039: the owner id, so an owner answer counts only from the current owner. */
const ownerFlowRowColumns = { builtByVendorId: true } as const;
/** A vote's date and vendor name, for an attested unclaimed row's caption (AECI-1614). */
const voteCaptionColumns = { createdAt: true } as const;
/** `hiddenAt` (AECI-1238): `rowCaption` names no hidden company among the voters. */
const voteCaptionRelations = {
  attestedByVendor: { columns: { companyName: true, hiddenAt: true } },
} as const;

/** Corrections by entity id (`groupCorrections`). */
type CorrectionsByEntity = ReadonlyMap<string, readonly CorrectionRow[]>;
const NO_CORRECTIONS: CorrectionsByEntity = new Map();

// ---------------------------------------------------------------------------
// Query configs (spread into db.query.<table>.findMany / findFirst)
// ---------------------------------------------------------------------------

/** `IntegrationListItem` hydration — source + target as `ProductLink`. */
export const integrationListConfig = {
  columns: {
    id: true,
    name: true,
    mechanismKind: true,
    mechanismName: true,
    direction: true,
    createdAt: true,
    updatedAt: true,
  },
  with: {
    sourceProduct: publicProductLinkConfig,
    targetProduct: publicProductLinkConfig,
  },
} as const;

/**
 * The predicate both claim-loading read configs apply to their `attestations`
 * sub-query, and the load-bearing half of the §4 read path: `retracted_at IS
 * NULL` is what keeps a withdrawn assertion from voting
 * (`STAGE_2_ATTESTATIONS_SPEC.md` §2.5 handed this to §4 / AECI-605).
 *
 * It filters on `retracted_at` **only**. Gating on the `deprecated_at` version
 * stamp (`STAGE_1_5_SPEC.md` §3.3) would make an attestation vanish the moment
 * a vendor recorded that a flow was deprecated in some version — the opposite
 * of what AECI-303's timeline needs. The two columns are easy to conflate;
 * `schema.ts` spells out the distinction at the table.
 *
 * `computeAgreement` re-checks `retractedAt` itself, so the shared engine is
 * safe for callers that assemble attestations another way. This is the
 * belt — that is the braces.
 *
 * Exported for the §7 detector sweep (AECI-302), which builds its own read
 * config rather than paying for the pair page's render payload but must apply
 * the identical predicate — one definition, not a second `isNull(...)` literal
 * that could drift from this comment.
 */
export const liveAttestationsWhere = isNull(attestations.retractedAt);

/**
 * AECI-2139: AECi's live correction of a flow, joined beside the owner's answers so
 * `withOwnerVote` withholds a corrected flow. Declared here from the schema, not imported
 * from `owner-flows` (whose `aeciCorrectionsRelationConfig` is the same shape): the two
 * modules import each other, and a binding read before its module finished loading is
 * `undefined` under some load orders, which would drop the join without an error.
 */
const liveAeciCorrectionsConfig = {
  columns: { retractedAt: true },
  where: isNull(claimAeciCorrections.retractedAt),
} as const;

/**
 * Product-detail embed of an integration (`ProductDetail.integrations_as_*`).
 * Like the list config but also loads each mechanism's claims — their
 * **directions** and the attestations that decide whether each still counts —
 * so `toProductIntegrationItem` can derive the claims-aware `context_direction`
 * (Stage 1.5 §3.2) the table renders. Kept separate from `integrationListConfig`
 * so the reads that spread the bare list config don't pay for the extra join.
 *
 * The attestation hydration is the §4 refuted-claim rule: a flow every voting
 * vendor denies must stop steering the table's arrow. Its column list is
 * deliberately narrower than the pair page's (no `note`/version stamps) —
 * nothing here is serialised, and this join already costs roughly
 * integrations × claims × attestations rows on a product-detail read.
 */
export const productDetailIntegrationConfig = {
  columns: {
    ...integrationListConfig.columns,
    ...rowCaptionColumns,
    ...ownerFlowRowColumns,
    poweredByProductId: true,
  },
  with: {
    ...integrationListConfig.with,
    builtByVendor: captionOwnerConfig,
    // Stage 1.5 §13.4(1) — the endpoint lane router needs the connector to apply
    // §13.2(a)/(b) to a row still living in `integrations`. Detail-only: the bare
    // list config stays without it (see `ProductIntegrationItem.powered_by_product`).
    // AECI-2039: with its role and kind, for the owner's flow answers.
    poweredByProduct: connectorProductLinkConfig,
    claims: {
      // `origin` (AECI-1314): an unbacked vendor-added claim is withheld from
      // public reads, so it must not steer the arrow or count toward the depth.
      columns: { direction: true, origin: true },
      with: {
        // AECI-711: the depth axis counts distinct objects per row. AECI-1781: and
        // names them, as `data_objects`, in the pair page's curated order.
        dataObject: { columns: { slug: true, name: true, displayOrder: true } },
        attestations: {
          columns: {
            source: true,
            asserted: true,
            attestedByVendorId: true,
            retractedAt: true,
            ...voteCaptionColumns,
          },
          with: voteCaptionRelations,
          where: liveAttestationsWhere,
        },
        // AECI-2039: the owner's answer on a Sync Service pair's flow.
        ownerAnswers: ownerAnswersRelationConfig,
        // AECI-2139: AECi's live correction withholds the flow.
        aeciCorrections: liveAeciCorrectionsConfig,
      },
    },
  },
} as const;

// ---------------------------------------------------------------------------
// Connector-evidenced pairs (AECI-721) — the SECOND storage table behind one
// wire shape.
//
// `STAGE_1_5_SPEC.md` §13.1 splits the DELIVERED tier across two tables:
// `integrations` holds accountable-party edges, `connector_evidenced_pairs` holds
// edges an iPaaS delivers. Both render as `IntegrationListItem`, distinguished by
// `via`, because §13.3 is written source-agnostically on purpose — the split is a
// sourcing question, never a rendering one.
//
// Three shape differences the mappers below have to reconcile, none of them
// accidental (`DATABASE_SCHEMA.md` §9a.6):
//
//   1. **Canonical pair, not source/target.** The row stores `product_a_id <
//      product_b_id` (a CHECK), so orientation lives in `direction` alone. A
//      vendor publishing both directions as separate pages would otherwise arrive
//      twice and the unique index could not see the collision.
//   2. **`direction` uses the CLAIM vocabulary** (`a_to_b | b_to_a | both`), not
//      `integrations`' `one-way | bidirectional`: once the pair is canonicalised,
//      `one-way` no longer says which way. Mapping back out is the inverse of the
//      migration's CASE and is lossless in both directions.
//   3. **No `mechanism_kind` column at all.** The lane answers "which mechanism",
//      so these rows serialise `mechanism_kind: null` and carry `via` instead.
//      Do not synthesise a kind to fill the gap.
// ---------------------------------------------------------------------------

/** `IntegrationListItem` hydration for an evidenced pair — both endpoints and the
 *  connector as `ProductLink`. */
export const connectorEvidencedPairListConfig = {
  columns: {
    id: true,
    name: true,
    mechanismName: true,
    direction: true,
    createdAt: true,
    updatedAt: true,
  },
  with: {
    productA: publicProductLinkConfig,
    productB: publicProductLinkConfig,
    connectorProduct: publicProductLinkConfig,
  },
} as const;

/** Product-detail (ENDPOINT) hydration for an evidenced pair — the list config plus
 *  the same claims/attestations join `productDetailIntegrationConfig` carries, so a
 *  connector-delivered row's Direction column is derived from exactly the signal an
 *  accountable-party row's is (§3.2 / §4.3). The claims relation is the polymorphic
 *  anchor AECI-721 PR-B added; before it this join would have returned `[]` forever. */
export const connectorEvidencedPairDetailConfig = {
  columns: {
    ...connectorEvidencedPairListConfig.columns,
    ...rowCaptionColumns,
    ...ownerFlowRowColumns,
  },
  with: {
    ...connectorEvidencedPairListConfig.with,
    // AECI-2039: with its role and kind, for the owner's flow answers.
    connectorProduct: connectorProductLinkConfig,
    builtByVendor: captionOwnerConfig,
    claims: {
      // `origin` (AECI-1314): an unbacked vendor-added claim is withheld from
      // public reads, so it must not steer the arrow or count toward the depth.
      columns: { direction: true, origin: true },
      with: {
        // AECI-711: the depth axis counts distinct objects per row. AECI-1781: and
        // names them, as `data_objects`, in the pair page's curated order.
        dataObject: { columns: { slug: true, name: true, displayOrder: true } },
        attestations: {
          columns: {
            source: true,
            asserted: true,
            attestedByVendorId: true,
            retractedAt: true,
            ...voteCaptionColumns,
          },
          with: voteCaptionRelations,
          where: liveAttestationsWhere,
        },
        // AECI-2039: the owner's answer on a Sync Service pair's flow.
        ownerAnswers: ownerAnswersRelationConfig,
        // AECI-2139: AECi's live correction withholds the flow.
        aeciCorrections: liveAeciCorrectionsConfig,
      },
    },
  },
} as const;

/**
 * The powered hub's claim hydration (AECI-1080): the `data_object` slug, plus what
 * the public-claim filter reads. The hub has no context product, so it derives no
 * direction. AECI-2039: the owner of a claimed Sync Service pair adds and removes
 * flows on rows this hub lists, so the hub applies the same filter as the endpoint
 * embed (`publicClaims` after `withOwnerVotes`). Without it a flow the owner removed
 * would still name its data type on the connector's page and in its object filter.
 * Hence `origin`, the live attestations and the owner's live answers.
 */
const poweredClaimsConfig = {
  // AECI-2046: `direction` and the object's name feed a Sync Service's "What it syncs"
  // roll-up (`what-it-syncs.ts`). The hub itself still reads the slug only.
  columns: { origin: true, direction: true },
  with: {
    dataObject: { columns: { slug: true, name: true } },
    attestations: {
      columns: { source: true, asserted: true, attestedByVendorId: true, retractedAt: true },
      where: liveAttestationsWhere,
    },
    ownerAnswers: ownerAnswersRelationConfig,
    // AECI-2139: AECi's live correction withholds the flow.
    aeciCorrections: liveAeciCorrectionsConfig,
  },
} as const;

/**
 * An endpoint of a powered row. The two columns `publicLogoOf` reads ride along
 * (QA pass on AECI-2035, 2026-11-24): a connector's hero wheel shows the products its
 * pairs reach, so `wheelMarksOf` needs each endpoint's logo we may show. Internal:
 * `toProductLink` never emits either column, so the row itself keeps the logo rule.
 */
const poweredEndpointLinkConfig = {
  ...publicProductLinkConfig,
  columns: { ...productLinkColumns, logoSource: true, sourcedLogoUrl: true },
} as const;

/** `ProductDetail.integrations_as_connector`, `integrations` arm: the list config
 *  plus the depth axis's claim slugs (AECI-1080). The bare config's other readers do
 *  not pay for the join. AECI-2039: the row facts the owner-flow
 *  context reads. The connector is the page product, which the mapper is handed. */
export const poweredIntegrationConfig = {
  columns: {
    ...integrationListConfig.columns,
    poweredByProductId: true,
    claimedAt: true,
    ...ownerFlowRowColumns,
  },
  with: {
    sourceProduct: poweredEndpointLinkConfig,
    targetProduct: poweredEndpointLinkConfig,
    claims: poweredClaimsConfig,
  },
} as const;

/** The same bucket's `connector_evidenced_pairs` arm (AECI-1080). */
export const connectorEvidencedPairPoweredConfig = {
  columns: { ...connectorEvidencedPairListConfig.columns, claimedAt: true, ...ownerFlowRowColumns },
  with: {
    ...connectorEvidencedPairListConfig.with,
    productA: poweredEndpointLinkConfig,
    productB: poweredEndpointLinkConfig,
    claims: poweredClaimsConfig,
  },
} as const;

/**
 * The pair page's `claims` hydration (§8), shared by BOTH delivered-tier tables so
 * the two arms of one pair read cannot select different claim or attestation
 * columns. Why each column is here is documented at `integrationPairConfig`, the
 * first consumer. Hoisted above both configs because a `const` cannot be read
 * before its declaration.
 */
const pairClaimsConfig = {
  // `origin` feeds `isClaimPubliclyBacked` (AECI-1314). It is never serialised.
  columns: { id: true, direction: true, origin: true },
  with: {
    dataObject: { columns: { slug: true, name: true, displayOrder: true } },
    attestations: {
      columns: {
        source: true,
        asserted: true,
        attestedByVendorId: true,
        retractedAt: true,
        // No `note` (AECI-1139). No attestation note is reader-facing, so the
        // public read does not select it: a value that never leaves D1 cannot be
        // published by a future mapper. See `PairClaimAttestationSchema.note`.
        introducedAt: true,
        deprecatedAt: true,
        introducedVersionId: true,
        deprecatedVersionId: true,
        ...voteCaptionColumns,
      },
      with: voteCaptionRelations,
      where: liveAttestationsWhere,
    },
    // AECI-2039: the owner's answer on a Sync Service pair's flow.
    ownerAnswers: ownerAnswersRelationConfig,
    // AECI-2139: AECi's live correction withholds the flow. The date, the source and
    // whether it redirected feed the card's "A data flow" correction line. Never the
    // reason or the note.
    // Spelled out, not spread from `aeciCorrectionsRelationConfig`: `owner-flows` and
    // this module import each other, and a spread of a binding not yet initialised
    // throws at load.
    aeciCorrections: {
      columns: { retractedAt: true, createdAt: true, sourceUrl: true, replacementClaimId: true },
      where: isNull(claimAeciCorrections.retractedAt),
    },
  },
} as const;

/** The pair page's owner link, with `hiddenAt` for its caption (AECI-1614, AECI-1238).
 *  `toVendorLink` builds the public link field by field. */
const pairOwnerConfig = {
  columns: { ...vendorLinkColumns, hiddenAt: true },
} as const;

/** Pair-page hydration for an evidenced pair — the list config plus the mechanism
 *  card's body, the maintenance marker and the §8 claims, mirroring
 *  `integrationPairConfig`. The claims ride the polymorphic anchor AECI-721 PR-B
 *  added; until AECI-1035 this config omitted them and every connector-powered
 *  pair page rendered "We haven't catalogued what syncs yet". */
export const connectorEvidencedPairPairConfig = {
  columns: {
    ...connectorEvidencedPairListConfig.columns,
    description: true,
    listingUrl: true,
    docsUrl: true,
    // AECI-1142: the same "At a glance" facts `integrationPairConfig` selects.
    pricingModel: true,
    maturity: true,
    lastReviewedAt: true,
    maintainedBy: true,
    // AECI-1154: the owner's pricing page link, for the "Price" fact.
    pricingUrl: true,
    ...rowCaptionColumns,
    ...ownerFlowRowColumns,
  },
  with: {
    ...connectorEvidencedPairListConfig.with,
    // AECI-933: the connector's primary vendor, for `connector_vendor_id`. Overrides
    // the list config's bare `connectorProduct`, which other reads share.
    connectorProduct: pairConnectorProductConfig,
    builtByVendor: pairOwnerConfig,
    claims: pairClaimsConfig,
  },
} as const;

/**
 * AECI-2039: the owner's answers as the timeline reads them, live AND retracted, like
 * the attestation history beside them. `vendorId` limits them to the current owner's;
 * `toPairTimelines` lists none unless the owner maintains the row's flows.
 */
const timelineOwnerAnswersConfig = {
  columns: { id: true, asserted: true, vendorId: true, retractedAt: true, createdAt: true },
} as const;
/** AECI-2039: the connector's role and kind, for the timeline's owner-flow context. */
const timelineConnectorColumns = { id: true, productRole: true, connectorKind: true } as const;

/**
 * Timeline hydration for an evidenced pair (AECI-303 / §9.1, AECI-1035) — the twin
 * of `integrationTimelineConfig`, and like it **deliberately without
 * `liveAttestationsWhere`**: the retracted rows are the history. It needs endpoint
 * A only, because an evidenced pair's claims are framed against A (see
 * `toProductPairMechanismFromEvidencedPair`).
 */
export const connectorEvidencedPairTimelineConfig = {
  // AECI-2039: the owner-flow context's row facts.
  columns: { id: true, claimedAt: true, ...ownerFlowRowColumns },
  with: {
    productA: { columns: { id: true } },
    connectorProduct: { columns: timelineConnectorColumns },
    claims: {
      // `origin` and `attestedByVendorId` feed `isClaimPubliclyBacked` (AECI-1314).
      // Neither is serialised: `toClaimTimelineEntry` builds each entry field by field.
      columns: { id: true, origin: true },
      with: {
        attestations: {
          columns: {
            id: true,
            source: true,
            asserted: true,
            attestedByVendorId: true,
            // No `note` (AECI-1139) — see `pairClaimsConfig`.
            retractedAt: true,
            createdAt: true,
            introducedVersionId: true,
            deprecatedVersionId: true,
          },
        },
        ownerAnswers: timelineOwnerAnswersConfig,
        // AECI-2139: a live correction withholds the flow's history whole.
        aeciCorrections: liveAeciCorrectionsConfig,
      },
    },
  },
} as const;

export interface RawConnectorEvidencedPairRow {
  id: string;
  name: string | null;
  mechanismName: string | null;
  direction: string | null;
  createdAt: string;
  updatedAt: string;
  productA: RawProductLink;
  productB: RawProductLink;
  connectorProduct: RawProductLink;
}

/** Evidenced-pair row + its claims, for the ENDPOINT product-detail embed. Sibling
 *  of `RawProductIntegrationRow`; the two feed the same `ProductIntegrationItem`. */
/** A claim as the product-detail read hydrates it: direction and votes for the
 *  claims-aware `context_direction`, plus the `data_object` slug the AECI-711
 *  depth axis counts. */
export interface RawProductDetailClaimRow {
  /** AECI-2039. Optional so a hand-built fixture without it reads as no answer. */
  ownerAnswers?: RawOwnerAnswer[];
  /** AECI-2139. Optional so a hand-built fixture without it reads as uncorrected. */
  aeciCorrections?: RawAeciCorrection[];
  direction: string;
  /** `claims.origin`. Gates public visibility only (`isClaimPubliclyBacked`, AECI-1314). */
  origin: string;
  attestations: RawAgreementVoteRow[];
  /** `name` (AECI-1781) feeds `ProductIntegrationItem.data_objects`. */
  dataObject: { slug: string; name: string; displayOrder: number | null };
}

export interface RawProductEvidencedPairRow extends RawConnectorEvidencedPairRow {
  claims: RawProductDetailClaimRow[];
  /** AECI-2039. Optional so a hand-built fixture without it reads as no owner. */
  builtByVendorId?: string | null;
  connectorProduct: RawProductLink & OwnerFlowConnectorFacts;
  /** AECI-1614. Optional so a hand-built fixture without them reads as no caption. */
  vendorEditedAt?: string | null;
  claimedAt?: string | null;
  origin?: string;
  builtByVendor?: RawCaptionOwner | null;
}

/** A claim as the powered hub hydrates it (AECI-1080): the object slug, plus the
 *  public-claim filter's inputs (AECI-2039). Optional so a hand-built fixture without
 *  them reads as an AECi-seeded claim with no votes and no owner answer. */
export interface RawPoweredClaimRow {
  /** `name` (AECI-2046) feeds the "What it syncs" roll-up. Optional for fixtures. */
  dataObject: { slug: string; name?: string };
  /** AECI-2046: the flow's direction in the row's A/B frame. Optional for fixtures,
   *  which then read as one way. */
  direction?: string;
  origin?: string;
  attestations?: RawAgreementVoteRow[];
  ownerAnswers?: RawOwnerAnswer[];
  /** AECI-2139. Optional so a hand-built fixture without it reads as uncorrected. */
  aeciCorrections?: RawAeciCorrection[];
}

/** Evidenced pair + claim slugs, for `integrations_as_connector`. */
export interface RawPoweredEvidencedPairRow extends RawConnectorEvidencedPairRow {
  claims: RawPoweredClaimRow[];
  /** AECI-2039. Optional so a hand-built fixture without them reads as unclaimed. */
  claimedAt?: string | null;
  builtByVendorId?: string | null;
}

export interface RawConnectorEvidencedPairDetailRow extends RawConnectorEvidencedPairRow {
  description: string | null;
  listingUrl: string | null;
  docsUrl: string | null;
  /** AECI-1142: the card's "At a glance" facts. Optional so a hand-built fixture
   *  without them still type-checks and serialises as `null`. */
  pricingModel?: string | null;
  maturity?: string | null;
  lastReviewedAt: string | null;
  maintainedBy: string;
  builtByVendor: RawVendorLink | null;
  /** AECI-933: the pair config adds the connector's vendor links. */
  connectorProduct: RawPairConnectorProduct;
  /** Stored in the canonical A/B frame — A is `productA`, never the oriented source. */
  claims: RawPairClaimRow[];
  /** AECI-2039. Optional so a hand-built fixture without it reads as no owner. */
  builtByVendorId?: string | null;
  /** AECI-1154. Optional so a hand-built fixture without it reads as unset. */
  pricingUrl?: string | null;
  /** AECI-1614. Optional so a hand-built fixture without them reads as no caption. */
  vendorEditedAt?: string | null;
  claimedAt?: string | null;
  origin?: string;
}

/**
 * Resolve a canonical evidenced pair back into the oriented `source`/`target`
 * frame every read surface speaks.
 *
 * The exact inverse of the AECI-721 migration's CASE, and lossless: `b_to_a` is
 * the only value that swaps the endpoints, which is precisely the information
 * canonicalisation would otherwise discard. `both` and `null` both present A as
 * source — for `both` the orientation carries no meaning, and for `null` we have
 * no orientation to assert, so the stable canonical order is the honest choice.
 *
 * **It still swaps, and the returned direction is therefore never `b_to_a`**
 * (AECI-921). Now that `integrations.direction` speaks this same vocabulary the
 * swap looks redundant, and it is not: it is what makes
 * `IntegrationListItem.source` mean "the flow's source" on this arm, which is
 * what it has always meant here and what the wire shape's consumers read. Return
 * `raw.direction` verbatim instead and `source` silently changes meaning for
 * every evidenced pair — a public field's semantics quietly altered by a
 * migration PR. The direction below is expressed in the POST-swap frame, so it
 * and the endpoints agree.
 *
 * (The two arms of this list do disagree about what `source` means — on an
 * `integrations` row it is the stored, authorship-ordered endpoint. That
 * predates this change and is exactly why the direction is carried separately.)
 */
export function orientEvidencedPair(raw: RawConnectorEvidencedPairRow): {
  source: RawProductLink;
  target: RawProductLink;
  direction: ClaimDirection | null;
} {
  switch (raw.direction) {
    case 'a_to_b':
      return { source: raw.productA, target: raw.productB, direction: 'a_to_b' };
    case 'b_to_a':
      // Endpoints swapped, so the flow now runs source -> target: `a_to_b` in the
      // frame this function returns, NOT the `b_to_a` it read.
      return { source: raw.productB, target: raw.productA, direction: 'a_to_b' };
    case 'both':
      return { source: raw.productA, target: raw.productB, direction: 'both' };
    default:
      // NULL is legal — the CHECK constrains only non-null values, and the
      // migration maps a null `integrations.direction` straight through.
      return { source: raw.productA, target: raw.productB, direction: null };
  }
}

/** An evidenced pair as an `IntegrationListItem`. `mechanism_kind` is null by
 *  construction (the table has no such column) and `via` names the connector. */
/**
 * A row's caption and corrections (AECI-1614), for every mapper of a row. Reads the
 * row's PUBLIC claims, so an unbacked vendor-added claim names nobody.
 */
function rowCaptionFields(
  raw: {
    id: string;
    vendorEditedAt?: string | null;
    claimedAt?: string | null;
    origin?: string;
    builtByVendor?: RawCaptionOwner | null;
  },
  claims: ReadonlyArray<{ attestations: readonly RawAgreementVoteRow[] }>,
  corrections: CorrectionsByEntity,
): { caption: FieldCaption | null; corrections: FieldCorrection[] } {
  return {
    caption: rowCaption({
      held: isVendorHeld({ claimedAt: raw.claimedAt ?? null, origin: raw.origin ?? 'aeci' }),
      owner: visibleBuilder(raw.builtByVendor),
      vendorEditedAt: raw.vendorEditedAt ?? null,
      votes: claims.flatMap((claim) => claim.attestations),
    }),
    corrections: toFieldCorrections(corrections.get(raw.id) ?? []),
  };
}

/**
 * {@link rowCaptionFields} for a pair page mechanism, plus AECi's data flow corrections
 * (AECI-2139). `raw.claims` holds every claim, the corrected ones included, so the lines
 * are read from it, not from the public list.
 */
function pairRowCaptionFields(
  raw: Parameters<typeof rowCaptionFields>[0] & { claims: readonly RawPairClaimRow[] },
  claims: ReadonlyArray<{ attestations: readonly RawAgreementVoteRow[] }>,
  corrections: CorrectionsByEntity,
): { caption: FieldCaption | null; corrections: FieldCorrection[] } {
  const fields = rowCaptionFields(raw, claims, corrections);
  const flows = flowCorrections(raw.claims);
  return flows.length ? { ...fields, corrections: [...fields.corrections, ...flows] } : fields;
}

export function toIntegrationListItemFromEvidencedPair(
  raw: RawConnectorEvidencedPairRow,
): IntegrationListItem {
  const { source, target, direction } = orientEvidencedPair(raw);
  return {
    id: raw.id,
    name: synthesizeIntegrationName(raw.name, source, target),
    mechanism_kind: null,
    mechanism_name: raw.mechanismName,
    // The oriented stored direction — never `b_to_a`, because the endpoints above
    // were swapped to match (see `orientEvidencedPair`). Both arms of this list
    // must spell the same fact the same way; they land in one paginated response.
    direction,
    source: toProductLink(source),
    target: toProductLink(target),
    via: toProductLink(raw.connectorProduct),
    created_at: raw.createdAt,
    updated_at: raw.updatedAt,
  };
}

/**
 * An evidenced pair as a `ProductIntegrationItem` — the ENDPOINT product-detail
 * embed (AECI-713 / §13.3). The twin of `toProductIntegrationItem`, and the reason
 * §13.3 could be written source-agnostically: both tables arrive at the same wire
 * shape, discriminated by `via`.
 *
 * **The frame is the whole difference, and getting it wrong renders arrows
 * backwards.** `integrations` stores source/target, so "context is source" answers
 * both halves of `effectiveContextDirection`. An evidenced pair stores a
 * CANONICAL pair (`product_a_id < product_b_id`, a CHECK) with the orientation
 * living in `direction` alone, and its claims are anchored in that same A/B frame.
 * So the two halves need different flags:
 *
 *   - the STORED half is framed against the ORIENTED source (`orientEvidencedPair`),
 *     which is B whenever `direction = 'b_to_a'`;
 *   - the CLAIM half is framed against A, always.
 *
 * Rather than plumb two flags through `effectiveContextDirection`, the claims are
 * flipped into the oriented frame first — one transformation on the smaller,
 * simpler value. `b_to_a` is the only orientation that swaps, exactly as
 * `orientEvidencedPair` documents.
 */
export function toProductIntegrationItemFromEvidencedPair(
  raw: RawProductEvidencedPairRow,
  contextProductId: string,
  corrections: CorrectionsByEntity = NO_CORRECTIONS,
): ProductIntegrationItem {
  const item = toIntegrationListItemFromEvidencedPair(raw);
  const contextIsSource = item.source.id === contextProductId;
  const swapped = raw.direction === 'b_to_a';
  // AECI-1314: the pair page withholds an unbacked vendor-added claim, so the row
  // must not count or steer by it either (AECI-711: one rule for both). AECI-2039:
  // the owner's answers join first, so a removed flow is gone here too.
  const claims = publicClaims(
    withOwnerVotes(raw.claims, ownerFlowContextOf(raw, raw.connectorProduct)),
  );
  return {
    ...item,
    context_direction: effectiveContextDirection(
      // The ORIENTED stored direction (AECI-921) — expressed in the post-swap
      // frame, so it is never `b_to_a` and it agrees with `item.source` /
      // `item.target` above. `contextIsSource` is read against those same
      // endpoints, which is what makes the pair of arguments coherent; the raw
      // `raw.direction` would be anchored to the canonical A/B instead and is
      // what the claims below are flipped out of.
      item.direction,
      claims.map((claim) => {
        const direction = coerceClaimDirection(claim.direction, raw.id);
        return {
          direction: swapped ? flipClaimDirection(direction) : direction,
          attestations: claim.attestations,
        };
      }),
      contextIsSource,
    ),
    // Never both: a row in `connector_evidenced_pairs` has no
    // `powered_by_product_id` to carry (§13.4(1)).
    powered_by_product: null,
    data_object_slugs: productDetailDataObjectSlugs(claims),
    ...productRowFacts(claims, partnerOf(raw.productA, raw.productB, contextProductId)),
    // An evidenced pair is connector-powered by construction.
    ...rowCaptionFields(raw, claims, corrections),
  };
}

/** Mirror a claim direction when the pair's canonical A/B frame is the reverse of
 *  the frame the row renders in. `both` is its own mirror. */
function flipClaimDirection(direction: ClaimDirection): ClaimDirection {
  if (direction === 'a_to_b') return 'b_to_a';
  if (direction === 'b_to_a') return 'a_to_b';
  return 'both';
}

/** Detail adds the heavier hydration per API_CONTRACTS §3.4. */
export const integrationDetailConfig = {
  columns: {
    ...integrationListConfig.columns,
    // AECI-1010: a retired row answers only its two slugs (the legacy 301's needs).
    retiredAt: true,
    // AECI-2192: a row a vendor's removal took off the site answers like a retired one.
    // Read here only to decide that. `toIntegrationDetail` never serialises it.
    vetoedAt: true,
    description: true,
    listingUrl: true,
    docsUrl: true,
    mechanismUrl: true,
    pricingModel: true,
    maturity: true,
  },
  with: {
    sourceProduct: publicProductLinkConfig,
    targetProduct: publicProductLinkConfig,
    // AECI-1238: `hiddenAt`, so `visibleBuilder` can drop a hidden builder.
    builtByVendor: { columns: { ...vendorLinkColumns, hiddenAt: true } },
    poweredByProduct: publicProductLinkConfig,
  },
} as const;

/**
 * Pair-page mechanism hydration (Stage 1.5 §7 — AECI-294). Like the detail
 * config but drops `mechanism_url` (unused by the pair card) while keeping
 * source/target — needed to translate the stored direction into the context
 * product's frame. `pricing_model` and `maturity` joined in AECI-1142 for the
 * card's "At a glance" facts.
 */
export const integrationPairConfig = {
  columns: {
    id: true,
    name: true,
    mechanismKind: true,
    mechanismName: true,
    direction: true,
    description: true,
    listingUrl: true,
    docsUrl: true,
    // AECI-1142: the card's "At a glance" price and release stage.
    pricingModel: true,
    maturity: true,
    // Feed the page header's maintenance marker (AECI-616), folded by
    // `computePairMaintenance`. AECI-1142 also returns the date per mechanism.
    lastReviewedAt: true,
    maintainedBy: true,
    // AECI-1007: the connector fence on per-side links reads the raw FK, not the
    // hydrated relation, so the verdict is `isConnectorPoweredEdge`'s own.
    poweredByProductId: true,
    // AECI-1011: who created the row, for the pair card's provenance note.
    origin: true,
    // AECI-1154: the owner's pricing page link, for the "Price" fact.
    pricingUrl: true,
    // AECI-1614: the caption's inputs. `origin` is already selected above.
    vendorEditedAt: true,
    claimedAt: true,
    ...ownerFlowRowColumns,
  },
  with: {
    sourceProduct: publicProductLinkConfig,
    targetProduct: publicProductLinkConfig,
    builtByVendor: pairOwnerConfig,
    // AECI-933: with its primary vendor, for `connector_vendor_id`.
    poweredByProduct: pairConnectorProductConfig,
    // Layer B (§8 — AECI-300): the `data_object` claims on this mechanism, each
    // with its stored direction + live attestations, mapped to a
    // context-relative claim with computed agreement in `toProductPairClaim`.
    //
    // `liveAttestationsWhere` discharges the AECI-603 handoff
    // (STAGE_2_ATTESTATIONS_SPEC.md §2.5): a retracted attestation must neither
    // vote nor render. `attestedByVendorId` feeds the §4.2 distinct-identity
    // dedupe and is dropped by the mapper; the version stamps are the
    // provenance popover's payload. `note` is deliberately NOT selected
    // (AECI-1139): no attestation note is reader-facing.
    //
    // The two `*VersionId` FKs are AECI-303's presence input (§9.1). Only the ids
    // are selected — NOT the related `product_versions` rows: the pair handler
    // already loads both endpoints' full version lists for the selectors, so
    // `resolveVersionSelection` resolves each id against that map. Hydrating the
    // relations here would mean two more joins on the heaviest read in the system
    // (and both would need their disambiguated `relationName`, since two FKs point
    // at one table) for data already in hand.
    claims: pairClaimsConfig,
    // AECI-1007: each endpoint vendor's own links. Three columns; the mapper keeps
    // only the rows whose product is still one of this row's endpoints.
    vendorLinks: { columns: { productId: true, kind: true, url: true } },
  },
} as const;

/**
 * Per-claim **history** hydration for the pair timeline read
 * (`GET …/integrations/:otherSlug/timeline`, AECI-303 / §9.1).
 *
 * ⚠️ **This read, and its evidenced-pair twin `connectorEvidencedPairTimelineConfig`
 * (AECI-1035), are the ONLY reads in the system that deliberately omit
 * `liveAttestationsWhere`.** Both feed the one timeline endpoint. Retracted rows are the point: §2.1's supersession is
 * retract-then-insert, so the append-only history *is* the retracted rows plus the
 * live one. Consequences, both load-bearing:
 *
 *   - **Never call `computeAgreement` (or `isClaimRefuted`, or `computeSyncHeadline`)
 *     on this config's output.** Those engines re-check `retractedAt` themselves, so
 *     they would not be *wrong* — but routing history through them is how a
 *     withdrawn assertion finds its way back into a vote, which is the exact hazard
 *     §2.5 handed to §4. Agreement comes from `integrationPairConfig`; this config
 *     feeds the timeline mapper and nothing else.
 *   - **One exception: `isClaimPubliclyBacked` (AECI-1314).** It decides whether a
 *     claim's history may be published at all, so it must see the same claims the
 *     pair read hides. It computes no agreement and counts only rows whose
 *     `retractedAt` is null, so a withdrawn Yes cannot keep a claim visible.
 *   - It carries no products, vendors, or mechanism columns beyond what one history
 *     row renders, plus the few row facts that decide whether the owner of a Sync
 *     Service pair speaks on it (AECI-2039: `mechanismKind`, `poweredByProductId`,
 *     `claimedAt`, `builtByVendorId` and the connector's role and kind). The payload is
 *     unbounded in principle (the log grows forever), so it stays as narrow as possible.
 */
export const integrationTimelineConfig = {
  // AECI-2039: the owner-flow context's row facts (`integrationOwnerFlowContext`).
  columns: {
    id: true,
    mechanismKind: true,
    poweredByProductId: true,
    claimedAt: true,
    ...ownerFlowRowColumns,
  },
  with: {
    sourceProduct: { columns: { id: true } },
    poweredByProduct: { columns: timelineConnectorColumns },
    claims: {
      // `origin` and `attestedByVendorId` feed `isClaimPubliclyBacked` (AECI-1314).
      // Neither is serialised: `toClaimTimelineEntry` builds each entry field by field.
      columns: { id: true, origin: true },
      with: {
        attestations: {
          columns: {
            id: true,
            source: true,
            asserted: true,
            attestedByVendorId: true,
            // No `note` (AECI-1139) — see `pairClaimsConfig`.
            retractedAt: true,
            createdAt: true,
            introducedVersionId: true,
            deprecatedVersionId: true,
          },
        },
        ownerAnswers: timelineOwnerAnswersConfig,
        // AECI-2139: a live correction withholds the flow's history whole.
        aeciCorrections: liveAeciCorrectionsConfig,
      },
    },
  },
} as const;

/**
 * The narrowest product read that still answers §9.3's version-diff gate: the id,
 * plus the raw vendor rows `pickPrimaryVendorRow` reads the `verified` MIRROR off
 * (AECI-304 / `STAGE_2_ATTESTATIONS_SPEC.md` §9.3).
 *
 * Used by the pair TIMELINE read, whose products are otherwise `{ id: true }` — the
 * pair read itself already carries this via `productPairSubjectConfig`. It reuses
 * `vendorLinkColumns` and `pickPrimaryVendorRow` rather than a bespoke
 * "is-this-vendor-verified" selection so the two reads and the public payload's
 * `vendor` cannot disagree about *which* vendor of a multi-vendor product the gate
 * reads. The mirror stays on the raw row: no public payload carries it (AECI-1266).
 *
 * `verified` is the denormalized mirror of a live license. **Nothing here may join
 * the plan tables** — `STAGE_2_PAID_TIERS_SPEC.md` §2.5 forbids it on a read path,
 * and `drizzle-helpers.read-path.spec.ts` asserts it (which is why this comment
 * names the mirror rather than the tables).
 */
export const productVersionDiffGateConfig = {
  columns: { id: true },
  with: {
    productVendors: {
      with: { vendor: { columns: vendorLinkColumns } },
    },
  },
} as const;

/** `ProductListItem` hydration. `vendor` resolves from `productVendors` ordered
 *  `isPrimary desc`. No taxonomy joins: a list row carries no category. */
export const productListConfig = {
  columns: {
    id: true,
    slug: true,
    name: true,
    logoUrl: true,
    productRole: true,
    // AECI-2036: the connector kind rides every card and the detail page.
    connectorKind: true,
    integrationCount: true,
    reviewCount: true,
    ratingOverallAvg: true,
    ratingOnboardingAvg: true,
    createdAt: true,
    updatedAt: true,
  },
  with: {
    // No `columns` restriction on the junctions: Drizzle's relational query needs
    // the FK columns to resolve the nested `with`, and the mappers ignore the
    // extra scalar fields. No orderBy — `pickPrimaryVendor` resolves the primary
    // via `find(isPrimary) ?? rows[0]`, so it is order-independent.
    productVendors: {
      with: { vendor: { columns: vendorLinkColumns } },
    },
  },
} as const;

/** AECI-1827: one `integrations` row as `countListedIntegrationRows` reads it. */
const listedEdgeConfig = {
  columns: { id: true, mechanismKind: true },
  with: {
    sourceProduct: { columns: { slug: true } },
    targetProduct: { columns: { slug: true } },
    poweredByProduct: { columns: { slug: true } },
  },
} as const;

/** AECI-1827: one `connector_evidenced_pairs` row, the same way. */
const listedEvidencedEdgeConfig = {
  columns: { id: true },
  with: {
    productA: { columns: { slug: true } },
    productB: { columns: { slug: true } },
    connectorProduct: { columns: { slug: true } },
  },
} as const;

/**
 * One side of the product-PAIR page (AECI-1822): the list hydration plus the two
 * link columns and the four taxonomy joins. Loaded in the pair read's own
 * `db.batch`, beside the rest, so it adds no round trip. Pair read only.
 */
export const productPairSubjectConfig = {
  columns: {
    ...productListConfig.columns,
    toolIntegrationsUrl: true,
    apiDocsUrl: true,
    // AECI-1827: the Managed group's "Maintained by" line. Stamps and a mirror, never a
    // plan-table read, exactly as `productDetailConfig` selects them.
    managedEditedAt: true,
    managedEndedAt: true,
    // AECI-2057: the subject logo we may show (`publicLogoOf`).
    logoSource: true,
    sourcedLogoUrl: true,
  },
  with: {
    ...productListConfig.with,
    productCategories: {
      columns: {},
      with: { category: { columns: taxonomyLinkWithOrderColumns } },
    },
    productAudiences: { columns: {}, with: { audience: { columns: taxonomyLinkColumns } } },
    productPhases: { columns: {}, with: { phase: { columns: taxonomyLinkWithOrderColumns } } },
    productTrades: { columns: {}, with: { trade: { columns: taxonomyLinkWithOrderColumns } } },
    // AECI-1827: the rows the product page lists, as slugs only, for
    // `listed_integration_count`. The SAME six relations and live filters as
    // `productDetailConfig`, so the two reads cannot select different rows. They ride
    // the subject's own statement: no round trip and no statement is added.
    sourceIntegrations: { ...listedEdgeConfig, where: liveIntegrationWhere },
    targetIntegrations: { ...listedEdgeConfig, where: liveIntegrationWhere },
    evidencedPairsAsA: { ...listedEvidencedEdgeConfig, where: liveEvidencedPairWhere },
    evidencedPairsAsB: { ...listedEvidencedEdgeConfig, where: liveEvidencedPairWhere },
    poweredIntegrations: { ...listedEdgeConfig, where: liveIntegrationWhere },
    evidencedPairsAsConnector: { ...listedEvidencedEdgeConfig, where: liveEvidencedPairWhere },
  },
} as const;

/**
 * AECI-1829 / AECI-341: a lane match as the empty pair page's alternatives read loads it:
 * the product-detail partner link plus its review figures. Public: the logo shows only
 * while the match is claimed (`toProductLink`).
 */
const lanePartnerConfig = {
  ...partnerProductLinkConfig,
  columns: {
    ...productLinkColumns,
    reviewCount: true,
    ratingOverallAvg: true,
    ratingOnboardingAvg: true,
  },
} as const;

/**
 * AECI-1829 / AECI-1830: one of the empty pair's two products for the alternatives read.
 * Its categories (the other lane's anchors) and its endpoint rows, through the SAME
 * relations, row configs and live filters as `productDetailConfig`, so a match is exactly
 * a partner its product page lists. One statement per product.
 */
export const pairAlternativesConfig = {
  columns: { id: true, slug: true, name: true },
  with: {
    productCategories: {
      columns: {},
      with: { category: { columns: taxonomyLinkWithOrderColumns } },
    },
    sourceIntegrations: {
      ...productDetailIntegrationConfig,
      with: { ...productDetailIntegrationConfig.with, targetProduct: lanePartnerConfig },
      where: liveIntegrationWhere,
    },
    targetIntegrations: {
      ...productDetailIntegrationConfig,
      with: { ...productDetailIntegrationConfig.with, sourceProduct: lanePartnerConfig },
      where: liveIntegrationWhere,
    },
    evidencedPairsAsA: {
      ...connectorEvidencedPairDetailConfig,
      with: { ...connectorEvidencedPairDetailConfig.with, productB: lanePartnerConfig },
      where: liveEvidencedPairWhere,
    },
    evidencedPairsAsB: {
      ...connectorEvidencedPairDetailConfig,
      with: { ...connectorEvidencedPairDetailConfig.with, productA: lanePartnerConfig },
      where: liveEvidencedPairWhere,
    },
  },
} as const;

/** A lane match's raw partner: the link plus its review figures. */
interface RawLanePartner extends RawProductLink {
  reviewCount?: number;
  ratingOverallAvg?: number | null;
  ratingOnboardingAvg?: number | null;
}

/** One product as `pairAlternativesConfig` returns it. */
export interface RawPairAlternativesRow {
  id: string;
  slug: string;
  name: string;
  productCategories: Array<{ category: RawTaxonomyLinkWithOrder }>;
  sourceIntegrations: RawProductIntegrationRow[];
  targetIntegrations: RawProductIntegrationRow[];
  evidencedPairsAsA: RawProductEvidencedPairRow[];
  evidencedPairsAsB: RawProductEvidencedPairRow[];
}

/** One product's endpoint rows as the product page maps them, each with its raw partner. */
function laneRows(
  raw: RawPairAlternativesRow,
): Array<{ item: ProductIntegrationItem; partner: RawLanePartner }> {
  return [
    ...raw.sourceIntegrations.map((r) => ({
      item: toProductIntegrationItem(r, true),
      partner: r.targetProduct as RawLanePartner,
    })),
    ...raw.targetIntegrations.map((r) => ({
      item: toProductIntegrationItem(r, false),
      partner: r.sourceProduct as RawLanePartner,
    })),
    ...[...raw.evidencedPairsAsA, ...raw.evidencedPairsAsB].map((r) => ({
      item: toProductIntegrationItemFromEvidencedPair(r, raw.id),
      partner: (r.productA.id === raw.id ? r.productB : r.productA) as RawLanePartner,
    })),
  ];
}

/** Two directions in one frame: opposing one-ways are a round trip, as the web merges. */
function mergeLaneDirection(
  left: ContextDirection | null,
  right: ContextDirection | null,
): ContextDirection | null {
  if (left === null) return right;
  if (right === null) return left;
  return left === right ? left : 'both';
}

/** The vocabulary order of a data object: `display_order`, nulls last, then name. */
function compareDataObjectTerms(
  x: { name: string; displayOrder: number | null },
  y: { name: string; displayOrder: number | null },
): number {
  const xo = x.displayOrder ?? Number.MAX_SAFE_INTEGER;
  const yo = y.displayOrder ?? Number.MAX_SAFE_INTEGER;
  return xo - yo || compareText(x.name, y.name);
}

/**
 * The distinct data objects a product's rows list, in the vocabulary's own order. The
 * same claims the product page lists: public and not refuted (`productRowFacts`).
 * AECI-2039: the owner's answers join first, exactly as in the row mappers, so a flow
 * the owner of a Sync Service pair removed names no data type on a lane either.
 */
function laneDataObjects(raw: RawPairAlternativesRow, partnerId?: string): IntegrationTerm[] {
  const objects = new Map<string, { slug: string; name: string; displayOrder: number | null }>();
  const take = (claims: readonly RawProductDetailClaimRow[], ctx: OwnerFlowContext) => {
    for (const claim of publicClaims(withOwnerVotes(claims, ctx))) {
      if (isClaimRefuted(claim.attestations)) continue;
      const o = claim.dataObject;
      objects.set(o.slug, { slug: o.slug, name: o.name, displayOrder: o.displayOrder ?? null });
    }
  };
  const wanted = (id: string) => partnerId === undefined || id === partnerId;
  for (const r of raw.sourceIntegrations) {
    if (wanted(r.targetProduct.id)) take(r.claims, integrationOwnerFlowContext(r));
  }
  for (const r of raw.targetIntegrations) {
    if (wanted(r.sourceProduct.id)) take(r.claims, integrationOwnerFlowContext(r));
  }
  for (const r of [...raw.evidencedPairsAsA, ...raw.evidencedPairsAsB]) {
    const partner = r.productA.id === raw.id ? r.productB : r.productA;
    if (wanted(partner.id)) take(r.claims, evidencedPairOwnerFlowContext(r));
  }
  return [...objects.values()]
    .sort(compareDataObjectTerms)
    .map(({ slug, name }) => ({ slug, name }));
}

/** Name A to Z, case-blind, then id: ruling R1's order for a new on-page list. */
function compareMatches(x: PairAlternativeMatch, y: PairAlternativeMatch): number {
  const byName = compareText(x.product.name, y.product.name);
  if (byName !== 0) return byName;
  return x.product.id < y.product.id ? -1 : x.product.id > y.product.id ? 1 : 0;
}

/**
 * One lane: keep `kept`, match against `swapped`'s categories. A to Z by name, id as the
 * tie-break (ruling R1). The edges to one partner collapse into one match.
 */
function toLane(
  kept: RawPairAlternativesRow,
  swapped: RawPairAlternativesRow,
): PairAlternativeLane {
  const anchors = swapped.productCategories
    .map((r) => r.category)
    .sort(compareTermsByDisplayOrder)
    .map(toTaxonomyLink);
  const anchorSlugs = new Set(anchors.map((a) => a.slug));
  const byPartner = new Map<string, { partner: RawLanePartner; items: ProductIntegrationItem[] }>();
  for (const { item, partner } of laneRows(kept)) {
    if (partner.id === kept.id || partner.id === swapped.id) continue;
    const entry = byPartner.get(partner.id);
    if (entry) entry.items.push(item);
    else byPartner.set(partner.id, { partner, items: [item] });
  }
  const matches: PairAlternativeMatch[] = [];
  for (const { partner, items } of byPartner.values()) {
    const shared = (items[0]?.partner_categories ?? []).filter((c) => anchorSlugs.has(c.slug));
    if (shared.length === 0) continue;
    const reviews = partner.reviewCount ?? 0;
    const rated = reviews >= RATING_VISIBILITY_MIN_REVIEWS;
    const agreement = integrationAgreement(
      items.flatMap((i) => (i.agreement ? [{ agreement: i.agreement }] : [])),
    );
    matches.push({
      product: toProductLink(partner),
      vendor_name: items[0]?.partner_vendor_name ?? null,
      review_count: reviews,
      rating_overall_avg: rated ? (partner.ratingOverallAvg ?? null) : null,
      rating_onboarding_avg: rated ? (partner.ratingOnboardingAvg ?? null) : null,
      shared_categories: shared,
      data_objects: laneDataObjects(kept, partner.id),
      direction: items.reduce<ContextDirection | null>(
        (d, i) => mergeLaneDirection(d, i.context_direction),
        null,
      ),
      confirmed: agreement === 'confirmed',
    });
  }
  return { anchors, matches: matches.sort(compareMatches) };
}

/**
 * `GET /api/products/:slug/integrations/:otherSlug/alternatives` (AECI-341, AECI-1829,
 * AECI-1830). `moving` groups each product's distinct data objects; the two lanes list
 * the closest matches. A pure function of the two rows: no plan, license or paid input.
 */
export function toPairAlternatives(
  context: RawPairAlternativesRow,
  other: RawPairAlternativesRow,
): PairAlternatives {
  const a = laneDataObjects(context);
  const b = laneDataObjects(other);
  const bSlugs = new Set(b.map((t) => t.slug));
  const aSlugs = new Set(a.map((t) => t.slug));
  return {
    moving: {
      context_only: a.filter((t) => !bSlugs.has(t.slug)),
      both: a.filter((t) => bSlugs.has(t.slug)),
      other_only: b.filter((t) => !aSlugs.has(t.slug)),
    },
    lanes: { context: toLane(context, other), other: toLane(other, context) },
  };
}

/** Detail adds editorial fields, taxonomy joins, both integration sides. */
export const productDetailConfig = {
  columns: {
    ...productListConfig.columns,
    description: true,
    // AECI-2198: the hero's one line. Detail only, never a card, Algolia or ranking field.
    summary: true,
    website: true,
    toolIntegrationsUrl: true,
    apiDocsUrl: true,
    usefulness: true,
    // AECI-1316: the page labels vendor-written "How teams use it".
    usefulnessSource: true,
    // Maintenance marker (AECI-616) — detail only; the marker never renders on a card.
    lastReviewedAt: true,
    maintainedBy: true,
    // The field captions (AECI-1614). Stamps and a mirror, never a plan-table read.
    descriptionEditedAt: true,
    profileEditedAt: true,
    usefulnessEditedAt: true,
    managedEditedAt: true,
    managedEndedAt: true,
    // AECI-2344: the "Data it holds" caption's stamp (§14.14). Never `updated_at`.
    dataObjectsEditedAt: true,
    // AECI-2046: a Sync Service's three curated facts. Shown only while it is one.
    syncFrequency: true,
    syncSupport: true,
    syncSetup: true,
    syncFactsSourceUrl: true,
    syncFactsRecordedAt: true,
    // AECI-2018: the logo the wheel's centre may show (`publicLogoOf`).
    logoSource: true,
    sourcedLogoUrl: true,
  },
  with: {
    productVendors: {
      columns: { isPrimary: true },
      // AECI-1310: the vendor card's facts line, on this read only.
      with: { vendor: { columns: { ...vendorLinkColumns, ...companyFactColumns } } },
    },
    productCategories: {
      columns: {},
      with: { category: { columns: taxonomyLinkWithOrderColumns } },
    },
    productAudiences: { columns: {}, with: { audience: { columns: taxonomyLinkColumns } } },
    // `displayOrder` on phases and trades feeds the sidebar sort in
    // `toProductDetail` (AECI-1242); a relation `orderBy` cannot reach it.
    productPhases: { columns: {}, with: { phase: { columns: taxonomyLinkWithOrderColumns } } },
    // Sparse by design (§5.5a) — most products resolve to `[]` here.
    productTrades: { columns: {}, with: { trade: { columns: taxonomyLinkWithOrderColumns } } },
    // Deliberately unordered. The detail page interleaves these two buckets
    // into ONE list sorted alphabetically by partner name (`product-detail.ts`,
    // `STAGE_1_5_SPEC.md` §7.1) — an order SQL can't express from here: a
    // relation `orderBy` only reaches columns of `integrations`, and the partner
    // name is on the joined product. Sorting each bucket wouldn't interleave
    // them either. Adding an `orderBy` here buys nothing the client reads.
    //
    // Live rows only (AECI-1010). A retired edge leaves the page, the JSON-LD
    // partner list and the reach arithmetic together. The evidenced relations
    // below take the same filter since AECI-1091 (`liveEvidencedPairWhere`).
    //
    // AECI-1781: each relation loads categories on the PARTNER endpoint only. In the
    // source bucket the partner is the target, and the reverse.
    sourceIntegrations: {
      ...productDetailIntegrationConfig,
      with: { ...productDetailIntegrationConfig.with, targetProduct: partnerProductLinkConfig },
      where: liveIntegrationWhere,
    },
    targetIntegrations: {
      ...productDetailIntegrationConfig,
      with: { ...productDetailIntegrationConfig.with, sourceProduct: partnerProductLinkConfig },
      where: liveIntegrationWhere,
    },
    // The endpoint buckets' SECOND source (AECI-713 / §13.1's delivered tier).
    // A canonical pair puts this product on one side or the other, so both
    // relations load and `toProductDetail` files each row into the source or
    // target bucket by its ORIENTED endpoints, not by which column matched.
    // Without these two the AECI-721 migration silently removed every moved edge
    // from both endpoints' pages while `integration_count` kept counting it —
    // the §13.5 invariant reads "regardless of which table holds them".
    // AECI-1781: the partner is the OTHER canonical slot, so only it loads categories.
    evidencedPairsAsA: {
      ...connectorEvidencedPairDetailConfig,
      with: { ...connectorEvidencedPairDetailConfig.with, productB: partnerProductLinkConfig },
      where: liveEvidencedPairWhere,
    },
    evidencedPairsAsB: {
      ...connectorEvidencedPairDetailConfig,
      with: { ...connectorEvidencedPairDetailConfig.with, productA: partnerProductLinkConfig },
      where: liveEvidencedPairWhere,
    },
    // Edges this product powers as the connector/mechanism (Stage 1.5
    // Addendum B). Not `productDetailIntegrationConfig`: the page product is
    // neither endpoint, so there is no context_direction to derive. The claims
    // join loads the data_object slug only, for the hub's depth axis (AECI-1080).
    poweredIntegrations: { ...poweredIntegrationConfig, where: liveIntegrationWhere },
    // The same bucket's SECOND source after AECI-721: edges this product powers
    // that have moved out of `integrations` into the connector lane's delivered
    // tier. `toProductDetail` unions the two into `integrations_as_connector`.
    evidencedPairsAsConnector: {
      ...connectorEvidencedPairPoweredConfig,
      where: liveEvidencedPairWhere,
    },
  },
} as const;

/** Public-review display fields (`PublicReview`, §5.4). Omits all PII/moderation
 *  columns; always paired with a `status = 'approved'` filter by the caller. */
export const publicReviewColumns = {
  id: true,
  ratingOverall: true,
  ratingOnboarding: true,
  title: true,
  body: true,
  roleAtCompany: true,
  yearsUsing: true,
  wouldRecommend: true,
  createdAt: true,
} as const;

/** First-page size for the approved-reviews list + the `ProductDetail` embed. */
export const EMBED_REVIEWS_PAGE_SIZE = 24;

/** Admin moderation row (`AdminReview`, §5.13) — the INVERSE of the public
 *  select: the columns the public path hides (status/toxicity/moderation +
 *  reviewerId to look the email up out-of-band) + the hydrated product. */
export const adminReviewConfig = {
  columns: {
    id: true,
    reviewerId: true,
    ratingOverall: true,
    ratingOnboarding: true,
    title: true,
    body: true,
    roleAtCompany: true,
    yearsUsing: true,
    wouldRecommend: true,
    reviewerFirm: true,
    locale: true,
    status: true,
    toxicityScore: true,
    rejectionReason: true,
    moderatedAt: true,
    removedAt: true,
    removalReason: true,
    withdrawnAt: true,
    withdrawalNote: true,
    createdAt: true,
  },
  with: {
    product: { columns: { id: true, name: true, slug: true } },
    // AECI-2232: the queue row says so when the author is banned.
    reviewer: { columns: { bannedAt: true } },
  },
} as const;

/** Reviewer-scoped own-reviews (`AccountReview`, §5.11). A narrow slice: the
 *  author needs `status`, `rejectionReason` and the removal stamp + reason
 *  (AECI-1643), NONE of the admin-only signals. Always paired with a
 *  `reviewerId = session.userId` filter by the caller. */
export const accountReviewConfig = {
  columns: {
    id: true,
    ratingOverall: true,
    ratingOnboarding: true,
    title: true,
    status: true,
    rejectionReason: true,
    removedAt: true,
    removalReason: true,
    withdrawnAt: true,
    createdAt: true,
  },
  with: { product: { columns: { id: true, name: true, slug: true } } },
} as const;

/** `VendorListItem` — counts via correlated-subquery `extras`. */
export const vendorListConfig = {
  columns: {
    id: true,
    slug: true,
    companyName: true,
    logoUrl: true,
    // AECI-1618: the claimed test. `toVendorListItem` never emits them.
    ownedAt: true,
    claimEndedAt: true,
    headquarters: true,
    foundedYear: true,
    // AECI-1635: the §6.23 display rule's inputs for the two facts a list row shows.
    headquartersSourceUrl: true,
    headquartersCheckedAt: true,
    foundedYearSourceUrl: true,
    foundedYearCheckedAt: true,
    createdAt: true,
    updatedAt: true,
  },
  // The correlated outer column MUST be qualified by the root alias. Drizzle
  // renders `${vendors.id}` as bare `"id"`, which a subquery's own table shadows
  // when it also has an `id` column (e.g. `integrations`) — silently returning 0.
  // The relational builder (`db.query.*`) aliases the root as its DRIZZLE SCHEMA
  // KEY (here `vendors`, which happens to match the SQL table name). These configs
  // are used only in relational queries, so the schema-key literal is stable; a
  // regression would fail the route specs (which exercise the counts).
  extras: {
    // AECI-1238: visible products only. A hidden product counts toward no vendor.
    productCount:
      sql<number>`(SELECT count(*) FROM product_vendors pv JOIN products vp ON vp.id = pv.product_id WHERE pv.vendor_id = "vendors"."id" AND ${sql.raw(visibleProductSql('vp'))})`.as(
        'product_count',
      ),
    integrationCount:
      // AECI-1897 (ruled 2026-11-23, §13.5): the vendor's REACH, the distinct live
      // delivered edges touching any of its visible products, on both arms. Not the
      // edges it built: that is the owner rule (`vendor-owned-integrations.ts`).
      // Not a sum of the stored product counts either, which would count an edge
      // between two of its products twice. One builder for every site.
      vendorReachCountSql('"vendors"."id"').as('integration_count'),
  },
} as const;

/** Vendor detail adds editorial + social fields and the vendor's products. */
export const vendorDetailConfig = {
  columns: {
    ...vendorListConfig.columns,
    description: true,
    website: true,
    linkedinUrl: true,
    xUrl: true,
    facebookUrl: true,
    instagramUrl: true,
    youtubeUrl: true,
    githubOrg: true,
    // Maintenance marker (AECI-616) — detail only.
    lastReviewedAt: true,
    maintainedBy: true,
    // Company facts (AECI-1310) — detail only, never on a list or search row.
    ...companyFactColumns,
    // AECI-2057: the subject logo we may show (`publicLogoOf`).
    logoSource: true,
    sourcedLogoUrl: true,
  },
  extras: vendorListConfig.extras,
  with: {
    productVendors: {
      columns: { isPrimary: true },
      // AECI-1238: a hidden product is not embedded. Raw-aliased, because Drizzle
      // re-aliases every Column inside a relation `where` (`listing-visibility.ts`).
      where: noHiddenEndpointOn([productVendors.productId]),
      with: { product: productListConfig },
    },
  },
} as const;

/**
 * Per-model taxonomy term configs (AECI-2257). Both counts are STORED columns,
 * recomputed whole-table in every catalog writer's batch from the one SQL source in
 * `@aeci/shared/taxonomy-counts` (`lib/taxonomy-counts.ts` has the writer rule).
 *
 * They were correlated subqueries per term, per request until AECI-2257, and the four
 * list endpoints were then 82% of all rows read on prod D1. One `GET /api/audiences`
 * read about 72,600 rows. A list read is now one row per term. The rule is unchanged:
 * visible tagged products, and live integrations with either endpoint tagged, counted
 * once, `integrations` arm only (the X3 gap, `STAGE_1_5_SPEC.md` §13.5).
 */
const termCountColumns = { productCount: true, integrationCount: true } as const;

export const categoryTermConfig = {
  columns: {
    id: true,
    slug: true,
    name: true,
    description: true,
    displayOrder: true,
    ...termCountColumns,
  },
} as const;
export const audienceTermConfig = {
  columns: {
    id: true,
    slug: true,
    name: true,
    description: true,
    displayOrder: true,
    ...termCountColumns,
  },
} as const;
export const phaseTermConfig = {
  columns: {
    id: true,
    slug: true,
    name: true,
    description: true,
    displayOrder: true,
    ...termCountColumns,
  },
} as const;
/** Trades (§5.5a / AECI-541). Same shape as its three siblings — `aliases` is
 *  deliberately NOT selected: it is resolver + search metadata (promote find-only,
 *  Algolia `trade_aliases`), never part of the public term payload. The count is
 *  ungated: sub-`TRADE_PUBLISH_MIN_PRODUCTS` terms travel with their real count
 *  and each surface applies the floor (`TRADES_VOCABULARY.md` §6). The floor is
 *  read off `product_count`, never `integration_count` — a trade is published on
 *  how many products carry it, and swapping the basis would silently retune it. */
export const tradeTermConfig = {
  columns: {
    id: true,
    slug: true,
    name: true,
    description: true,
    displayOrder: true,
    ...termCountColumns,
  },
} as const;

// ---------------------------------------------------------------------------
// Raw row shapes (what the configs above return)
// ---------------------------------------------------------------------------

/** Raw vendor columns (`vendorLinkColumns`). Carries the internal `verified`
 *  mirror that `toVendorLink` drops (AECI-1266). */
export interface RawVendorLink {
  id: string;
  companyName: string;
  slug: string;
  logoUrl: string | null;
  verified: boolean;
  ownedAt?: string | null;
  claimEndedAt?: string | null;
  /** AECI-1238: present on a builder read only. Never serialised. */
  hiddenAt?: string | null;
}

/**
 * The row's builder for a PUBLIC read, or `null` when the builder company is hidden
 * (AECI-1238, ADR 0052). An integration between two visible products stays live when
 * its third-party builder is hidden, so the read keeps the row and drops the builder:
 * no "Offered by" name, logo or link, and no caption naming it. A read that did not
 * select `hiddenAt` sees `undefined` and keeps the builder.
 */
export function visibleBuilder<T extends { hiddenAt?: string | null }>(
  builder: T | null | undefined,
): T | null {
  if (!builder) return null;
  return builder.hiddenAt == null ? builder : null;
}
/** A product link row as a portal or admin read selects it (`productLinkColumns`). */
export interface RawOwnedProductLink {
  id: string;
  name: string;
  slug: string;
  logoUrl: string | null;
}
/** AECI-2018: the two columns `publicLogoOf` reads. Absent on a read that did not select
 *  them, which the wheel treats as "no logo we may show" for an unclaimed product. */
interface RawLogoSourceColumns {
  logoSource?: string | null;
  sourcedLogoUrl?: string | null;
}
interface RawProductLink extends RawOwnedProductLink, RawLogoSourceColumns {
  /** AECI-1618: present on a public read only ({@link publicProductLinkConfig}). Absent
   *  reads as unclaimed, so `toProductLink` hides the logo (AECI-1851). */
  claimed?: number | boolean;
  /** AECI-1781: present on a product-detail endpoint row only
   *  ({@link partnerProductLinkConfig}). Never serialised on the link itself. */
  productCategories?: Array<{ category: RawTaxonomyLinkWithOrder }>;
  /** AECI-1720: present on a product-detail endpoint row only, for the partner's
   *  vendor name. Never serialised on the link itself. */
  productVendors?: Array<{ isPrimary: boolean; vendor: RawVendorLink }>;
}
/** A connector product as `pairConnectorProductConfig` returns it (AECI-933).
 *  `productVendors` is optional so a hand-built fixture without it reads as "no
 *  connector vendor". */
interface RawPairConnectorProduct extends RawProductLink {
  productVendors?: Array<{ isPrimary: boolean; vendor: RawVendorLink }>;
  /** AECI-2043: read by {@link pairConnectorKind}. Optional for hand-built fixtures. */
  productRole?: string | null;
  connectorKind?: string | null;
  /** AECI-2046: read by {@link pairConnectorRating}. Optional for hand-built fixtures. */
  reviewCount?: number | null;
  ratingOverallAvg?: number | null;
}

/**
 * The connector's own rating (AECI-2046), with the §5.5 floor: the average is `null`
 * below `RATING_VISIBILITY_MIN_REVIEWS`, as on the connector's own page. `null` with no
 * connector.
 */
function pairConnectorRating(
  connector: RawPairConnectorProduct | null,
): { review_count: number; rating_overall_avg: number | null } | null {
  if (!connector) return null;
  const reviews = connector.reviewCount ?? 0;
  return {
    review_count: reviews,
    rating_overall_avg:
      reviews >= RATING_VISIBILITY_MIN_REVIEWS ? (connector.ratingOverallAvg ?? null) : null,
  };
}

/** The kind of the connector behind a pair mechanism, or `null` (AECI-2043). */
function pairConnectorKind(connector: RawPairConnectorProduct | null): ConnectorKind | null {
  return connector ? connectorKindFor(connector.productRole, connector.connectorKind) : null;
}

/** The connector's primary vendor id, or `null` (AECI-933). */
function connectorVendorId(connector: RawPairConnectorProduct | null): string | null {
  return connector ? (pickPrimaryVendor(connector.productVendors ?? [])?.id ?? null) : null;
}
interface RawTaxonomyLink {
  id: string;
  name: string;
  slug: string;
}
interface RawTaxonomyLinkWithOrder extends RawTaxonomyLink {
  displayOrder: number | null;
}

export interface RawIntegrationListRow {
  id: string;
  name: string | null;
  mechanismKind: string | null;
  mechanismName: string | null;
  direction: string | null;
  createdAt: string;
  updatedAt: string;
  sourceProduct: RawProductLink;
  targetProduct: RawProductLink;
}
/** List row + each mechanism's claims, for the product-detail embed
 *  (`productDetailIntegrationConfig`). Both halves feed
 *  `effectiveContextDirection`: the direction is what the table renders, the
 *  attestations decide whether a claim still gets a say (§4.3 — a flow every
 *  voting vendor denies must stop steering the arrow). */
/** List row + claim slugs, for `integrations_as_connector` (AECI-1080). */
export interface RawPoweredIntegrationRow extends RawIntegrationListRow {
  claims: RawPoweredClaimRow[];
  /** AECI-2039. Optional so a hand-built fixture without them reads as unclaimed. */
  poweredByProductId?: string | null;
  claimedAt?: string | null;
  builtByVendorId?: string | null;
}

export interface RawProductIntegrationRow extends RawIntegrationListRow {
  claims: RawProductDetailClaimRow[];
  /** §13.4(1) — nullable because the partial index is on the non-null rows only. */
  poweredByProduct: RawProductLink | null;
  /** AECI-1614. Optional so a hand-built fixture without them reads as no caption. */
  poweredByProductId?: string | null;
  vendorEditedAt?: string | null;
  claimedAt?: string | null;
  origin?: string;
  builtByVendor?: RawCaptionOwner | null;
}

export interface RawIntegrationDetailRow extends RawIntegrationListRow {
  description: string | null;
  listingUrl: string | null;
  docsUrl: string | null;
  mechanismUrl: string | null;
  pricingModel: string | null;
  maturity: string | null;
  builtByVendor: RawVendorLink | null;
  poweredByProduct: RawProductLink | null;
}

/** The minimum an attestation must carry to be counted by `computeAgreement`
 *  (§4.2): who voted, under which vendor identity, and whether the assertion
 *  still stands. Structurally an `AgreementAttestation` with Drizzle's camelCase
 *  column names — the read configs already filter `retractedAt IS NULL`, but the
 *  column is carried so the shared engine's own re-check has something to read. */
export interface RawAgreementVoteRow {
  source: string;
  asserted: boolean;
  attestedByVendorId: string | null;
  retractedAt: string | null;
  /** AECI-1614: an attested unclaimed row's caption. Never serialised. Optional so a
   *  hand-built fixture or a read that needs no caption can leave them out. */
  createdAt?: string;
  attestedByVendor?: { companyName: string; hiddenAt?: string | null } | null;
}

/** A row owner as `rowCaption` reads it (AECI-1614). */
export interface RawCaptionOwner {
  companyName: string;
  /** AECI-1238: a hidden owner names nobody ({@link visibleBuilder}). */
  hiddenAt?: string | null;
}

/** A pair-page attestation: the vote plus the provenance payload the popover
 *  renders. */
export interface RawClaimAttestationRow extends RawAgreementVoteRow {
  introducedAt: string | null;
  deprecatedAt: string | null;
  // AECI-303 (§9.1): the PRECISE version stamps. Resolved against the pair's
  // loaded `product_versions` map, not via a relation — see `integrationPairConfig`.
  introducedVersionId: string | null;
  deprecatedVersionId: string | null;
}

/** One append-only history row for the timeline read (`integrationTimelineConfig`). */
export interface RawTimelineAttestationRow {
  id: string;
  source: string;
  asserted: boolean;
  /** The voter identity `isClaimPubliclyBacked` dedupes by. Never serialised. */
  attestedByVendorId: string | null;
  retractedAt: string | null;
  createdAt: string;
  introducedVersionId: string | null;
  deprecatedVersionId: string | null;
}

/** One owner answer, live or retracted, for the timeline read (AECI-2039). */
export interface RawTimelineOwnerAnswerRow extends RawOwnerAnswer {
  id: string;
  createdAt: string;
}

/** A claim as the timeline read hydrates it: its whole history, live and retracted. */
export interface RawTimelineClaimRow {
  id: string;
  /** `claims.origin`. Gates public visibility only (`isClaimPubliclyBacked`, AECI-1314). */
  origin: string;
  attestations: RawTimelineAttestationRow[];
  /** AECI-2039. Optional so a hand-built fixture without it reads as no answer. */
  ownerAnswers?: RawTimelineOwnerAnswerRow[];
  /** AECI-2139. Optional so a hand-built fixture without it reads as uncorrected. */
  aeciCorrections?: RawAeciCorrection[];
}

export interface RawTimelineIntegrationRow {
  id: string;
  sourceProduct: { id: string };
  claims: RawTimelineClaimRow[];
  /** AECI-2039. Optional so a hand-built fixture without them reads as no owner. */
  mechanismKind?: string | null;
  poweredByProductId?: string | null;
  claimedAt?: string | null;
  builtByVendorId?: string | null;
  poweredByProduct?: ({ id: string } & OwnerFlowConnectorFacts) | null;
}

/** `connectorEvidencedPairTimelineConfig`'s output (AECI-1035). */
export interface RawTimelineEvidencedPairRow {
  id: string;
  productA: { id: string };
  claims: RawTimelineClaimRow[];
  /** AECI-2039. Optional so a hand-built fixture without them reads as no owner. */
  claimedAt?: string | null;
  builtByVendorId?: string | null;
  connectorProduct?: OwnerFlowConnectorFacts | null;
}

/**
 * What the §9 mappers need to resolve one pair read's version diff.
 *
 * Implemented by `resolveVersionSelection` (`./pair-version-diff`), which owns the
 * label lookup, the stamp-id → side resolution, and the **single**
 * `canViewVersionDiff` consult on the API. Declared here because the mappers are
 * the consumer and this is their contract; the dependency runs
 * `pair-version-diff → drizzle-helpers`, never back.
 *
 * Passing `undefined` to the mappers is not a degraded mode — it is the ordinary
 * path for every pair whose diff does not apply, and it must produce output
 * identical to the pre-AECI-303 shape.
 */
export interface PairVersionResolver {
  /** The wire payload for `ProductPairResponse.version_diff`. */
  readonly diff: PairVersionDiff;
  readonly selected: VersionPairSelection;
  readonly previous: VersionPairSelection | null;
  /** The 0, 1, or 2 windows one attestation's stamps contribute. */
  claimWindows(attestation: {
    introducedVersionId: string | null;
    deprecatedVersionId: string | null;
  }): ClaimVersionWindow[];
  /** A stamped version's label, or `undefined` when unstamped or unresolvable. */
  versionLabel(versionId: string | null): string | undefined;
}

export interface RawPairClaimRow {
  /** AECI-2039. Optional so a hand-built fixture without it reads as no answer. */
  ownerAnswers?: RawOwnerAnswer[];
  /** AECI-2139. Optional so a hand-built fixture without it reads as uncorrected. The
   *  pair read also loads the line's date, source and replacement (`flowCorrections`). */
  aeciCorrections?: (RawAeciCorrection & FlowCorrectionCaptionRow)[];
  id: string;
  direction: string;
  /** `claims.origin`. Gates public visibility only (`isClaimPubliclyBacked`, AECI-1314). */
  origin: string;
  dataObject: { slug: string; name: string; displayOrder: number | null };
  attestations: RawClaimAttestationRow[];
}

export interface RawIntegrationPairRow {
  id: string;
  name: string | null;
  mechanismKind: string | null;
  mechanismName: string | null;
  direction: string | null;
  description: string | null;
  listingUrl: string | null;
  docsUrl: string | null;
  sourceProduct: RawProductLink;
  targetProduct: RawProductLink;
  builtByVendor: RawVendorLink | null;
  /** AECI-933: carries the connector's vendor links on the pair read. */
  poweredByProduct: RawPairConnectorProduct | null;
  claims: RawPairClaimRow[];
  /** AECI-1007. Optional so a hand-built fixture without links still type-checks
   *  as "no links"; the read config always selects it. */
  vendorLinks?: StoredVendorLink[];
  /** AECI-1007. The raw FK behind `poweredByProduct`. Optional for hand-built
   *  fixtures, which fall back to the hydrated relation's id. */
  poweredByProductId?: string | null;
  /** AECI-1011. Optional for the same reason: a fixture without it reads as `'aeci'`. */
  origin?: string;
  /** AECI-1142: the card's "At a glance" facts. Optional for hand-built fixtures,
   *  which serialise them as `null`. */
  pricingModel?: string | null;
  maturity?: string | null;
  /** AECI-1154. Optional for the same reason: a fixture without it reads as unset. */
  pricingUrl?: string | null;
  /** AECI-1614. Optional for the same reason: a fixture without them has no caption. */
  vendorEditedAt?: string | null;
  claimedAt?: string | null;
  // Folded into the page header by `computePairMaintenance` (AECI-616), and since
  // AECI-1142 also surfaced per mechanism as the card's "Last checked" fact.
  maintainedBy: string;
  lastReviewedAt: string | null;
}

/** The maintenance-marker columns every detail read selects (AECI-616). */
export interface RawMaintenanceColumns {
  maintainedBy: string;
  lastReviewedAt: string | null;
}

export interface RawProductListRow {
  id: string;
  slug: string;
  name: string;
  logoUrl: string | null;
  productRole: string;
  /** AECI-2036, `products.connector_kind`. */
  connectorKind: string | null;
  integrationCount: number;
  reviewCount: number;
  ratingOverallAvg: number | null;
  ratingOnboardingAvg: number | null;
  createdAt: string;
  updatedAt: string;
  productVendors: Array<{ isPrimary: boolean; vendor: RawVendorLink }>;
}
/** AECI-1827: the slug-only rows `listedEdgeConfig` selects. */
interface RawListedEdge {
  mechanismKind: string | null;
  sourceProduct: { slug: string };
  targetProduct: { slug: string };
  poweredByProduct: { slug: string } | null;
}
interface RawListedEvidencedEdge {
  productA: { slug: string };
  productB: { slug: string };
  connectorProduct: { slug: string };
}

/**
 * AECI-1827: the rows the product's own page lists (`countListedIntegrationRows`), from
 * the same relations `toProductDetail` reads. The page product is the endpoint on one
 * side of each endpoint row, and neither endpoint of a powered row it must count.
 */
function listedIntegrationCount(raw: RawProductPairSubjectRow): number {
  const self = raw.slug;
  const integrationEdge = (r: RawListedEdge): ListedEndpointEdge => ({
    partnerSlug: r.sourceProduct.slug === self ? r.targetProduct.slug : r.sourceProduct.slug,
    sourceSlug: r.sourceProduct.slug,
    targetSlug: r.targetProduct.slug,
    connectorSlug: r.poweredByProduct?.slug ?? null,
    evidenced: false,
    mechanismKind: r.mechanismKind,
  });
  const evidencedEdge = (r: RawListedEvidencedEdge): ListedEndpointEdge => ({
    partnerSlug: r.productA.slug === self ? r.productB.slug : r.productA.slug,
    sourceSlug: r.productA.slug,
    targetSlug: r.productB.slug,
    connectorSlug: r.connectorProduct.slug,
    evidenced: true,
    mechanismKind: null,
  });
  return countListedIntegrationRows(
    self,
    [
      ...(raw.sourceIntegrations ?? []).map(integrationEdge),
      ...(raw.targetIntegrations ?? []).map(integrationEdge),
      ...(raw.evidencedPairsAsA ?? []).map(evidencedEdge),
      ...(raw.evidencedPairsAsB ?? []).map(evidencedEdge),
    ],
    [
      ...(raw.poweredIntegrations ?? []).map((r) => ({
        sourceSlug: r.sourceProduct.slug,
        targetSlug: r.targetProduct.slug,
      })),
      ...(raw.evidencedPairsAsConnector ?? []).map((r) => ({
        sourceSlug: r.productA.slug,
        targetSlug: r.productB.slug,
      })),
    ],
  );
}

/** A pair page's subject row (AECI-1822): the list row plus links and taxonomy. */
export interface RawProductPairSubjectRow extends RawProductListRow, RawLogoSourceColumns {
  toolIntegrationsUrl: string | null;
  apiDocsUrl: string | null;
  /** AECI-1827. Optional so a hand-built fixture without them reads as no caption. */
  managedEditedAt?: string | null;
  managedEndedAt?: string | null;
  /** AECI-1827: the listed rows, slugs only. Optional so an older fixture reads as none. */
  sourceIntegrations?: RawListedEdge[];
  targetIntegrations?: RawListedEdge[];
  evidencedPairsAsA?: RawListedEvidencedEdge[];
  evidencedPairsAsB?: RawListedEvidencedEdge[];
  poweredIntegrations?: RawListedEdge[];
  evidencedPairsAsConnector?: RawListedEvidencedEdge[];
  productCategories: Array<{ category: RawTaxonomyLinkWithOrder }>;
  productAudiences: Array<{ audience: RawTaxonomyLink }>;
  productPhases: Array<{ phase: RawTaxonomyLinkWithOrder }>;
  productTrades: Array<{ trade: RawTaxonomyLinkWithOrder }>;
}
export interface RawProductDetailRow
  extends RawProductListRow, RawMaintenanceColumns, RawLogoSourceColumns {
  productCategories: Array<{ category: RawTaxonomyLinkWithOrder }>;
  description: string | null;
  /** AECI-2198. Optional so a hand-built fixture without it reads as NULL. */
  summary?: string | null;
  website: string | null;
  toolIntegrationsUrl: string | null;
  apiDocsUrl: string | null;
  usefulness: unknown;
  usefulnessSource: 'vendor' | 'admin' | null;
  /** AECI-1614. Optional so a hand-built fixture without them reads as no caption. */
  descriptionEditedAt?: string | null;
  profileEditedAt?: string | null;
  usefulnessEditedAt?: string | null;
  managedEditedAt?: string | null;
  managedEndedAt?: string | null;
  /** AECI-2344: the "Data it holds" caption stamp. Optional for hand-built fixtures. */
  dataObjectsEditedAt?: string | null;
  productAudiences: Array<{ audience: RawTaxonomyLink }>;
  productPhases: Array<{ phase: RawTaxonomyLinkWithOrder }>;
  productTrades: Array<{ trade: RawTaxonomyLinkWithOrder }>;
  sourceIntegrations: RawProductIntegrationRow[];
  targetIntegrations: RawProductIntegrationRow[];
  evidencedPairsAsA: RawProductEvidencedPairRow[];
  evidencedPairsAsB: RawProductEvidencedPairRow[];
  poweredIntegrations: RawPoweredIntegrationRow[];
  evidencedPairsAsConnector: RawPoweredEvidencedPairRow[];
  /** AECI-2046: a Sync Service's curated facts. Optional so a hand-built fixture
   *  without them reads as unset. */
  syncFrequency?: string | null;
  syncSupport?: string | null;
  syncSetup?: string | null;
  syncFactsSourceUrl?: string | null;
  syncFactsRecordedAt?: string | null;
}

export interface RawPublicReviewRow {
  id: string;
  ratingOverall: number;
  ratingOnboarding: number;
  title: string;
  body: string;
  roleAtCompany: string | null;
  yearsUsing: number | null;
  wouldRecommend: string | null;
  createdAt: string;
}

export interface RawAccountReviewRow {
  id: string;
  ratingOverall: number;
  ratingOnboarding: number;
  title: string;
  status: string;
  rejectionReason: string | null;
  removedAt: string | null;
  removalReason: string | null;
  /** AECI-2339. Optional so older fixtures still type. */
  withdrawnAt?: string | null;
  createdAt: string;
  product: { id: string; name: string; slug: string };
}

export interface RawAdminReviewRow {
  id: string;
  reviewerId: string | null;
  ratingOverall: number;
  ratingOnboarding: number;
  title: string;
  body: string;
  roleAtCompany: string | null;
  yearsUsing: number | null;
  wouldRecommend: string | null;
  reviewerFirm: string | null;
  locale: string;
  status: string;
  toxicityScore: number | null;
  rejectionReason: string | null;
  moderatedAt: string | null;
  removedAt: string | null;
  removalReason: string | null;
  /** AECI-2339. Optional so older fixtures still type. */
  withdrawnAt?: string | null;
  withdrawalNote?: string | null;
  createdAt: string;
  product: { id: string; name: string; slug: string };
  /** AECI-2232: the author's ban stamp. Absent when the review has no author. */
  reviewer?: { bannedAt: string | null } | null;
}

export interface RawVendorListRow {
  id: string;
  slug: string;
  companyName: string;
  logoUrl: string | null;
  ownedAt?: string | null;
  claimEndedAt?: string | null;
  headquarters: string | null;
  foundedYear: number | null;
  headquartersSourceUrl: string | null;
  headquartersCheckedAt: string | null;
  foundedYearSourceUrl: string | null;
  foundedYearCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
  productCount: number;
  integrationCount: number;
}
export interface RawVendorDetailRow
  extends RawVendorListRow, RawMaintenanceColumns, CompanyFactRow, RawLogoSourceColumns {
  description: string | null;
  website: string | null;
  linkedinUrl: string | null;
  xUrl: string | null;
  facebookUrl: string | null;
  instagramUrl: string | null;
  youtubeUrl: string | null;
  githubOrg: string | null;
  productVendors: Array<{ isPrimary: boolean; product: RawProductListRow }>;
}

export interface RawTaxonomyTermRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  displayOrder: number | null;
  productCount: number;
  /**
   * Optional because one caller legitimately has no such number to give: the
   * facet sidebar (`routes/product-facets.ts`) builds term rows whose
   * `productCount` is the **scoped** disjunctive count under the active filters,
   * not a global one. An unscoped integration count sitting beside a scoped
   * product count would invite exactly the comparison it cannot support, so that
   * path omits it and the field travels absent — which is why
   * `TaxonomyTermWithCountSchema` makes it optional too.
   */
  integrationCount?: number | undefined;
}

// ---------------------------------------------------------------------------
// Coalescing / conversion helpers (AECI-115 fail-loud preserved)
// ---------------------------------------------------------------------------

const VALID_MECHANISM_KINDS = new Set<IntegrationMechanismKind>([
  'native',
  'iPaaS',
  'marketplace-app',
  'api',
  'webhook',
  'partner',
  'integrator',
]);

export function toMechanismKind(
  raw: string | null,
  integrationId: string,
): IntegrationMechanismKind | null {
  if (raw === null) return null;
  if ((VALID_MECHANISM_KINDS as Set<string>).has(raw)) return raw as IntegrationMechanismKind;
  throw new Error(
    `Data integrity: integration ${integrationId} has unknown mechanism_kind "${raw}"`,
  );
}

/**
 * Narrow `integrations.direction` to the stored claim vocabulary (AECI-921).
 *
 * **Accepts the pre-AECI-921 spellings too, and must keep doing so.** A D1
 * migration and a Worker deploy are two separate CI steps in a fixed order, and
 * whichever order you pick there is a window where the running code and the
 * applied schema disagree: deploy-then-migrate leaves the new Worker reading
 * `one-way` out of the old column, migrate-then-deploy leaves the old Worker
 * reading `a_to_b`. Tolerating both here makes the first window a no-op. (The
 * second is covered by this function's other half — it is fail-SOFT.)
 *
 * Fail-soft is the deliberate difference from `coerceClaimDirection` and
 * `toMechanismKind`, which throw. Direction is nullable by design — "nobody
 * established it" is a legal state rendered as an em-dash — so an unreadable
 * value degrades into that same honest unknown rather than 500-ing a catalog
 * page. An unknown `mechanism_kind` has no such resting place.
 */
export function coerceDirection(raw: string | null): ClaimDirection | null {
  if (raw === 'a_to_b' || raw === 'b_to_a' || raw === 'both') return raw;
  // Legacy spellings — see the rollout window above.
  if (raw === 'one-way') return 'a_to_b';
  if (raw === 'bidirectional') return 'both';
  return null;
}

/** Narrow a `claims.direction` string (DB check-constrained — §6.1) to the typed
 *  union. Fail loud on an unexpected value rather than silently mis-rendering. */
export function coerceClaimDirection(raw: string, claimId: string): ClaimDirection {
  if (raw === 'a_to_b' || raw === 'b_to_a' || raw === 'both') return raw;
  throw new Error(`Data integrity: claim ${claimId} has unknown direction "${raw}"`);
}

/** Narrow `products.product_role` to the closed enum. Fails loud, like the
 *  mechanism-kind and claim-direction coercions above: an unknown role is a data
 *  defect, and every reader — public card, product page, the admin vendor
 *  roster — must report it rather than render it as understood. */
export function toProductRole(raw: string, productId: string): ProductRole {
  if (raw === 'application' || raw === 'connector' || raw === 'hybrid') return raw;
  throw new Error(`Data integrity: product ${productId} has unknown product_role "${raw}"`);
}

/**
 * A product link on a PUBLIC read. The logo shows only when the row proves the listing
 * is claimed: `claimed` from {@link publicProductLinkConfig} is truthy. A read that
 * forgot to select `claimed` hides the logo rather than shows it, so the logo rule
 * fails closed (AECI-1618, AECI-1851, ADR 0051 decision 4).
 */
export function toProductLink(raw: RawProductLink): ProductLink {
  return {
    id: raw.id,
    name: raw.name,
    slug: raw.slug,
    logo_url: raw.claimed ? raw.logoUrl : null,
  };
}
/**
 * A product link on a PORTAL or ADMIN read: the stored logo, claimed or not. ADR 0051
 * decision 4: "Portal and admin reads keep the real value." Never call it on a public
 * route. The choice is explicit so a public read cannot keep a logo by omission
 * (AECI-1851).
 */
export function toOwnedProductLink(raw: RawOwnedProductLink): ProductLink {
  return { id: raw.id, name: raw.name, slug: raw.slug, logo_url: raw.logoUrl };
}
function toVendorLink(raw: RawVendorLink): VendorLink {
  return {
    id: raw.id,
    name: raw.companyName,
    slug: raw.slug,
    // AECI-1618: a secondary logo shows only while the vendor is claimed.
    logo_url: isVendorClaimed(raw) ? raw.logoUrl : null,
  };
}
/** The public `built_by_vendor`: `null` when there is none or it is hidden (AECI-1238). */
function toBuilderLink(raw: RawVendorLink | null | undefined): VendorLink | null {
  const builder = visibleBuilder(raw);
  return builder ? toVendorLink(builder) : null;
}
function synthesizeIntegrationName(
  rawName: string | null,
  source: RawProductLink,
  target: RawProductLink,
): string {
  if (rawName && rawName.length > 0) return rawName;
  return `${source.name} → ${target.name}`;
}

/** Drops `displayOrder`, which is a sort key and not part of `LinkRef`. */
function toTaxonomyLink(t: RawTaxonomyLink): RawTaxonomyLink {
  return { id: t.id, name: t.name, slug: t.slug };
}

export function toUsefulness(raw: unknown): ProductUsefulness | null {
  if (raw == null) return null;
  const parsed = ProductUsefulnessSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

// ---------------------------------------------------------------------------
// Mappers
// ---------------------------------------------------------------------------

export function toIntegrationListItem(raw: RawIntegrationListRow): IntegrationListItem {
  return {
    id: raw.id,
    name: synthesizeIntegrationName(raw.name, raw.sourceProduct, raw.targetProduct),
    mechanism_kind: toMechanismKind(raw.mechanismKind, raw.id),
    mechanism_name: raw.mechanismName,
    // The STORED direction, anchored to this row's own source/target (AECI-921).
    // Consumers that have a context frame it themselves; see the schema comment.
    direction: coerceDirection(raw.direction),
    source: toProductLink(raw.sourceProduct),
    target: toProductLink(raw.targetProduct),
    // A row of `integrations` is by definition NOT delivered by a named connector
    // in the AECI-721 sense: the connector-delivered edges live in
    // `connector_evidenced_pairs` and come through
    // `toIntegrationListItemFromEvidencedPair`. A self-referential Convention-A
    // edge keeps its `powered_by_product` on the DETAIL shape and still reads
    // `via: null` here — the two are deliberately not interchangeable.
    via: null,
    created_at: raw.createdAt,
    updated_at: raw.updatedAt,
  };
}

/**
 * Product-detail embed of an integration: the list item plus the claims-aware
 * `context_direction` (Stage 1.5 §3.2). The effective direction prefers the
 * mechanism's `data_object` claim directions (the richer signal the pair page
 * surfaces) and falls back to the stored row `direction`, both framed to this
 * page's product. Claims every voting vendor denies are dropped by
 * `effectiveContextDirection` (§4.3). `contextIsSource` is whether this product
 * is the integration's `source` (its endpoint A). Precomputed here so the table
 * can't drift from the pair page.
 */
export function toProductIntegrationItem(
  raw: RawProductIntegrationRow,
  contextIsSource: boolean,
  corrections: CorrectionsByEntity = NO_CORRECTIONS,
): ProductIntegrationItem {
  // AECI-1314: the same public-claim filter the pair page applies (AECI-711).
  // AECI-2039: after the owner's answers join, as on the pair page.
  const claims = publicClaims(withOwnerVotes(raw.claims, integrationOwnerFlowContext(raw)));
  return {
    ...toIntegrationListItem(raw),
    context_direction: effectiveContextDirection(
      coerceDirection(raw.direction),
      claims.map((claim) => ({
        direction: coerceClaimDirection(claim.direction, raw.id),
        attestations: claim.attestations,
      })),
      contextIsSource,
    ),
    // §13.4(1). Non-null on a Convention-A self-reference (which §13.2(a) keeps in
    // the DIRECT lane) and, in an un-migrated database, on a routable connector
    // edge the AECI-721 migration has not moved yet.
    powered_by_product: raw.poweredByProduct ? toProductLink(raw.poweredByProduct) : null,
    data_object_slugs: productDetailDataObjectSlugs(claims),
    ...productRowFacts(claims, contextIsSource ? raw.targetProduct : raw.sourceProduct),
    ...rowCaptionFields(raw, claims, corrections),
  };
}

/** The endpoint of a canonical evidenced pair that is not the page product. */
function partnerOf(a: RawProductLink, b: RawProductLink, contextProductId: string): RawProductLink {
  return a.id === contextProductId ? b : a;
}

/**
 * The three AECI-1781 row fields: the named data objects, the partner's categories,
 * and the row's agreement state. Both endpoint mappers call it with the PUBLIC claims
 * (`publicClaims`), and it drops refuted ones itself, so all three describe the flows
 * `data_object_slugs` counts.
 *
 * The two term lists keep the order their terms have elsewhere: curated
 * `display_order`, NULLs last, then name, then slug (`compareTermsByDisplayOrder`).
 * Data objects read in the pair page's claim order (`compareClaims`), categories in
 * the product sidebar's (AECI-1242). `display_order` is set by AECi's seeds only, so
 * no plan moves it. These are term chips, not a list of products or integrations,
 * so PLAN.md §7.8's A to Z rule does not govern them.
 */
function productRowFacts(
  claims: readonly RawProductDetailClaimRow[],
  partner: RawProductLink,
): Pick<
  ProductIntegrationItem,
  | 'data_objects'
  | 'partner_categories'
  | 'partner_vendor_name'
  | 'partner_vendor_slug'
  | 'agreement'
> {
  const listed = claims.filter((claim) => !isClaimRefuted(claim.attestations));
  const partnerVendor = pickPrimaryVendorRow(partner.productVendors ?? []);
  const objects = new Map<string, RawProductDetailClaimRow['dataObject']>();
  for (const claim of listed) objects.set(claim.dataObject.slug, claim.dataObject);
  return {
    data_objects: [...objects.values()]
      .sort(compareTermsByDisplayOrder)
      .map(({ slug, name }) => ({ slug, name })),
    partner_categories: (partner.productCategories ?? [])
      .map(({ category }) => category)
      .sort(compareTermsByDisplayOrder)
      .map(({ slug, name }) => ({ slug, name })),
    partner_vendor_name: partnerVendor?.companyName ?? null,
    partner_vendor_slug: partnerVendor?.slug ?? null,
    agreement: listedClaimsAgreement(listed),
  };
}

/** One edge's agreement state, from the claims its row lists. */
function listedClaimsAgreement(
  listed: ReadonlyArray<{ attestations: readonly RawAgreementVoteRow[] }>,
): AgreementState | null {
  return integrationAgreement(
    listed.map((claim) => ({ agreement: computeAgreement(claim.attestations) })),
  );
}

/**
 * What {@link edgeAgreement} reads of a claim, and nothing else (AECI-2659). My stack's
 * match count needs one state per edge for up to 100 products, so it must not load the
 * captions, vendors and data objects a product row shows.
 */
export const agreementClaimConfig = {
  columns: { integrationId: true, connectorEvidencedPairId: true, origin: true },
  with: {
    attestations: {
      columns: { source: true, asserted: true, attestedByVendorId: true, retractedAt: true },
      where: liveAttestationsWhere,
    },
    ownerAnswers: ownerAnswersRelationConfig,
    aeciCorrections: liveAeciCorrectionsConfig,
  },
} as const;

/**
 * The `agreement` of the product row for one edge, from that edge's claims alone. The
 * same steps as {@link toProductIntegrationItem} and
 * {@link toProductIntegrationItemFromEvidencedPair}: the owner's answers and AECi's
 * corrections join, then the public claims, then the ones not refuted.
 * `my-stack-equivalence.spec.ts` holds the two together.
 */
export function edgeAgreement(
  claims: ReadonlyArray<{
    origin: string;
    attestations: readonly RawAgreementVoteRow[];
    ownerAnswers?: readonly RawOwnerAnswer[];
    aeciCorrections?: readonly RawAeciCorrection[];
  }>,
  ctx: OwnerFlowContext,
): AgreementState | null {
  return listedClaimsAgreement(
    publicClaims(withOwnerVotes(claims, ctx)).filter(
      (claim) => !isClaimRefuted(claim.attestations),
    ),
  );
}

/**
 * The claims a public read may show (AECI-1314): every claim except a vendor-added
 * one nobody stands behind any more. See `isClaimPubliclyBacked`. Applied once per
 * mechanism, before anything reads the claims, so the arrow, the depth count, the
 * lanes and the sync headline all see the same list.
 *
 * Public reads only. The powered hub applies the same filter through
 * `poweredPublicClaims` (AECI-2039: a Sync Service owner adds and removes flows on
 * connector-powered rows). Detectors and the vendor portal read every claim.
 */
function publicClaims<T extends { origin: string; attestations: readonly RawAgreementVoteRow[] }>(
  claims: readonly T[],
): T[] {
  return claims.filter((claim) => isClaimPubliclyBacked(claim));
}

/**
 * AECI-711 depth axis: the distinct objects one edge's claims cover, by the same
 * AECI-1042 rule as the pair page's sync headline. A refuted claim does not count
 * (AECI-1140, ruling 2026-10-27): every vendor that voted says the flow does not
 * happen, so the headline drops it and this count must too. The pair page still
 * lists it, under a "A company says no" badge. An unbacked vendor-added claim
 * (AECI-1314) is already gone: both endpoint mappers drop it with `publicClaims`
 * before calling this.
 *
 * The powered hub passes its public claims (`poweredPublicClaims`), with their live
 * attestations when the read loaded them, so the same refuted rule applies there.
 */
function productDetailDataObjectSlugs(
  claims: readonly (RawPoweredClaimRow & { attestations?: readonly RawAgreementVoteRow[] })[],
): string[] {
  return distinctDataObjectSlugs(
    claims
      .filter((claim) => !claim.attestations || !isClaimRefuted(claim.attestations))
      .map((claim) => ({ data_object_slug: claim.dataObject.slug })),
  );
}

/**
 * The powered hub's public claims (AECI-2039): the endpoint embed's filter, run on the
 * hub's narrower hydration. A fixture claim without `origin` or `attestations` reads
 * as AECi-seeded with no votes, which the filter always keeps.
 */
function poweredPublicClaims(
  claims: readonly RawPoweredClaimRow[],
  ctx: OwnerFlowContext,
): RawPoweredClaimRow[] {
  return claims.filter((claim) =>
    isClaimPubliclyBacked(
      withOwnerVote(
        {
          origin: claim.origin ?? 'aeci',
          attestations: claim.attestations ?? [],
          ownerAnswers: claim.ownerAnswers,
          aeciCorrections: claim.aeciCorrections,
        },
        ctx,
      ),
    ),
  );
}

/**
 * A powered edge (`integrations` arm) as the hub reads it: the list item plus the
 * AECI-1080 depth axis. Same counting rule as the endpoint embed, so a pair's
 * object count cannot differ between the connector page and an endpoint page.
 * `connector` is the hub's own product, the row's `powered_by` (AECI-2039): its role
 * and kind say whether the row's owner answers for its flows.
 */
export function toPoweredIntegrationItem(
  raw: RawPoweredIntegrationRow,
  connector: OwnerFlowConnectorFacts | null = null,
): PoweredIntegrationItem {
  const ctx = integrationOwnerFlowContext({ ...raw, poweredByProduct: connector });
  const item = toIntegrationListItem(raw);
  const claims = poweredPublicClaims(raw.claims, ctx);
  return {
    ...item,
    // The row's claims are framed source to target, as the stored direction is.
    direction: poweredEffectiveDirection(item.direction, claims, false, raw.id),
    data_object_slugs: productDetailDataObjectSlugs(claims),
  };
}

/**
 * A powered row's `direction`, claims-aware (QA pass on AECI-2035, 2026-11-24): the
 * same rule the endpoint embed's `context_direction` and the pair page apply
 * (`effectiveContextDirection`), read from the row's own source, so the connector's
 * page cannot say one way while the pair page and both endpoint pages say both ways.
 * The public claims' directions win; with none, the stored direction stands. A claim
 * every voting vendor denies has no say (§4.3). `swapped` flips claims stored in a
 * canonical A/B frame into the oriented source/target frame (`orientEvidencedPair`).
 * A claim with no direction (a hand-built fixture) has no say either.
 */
function poweredEffectiveDirection(
  stored: ClaimDirection | null,
  claims: readonly RawPoweredClaimRow[],
  swapped: boolean,
  rowId: string,
): ClaimDirection | null {
  const directional = claims.flatMap((claim) => {
    if (claim.direction === undefined) return [];
    const direction = coerceClaimDirection(claim.direction, rowId);
    return [
      {
        direction: swapped ? flipClaimDirection(direction) : direction,
        attestations: claim.attestations ?? [],
      },
    ];
  });
  const fromSource = effectiveContextDirection(stored, directional, true);
  if (fromSource === 'outbound') return 'a_to_b';
  if (fromSource === 'inbound') return 'b_to_a';
  if (fromSource === 'both') return 'both';
  return stored;
}

/**
 * A powered row's public flows for the "What it syncs" roll-up (AECI-2046): the hub's
 * public claims (`poweredPublicClaims`, after the owner's answers), minus refuted ones,
 * the same set the row's `data_object_slugs` counts. A flow the owner removed is gone.
 */
function whatItSyncsFlows(
  claims: readonly RawPoweredClaimRow[],
  ctx: OwnerFlowContext,
): WhatItSyncsFlow[] {
  return poweredPublicClaims(claims, ctx)
    .filter((claim) => !claim.attestations || !isClaimRefuted(claim.attestations))
    .map((claim) => ({
      slug: claim.dataObject.slug,
      name: claim.dataObject.name ?? claim.dataObject.slug,
      direction: claim.direction ?? 'a_to_b',
    }));
}

/**
 * The Sync Service block (AECI-2046, `STAGE_1_5_SPEC.md` §13.13): the three curated
 * facts and the record-type roll-up, or `null` for both unless the product is a Sync
 * Service now. A kind change keeps the facts stored, and this hides them. An
 * `integrations` row's flows are framed source → target. An evidenced pair's are framed
 * A → B (`claim-frame.ts`). The roll-up turns both into one frame.
 */
function toSyncServiceBlock(raw: RawProductDetailRow): {
  sync_facts: SyncFacts | null;
  what_it_syncs: WhatItSyncs | null;
} {
  if (!isSyncService(raw.productRole, raw.connectorKind)) {
    return { sync_facts: null, what_it_syncs: null };
  }
  const facts: SyncFacts = {
    sync_frequency: blankToNull(raw.syncFrequency),
    sync_support: blankToNull(raw.syncSupport),
    sync_setup: blankToNull(raw.syncSetup),
    source_url: blankToNull(raw.syncFactsSourceUrl),
    recorded_at: blankToNull(raw.syncFactsRecordedAt),
  };
  const anyFact = !!(facts.sync_frequency || facts.sync_support || facts.sync_setup);
  const rows: WhatItSyncsRow[] = [
    ...raw.poweredIntegrations.map((row) => ({
      aId: row.sourceProduct.id,
      bId: row.targetProduct.id,
      flows: whatItSyncsFlows(
        row.claims,
        integrationOwnerFlowContext({ ...row, poweredByProduct: raw }),
      ),
    })),
    ...raw.evidencedPairsAsConnector.map((row) => ({
      aId: row.productA.id,
      bId: row.productB.id,
      flows: whatItSyncsFlows(row.claims, ownerFlowContextOf(row, raw)),
    })),
  ];
  return {
    sync_facts: anyFact ? facts : null,
    what_it_syncs: rollUpWhatItSyncs(rows, raw.id),
  };
}

function blankToNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

/** The `connector_evidenced_pairs` arm of the same bucket (AECI-1080). A claim's
 *  object does not depend on the pair's orientation, so no frame flip is needed.
 *  `connector` is the hub's own product, the pair's connector (AECI-2039). */
export function toPoweredIntegrationItemFromEvidencedPair(
  raw: RawPoweredEvidencedPairRow,
  connector: OwnerFlowConnectorFacts | null = null,
): PoweredIntegrationItem {
  const ctx = ownerFlowContextOf(raw, connector);
  const item = toIntegrationListItemFromEvidencedPair(raw);
  const claims = poweredPublicClaims(raw.claims, ctx);
  return {
    ...item,
    // The claims are framed A to B. The item is oriented, so a `b_to_a` row swapped.
    direction: poweredEffectiveDirection(
      item.direction,
      claims,
      raw.direction === 'b_to_a',
      raw.id,
    ),
    data_object_slugs: productDetailDataObjectSlugs(claims),
  };
}

export function toIntegrationDetail(raw: RawIntegrationDetailRow): IntegrationDetail {
  return {
    ...toIntegrationListItem(raw),
    description: raw.description,
    listing_url: raw.listingUrl,
    docs_url: raw.docsUrl,
    mechanism_url: raw.mechanismUrl,
    built_by_vendor: toBuilderLink(raw.builtByVendor),
    powered_by_product: raw.poweredByProduct ? toProductLink(raw.poweredByProduct) : null,
    pricing_model: raw.pricingModel,
    maturity: raw.maturity,
  };
}

/*
 * ── NO ATTESTATION NOTE IS READER-FACING (AECI-779, AECI-1139) ──────────────
 * Both public mappers below emit `note: null` for every attestation, whatever its
 * source, and the public read configs above do not select the column.
 *
 * - An `aeci` note is curation-internal (AECI-779). The AECI-299 seed pass wrote
 *   machine-prefixed research annotations there (`ai_seed: …`, scrape URLs).
 * - A VENDOR note, affirm or deny, is private too (AECI-1139, ruling 2026-09-28:
 *   "No notes at all"). A "No" reason is one company's free-text objection to
 *   another company's product, and a lone "Yes" reason on a disputed row reads as
 *   AECi taking a side. The other company sees it in the vendor portal
 *   (`toCounterparty`), its author sees it in `mine`, and AECi sees it in the
 *   audit row (`routes/vendor-attestations.ts`).
 *
 * There are two public mappers, reached from two routes: `toPairClaimAttestation`
 * (the pair read) and `toClaimTimelineEntry` (the timeline read). Until AECI-1139
 * both called a `readerFacingNote(source, note)` filter; the ruling left it
 * nothing to decide, so it is gone. The wire schemas type `note` as `z.null()`, so
 * a mapper that tried to publish a note would not compile.
 */

/** Surface one attestation for the provenance popover, with its slot translated
 *  into the page's context frame (§4.3). `attested_by_vendor_id` stays server-
 *  side: the reader has no use for a vendor UUID, and `attestor` is enough to
 *  name the party from the response's two hydrated vendor links. */
function toPairClaimAttestation(
  raw: RawClaimAttestationRow,
  contextIsSource: boolean,
  versions?: PairVersionResolver,
): PairClaimAttestation {
  const source = raw.source as PairClaimAttestation['source'];
  // Version LABELS, and only when they resolve. `versions` undefined (the diff
  // does not apply to this pair) or an unresolvable id both leave the keys ABSENT
  // rather than `null` — the one spelling of "no stamp", which is what keeps an
  // unstamped attestation serialising byte-for-byte as it did before AECI-303.
  const introducedVersion = versions?.versionLabel(raw.introducedVersionId);
  const deprecatedVersion = versions?.versionLabel(raw.deprecatedVersionId);
  return {
    source,
    attestor: attestorForContext(source, contextIsSource),
    asserted: raw.asserted,
    note: null,
    introduced_at: raw.introducedAt,
    deprecated_at: raw.deprecatedAt,
    ...(introducedVersion === undefined ? {} : { introduced_version: introducedVersion }),
    ...(deprecatedVersion === undefined ? {} : { deprecated_version: deprecatedVersion }),
  };
}

/**
 * One `data_object` claim on a mechanism (§8), with its stored direction
 * translated to the context product's frame (§3.2) and its agreement computed
 * from the attestation set (§3.4 / §4.2 — never stored, ADR 0018).
 * `contextIsSource` is whether the page's context product is the integration's
 * endpoint A.
 *
 * Returns **`null` when the claim must be dropped** from the response: it is
 * present at neither the selected version pair nor the previous one, so it belongs
 * to an earlier era (AECI-303 / §9.1). Without that drop, a pair with a long
 * release history would render every flow it ever had. With `versions` undefined
 * nothing is ever dropped — the pre-AECI-303 behaviour.
 */
function toProductPairClaim(
  raw: RawPairClaimRow,
  contextIsSource: boolean,
  versions?: PairVersionResolver,
): ProductPairClaim | null {
  const base = {
    id: raw.id,
    data_object_slug: raw.dataObject.slug,
    data_object_name: raw.dataObject.name,
    direction: claimDirectionForContext(
      coerceClaimDirection(raw.direction, raw.id),
      contextIsSource,
    ),
    // Agreement is computed from the LIVE attestations only and is deliberately
    // independent of the version selection: §8.1(4) makes the latest conflict /
    // single-source state free and full-fidelity, and a claim that renders at all
    // renders its real agreement.
    agreement: computeAgreement(raw.attestations),
    // Every vendor that voted says No (AECI-1140). Computed here because the engine
    // dedupes voters by `attested_by_vendor_id`, which the wire never carries.
    refuted: isClaimRefuted(raw.attestations),
    // AECI-2039: the owner's answer is not an attestation row and has no wire source.
    // It reaches the reader through `agreement` and the mechanism's `built_by_vendor`.
    attestations: raw.attestations
      .filter((a) => !isOwnerVote(a))
      .map((a) => toPairClaimAttestation(a, contextIsSource, versions)),
  };
  if (!versions) return base;

  const windows = raw.attestations.flatMap((a) => versions.claimWindows(a));
  const presentNow = isClaimPresentAt(windows, versions.selected);
  const presentBefore = versions.previous !== null && isClaimPresentAt(windows, versions.previous);
  if (!presentNow && !presentBefore) return null;

  return {
    ...base,
    version_status: claimVersionStatus(windows, versions.selected, versions.previous),
  };
}

/**
 * Every glyph a curator has used to mean "flows this way" in a free-text title:
 * the three Unicode arrow blocks, plus the ASCII forms people type when the
 * keyboard is in the way.
 *
 *   `\u2190-\u21FF`  Arrows — covers → ← ↔ ⇄ ⇆ ⇌
 *   `\u27F0-\u27FF`  Supplemental Arrows-A
 *   `\u2900-\u297F`  Supplemental Arrows-B
 *
 * Written as codepoint escapes rather than literal glyphs. A character-class
 * RANGE of arrows is unreadable inline, and a literal one is easy to mis-edit
 * into a range that also swallows the en dash.
 *
 * Deliberately NOT the en dash (U+2013) or the hyphen: "Revit-to-Procore" and
 * "Procore – Bluebeam" name a pair without asserting a direction, so stripping
 * them would cost titles and fix nothing.
 */
const DIRECTIONAL_GLYPH_RE = /[\u2190-\u21FF\u27F0-\u27FF\u2900-\u297F]|<-+>|-+>|<-+|=>/u;

/**
 * The heading a pair-page mechanism card shows — **never a directional pair title**
 * (AECI-919, `STAGE_1_5_SPEC.md` §7.1).
 *
 * Two columns feed this. `integrations.mechanism_name` is the mechanism's own label
 * ("Power Query Google BigQuery connector"); `integrations.name` is the PAIR's title
 * and upstream writes it source-first by authorship convention, so it reads
 * "Power BI → BigQuery" on 56% of rows. The pair page frames everything relative to
 * the context product, so an absolute A→B title in the card `h2` pointed the
 * opposite way to the direction lane directly beneath it, with nothing saying the
 * frame had switched. The rail above already names both products, so the title added
 * no information and only the contradiction.
 *
 * This mapper used to read `raw.name ?? raw.mechanismName` — name FIRST. The order is
 * now reversed and the `name` fallback is gated: it survives only when it carries no
 * directional glyph, which keeps genuinely useful labels like "Autodesk Revit export"
 * (3.5% of rows have no `mechanism_name` at all) and drops the arrow-bearing pair
 * titles. `null` is a supported result — the pair template promotes the mechanism
 * KIND label to the `h2` rather than rendering a blank heading.
 *
 * It cannot catch an arrow a curator typed into `mechanism_name` itself (2.5% of
 * rows). That is their label for their mechanism and we render it verbatim; the
 * upstream naming rule is the place to fix it, not a stripper here.
 */
function toMechanismHeading(name: string | null, mechanismName: string | null): string | null {
  if (mechanismName) return mechanismName;
  if (name && !DIRECTIONAL_GLYPH_RE.test(name)) return name;
  return null;
}

/**
 * The owner-flow context of an `integrations` row (AECI-2039). Only a connector-powered
 * row can be a Sync Service pair, and its connector is `powered_by`. Exported for the
 * pair read's version-stamp test (`routes/integrations.ts`), which must hide the same
 * claims the mappers hide.
 */
export function integrationOwnerFlowContext(raw: {
  poweredByProductId?: string | null;
  mechanismKind?: string | null;
  poweredByProduct?: (OwnerFlowConnectorFacts & { id?: string }) | null;
  claimedAt?: string | null;
  builtByVendorId?: string | null;
}): OwnerFlowContext {
  const powered = isConnectorPoweredEdge({
    poweredByProductId: raw.poweredByProductId ?? raw.poweredByProduct?.id ?? null,
    mechanismKind: raw.mechanismKind ?? null,
  });
  return ownerFlowContextOf(raw, powered ? raw.poweredByProduct : null);
}

/** The owner-flow context of a `connector_evidenced_pairs` row (AECI-2039): its
 *  connector is `connector_product`. The twin of {@link integrationOwnerFlowContext}. */
export function evidencedPairOwnerFlowContext(raw: {
  claimedAt?: string | null;
  builtByVendorId?: string | null;
  connectorProduct?: OwnerFlowConnectorFacts | null;
}): OwnerFlowContext {
  return ownerFlowContextOf(raw, raw.connectorProduct);
}

/** Order claims for stable rendering: by the data_object's curated
 *  `display_order`, then name — independent of D1 row order. */
function compareClaims(a: RawPairClaimRow, b: RawPairClaimRow): number {
  const oa = a.dataObject.displayOrder ?? Number.MAX_SAFE_INTEGER;
  const ob = b.dataObject.displayOrder ?? Number.MAX_SAFE_INTEGER;
  if (oa !== ob) return oa - ob;
  return compareText(a.dataObject.name, b.dataObject.name);
}

/** One mechanism row on the pair page, with its direction translated to the
 *  context product's frame (§3.2 / §7) and its `data_object` claims (§8).
 *  `mechanism_name` is the mechanism's own label and is never a directional pair
 *  title — see `toMechanismHeading` (AECI-919); source/target are redundant on the
 *  pair page (both are the page's endpoints) so they are not surfaced. */
/**
 * The owner's pricing page link as the PUBLIC pair read may carry it (AECI-1154):
 * an absolute `http(s)` URL, or `null`. Every writer already validates it through
 * `integrationEditValueProblem`. This is defence in depth for the first
 * vendor-written URL a cached public page renders as an `href`: a value some
 * future writer stored without the check reads as unset rather than reaching a
 * reader as, say, a `javascript:` link.
 */
function publicPricingUrl(value: string | null | undefined): string | null {
  return value && isHttpUrl(value) ? value : null;
}

function toProductPairMechanism(
  raw: RawIntegrationPairRow,
  contextProductId: string,
  versions?: PairVersionResolver,
  corrections: CorrectionsByEntity = NO_CORRECTIONS,
): ProductPairMechanism {
  const contextIsSource = raw.sourceProduct.id === contextProductId;
  // AECI-1314: drop unbacked vendor-added claims FIRST, so the direction, the lanes
  // and `toProductPairResponse`'s sync headline all read one list. AECI-2039: the
  // owner's answers join before that, so its Yes and No decide here too.
  const claims = publicClaims(withOwnerVotes(raw.claims, integrationOwnerFlowContext(raw)));
  return {
    id: raw.id,
    mechanism_kind: toMechanismKind(raw.mechanismKind, raw.id),
    mechanism_name: toMechanismHeading(raw.name, raw.mechanismName),
    direction: integrationDirectionForContext(coerceDirection(raw.direction), contextIsSource),
    // AECI-711: the product row's rule, verbatim (`toProductIntegrationItem`). Every
    // public claim, not the version-filtered list below, because the row sees them all.
    effective_direction: effectiveContextDirection(
      coerceDirection(raw.direction),
      claims.map((claim) => ({
        direction: coerceClaimDirection(claim.direction, raw.id),
        attestations: claim.attestations,
      })),
      contextIsSource,
    ),
    description: raw.description,
    listing_url: raw.listingUrl,
    docs_url: raw.docsUrl,
    // AECI-1142: the card's "At a glance" facts, verbatim (both columns are free
    // text), plus this row's own review date.
    pricing_model: raw.pricingModel ?? null,
    maturity: raw.maturity ?? null,
    last_reviewed_at: raw.lastReviewedAt,
    // Decision 9: a connector-powered row shows no per-side links. Promote can make
    // an unclaimed row connector-powered IN PLACE (a connector `mechanism_kind`, or
    // a Convention-A self-reference), and the links stored before that stay in the
    // table until their vendor removes them. They are stranded, not shown.
    vendor_links: isConnectorPoweredEdge({
      poweredByProductId: raw.poweredByProductId ?? raw.poweredByProduct?.id ?? null,
      mechanismKind: raw.mechanismKind,
    })
      ? { context: null, other: null }
      : toPairVendorLinks(
          raw.vendorLinks ?? [],
          contextProductId,
          contextIsSource ? raw.targetProduct.id : raw.sourceProduct.id,
        ),
    built_by_vendor: toBuilderLink(raw.builtByVendor),
    powered_by_product: raw.poweredByProduct ? toProductLink(raw.poweredByProduct) : null,
    // AECI-1011: `'vendor'` when a vendor created this row in its portal.
    origin: raw.origin === 'vendor' ? 'vendor' : 'aeci',
    // Always null on an `integrations` row — the evidenced-pair arm of the pair
    // read sets it (`toProductPairMechanismFromEvidencedPair`).
    via: null,
    // AECI-933: the owner of a curated-link click when no vendor built the row.
    connector_vendor_id: connectorVendorId(raw.poweredByProduct),
    // AECI-2043: the connector's kind, for the "Not offered or endorsed by" line.
    connector_kind: pairConnectorKind(raw.poweredByProduct),
    // AECI-2046: the connector's own rating, shown on a Sync Service card.
    connector_rating: pairConnectorRating(raw.poweredByProduct),
    // AECI-1154: the owner's pricing page link. Owner-written only; promote never.
    pricing_url: publicPricingUrl(raw.pricingUrl),
    // Sort FIRST, then drop: ordering stays this mapper's job and is independent
    // of the version selection, so walking the selectors never reshuffles the lanes.
    claims: [...claims]
      .sort(compareClaims)
      .map((claim) => toProductPairClaim(claim, contextIsSource, versions))
      .filter((claim): claim is ProductPairClaim => claim !== null),
    ...pairRowCaptionFields(raw, claims, corrections),
  };
}

/**
 * One mechanism row on the pair page sourced from `connector_evidenced_pairs`
 * (AECI-721). The evidenced-pair twin of `toProductPairMechanism`.
 *
 * Without this arm the pair page queries `integrations` alone and renders "no
 * integrations" for the 19 production pairs that exist ONLY as evidenced pairs
 * after the migration — a pair that plainly has a delivered integration reading
 * as though it has none, purely because of an internal storage move.
 *
 * **Two frames, two flags (AECI-1035).** The mechanism's own direction is framed
 * against the ORIENTED source `orientEvidencedPair` returns, which is B whenever
 * the stored direction is `b_to_a`. Its claims are not: a claim's `direction` and
 * its attestations' `vendor_a` / `vendor_b` slots are stored in the canonical A/B
 * frame, A being `product_a_id` (`claim-frame.ts`, AECI-996). So the claims read
 * `contextIsA`, never `contextIsSource`. Reading them against the oriented source
 * would reverse every one-way claim, and swap every vendor slot, on each pair whose
 * stored direction is `b_to_a`.
 */
function toProductPairMechanismFromEvidencedPair(
  raw: RawConnectorEvidencedPairDetailRow,
  contextProductId: string,
  versions?: PairVersionResolver,
  corrections: CorrectionsByEntity = NO_CORRECTIONS,
): ProductPairMechanism {
  const { source, direction } = orientEvidencedPair(raw);
  const contextIsSource = source.id === contextProductId;
  const contextIsA = raw.productA.id === contextProductId;
  // AECI-1314: the same public-claim filter as `toProductPairMechanism`, after the
  // owner's answers join (AECI-2039).
  const claims = publicClaims(
    withOwnerVotes(raw.claims, ownerFlowContextOf(raw, raw.connectorProduct)),
  );
  return {
    id: raw.id,
    // Null by construction — see the section header. The connector is in `via`.
    mechanism_kind: null,
    mechanism_name: toMechanismHeading(raw.name, raw.mechanismName),
    direction: integrationDirectionForContext(direction, contextIsSource),
    // AECI-711: the claims-aware direction, as `toProductIntegrationItemFromEvidencedPair`
    // derives it. Both arguments are read in the CANONICAL A/B frame here — the
    // stored `raw.direction` is anchored to `product_a_id`, and so are the claims —
    // so one flag, `contextIsA`, frames both and no flip is needed.
    effective_direction: effectiveContextDirection(
      coerceDirection(raw.direction),
      claims.map((claim) => ({
        direction: coerceClaimDirection(claim.direction, raw.id),
        attestations: claim.attestations,
      })),
      contextIsA,
    ),
    description: raw.description,
    listing_url: raw.listingUrl,
    docs_url: raw.docsUrl,
    // AECI-1142: the same facts as the `integrations` arm.
    pricing_model: raw.pricingModel ?? null,
    maturity: raw.maturity ?? null,
    last_reviewed_at: raw.lastReviewedAt,
    // Connector-powered by construction, so no vendor writes links here (decision 9).
    vendor_links: { context: null, other: null },
    built_by_vendor: toBuilderLink(raw.builtByVendor),
    // `powered_by_product` stays null: on an evidenced pair the connector is
    // structural, and the byline reads it from `via`. Setting both would let a
    // renderer print the connector twice.
    powered_by_product: null,
    // AECI-2040: a Sync Service adds its own pairs here, so the stored origin is read,
    // as on the `integrations` arm. Anything but `'vendor'` reads as AECi's.
    origin: raw.origin === 'vendor' ? 'vendor' : 'aeci',
    via: toProductLink(raw.connectorProduct),
    // AECI-933: the same fact as the `integrations` arm, read from `via`'s product.
    connector_vendor_id: connectorVendorId(raw.connectorProduct),
    // AECI-2043: the same fact as the `integrations` arm, read from `via`'s product.
    connector_kind: pairConnectorKind(raw.connectorProduct),
    // AECI-2046: the same fact as the `integrations` arm, read from `via`'s product.
    connector_rating: pairConnectorRating(raw.connectorProduct),
    // AECI-1154: the owner edits it here too (AECI-1090). Promote never does.
    pricing_url: publicPricingUrl(raw.pricingUrl),
    // Same sort-then-drop as `toProductPairMechanism`; only the frame flag differs.
    claims: [...claims]
      .sort(compareClaims)
      .map((claim) => toProductPairClaim(claim, contextIsA, versions))
      .filter((claim): claim is ProductPairClaim => claim !== null),
    ...pairRowCaptionFields(raw, claims, corrections),
  };
}

export { toProductPairMechanismFromEvidencedPair };

/**
 * Assemble the product-PAIR response (§7 + §8). Both products hydrate as
 * `ProductPairSubject` (vendor, review recap, taxonomy, links) for the rail; each integration row
 * becomes a mechanism with a context-relative direction and its `data_object`
 * claims. `sync_headline` is derived from every public claim on the pair (an
 * unbacked vendor-added claim is already gone, AECI-1314), less `removed` and
 * refuted claims (AECI-303, AECI-1140), via
 * `computeSyncHeadline` (§3.5 / §4.3) — `total` is the distinct `data_object`
 * count across all mechanisms and both anchors (AECI-1042), not the claim count; `confirmed` and `single_source` are both `0` until the
 * Stage 2 portal writes vendor attestations, and stay separate counts so a
 * one-sided assertion is never folded into the bilateral figure.
 */
/** A pair page's subject keeps its logo and says whether it is claimed (AECI-1618). */
function toPairSubject(
  raw: RawProductPairSubjectRow,
  corrections: CorrectionsByEntity,
): ProductPairSubject {
  const base = toProductListItem(raw);
  return {
    ...base,
    // AECI-2057: a logo we may show, never an upload left over from an ended claim.
    logo_url: publicLogoOf(raw, isProductClaimed(raw)),
    claim_status: claimStatusOf(isProductClaimed(raw)),
    // AECI-1822: the same four lists, in the same order, as `toProductDetail` (AECI-1242).
    // A product's own terms follow the curated order, not A to Z: PLAN §7.8 governs lists
    // of products and integrations. Audiences by name; the rest by `display_order`.
    categories: raw.productCategories
      .map((r) => r.category)
      .sort(compareTermsByDisplayOrder)
      .map(toTaxonomyLink),
    audiences: raw.productAudiences.map((r) => r.audience).sort(compareTermsByName),
    phases: raw.productPhases
      .map((r) => r.phase)
      .sort(compareTermsByDisplayOrder)
      .map(toTaxonomyLink),
    trades: raw.productTrades
      .map((r) => r.trade)
      .sort(compareTermsByDisplayOrder)
      .map(toTaxonomyLink),
    api_docs_url: raw.apiDocsUrl,
    tool_integrations_url: raw.toolIntegrationsUrl,
    // AECI-1827: what the product page's facts card falls back to when the stored
    // `integration_count` is 0, so the pair page prints the same figure.
    listed_integration_count: listedIntegrationCount(raw),
    // AECI-1827: the same Managed caption and corrections the product page carries
    // (`toProductDetail`), so a fact shown here keeps its caption. Only the Managed group:
    // the pair page shows no description, website, categories or usefulness.
    captions: {
      managed: productGroupCaptions({
        vendorName: base.vendor?.name ?? null,
        hasDescription: false,
        hasProfile: false,
        hasUsefulness: false,
        descriptionEditedAt: null,
        profileEditedAt: null,
        usefulnessEditedAt: null,
        managedEditedAt: raw.managedEditedAt ?? null,
        managedEndedAt: raw.managedEndedAt ?? null,
      }).managed,
      corrections: toFieldCorrections(corrections.get(raw.id) ?? [], {
        category_slugs: raw.productCategories.map((r) => r.category.slug),
        audience_slugs: raw.productAudiences.map((r) => r.audience.slug),
        phase_slugs: raw.productPhases.map((r) => r.phase.slug),
        trade_slugs: raw.productTrades.map((r) => r.trade.slug),
      }),
    },
  };
}

export function toProductPairResponse(
  contextProduct: RawProductPairSubjectRow,
  otherProduct: RawProductPairSubjectRow,
  integrations: RawIntegrationPairRow[],
  /**
   * Connector-evidenced pairs between the same two products (AECI-721).
   * **Required, not optional** — after the migration 19 production pairs exist
   * only here, and a defaulted parameter is precisely how a future read surface
   * would silently render "no integrations" for a pair that has one. Callers with
   * nothing to pass write `[]` and thereby say so.
   */
  evidencedPairs: RawConnectorEvidencedPairDetailRow[],
  versions?: PairVersionResolver,
  /** AECI-1614: the corrections on these rows, by id (`lib/field-corrections.ts`). Since
   *  AECI-1827 also the two products' own corrections, keyed by product id. */
  corrections: CorrectionsByEntity = NO_CORRECTIONS,
): ProductPairResponse {
  // AECI-2043 (ruling 14): every card keeps the read's order, integrations then
  // evidenced pairs, each by name then id, except Sync Service cards, which move
  // last, A to Z by the vendor that offers them (`orderPairMechanisms`).
  const mechanisms = orderPairMechanisms([
    ...integrations.map((row) =>
      toProductPairMechanism(row, contextProduct.id, versions, corrections),
    ),
    ...evidencedPairs.map((row) =>
      toProductPairMechanismFromEvidencedPair(row, contextProduct.id, versions, corrections),
    ),
  ]);
  const claims = mechanisms.flatMap((m) => m.claims);
  return {
    context_product: toPairSubject(contextProduct, corrections),
    other_product: toPairSubject(otherProduct, corrections),
    mechanisms,
    // `removed` and refuted claims still render but must not be counted. "N types
    // of data shared" may not include a flow that has stopped (AECI-303 / §9.1) or
    // one every voting vendor denies (AECI-1140). An object with one refuted claim
    // and one live claim still counts. Filtered HERE, at the single call site,
    // rather than inside `computeSyncHeadline`: the shared engine stays a pure
    // function of `{ agreement }` and owes the diff contract nothing.
    sync_headline: computeSyncHeadline(
      claims.filter((c) => c.version_status !== 'removed' && !c.refuted),
    ),
    // Both tables carry the maintenance marker pair, and the header shows ONE
    // value for the pair — so an evidenced pair that a vendor maintains must be
    // able to speak for it, exactly as an `integrations` row can.
    maintenance: computePairMaintenance([...integrations, ...evidencedPairs]),
    version_diff: versions ? { ...versions.diff, counts: countVersionStatuses(claims) } : null,
    // AECI-953. Always `null` here — the redirect is a property of the two SLUGS in the
    // URL, not of the rows this mapper was handed, and it needs its own read. The pair
    // handler fills it in on the empty branch only. Set explicitly rather than left to
    // the schema default so this mapper keeps returning a complete response object.
    moved_to: null,
  };
}

/** The data-flow band's "2 added · 1 removed" line. */
function countVersionStatuses(claims: readonly ProductPairClaim[]): PairVersionDiff['counts'] {
  let added = 0;
  let removed = 0;
  for (const claim of claims) {
    if (claim.version_status === 'added') added += 1;
    else if (claim.version_status === 'removed') removed += 1;
  }
  return { added, removed };
}

/**
 * Assemble the per-claim histories for the pair timeline read (AECI-303 / §9.1).
 *
 * Reads `integrationTimelineConfig`'s output, which — uniquely — includes
 * **retracted** rows. Entries are ordered oldest-first by `created_at` then `id`,
 * a total order so the render is stable regardless of D1 row order. Claims with no
 * history at all are omitted: an empty history is nothing to show, and the
 * browser's "does this claim have a history affordance?" test is the absence of an
 * entry for its id.
 *
 * **The owner's answers are history too** (AECI-2039). On a claimed Sync Service pair
 * the owner's answers (`claim_owner_answers`) are listed with `attestor: 'owner'`,
 * live and retracted, interleaved by `created_at`. So a flow the owner added, which
 * has no attestation row, still has a history, and the owner's confirmation is not
 * missing beside AECi's seed. Only the current owner's answers are listed, and only
 * while it maintains the row's flows ({@link ownerHistory}). A flow the owner's live
 * No removed is withheld whole, by the same visibility rule the pair read applies.
 *
 * **A claim the pair read withholds is omitted here too** (AECI-1314). An unbacked
 * vendor-added claim is hidden from the pair page, and this route is the second
 * public path to its rows. Without the filter it would publish the vendor's Yes and
 * its Cancel. `isClaimPubliclyBacked` reads the full history safely: it counts only
 * rows whose `retractedAt` is null.
 *
 * `contextProductId` frames each row's slot context-relatively via
 * `attestorForContext`, exactly as the live pair read does, so the two surfaces
 * cannot disagree about which party is "context".
 */
export function toPairTimelines(
  integrations: readonly RawTimelineIntegrationRow[],
  /**
   * The evidenced-pair arm (AECI-1035). **Required, not optional**, for the same
   * reason as `toProductPairResponse`'s: a defaulted parameter is how the timeline
   * went blank on every claim an evidenced pair carries.
   */
  evidencedPairs: readonly RawTimelineEvidencedPairRow[],
  contextProductId: string,
  versions: Pick<PairVersionResolver, 'versionLabel'>,
): ClaimTimeline[] {
  // Each anchor's claims are framed against its own endpoint A: `source_product_id`
  // on an integration, `product_a_id` on an evidenced pair (`claim-frame.ts`).
  const anchors = [
    ...integrations.map((row) => ({
      aId: row.sourceProduct.id,
      claims: row.claims,
      ctx: integrationOwnerFlowContext(row),
    })),
    ...evidencedPairs.map((row) => ({
      aId: row.productA.id,
      claims: row.claims,
      ctx: evidencedPairOwnerFlowContext(row),
    })),
  ];
  const timelines: ClaimTimeline[] = [];
  for (const anchor of anchors) {
    const contextIsSource = anchor.aId === contextProductId;
    for (const claim of anchor.claims) {
      // AECI-2039: the owner's live answer decides visibility as on the pair read, so
      // a flow the owner removed publishes no history here either.
      if (!isClaimPubliclyBacked(withOwnerVote(claim, anchor.ctx))) continue;
      const owned = ownerHistory(claim, anchor.ctx);
      if (claim.attestations.length === 0 && owned.length === 0) continue;
      const rows: Array<{ createdAt: string; id: string; entry: ClaimTimelineEntry }> = [
        ...claim.attestations.map((row) => ({
          createdAt: row.createdAt,
          id: row.id,
          entry: toClaimTimelineEntry(row, contextIsSource, versions),
        })),
        ...owned.map((row) => ({ createdAt: row.createdAt, id: row.id, entry: toOwnerEntry(row) })),
      ];
      const entries = rows
        .sort((a, b) => {
          if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        })
        .map((row) => row.entry);
      timelines.push({ claim_id: claim.id, entries });
    }
  }
  return timelines;
}

/**
 * The owner's answers a claim's history lists (AECI-2039): every answer, live or
 * retracted, by the vendor that owns the row NOW, and only while that vendor maintains
 * the row's flows. A previous owner's answers and the answers on a row returned to AEC
 * Integrations stop counting (`ownerAnswerCounts`), so they are not shown under the
 * current owner's name either.
 */
function ownerHistory(
  claim: RawTimelineClaimRow,
  ctx: OwnerFlowContext,
): RawTimelineOwnerAnswerRow[] {
  if (!ownerMaintainsFlows(ctx)) return [];
  return (claim.ownerAnswers ?? []).filter((a) => a.vendorId === ctx.ownerVendorId);
}

/** One owner answer as a history row. It carries no version stamps and no note. */
function toOwnerEntry(raw: RawTimelineOwnerAnswerRow): ClaimTimelineEntry {
  return {
    attestor: 'owner',
    asserted: raw.asserted,
    note: null,
    created_at: raw.createdAt,
    retracted_at: raw.retractedAt,
  };
}

/** One history row (AECI-303 / §9.1). `note` is always `null`, exactly as on
 *  the pair read: this route is the second public path to the same rows, so a
 *  note suppressed on one read alone would stay published on the other
 *  (AECI-779, AECI-1139). */
function toClaimTimelineEntry(
  raw: RawTimelineAttestationRow,
  contextIsSource: boolean,
  versions: Pick<PairVersionResolver, 'versionLabel'>,
): ClaimTimelineEntry {
  const source = raw.source as PairClaimAttestation['source'];
  const introducedVersion = versions.versionLabel(raw.introducedVersionId);
  const deprecatedVersion = versions.versionLabel(raw.deprecatedVersionId);
  return {
    attestor: attestorForContext(source, contextIsSource),
    asserted: raw.asserted,
    note: null,
    ...(introducedVersion === undefined ? {} : { introduced_version: introducedVersion }),
    ...(deprecatedVersion === undefined ? {} : { deprecated_version: deprecatedVersion }),
    created_at: raw.createdAt,
    retracted_at: raw.retractedAt,
  };
}

/**
 * Fold N mechanisms into the ONE maintenance marker the pair-page header renders
 * (AECI-616 / §13).
 *
 * `maintained_by` is `'vendor'` when ANY mechanism is vendor-maintained: a page that
 * carries even one vendor-authored mechanism is not purely AECi's word any more, and
 * claiming otherwise understates who is on the hook.
 *
 * The date is then taken **only over the mechanisms in the winning branch**, which is
 * the part that is easy to get wrong. A global `max()` would let an AECi mechanism
 * reviewed last week supply the date for a header that reads `Vendor maintained ·
 * Updated <date>` — attributing AECi's review to the vendor. Scoping the max to the
 * branch keeps the two halves of the sentence about the same records.
 *
 * An empty pair (or one where nothing has been reviewed) yields `null`, which renders
 * bare attribution — correct, not missing.
 */
export function computePairMaintenance(
  rows: readonly { maintainedBy: string; lastReviewedAt: string | null }[],
): Maintenance {
  const maintainedBy = rows.some((r) => r.maintainedBy === 'vendor') ? 'vendor' : 'aeci';
  const dates = rows
    .filter((r) => (r.maintainedBy === 'vendor' ? 'vendor' : 'aeci') === maintainedBy)
    .map((r) => r.lastReviewedAt)
    .filter((at): at is string => at !== null);
  // ISO-8601 UTC strings sort lexicographically, which is why the column stores them
  // that way; no Date parsing needed to find the newest.
  return {
    maintained_by: maintainedBy,
    last_reviewed_at: dates.length ? dates.reduce((a, b) => (a > b ? a : b)) : null,
  };
}

/**
 * The product's primary vendor as its RAW row: the `is_primary` row, else the
 * first. Internal reads that need the `verified` plan mirror (the §9.3
 * version-diff gate) call this. `pickPrimaryVendor` is the public mapping of the
 * same pick, so the gate and the payload's `vendor` always name the same vendor
 * of a multi-vendor product (AECI-1266).
 */
export function pickPrimaryVendorRow(
  rows: Array<{ isPrimary: boolean; vendor: RawVendorLink }>,
): RawVendorLink | null {
  if (rows.length === 0) return null;
  return (rows.find((r) => r.isPrimary) ?? rows[0]!).vendor;
}

export function pickPrimaryVendor(
  rows: Array<{ isPrimary: boolean; vendor: RawVendorLink }>,
): VendorLink | null {
  const primary = pickPrimaryVendorRow(rows);
  return primary ? toVendorLink(primary) : null;
}

/** A product is claimed when any joined vendor is (AECI-1618). */
export function isProductClaimed(raw: Pick<RawProductListRow, 'productVendors'>): boolean {
  return raw.productVendors.some((row) => isVendorClaimed(row.vendor));
}

/**
 * The public list card. An unclaimed listing has `logo_url: null`, so cards, rows and
 * search show the initial tile (AECI-1618). `toProductDetail` and the pair page put the
 * SUBJECT logo back. `listing_tier` never reads this value: it reads the stored column in
 * `lib/algolia-transforms.ts`, so hiding a logo cannot move a rank.
 */
export function toProductListItem(raw: RawProductListRow): ProductListItem {
  // §5.5 gate (shared with `toProductDetail` + the `rating` sort): a product's
  // averages are withheld until it has ≥5 approved reviews, so the list/grid/
  // search cards never render a statistically misleading sub-5 average. The
  // `review_count` itself is always truthful (a card may show "N reviews"
  // without an average).
  const ratingsVisible = raw.reviewCount >= RATING_VISIBILITY_MIN_REVIEWS;
  return {
    id: raw.id,
    slug: raw.slug,
    name: raw.name,
    logo_url: isProductClaimed(raw) ? raw.logoUrl : null,
    product_role: toProductRole(raw.productRole, raw.id),
    // AECI-2036: `null` on an `application` and on a value the vocabulary does not know.
    connector_kind: connectorKindFor(raw.productRole, raw.connectorKind),
    vendor: pickPrimaryVendor(raw.productVendors),
    integration_count: raw.integrationCount,
    review_count: raw.reviewCount,
    rating_overall_avg: ratingsVisible ? raw.ratingOverallAvg : null,
    rating_onboarding_avg: ratingsVisible ? raw.ratingOnboardingAvg : null,
    created_at: raw.createdAt,
    updated_at: raw.updatedAt,
  };
}

const VALID_WOULD_RECOMMEND = new Set<PublicReview['would_recommend']>(['yes', 'no', 'maybe']);

/** The review's own public fields. `vendor_responses` and `updates` are not here:
 *  each needs a second query, so the public reads add both through
 *  `attachReviewExtras` (`lib/review-updates.ts`, §11c.14, AECI-1613). The vendor
 *  list omits `vendor_responses` and adds `updates` itself. */
export type PublicReviewFields = Omit<PublicReview, 'vendor_responses' | 'updates'>;

export function toPublicReview(raw: RawPublicReviewRow): PublicReviewFields {
  const wouldRecommend = raw.wouldRecommend as PublicReview['would_recommend'] | null;
  return {
    id: raw.id,
    rating_overall: raw.ratingOverall,
    rating_onboarding: raw.ratingOnboarding,
    title: raw.title,
    body: raw.body,
    role_at_company: raw.roleAtCompany,
    years_using: raw.yearsUsing,
    would_recommend: VALID_WOULD_RECOMMEND.has(wouldRecommend) ? wouldRecommend : null,
    created_at: raw.createdAt,
  };
}

/** Shape an admin moderation row (`adminReviewConfig`) into `AdminReview` (§5.13).
 *  `emailByReviewerId` carries the out-of-band `auth.users.email` lookup (seam #2);
 *  an anonymized review or a missing entry → `reviewer_email: null`. */
export function toAdminReview(
  raw: RawAdminReviewRow,
  emailByReviewerId: ReadonlyMap<string, string>,
): AdminReview {
  const wouldRecommend = raw.wouldRecommend as AdminReview['would_recommend'] | null;
  return {
    id: raw.id,
    product: { id: raw.product.id, name: raw.product.name, slug: raw.product.slug },
    reviewer_id: raw.reviewerId,
    author_banned: Boolean(raw.reviewer?.bannedAt),
    reviewer_email: raw.reviewerId ? (emailByReviewerId.get(raw.reviewerId) ?? null) : null,
    reviewer_firm: raw.reviewerFirm,
    rating_overall: raw.ratingOverall,
    rating_onboarding: raw.ratingOnboarding,
    title: raw.title,
    body: raw.body,
    role_at_company: raw.roleAtCompany,
    years_using: raw.yearsUsing,
    would_recommend: VALID_WOULD_RECOMMEND.has(wouldRecommend) ? wouldRecommend : null,
    locale: raw.locale,
    status: raw.status as AdminReview['status'],
    toxicity_score: raw.toxicityScore,
    rejection_reason: raw.rejectionReason,
    moderated_at: raw.moderatedAt,
    removed_at: raw.removedAt,
    removal_reason: raw.removalReason,
    withdrawn_at: raw.withdrawnAt ?? null,
    withdrawal_note: raw.withdrawalNote ?? null,
    created_at: raw.createdAt,
  };
}

/** Every status `/account` can show. `removed` (AECI-1643) and `withdrawn`
 *  (AECI-2339) must be here, or either would read "Pending" to its author. */
const VALID_REVIEW_STATUS = new Set<ReviewStatus>([
  'pending',
  'approved',
  'rejected',
  'removed',
  'withdrawn',
]);

/** Shape an own-review row (`accountReviewConfig`) into `AccountReview` (§5.11).
 *  An off-contract `status` degrades to `'pending'`; no PII/admin columns.
 *  `updates` are the review's own updates, loaded separately (AECI-1613). */
export function toAccountReview(
  raw: RawAccountReviewRow,
  updates: AccountReview['updates'] = [],
): AccountReview {
  const status = raw.status as ReviewStatus;
  return {
    id: raw.id,
    product: { id: raw.product.id, name: raw.product.name, slug: raw.product.slug },
    rating_overall: raw.ratingOverall,
    rating_onboarding: raw.ratingOnboarding,
    title: raw.title,
    status: VALID_REVIEW_STATUS.has(status) ? status : 'pending',
    rejection_reason: raw.rejectionReason,
    removed_at: raw.removedAt,
    removal_reason: raw.removalReason,
    // AECI-2339: the date only. The operator's `withdrawal_note` is admin-only.
    withdrawn_at: raw.withdrawnAt ?? null,
    created_at: raw.createdAt,
    updates,
  };
}

// ---------------------------------------------------------------------------
// Admin vendor-request (`AdminVendorRequest`, §6.9) — moved from prisma-helpers.
// ---------------------------------------------------------------------------

/** Admin requests `columns` config (`AdminVendorRequest`, AECI-216 / Phase 6.9).
 *  Selects the full `vendor_requests` row the admin queue surfaces, INCLUDING the
 *  keys the list handler groups on to derive `is_duplicate` (`kind`, `targetType`,
 *  `targetId`, `submitterEmail`). `is_duplicate` itself has no column — it's
 *  computed at read time and passed to `toAdminVendorRequest`. No relations: every
 *  field is a `vendor_requests` scalar. The polymorphic target (`target_type`,
 *  `target_id`) is hydrated separately via `resolveRequestTargets` — a batch lookup
 *  against the products/vendors tables (AECI-217) — and the resolved `LinkRef` is
 *  passed into `toAdminVendorRequest`. (A relational `with` can't model the
 *  same-field-two-tables polymorphism here.) */
export const adminVendorRequestConfig = {
  columns: {
    id: true,
    kind: true,
    status: true,
    targetType: true,
    targetId: true,
    submitterEmail: true,
    submitterName: true,
    submitterRole: true,
    submitterLinkedinUrl: true,
    submitterTitle: true,
    companyLegalName: true,
    domainMatch: true,
    body: true,
    sourceUrl: true,
    linearIssueId: true,
    linearIssueUrl: true,
    // AECI-521: the Phase-6 duplicate chain, surfaced only by the claims LIST
    // (`toAdminClaim`); harmless to the requests path, which never reads it.
    duplicateOfRequestId: true,
    // AECI-739: the operator note. Same arrangement as `duplicateOfRequestId` —
    // selected here, surfaced only by `toAdminClaim`, so `/admin/requests` is
    // unchanged. Adding it here WITHOUT adding it to `RawAdminVendorRequestRow`
    // below would make it invisible with no type error: callers reach these rows
    // through an unchecked `as RawAdminVendorRequestRow` cast. The two move together.
    adminNotes: true,
    // AECI-1364: the product page a claim came from. Same arrangement as
    // `adminNotes`: surfaced only by `toAdminClaim`, as `context_product`.
    contextProductId: true,
    // AECI-1368: owner routing and its 7-day fallback. Same arrangement again:
    // surfaced only by `toAdminClaim`.
    routedToOwnersAt: true,
    ownerFallbackAt: true,
    // AECI-1063: the self-reported channel. Same arrangement: surfaced only by
    // `toAdminClaim`, so `/admin/requests` is unchanged.
    foundVia: true,
    foundViaDetail: true,
    createdAt: true,
    resolvedAt: true,
    resolvedById: true,
  },
} as const;

export interface RawAdminVendorRequestRow {
  id: string;
  kind: string;
  status: string;
  targetType: string;
  targetId: string;
  submitterEmail: string;
  submitterName: string | null;
  submitterRole: string | null;
  submitterLinkedinUrl: string | null;
  submitterTitle: string | null;
  companyLegalName: string | null;
  domainMatch: string;
  body: string;
  sourceUrl: string | null;
  linearIssueId: string | null;
  linearIssueUrl: string | null;
  duplicateOfRequestId: string | null;
  /** AECI-739 operator note. Read for every vendor request but mapped into a
   *  response only by `toAdminClaim` — the endpoint surface is claim-only. */
  adminNotes: string | null;
  /** AECI-1364: `vendor_requests.context_product_id`. Mapped into a response only by
   *  `toAdminClaim`, hydrated to a `LinkRef` by the caller. */
  contextProductId: string | null;
  /** AECI-1368: `vendor_requests.routed_to_owners_at`. Mapped only by `toAdminClaim`. */
  routedToOwnersAt: string | null;
  /** AECI-1368: `vendor_requests.owner_fallback_at`. Mapped only by `toAdminClaim`. */
  ownerFallbackAt: string | null;
  /** AECI-1063: `vendor_requests.found_via`. Mapped only by `toAdminClaim`. Optional:
   *  some callers build this row from an older column set. */
  foundVia?: string | null;
  /** AECI-1063: `vendor_requests.found_via_detail`. Mapped only by `toAdminClaim`. */
  foundViaDetail?: string | null;
  createdAt: string;
  resolvedAt: string | null;
  resolvedById: string | null;
}

/**
 * Batch-resolve the polymorphic `(target_type, target_id)` of a page of vendor
 * requests into a `Map<target_id, LinkRef>` (AECI-217). One `IN (...)` query per
 * target table (skipped when that page has none) — no per-row N+1. The
 * `/admin/requests` UI needs name/slug to link the target, but detail pages are
 * slug-only with no by-id route, so the API resolves the link here. A request whose
 * target row is missing (deleted/un-promoted) simply gets no map entry → the
 * caller passes `null` and the UI shows a non-linked label. Vendors expose their
 * label as `companyName`, mapped to `LinkRef.name`.
 *
 * Second caller (AECI-577): `listPageViews` in `lib/admin-analytics.ts` hydrates
 * the Activity feed's `entity` the same way. A `page_views` row carries
 * `product_id` XOR `vendor_id` rather than a `(type, id)` pair, so it maps its
 * rows into this shape first; product and vendor ids are both UUIDs, so the one
 * returned map cannot collide.
 */
/**
 * AECI-1828: the page's rows plus one `(product, context_product_id)` pseudo-target per
 * pair correction, so `resolveRequestTargets` hydrates the "Pair with" product in the
 * same batched scan. Product and vendor ids are both UUIDs, so the map cannot collide.
 */
export function withPairProducts(
  rows: ReadonlyArray<{
    kind: string;
    targetType: string;
    targetId: string;
    contextProductId: string | null;
  }>,
): Array<{ targetType: string; targetId: string }> {
  return [
    ...rows,
    ...rows.flatMap((r) =>
      r.kind === 'correction' && r.contextProductId
        ? [{ targetType: 'product', targetId: r.contextProductId }]
        : [],
    ),
  ];
}

/** The hydrated "Pair with" product of one pair correction, or `null` (AECI-1828). */
export function pairProductOf(
  row: { kind: string; contextProductId: string | null },
  targets: ReadonlyMap<string, LinkRef>,
): LinkRef | null {
  return row.kind === 'correction' && row.contextProductId
    ? (targets.get(row.contextProductId) ?? null)
    : null;
}

export async function resolveRequestTargets(
  db: Db,
  rows: ReadonlyArray<{ targetType: string; targetId: string }>,
): Promise<Map<string, LinkRef>> {
  const productIds = [
    ...new Set(rows.filter((r) => r.targetType === 'product').map((r) => r.targetId)),
  ];
  const vendorIds = [
    ...new Set(rows.filter((r) => r.targetType === 'vendor').map((r) => r.targetId)),
  ];
  const map = new Map<string, LinkRef>();
  await Promise.all([
    productIds.length === 0
      ? Promise.resolve()
      : db
          .select({ id: products.id, name: products.name, slug: products.slug })
          .from(products)
          .where(inArray(products.id, productIds))
          .then((ps) => {
            for (const p of ps) map.set(p.id, { id: p.id, name: p.name, slug: p.slug });
          }),
    vendorIds.length === 0
      ? Promise.resolve()
      : db
          .select({ id: vendors.id, name: vendors.companyName, slug: vendors.slug })
          .from(vendors)
          .where(inArray(vendors.id, vendorIds))
          .then((vs) => {
            for (const v of vs) map.set(v.id, { id: v.id, name: v.name, slug: v.slug });
          }),
  ]);
  return map;
}

/** Map a raw `vendor_requests` row → `AdminVendorRequest` (camelCase → snake_case;
 *  D1 `*_at` are already ISO text, so no `Date` conversion). `is_duplicate` is
 *  supplied by the caller (the list handler computes it page-wide; the single-row
 *  PATCH confirmation passes `false`). `kind`/`status`/`target_type` cast to their
 *  enums — the DB CHECK guarantees the value and dev response-validation catches
 *  drift (same pattern as `toAdminReview`'s `status`). */
export function toAdminVendorRequest(
  raw: RawAdminVendorRequestRow,
  isDuplicate: boolean,
  target: LinkRef | null = null,
  /** AECI-527 reviewer signal, keyed by `submitter_email` VERBATIM (see
   *  `fetchAuthAccountsByEmail`) so there is no normalization here. Defaulted to
   *  empty so the single-row PATCH confirmation — which does not fan out to
   *  GoTrue — reports `null` without needing to pass anything. */
  authAccountByEmail: ReadonlyMap<string, AuthAccountRef | null> = new Map(),
  /** AECI-1828: the pair's other product on a pair correction, hydrated by the caller
   *  through `pairProductTargets`. `null` for every other row. */
  pairProduct: LinkRef | null = null,
  /** AECI-1948: the vendor whose admin page holds the fix, from
   *  `resolveRequestRecordVendors`. `null` for every claim. */
  recordVendor: RequestRecordVendor | null = null,
): AdminVendorRequest {
  return {
    id: raw.id,
    kind: raw.kind as AdminVendorRequest['kind'],
    status: raw.status as AdminVendorRequest['status'],
    target_type: raw.targetType as AdminVendorRequest['target_type'],
    target_id: raw.targetId,
    target,
    pair_product: raw.kind === 'correction' ? pairProduct : null,
    record_vendor: raw.kind === 'correction' ? recordVendor : null,
    submitter_email: raw.submitterEmail,
    submitter_name: raw.submitterName,
    submitter_role: raw.submitterRole,
    submitter_linkedin_url: raw.submitterLinkedinUrl,
    submitter_title: raw.submitterTitle,
    company_legal_name: raw.companyLegalName,
    domain_match: raw.domainMatch,
    body: raw.body,
    source_url: raw.sourceUrl,
    is_duplicate: isDuplicate,
    // Claim-only: a correction never links an account, so it must not inherit the
    // signal from a claim row that happens to share a submitter email on the same
    // page. Keep this gate in step with the fetch-side gate in `admin-requests.ts`.
    has_auth_account:
      raw.kind === 'claim' ? hasAuthAccount(authAccountByEmail, raw.submitterEmail) : null,
    linear_issue_id: raw.linearIssueId,
    linear_issue_url: raw.linearIssueUrl,
    created_at: raw.createdAt,
    resolved_at: raw.resolvedAt,
    resolved_by: raw.resolvedById,
  };
}

/** Map a raw `vendor_requests` claim row → `AdminClaim` (AECI-521): the shared
 *  `AdminVendorRequest` (delegated to `toAdminVendorRequest`, so the two never
 *  drift) plus the claim-only reviewer signals. `existingSeats` /
 *  `relatedRequests` are supplied by the LIST handler's fail-soft enrichment —
 *  `null` = signal unavailable (degraded), `[]` = computed-and-empty.
 *
 *  `entitlementVendor` (AECI-532) is the same shape: the RESOLVED target vendor (a
 *  product claim → its primary vendor), so the queue can link to that vendor's
 *  Billing tab. AECI-1375 dropped the entitlement readout beside it. Null when there
 *  is no vendor to act on or the enrichment degraded.
 *
 *  `productRoles` / `isPureConnectorVendor` (AECI-738 / §5.2) are the payer test
 *  for that same resolved vendor. Same null convention — but note the ASYMMETRY
 *  with the two arrays above: a vendor that owns NO products yields a zeroed
 *  breakdown and `false`, never `null`, because "no products on record" is a
 *  reviewable answer (unknown, not exempt) and must not read as "we could not
 *  look".
 *
 *  `ownedIntegrations` (AECI-1041 / §5.2 step 1a) is the owner half of the same
 *  test, with the same null convention: zeroed when the vendor owns nothing,
 *  `null` only when we could not look.
 *
 *  `admin_notes` (AECI-739 / §5.2 step 6) comes straight off the row — it is the
 *  CURRENT note, not its history; the history is the `vendor_claim.note_updated`
 *  audit rows. Surfaced on the LIST as well as the detail because a parked claim
 *  has to be legible from the queue, which is where the operator looks.
 *
 *  `contextProduct` (AECI-1364) is the hydrated `context_product_id`: the product
 *  page the claimant came from ("Came from" on the queue and the detail). `null` for
 *  a company-page claim, a claim stored before the column, or a product that has
 *  since gone.
 *
 *  `claimantSeat` (AECI-1420) is the claimant's existing seat, classified against
 *  the claim's resolved vendor by the list and detail handlers. `null` = unknown:
 *  no account, or the lookup was unavailable or failed. */
export function toAdminClaim(
  raw: RawAdminVendorRequestRow,
  isDuplicate: boolean,
  target: LinkRef | null,
  authAccountByEmail: ReadonlyMap<string, AuthAccountRef | null>,
  existingSeats: AdminVendorSeat[] | null,
  seatEmailsAvailable: boolean,
  relatedRequests: RelatedRequestRef[] | null,
  entitlementVendor: LinkRef | null = null,
  productRoles: VendorProductRoles | null = null,
  isPureConnectorVendor: boolean | null = null,
  ownedIntegrations: VendorOwnedIntegrations | null = null,
  contextProduct: LinkRef | null = null,
  claimantSeat: AdminClaimantSeat | null = null,
): AdminClaim {
  return {
    ...toAdminVendorRequest(raw, isDuplicate, target, authAccountByEmail),
    duplicate_of_request_id: raw.duplicateOfRequestId,
    admin_notes: raw.adminNotes,
    existing_seats: existingSeats,
    seat_emails_available: seatEmailsAvailable,
    related_requests: relatedRequests,
    entitlement_vendor: entitlementVendor,
    product_roles: productRoles,
    is_pure_connector_vendor: isPureConnectorVendor,
    owned_integrations: ownedIntegrations,
    context_product: contextProduct,
    claimant_seat: claimantSeat,
    // AECI-1322: only the grant resolves a claim AND names the resolving admin. The
    // Linear webhook resolves with `resolved_by_id` null.
    granted: raw.status === 'resolved' && raw.resolvedById !== null,
    // AECI-1368. `?? null`: a row read through an older column set has neither key.
    routed_to_owners_at: raw.routedToOwnersAt ?? null,
    owner_fallback_at: raw.ownerFallbackAt ?? null,
    // AECI-1063. `?? null` for the same reason as the two above.
    found_via: storedFoundVia(raw.foundVia),
    found_via_detail: raw.foundViaDetail ?? null,
  };
}

/**
 * The evidenced pairs that belong in ONE of the two endpoint buckets, mapped to
 * the product-detail wire shape. `wantSource` selects the bucket; a pair lands in
 * exactly one of them, so calling this twice partitions the same rows.
 *
 * Both relations are read because the canonical order (`product_a_id <
 * product_b_id`) is a storage detail with no orientation meaning — this product
 * can be A on one row and B on the next.
 */
function evidencedPairsForEndpoint(
  raw: RawProductDetailRow,
  wantSource: boolean,
  corrections: CorrectionsByEntity,
): ProductIntegrationItem[] {
  return [...raw.evidencedPairsAsA, ...raw.evidencedPairsAsB]
    .map((r) => toProductIntegrationItemFromEvidencedPair(r, raw.id, corrections))
    .filter((item) => (item.source.id === raw.id) === wantSource);
}

/**
 * The logo a public read may show for one product or company (AECI-2018, ruling 64).
 * The integrations wheel uses it for every mark, and the product, pair and vendor pages
 * use it for their own subject (AECI-2057). Lists, cards, rows and search still hide an
 * unclaimed logo outright (`toProductLink`, ADR 0051 decision 4).
 *
 * Ruling 64 lets a wheel tile show a product's logo whenever we hold one, claimed or
 * not. "Hold" means a logo we may lawfully show (Vendor Terms 1.3, ADR 0051):
 *
 *  - claimed: the stored `logo_url`, the vendor's own upload included;
 *  - unclaimed, and the stored logo is the vendor's upload (`logo_source = 'vendor'`):
 *    the logo we sourced ourselves (`sourced_logo_url`), or none. Permission to show an
 *    upload ends with the claim, and the daily removal job may not have run yet, or a
 *    hold may delay it, so the stored column can still hold the upload;
 *  - unclaimed otherwise (`null` is promote's own logo, `'admin'` an AECi correction):
 *    the stored `logo_url`, which is a logo we sourced.
 *
 * It fails closed: an unclaimed row read without `logo_source` shows no logo.
 */
export function publicLogoOf(
  row: { logoUrl: string | null } & RawLogoSourceColumns,
  claimed: boolean,
): string | null {
  if (claimed) return row.logoUrl;
  if (row.logoSource === undefined) return null;
  if (row.logoSource === 'vendor') return row.sourcedLogoUrl ?? null;
  return row.logoUrl;
}

/**
 * The integrations wheel's marks (AECI-2018, ruling 64, 2026-11-24): one per partner of
 * the page product's endpoint rows, both tables and both orientations, one per endpoint
 * of the rows it powers or delivers as the connector (a connector's wheel shows those,
 * QA pass on AECI-2035), and one for the page product itself, which the wheel's centre
 * shows. Each carries the logo the wheel
 * may show (`publicLogoOf`) and the product's claim state.
 *
 * Ruling 64 widens the AECI-1769 rule for the wheel only, so this is the one public field
 * that carries an unclaimed product's logo off its own page. The rows themselves still go
 * through `toProductLink`, which withholds it, so every list, card, row and search record
 * is unchanged. A removal on objection clears `logo_url` and `sourced_logo_url`, and the
 * `product:{partner}` purge it sends reaches this page, which carries that tag for every
 * partner and for both endpoints of every powered row (`product-detail.resolver.ts`).
 *
 * Unordered: the wheel orders its tiles itself, A to Z by name (ruling R1).
 */
function wheelMarksOf(raw: RawProductDetailRow): WheelMark[] {
  const marks = new Map<string, WheelMark>();
  const add = (product: RawOwnedProductLink & RawLogoSourceColumns, claimed: boolean) => {
    if (marks.has(product.id)) return;
    marks.set(product.id, {
      product_id: product.id,
      logo_url: publicLogoOf(product, claimed),
      claim_status: claimStatusOf(claimed),
    });
  };
  add(raw, isProductClaimed(raw));
  const partner = (row: RawProductLink) => add(row, Boolean(row.claimed));
  for (const row of raw.sourceIntegrations) partner(row.targetProduct);
  for (const row of raw.targetIntegrations) partner(row.sourceProduct);
  for (const row of [...raw.evidencedPairsAsA, ...raw.evidencedPairsAsB]) {
    partner(partnerOf(row.productA, row.productB, raw.id));
  }
  // A connector's wheel shows the products its pairs reach (QA pass on AECI-2035): both
  // endpoints of every row in `integrations_as_connector`. The page product itself is
  // already in the map, so a Convention-A self-reference adds nothing.
  for (const row of raw.poweredIntegrations) {
    partner(row.sourceProduct);
    partner(row.targetProduct);
  }
  for (const row of raw.evidencedPairsAsConnector) {
    partner(row.productA);
    partner(row.productB);
  }
  return [...marks.values()];
}

/**
 * Every partner a product is already DELIVERED to, across both delivered tables
 * and both orientations, read off the two endpoint buckets `toProductDetail`
 * builds (the reasoning is at its call site there). Exported so the vendor
 * portal's per-connector reach (AECI-1013) subtracts exactly this set rather
 * than writing a fourth copy of the rule.
 */
export function deliveredPartnerIdsOf(
  asSource: readonly Pick<ProductIntegrationItem, 'target'>[],
  asTarget: readonly Pick<ProductIntegrationItem, 'source'>[],
): Set<string> {
  const ids = new Set<string>();
  for (const item of asSource) ids.add(item.target.id);
  for (const item of asTarget) ids.add(item.source.id);
  return ids;
}

/** The two `product_extensions` directions for one product, as list rows
 *  (AECI-710 / Stage 1.5 §13.3b). Built by `productExtensionQueries`
 *  (`./product-extensions`). */
export type ProductExtensionRows = {
  /** Products this one is built within. */
  hosts: RawProductListRow[];
  /** Products built within this one. */
  extensions: RawProductListRow[];
};

export function toProductDetail(
  raw: RawProductDetailRow,
  relatedProducts: RawProductListRow[],
  /** Already mapped, with `vendor_responses` and `updates`, by `attachReviewExtras`. */
  reviews: PublicReview[] = [],
  reachablePartnerIds: readonly string[] = [],
  extensionRows: ProductExtensionRows = { hosts: [], extensions: [] },
  /** AECI-1614: the corrections on the product and its rows, by id. */
  corrections: CorrectionsByEntity = NO_CORRECTIONS,
): ProductDetail {
  // `toProductListItem` already applies the §5.5 ≥5-review gate (nulling the
  // averages below the threshold), so the detail inherits it via the spread.
  const base = toProductListItem(raw);
  const primaryVendor = pickPrimaryVendorRow(raw.productVendors ?? []) as
    | (RawVendorLink & CompanyFactRow)
    | null;
  const vendorFacts = primaryVendor ? toCompanyFacts(primaryVendor) : null;
  const asSource = [
    ...raw.sourceIntegrations.map((r) => toProductIntegrationItem(r, true, corrections)),
    ...evidencedPairsForEndpoint(raw, true, corrections),
  ];
  const asTarget = [
    ...raw.targetIntegrations.map((r) => toProductIntegrationItem(r, false, corrections)),
    ...evidencedPairsForEndpoint(raw, false, corrections),
  ];
  // ── The reach subtraction (AECI-892 / §13.7) ─────────────────────────────
  // "N MORE pairs reachable" has to mean MORE, so a partner the reader can
  // already see in the table above is not one of them.
  //
  // The delivered set is read off the two arrays just built rather than from a
  // second query, and that is the load-bearing part. §13.1's delivered tier
  // spans TWO tables and a pair has TWO orientations; those arrays already
  // union `integrations` with `connector_evidenced_pairs`
  // (`evidencedPairsForEndpoint`) and are already oriented per endpoint. A
  // hand-written two-table, two-orientation `NOT EXISTS` would be a fourth
  // independent copy of that rule, and a copy that loses either half
  // over-counts silently — AECI-882 lost the table half, AECI-795 the
  // orientation half.
  const deliveredPartnerIds = deliveredPartnerIdsOf(asSource, asTarget);
  const usefulness = toUsefulness(raw.usefulness);
  return {
    ...base,
    vendor_facts: {
      company_size: vendorFacts?.company_size?.value ?? null,
      ownership_type: vendorFacts?.ownership_type?.value ?? null,
    },
    // AECI-1618: this page's subject keeps a logo, with the wording beside it. AECI-2057:
    // a logo we may show, never an upload left over from an ended claim.
    logo_url: publicLogoOf(raw, isProductClaimed(raw)),
    claim_status: claimStatusOf(isProductClaimed(raw)),
    description: raw.description,
    summary: raw.summary ?? null,
    website: raw.website,
    tool_integrations_url: raw.toolIntegrationsUrl,
    api_docs_url: raw.apiDocsUrl,
    // Sidebar chip order (AECI-1242). D1 returns join rows in no defined order,
    // so sort here: audiences by name, the other three by curated
    // `display_order` (phases = project lifecycle). See `taxonomy-order.ts`.
    categories: raw.productCategories
      .map((r) => r.category)
      .sort(compareTermsByDisplayOrder)
      .map(toTaxonomyLink),
    audiences: raw.productAudiences.map((r) => r.audience).sort(compareTermsByName),
    phases: raw.productPhases
      .map((r) => r.phase)
      .sort(compareTermsByDisplayOrder)
      .map(toTaxonomyLink),
    trades: raw.productTrades
      .map((r) => r.trade)
      .sort(compareTermsByDisplayOrder)
      .map(toTaxonomyLink),
    usefulness,
    usefulness_source: raw.usefulnessSource,
    // Source bucket: this product IS the integration's source (contextIsSource:
    // true → outbound flows read outbound); target bucket is the mirror.
    // Endpoint buckets: TWO sources, unioned (AECI-713 / §13.1's delivered tier),
    // the mirror of what `integrations_as_connector` already does below. Bucketing
    // an evidenced pair goes by its ORIENTED source rather than by which of
    // `evidencedPairsAsA`/`AsB` matched: the row stores a canonical pair
    // (`product_a_id < product_b_id`) and puts the orientation in `direction`, so
    // the A column carries no source/target meaning to bucket on.
    //
    // The union is deliberately invisible on the wire — `via` discriminates, and
    // §13.3's split is a sourcing question, never a rendering one.
    integrations_as_source: asSource,
    integrations_as_target: asTarget,
    // AECI-2018, ruling 64: the wheel's own marks. The rows above keep the logo rule.
    wheel_marks: wheelMarksOf(raw),
    // Connector bucket: this product is the mechanism, not an endpoint — bare
    // list items (no context_direction; direction is between source and target).
    //
    // TWO sources, unioned (AECI-721 / §13.1): edges still in `integrations`
    // carrying `powered_by_product_id`, and edges that have moved to the
    // connector lane's delivered tier. The union is what makes the migration
    // invisible here — the rendered set is the same before and after.
    //
    // NO SELF-EXCLUSION HERE (§13.4(2), AECI-2051): the list is every powered
    // edge. `poweredIntegrations` selects on `powered_by_product_id` alone, and
    // review-side Convention A stores "product X ships a connector on platform C"
    // as ONE edge whose `powered_by` IS one of its own endpoints (Aquifer, Kroo).
    // On C's own page such an edge is therefore in `integrations_as_target` or
    // `integrations_as_source` AND in this list, by design. The web layer keeps
    // it from rendering twice: `groupPoweredIntegrations(edges, selfSlug)` drops
    // it from the powered section. The hero line, the connector meta description
    // and the powered section's hide rule (§12.3 branch 2) all read the raw
    // list, so filtering here blanks all three on a Convention-A connector. A
    // new reader that renders or counts PAIRS must drop these rows itself.
    // The evidenced-pair arm cannot hold one: its
    // `connector_evidenced_pairs_distinct_connector` CHECK forbids it.
    integrations_as_connector: [
      // AECI-2039: this product is every row's connector, so its role and kind decide
      // whether a row's owner answers for its flows.
      ...raw.poweredIntegrations.map((row) => toPoweredIntegrationItem(row, raw)),
      ...raw.evidencedPairsAsConnector.map((row) =>
        toPoweredIntegrationItemFromEvidencedPair(row, raw),
      ),
    ],
    related_products: relatedProducts.map(toProductListItem),
    extension_of: extensionRows.hosts.map(toProductListItem),
    extensions: extensionRows.extensions.map(toProductListItem),
    reviews,
    reachable_pair_count: reachOnlyPartnerCount(reachablePartnerIds, deliveredPartnerIds),
    ...toSyncServiceBlock(raw),
    maintenance: toMaintenance(raw),
    captions: {
      ...productGroupCaptions({
        vendorName: base.vendor?.name ?? null,
        // AECI-2198: the group holds the summary too.
        hasDescription: Boolean(raw.description) || Boolean(raw.summary),
        hasProfile: Boolean(raw.website) || raw.productCategories.length > 0,
        // Either facet array may be empty, and an all-empty block renders no section.
        hasUsefulness:
          usefulness !== null && usefulness.audiences.length + usefulness.phases.length > 0,
        descriptionEditedAt: raw.descriptionEditedAt ?? null,
        profileEditedAt: raw.profileEditedAt ?? null,
        usefulnessEditedAt: raw.usefulnessEditedAt ?? null,
        managedEditedAt: raw.managedEditedAt ?? null,
        managedEndedAt: raw.managedEndedAt ?? null,
      }),
      // AECI-2344: product detail sets it once the module read says the list shows
      // (`dataObjectsCaption`).
      data_objects: null,
      corrections: toFieldCorrections(corrections.get(raw.id) ?? [], {
        category_slugs: raw.productCategories.map((r) => r.category.slug),
        audience_slugs: raw.productAudiences.map((r) => r.audience.slug),
        phase_slugs: raw.productPhases.map((r) => r.phase.slug),
        trade_slugs: raw.productTrades.map((r) => r.trade.slug),
      }),
    },
    // AECI-2344 (§14.9): the module relation. Product detail fills these from its own
    // statements (`toProductModuleFields`); every other caller reads no family.
    module_of: null,
    modules: [],
    sibling_module_slugs: [],
    data_objects_held: [],
    platform_shared_data_objects: [],
    integrations_through_platform: [],
  };
}

/**
 * The maintenance marker's payload for one record (AECI-616 / §13).
 *
 * `maintained_by` is narrowed rather than cast: the DB CHECK constrains it, but the
 * column is TEXT, and a row that somehow escaped the constraint should render AECi
 * attribution — the conservative reading — instead of failing the response parse.
 */
export function toMaintenance(raw: {
  maintainedBy: string;
  lastReviewedAt: string | null;
}): Maintenance {
  return {
    maintained_by: raw.maintainedBy === 'vendor' ? 'vendor' : 'aeci',
    last_reviewed_at: raw.lastReviewedAt,
  };
}

/**
 * A list row. `headquarters` and `founded_year` pass the §6.23 display rule
 * (AECI-1635), so a value the Company facts panel hides is hidden here too. `corrections`
 * are AECi's still-true corrections on the vendor. A caller that loaded none fails
 * closed: a corrected value with no source on a non-owned vendor stays hidden.
 */
export function toVendorListItem(
  raw: RawVendorListRow,
  corrections: readonly FieldCorrection[] = [],
): VendorListItem {
  const provenance = (sourceUrl: string | null, checkedAt: string | null, field: string) => ({
    sourceUrl,
    checkedAt,
    ownedAt: raw.ownedAt,
    correction: corrections.find((c) => c.field === field),
  });
  return {
    id: raw.id,
    slug: raw.slug,
    company_name: raw.companyName,
    // AECI-1618: `toVendorDetail` puts the subject logo back.
    logo_url: isVendorClaimed(raw) ? raw.logoUrl : null,
    headquarters: publicCompanyFact(
      raw.headquarters,
      provenance(raw.headquartersSourceUrl, raw.headquartersCheckedAt, 'headquarters'),
    ),
    founded_year: publicCompanyFact(
      raw.foundedYear,
      provenance(raw.foundedYearSourceUrl, raw.foundedYearCheckedAt, 'founded_year'),
    ),
    product_count: raw.productCount,
    integration_count: raw.integrationCount,
    review_count: 0, // No vendor review aggregate in Stage 1 (placeholder per schema).
    created_at: raw.createdAt,
    updated_at: raw.updatedAt,
  };
}

export function toVendorDetail(
  raw: RawVendorDetailRow,
  /** AECI-1614: the corrections on this company record. */
  corrections: readonly CorrectionRow[] = [],
): VendorDetail {
  const fieldCorrections = toFieldCorrections(corrections);
  return {
    // AECI-1635: the same corrections as `company_facts`, so the two always agree.
    ...toVendorListItem(raw, fieldCorrections),
    // AECI-2057: a logo we may show, never an upload left over from an ended claim.
    logo_url: publicLogoOf(raw, isVendorClaimed(raw)),
    claim_status: claimStatusOf(isVendorClaimed(raw)),
    description: raw.description,
    website: raw.website,
    linkedin_url: raw.linkedinUrl,
    x_url: raw.xUrl,
    facebook_url: raw.facebookUrl,
    instagram_url: raw.instagramUrl,
    youtube_url: raw.youtubeUrl,
    // A to Z by name, case-insensitive, id as the tiebreaker (AECI-1242). The
    // junction relation has no `orderBy` that reaches the product name, so D1
    // returned these in no defined order.
    products: raw.productVendors
      .map((r) => toProductListItem(r.product))
      .sort((a, b) => compareText(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    maintenance: toMaintenance(raw),
    corrections: fieldCorrections,
    company_facts: toCompanyFacts(raw, fieldCorrections),
  };
}

export function toTaxonomyTermWithCount(raw: RawTaxonomyTermRow): TaxonomyTermWithCount {
  return {
    id: raw.id,
    name: raw.name,
    slug: raw.slug,
    description: raw.description,
    display_order: raw.displayOrder ?? 0,
    product_count: raw.productCount,
    integration_count: raw.integrationCount,
  };
}

// ---------------------------------------------------------------------------
// Product `where` builder (shared by the list + facets endpoints)
// ---------------------------------------------------------------------------

export type ProductFacetDimension = 'category' | 'audience' | 'phase' | 'trade' | 'connector_kind';

export type ProductFilterParams = {
  search?: string;
  category_id?: string[];
  audience_id?: string[];
  phase_id?: string[];
  trade_id?: string[];
  category_slug?: string;
  audience_slug?: string;
  phase_slug?: string;
  trade_slug?: string;
  /** AECI-2572 — slug lists, OR within the dimension. */
  category?: string[];
  audience?: string[];
  phase?: string[];
  trade?: string[];
  vendor_id?: string;
  product_role?: string;
  /** AECI-1662 — OR within the list; validated by `connectorKindList`. */
  connector_kind?: readonly ConnectorKind[];
};

/**
 * AECI-1662 — products whose kind, as `connectorKindFor` reads it, is one of
 * `kinds`: role `connector` or `hybrid`, and a stored kind in the list. Shared by the
 * list filter and the facet count, so the two cannot disagree.
 */
export function connectorKindWhere(kinds: readonly ConnectorKind[]): SQL {
  return and(
    inArray(products.productRole, [...CONNECTOR_KIND_ROLES]),
    inArray(products.connectorKind, [...kinds]),
  )!;
}

/**
 * Build the Drizzle `where` (a single `SQL` or undefined) for the products list.
 * Taxonomy multi-select matches OR-within-dimension via an `id IN (subquery)`
 * over the join table (AECI-223); dimensions AND across. `excludeDimension`
 * powers disjunctive faceting. `db` is needed to build the correlated subqueries.
 *
 * `{kind}_slug` (AECI-1508) is the same filter keyed by one term slug, joined
 * through the vocabulary table. It is its own clause, so it ANDs with an id list
 * on the same dimension, and `excludeDimension` drops it alongside the ids.
 *
 * `{kind}` (AECI-2572) is the multi-select by slug list the facet sidebar writes:
 * the id-list match, joined through the vocabulary table. Its own clause too.
 */
export function buildProductsWhere(
  db: Db,
  query: ProductFilterParams,
  excludeDimension?: ProductFacetDimension,
): SQL | undefined {
  // AECI-1238: a hidden product is in no list, no count and no facet tally.
  const clauses: SQL[] = [visibleProductWhere];
  if (query.search) clauses.push(like(products.name, `%${query.search}%`));
  if (query.category_id?.length && excludeDimension !== 'category') {
    clauses.push(
      inArray(
        products.id,
        db
          .select({ id: productCategories.productId })
          .from(productCategories)
          .where(inArray(productCategories.categoryId, query.category_id)),
      ),
    );
  }
  if (query.category_slug && excludeDimension !== 'category') {
    clauses.push(
      inArray(
        products.id,
        db
          .select({ id: productCategories.productId })
          .from(productCategories)
          .innerJoin(taxonomyCategories, eq(taxonomyCategories.id, productCategories.categoryId))
          .where(eq(taxonomyCategories.slug, query.category_slug)),
      ),
    );
  }
  if (query.category?.length && excludeDimension !== 'category') {
    clauses.push(
      inArray(
        products.id,
        db
          .select({ id: productCategories.productId })
          .from(productCategories)
          .innerJoin(taxonomyCategories, eq(taxonomyCategories.id, productCategories.categoryId))
          .where(inArray(taxonomyCategories.slug, query.category)),
      ),
    );
  }
  if (query.audience_id?.length && excludeDimension !== 'audience') {
    clauses.push(
      inArray(
        products.id,
        db
          .select({ id: productAudiences.productId })
          .from(productAudiences)
          .where(inArray(productAudiences.audienceId, query.audience_id)),
      ),
    );
  }
  if (query.audience_slug && excludeDimension !== 'audience') {
    clauses.push(
      inArray(
        products.id,
        db
          .select({ id: productAudiences.productId })
          .from(productAudiences)
          .innerJoin(taxonomyAudiences, eq(taxonomyAudiences.id, productAudiences.audienceId))
          .where(eq(taxonomyAudiences.slug, query.audience_slug)),
      ),
    );
  }
  if (query.audience?.length && excludeDimension !== 'audience') {
    clauses.push(
      inArray(
        products.id,
        db
          .select({ id: productAudiences.productId })
          .from(productAudiences)
          .innerJoin(taxonomyAudiences, eq(taxonomyAudiences.id, productAudiences.audienceId))
          .where(inArray(taxonomyAudiences.slug, query.audience)),
      ),
    );
  }
  if (query.phase_id?.length && excludeDimension !== 'phase') {
    clauses.push(
      inArray(
        products.id,
        db
          .select({ id: productPhases.productId })
          .from(productPhases)
          .where(inArray(productPhases.phaseId, query.phase_id)),
      ),
    );
  }
  if (query.phase_slug && excludeDimension !== 'phase') {
    clauses.push(
      inArray(
        products.id,
        db
          .select({ id: productPhases.productId })
          .from(productPhases)
          .innerJoin(taxonomyPhases, eq(taxonomyPhases.id, productPhases.phaseId))
          .where(eq(taxonomyPhases.slug, query.phase_slug)),
      ),
    );
  }
  if (query.phase?.length && excludeDimension !== 'phase') {
    clauses.push(
      inArray(
        products.id,
        db
          .select({ id: productPhases.productId })
          .from(productPhases)
          .innerJoin(taxonomyPhases, eq(taxonomyPhases.id, productPhases.phaseId))
          .where(inArray(taxonomyPhases.slug, query.phase)),
      ),
    );
  }
  if (query.trade_id?.length && excludeDimension !== 'trade') {
    clauses.push(
      inArray(
        products.id,
        db
          .select({ id: productTrades.productId })
          .from(productTrades)
          .where(inArray(productTrades.tradeId, query.trade_id)),
      ),
    );
  }
  if (query.trade_slug && excludeDimension !== 'trade') {
    clauses.push(
      inArray(
        products.id,
        db
          .select({ id: productTrades.productId })
          .from(productTrades)
          .innerJoin(taxonomyTrades, eq(taxonomyTrades.id, productTrades.tradeId))
          .where(eq(taxonomyTrades.slug, query.trade_slug)),
      ),
    );
  }
  if (query.trade?.length && excludeDimension !== 'trade') {
    clauses.push(
      inArray(
        products.id,
        db
          .select({ id: productTrades.productId })
          .from(productTrades)
          .innerJoin(taxonomyTrades, eq(taxonomyTrades.id, productTrades.tradeId))
          .where(inArray(taxonomyTrades.slug, query.trade)),
      ),
    );
  }
  if (query.vendor_id) {
    clauses.push(
      inArray(
        products.id,
        db
          .select({ id: productVendors.productId })
          .from(productVendors)
          .where(eq(productVendors.vendorId, query.vendor_id)),
      ),
    );
  }
  if (query.product_role) clauses.push(eq(products.productRole, query.product_role));
  // AECI-1662 — the "Connector type" filter. Matches what `connectorKindFor` reads:
  // a stored kind on a `connector` or `hybrid` only, so a product a later promote
  // moved to `application` drops out even though its column still holds the value.
  if (query.connector_kind?.length && excludeDimension !== 'connector_kind') {
    clauses.push(connectorKindWhere(query.connector_kind));
  }

  // `like` on SQLite is case-insensitive for ASCII by default — matches the old
  // Prisma `mode: 'insensitive'` intent for the product-name search.
  return clauses.length === 1 ? clauses[0] : and(...clauses);
}
