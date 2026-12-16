import { LogoReadUrlSchema } from './api/logo-read';
/**
 * Denormalized Algolia record shapes (AECI-137 / Phase 3.2).
 *
 * The Zod schemas + inferred types for the three search indexes, per
 * `STAGE_1_SPEC.md` §7.1. Every record is "zero-join" — all display + facet +
 * ranking fields are flattened onto the record so a search hit renders a card
 * without a follow-up fetch (these feed the `/search` hit cards, 3.9).
 *
 * Nullability and field-level validation mirror the API contracts in `./api/*`
 * (`logo_url` is a nullable URL, counts are non-negative ints, `mechanism_kind`
 * / `direction` reuse the integration enums) so the index stays in lockstep with
 * what the API already surfaces — the transform
 * (`apps/api/src/lib/algolia-transforms.ts`) reuses the same coerced DB values.
 *
 * This module is kept SEPARATE from `./algolia` (index naming + settings) on
 * purpose: it imports `zod`, and `./algolia` must stay dependency-free so the
 * operator/CI `.mjs` scripts can type-strip it. Exposed via the `./algolia-records`
 * package export; not re-exported from the barrel (mirrors `./algolia`).
 *
 * Spec: `STAGE_1_SPEC.md` §7.1 (record shapes). Settings/ranking: `./algolia`.
 */

import { z } from 'zod';

import { ConnectorKindSchema } from './api/connector-kind-schema';
import { IntegrationDirectionSchema, IntegrationMechanismKindSchema } from './api/integrations';
import { ProductRoleSchema } from './api/products';
import { RATING_VISIBILITY_MIN_REVIEWS } from './api/reviews';
import { compareText } from './text-sort';

/**
 * `listing_tier` (AECI-636) on the product and vendor records: `1 | 2`, or ABSENT.
 *
 * Absent is the "no tier" state, and it is a real value rather than a gap:
 * Algolia sorts a record that lacks a `customRanking` attribute last. So the
 * schema is `.optional()` with no default, and it rejects `null` and `0` — a
 * sentinel would sort as a number and defeat the omission. Computed only by
 * `productListingTier` / `vendorListingTier` in `./listing-tier`, which both
 * record builders share. Not yet named in `INDEX_SETTINGS`, so it ranks nothing
 * until AECI-636's settings change ships (`SEARCH_RANKING.md` §3.1).
 */
const ListingTierSchema = z.union([z.literal(1), z.literal(2)]).optional();

/**
 * `products` index record (§7.1). `objectID` is the Supabase product UUID.
 * `vendor_name` / `vendor_slug` denormalize the product's primary vendor and are
 * nullable because a product may carry no vendor link (AECI-115, mirrors
 * `ProductListItem.vendor`). `categories` / `audiences` / `phases` / `trades` are
 * arrays of taxonomy term **names** (faceted in `./algolia`).
 *
 * The two trade fields (AECI-545, `STAGE_1_SPEC.md` §5.5a) are deliberately
 * asymmetric:
 *   - `trades` — the product's trade term names. Searchable AND faceted; this is
 *     what the `/search` Trades refinement list and the card chips read.
 *   - `trade_aliases` — every alias of those trades, flattened
 *     (`taxonomy_trades.aliases`), so colloquial queries ("blacktop", "glazier",
 *     "dirt work") reach the right products. **Searchable only — never faceted,
 *     never rendered.** It is matching metadata, not a label
 *     (`SEARCH_RANKING.md` §3.1, `TRADES_VOCABULARY.md` §4).
 * Both `.default([])` so records indexed before AECI-545 still parse, reading as
 * the untagged baseline. Trades are SPARSE by
 * design — most products carry zero (`TRADES_VOCABULARY.md` §1.1), so an empty
 * array is the normal case, not missing data.
 */
export const AlgoliaProductRecordSchema = z.object({
  objectID: z.string().uuid(),
  name: z.string().min(1),
  slug: z.string().min(1),
  description: z.string().nullable(),
  vendor_name: z.string().nullable(),
  vendor_slug: z.string().nullable(),
  categories: z.array(z.string()),
  audiences: z.array(z.string()),
  phases: z.array(z.string()),
  trades: z.array(z.string()).default([]),
  trade_aliases: z.array(z.string()).default([]),
  // AECI-825 — the case-folded copy of `name` the `*_products_name_asc` replica
  // ranks on. See `algoliaSortKey`. Never searchable, never faceted, never
  // rendered; it exists only so `asc()` has something to sort that case cannot
  // reorder.
  //
  // REQUIRED, unlike `trades`, which carries `.default()` so records
  // written before they existed still parse. This one is deliberately strict: the
  // datatool's raw-SQL builder has no compile-time link to this type, and a
  // `.default('')` would let it forget the field, emit an empty key, and sort
  // every product to the top of A–Z with nothing failing. The Zod parse in
  // `apps/datatool/src/algolia-reindex.spec.ts` is the only guard against that,
  // so it has to be able to fail.
  name_sort: z.string().min(1),
  integration_count: z.number().int().min(0),
  review_count: z.number().int().min(0),
  rating_overall_avg: z.number().nullable(),
  // The four `/products` sorts `/search` mirrors (2026-10-26). Built only by
  // `productSortFields` below, which both record builders share. The two
  // timestamps are REQUIRED for the reason `name_sort` is: a missing value would
  // sort silently wrong with nothing failing.
  created_at_ts: z.number().int(),
  updated_at_ts: z.number().int(),
  // ABSENT below the §5.5 review gate, like `listing_tier`: Algolia sorts a
  // record that lacks the attribute last, which is exactly where `/products`
  // puts a product whose rating is withheld (`API_CONTRACTS.md` §3.2).
  rating_sort: z.number().optional(),
  logo_url: LogoReadUrlSchema.nullable(),
  listing_tier: ListingTierSchema,
  // AECI-1086 — `products.product_role`, so the search card can show the same
  // `RoleBadge` the `/products` tile shows. **Display only: never searchable,
  // never faceted, never ranked.** A role is a fact about what the product is,
  // not a quality signal (`SEARCH_RANKING.md` §3.1).
  //
  // REQUIRED for the reason `name_sort` is: the datatool's raw-SQL builder has no
  // compile-time link to this type, and a `.default('application')` would let it
  // forget the field and still parse. Records written before AECI-1086 lack it
  // until they are next rewritten, so the web reader treats a missing role as no
  // chip (`search-product-card.ts`).
  product_role: ProductRoleSchema,
  // AECI-1662 — the connector kind (`STAGE_1_5_SPEC.md` §13.13), as
  // `connectorKindFor(product_role, products.connector_kind)` reads it: NULL on an
  // `application`, on an unclassified connector and on a value outside the
  // vocabulary. **Faceted only: never searchable, never ranked.** The `/search`
  // "Connector type" filter reads it, and so does the card chip. An AECi admin sets
  // it (ruling 3 on AECI-2035), no plan buys it, and it orders nothing
  // (`SEARCH_RANKING.md` §3.1).
  //
  // REQUIRED (nullable, no default) for the reason `name_sort` is: the datatool's
  // raw-SQL builder has no compile-time link to this type, and a `.default(null)`
  // would let it forget the field, so a full reindex would silently reset every
  // kind to NULL. Records written before AECI-1662 lack it until they are next
  // rewritten, and the web reader treats a missing kind as NULL.
  connector_kind: ConnectorKindSchema.nullable(),
  // AECI-2090 — the names of the products this product connects: every endpoint of
  // its live delivered rows, both arms (`integrations.powered_by_product_id` and
  // `connector_evidenced_pairs.connector_product_id`), minus itself. So a buyer
  // finds a Sync Service by searching for the two products it joins. Built only by
  // `connectedProductNamesField` below. **Searchable only: never faceted, never
  // rendered, never ranked** (`SEARCH_RANKING.md` §3.1). An application with no
  // delivered rows carries `[]`.
  //
  // REQUIRED (no default) for the reason `name_sort` is: a `.default([])` would let
  // the datatool's raw-SQL builder forget the field and still parse, and a full
  // reindex would then make every Sync Service unfindable by its endpoints.
  connected_product_names: z.array(z.string().min(1)),
});

export type AlgoliaProductRecord = z.infer<typeof AlgoliaProductRecordSchema>;

/**
 * Builds the `trade_aliases` value for a product record (AECI-545).
 *
 * Lives here, next to the schema, because BOTH record builders must produce
 * byte-identical output or the nightly incremental sync and the datatool full
 * reindex would disagree on the same product: `toAlgoliaProduct`
 * (`apps/api/src/lib/algolia-transforms.ts`, Drizzle rows) and
 * `buildProductRecords` (`apps/datatool/src/algolia-reindex.ts`, raw SQL).
 *
 * `aliasGroups` is one entry per linked trade — `taxonomy_trades.aliases` is a
 * nullable JSON column, so a group may be `null`/absent/garbage and is skipped.
 * Values are deduped against each other AND against `tradeNames` (the canonical
 * name already lives in `trades`; repeating it buys no extra matching), and
 * insertion order is preserved so record output is deterministic.
 */
export function flattenTradeAliases(
  tradeNames: readonly string[],
  aliasGroups: readonly (readonly string[] | null | undefined)[],
): string[] {
  const seen = new Set(tradeNames);
  const out: string[] = [];
  for (const group of aliasGroups) {
    if (!Array.isArray(group)) continue;
    for (const alias of group) {
      if (typeof alias !== 'string' || alias.length === 0 || seen.has(alias)) continue;
      seen.add(alias);
      out.push(alias);
    }
  }
  return out;
}

/**
 * The byte budget for `connected_product_names` (AECI-2090), in UTF-8 bytes.
 *
 * Algolia caps a whole record at 10 KB on the Build plan and 100 KB on paid
 * plans. The largest delivered set today is about 43 names, about 1 KB. The
 * budget keeps a platform that delivers hundreds of pairs from pushing the record
 * past the smaller cap, with room left for the description.
 */
export const CONNECTED_PRODUCT_NAMES_MAX_BYTES = 4000;

/**
 * Builds the `connected_product_names` value for a product record (AECI-2090).
 *
 * Lives here, beside {@link flattenTradeAliases}, because both record builders
 * must produce byte-identical output: `toAlgoliaProduct` (Drizzle rows) and the
 * datatool's `buildProductRecords` (raw SQL, whose `group_concat` order is
 * unspecified). So the order is decided here and nowhere else: blanks dropped,
 * exact duplicates dropped, then A to Z through `compareText`, with a binary
 * tie-break so case-only pairs are independent of input order.
 *
 * The names are cut at {@link CONNECTED_PRODUCT_NAMES_MAX_BYTES}, keeping the A to
 * Z prefix, and a cut warns so it is visible in the logs. A cut name is no longer
 * searchable on this record. The order never ranks anything: the attribute is not
 * in `customRanking`.
 */
export function connectedProductNamesField(
  names: readonly (string | null | undefined)[],
  productId = '',
): string[] {
  const unique = [
    ...new Set(names.filter((n): n is string => typeof n === 'string' && n.trim().length > 0)),
  ];
  unique.sort((a, b) => compareText(a, b) || (a < b ? -1 : a > b ? 1 : 0));
  const out: string[] = [];
  // The JSON array's brackets, then each entry's bytes plus its quotes and comma.
  // Escapes are not counted: the budget is a soft cap well under Algolia's limit.
  let bytes = 2;
  const encoder = new TextEncoder();
  for (const name of unique) {
    const cost = encoder.encode(name).length + 3;
    if (bytes + cost > CONNECTED_PRODUCT_NAMES_MAX_BYTES) {
      console.warn(
        `[algolia] connected_product_names cut for product ${productId}: kept ${out.length} of ${unique.length} names`,
      );
      break;
    }
    bytes += cost;
    out.push(name);
  }
  return out;
}

/**
 * The case-folded sort key for a display name (AECI-825).
 *
 * ── WHY A SEPARATE ATTRIBUTE ────────────────────────────────────────────────────
 * Algolia documents an alphabetical sort as the **lexicographical Unicode order of
 * a string's first 50 characters**, which ranks every capital ahead of every
 * lowercase letter — the same defect SQLite's `BINARY` collation produced on the
 * D1 side, so `asc(name)` put `ADP Workforce Now` above `Access Coins Evo` and
 * `eSUB` after `Zoho`. Algolia exposes no case-insensitive collation for a sort
 * attribute, and its "some normalized characters" caveat is not specified further,
 * so precomputing the key is the only way to make the order deterministic from
 * this side rather than dependent on undocumented normalization.
 * `SEARCH_RANKING.md` §5a.
 *
 * Lives here, beside {@link flattenTradeAliases}, for the same reason that one
 * does: BOTH record builders must produce byte-identical output or the nightly
 * incremental sync (`apps/api/src/lib/algolia-transforms.ts`) and the datatool
 * full reindex (`apps/datatool/src/algolia-reindex.ts`) would disagree about
 * where the same product belongs.
 *
 * `toLowerCase()` matches D1's `COLLATE NOCASE` across the ASCII catalog. The two
 * diverge on accented capitals — `É` folds here and does not under NOCASE — which
 * is a divergence in the right direction and affects no record today.
 *
 * **Adding this field to the schema does not backfill it.** The incremental sync
 * is watermarked on `updated_at`, so existing records keep whatever they had until
 * a full reindex runs per environment.
 */
export function algoliaSortKey(name: string): string {
  return name.toLowerCase();
}

/**
 * `vendors` index record (§7.1). `objectID` is the Supabase vendor UUID.
 * `product_count` / `integration_count` are the same denormalized counts the
 * `/vendors` pages show (sourced from the `_count` aggregation in the transform,
 * so the index matches the live site).
 */
export const AlgoliaVendorRecordSchema = z.object({
  objectID: z.string().uuid(),
  company_name: z.string().min(1),
  slug: z.string().min(1),
  // No `verified` field (AECI-1266). AECI-529 denormalized the `vendors.verified`
  // plan mirror here for the `/search` card. Nothing has rendered it since
  // AECI-1131, and a public index must not say which vendors pay. Records written
  // before AECI-1266 still carry the key until their next push; Zod strips it.
  description: z.string().nullable(),
  headquarters: z.string().nullable(),
  founded_year: z.number().int().nullable(),
  // AECI-825 — the case-folded copy of `company_name` the `*_vendors_name_asc`
  // replica ranks on. Required for the same reason as the product record's
  // `name_sort` — see the note there.
  company_name_sort: z.string().min(1),
  product_count: z.number().int().min(0),
  integration_count: z.number().int().min(0),
  logo_url: LogoReadUrlSchema.nullable(),
  listing_tier: ListingTierSchema,
});

export type AlgoliaVendorRecord = z.infer<typeof AlgoliaVendorRecordSchema>;

/**
 * `integrations` index record (§7.1) + a derived `mechanism_rank`. `objectID` is
 * the Supabase integration UUID. Source / target products denormalize as
 * name + slug. `mechanism_rank` is the numeric weight for `mechanism_kind`
 * (`mechanismRank()` in `./algolia`) that realizes the §7.3 mechanism priority —
 * Algolia `customRanking` can only sort by a numeric attribute, so the string
 * `mechanism_kind` alone can't drive ranking.
 *
 * Orientation (AECI-1939): on a `one-way` record, `source_*` is the product that
 * SENDS and `target_*` the one that receives. Both writers (`toAlgoliaIntegration` /
 * `toAlgoliaEvidencedPair` in `apps/api`, `buildIntegrationRecords` in
 * `apps/datatool`) swap a stored `b_to_a` row's endpoints, for both row kinds.
 * `bidirectional` and null records keep the stored order, which carries no flow
 * claim. `direction` stays context-free (`one-way|bidirectional`, AECI-921), so the
 * endpoint order is the only place the flow is recorded. The searchable-attribute
 * order and the "Source product" / "Target product" facets read the same oriented
 * fields. `docs/SEARCH_RANKING.md` §3.3.
 */
export const AlgoliaIntegrationRecordSchema = z.object({
  objectID: z.string().uuid(),
  source_product_name: z.string().min(1),
  source_product_slug: z.string().min(1),
  target_product_name: z.string().min(1),
  target_product_slug: z.string().min(1),
  mechanism_kind: IntegrationMechanismKindSchema.nullable(),
  mechanism_name: z.string().nullable(),
  direction: IntegrationDirectionSchema.nullable(),
  description: z.string().nullable(),
  mechanism_rank: z.number().int().min(0),
});

export type AlgoliaIntegrationRecord = z.infer<typeof AlgoliaIntegrationRecordSchema>;

/** The product columns `productSortFields` reads, as ISO strings and numbers. */
export interface ProductSortInputs {
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly reviewCount: number;
  readonly ratingOverallAvg: number | null;
}

/**
 * The sort-only fields of a product record, shared by `toAlgoliaProduct`
 * (`apps/api`) and `buildProductRecords` (`apps/datatool`) so the two builders
 * cannot disagree. The replicas in `REPLICA_SORTS` (`./algolia`) rank on them:
 *
 * - `created_at_ts` / `updated_at_ts`: unix seconds. Algolia's `desc()` needs a
 *   number; the D1 columns are ISO text.
 * - `rating_sort`: the overall average, present only at or above the §5.5 gate
 *   (`RATING_VISIBILITY_MIN_REVIEWS`). Omitted below it, so one 5-star review
 *   cannot outrank a well-reviewed 4.8, the same rule as `/products`.
 */
export function productSortFields(input: ProductSortInputs): {
  created_at_ts: number;
  updated_at_ts: number;
  rating_sort?: number;
} {
  const rated =
    input.ratingOverallAvg !== null && input.reviewCount >= RATING_VISIBILITY_MIN_REVIEWS;
  return {
    created_at_ts: toUnixSeconds(input.createdAt),
    updated_at_ts: toUnixSeconds(input.updatedAt),
    ...(rated ? { rating_sort: input.ratingOverallAvg as number } : {}),
  };
}

function toUnixSeconds(iso: string): number {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new Error(`productSortFields: unparseable timestamp ${iso}`);
  return Math.floor(ms / 1000);
}
