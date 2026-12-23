// Drizzle SQLite schema: the source of truth for the Cloudflare D1 application
// database (ADR 0016). Companion spec: docs/DATABASE_SCHEMA.md.
//
// Conventions carried over from Postgres:
// - snake_case at the DB layer (first arg to each column); camelCase in TS.
// - UUID PKs are TEXT generated app-side (`crypto.randomUUID()`); SQLite has no
//   `gen_random_uuid()`.
// - `*_at` columns are TEXT ISO-8601. `created_at`/`updated_at` default app-side;
//   `updated_at` refreshes via `$onUpdate` (replaces the Postgres
//   `set_updated_at()` BEFORE UPDATE triggers — all writes go through Drizzle).
// - Postgres `decimal` → `real`; `smallint`/`int` → `integer`; `boolean` →
//   `integer({ mode: 'boolean' })`; `jsonb` → `text({ mode: 'json' })`.
// - Enum-style fields stay TEXT + a CHECK constraint (mirrors the Postgres CHECKs;
//   `@aeci/shared` Zod schemas remain the first line of enforcement).
// - RLS/GRANTs do NOT translate to D1 — authorization is app-layer (ADR 0016 §4,
//   AECI-254). This file carries data shape + integrity constraints only.

// Type-only, so it is erased before drizzle-kit's esbuild pass ever sees it and
// cannot create a runtime cycle: `lib/job-runs.ts` imports the `jobRuns` table
// value from here, never the reverse.
import type {
  AdminCronJob,
  OutboundClickOrigin,
  OutboundClickPullSource,
  OutboundClickPurpose,
  OutboundClickSourceType,
} from '@aeci/shared';
import { relations, sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

// ---------------------------------------------------------------------------
// Shared column builders
// ---------------------------------------------------------------------------

const uuidPk = () =>
  text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID());

const createdAt = () =>
  text('created_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString());

const updatedAt = () =>
  text('updated_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString())
    .$onUpdate(() => new Date().toISOString());

/**
 * The maintenance-marker pair (AECI-616 / `STAGE_2_ATTESTATIONS_SPEC.md` §13, with
 * the vendor-write rule in §13.9), on `vendors` / `products` / `integrations` /
 * `connector_evidenced_pairs`.
 *
 * `last_reviewed_at` is when a human LAST ACTUALLY RE-CHECKED the record — a
 * falsifiable claim the marker renders to readers. It is deliberately a **plain
 * column**: no `$defaultFn`, and above all **no `$onUpdate`**, unlike `updatedAt()`
 * directly above. It is written by exactly four paths — an explicit
 * `lastReviewedAt` in the promote payload, a vendor attestation, (AECI-981) any
 * vendor-authorized catalog write in the portal, and (AECI-1216) the three "Looks
 * right" routes, which record "checked, nothing to change" with no content edit
 * (`STAGE_2_PAID_TIERS_SPEC.md` §13.8) — and by nothing else.
 *
 * Promote's write is FENCED: refused on a row where `maintained_by` is `'vendor'`.
 * The marker renders this ONE column as `Reviewed <date>` in the AECi branch and
 * `Updated <date>` in the vendor branch, so an AECi review date landing on a
 * vendor-maintained row credits AECi's work to the vendor.
 *
 * Never source it from `updated_at`, `created_at`, or `promoted_at`, and never
 * backfill it from them. `updated_at` restamps on ANY write and promote re-asserts
 * `promotion_status` on every re-promote, so it is a bulk-sweep timestamp, which is
 * the exact failure the marker exists to expose.
 */
const lastReviewedAt = () => text('last_reviewed_at');

/** Who is on the hook for the record's accuracy. `'vendor'` is reachable via a live
 *  vendor attestation on an `integrations` row (AECI-301) and, since AECI-981, via
 *  any vendor-authorized catalog write, on the row it writes — per row, never
 *  transitively. The company and product "Looks right" routes (AECI-1216) count as
 *  such a write. The integration-list "Looks right" never writes this column: it
 *  stamps only rows already `'vendor'` and built by the caller (§13.9). Promote must never write this column, or a routine push would
 *  silently un-vendor a record; a cross-table move must CARRY it for the same
 *  reason, since an INSERT would otherwise take the default below. Two paths flip
 *  it back: an attestation retract (§13.4), and the last-seat hand-back
 *  (`lib/vendor-handback.ts`, AECI-989). */
const maintainedBy = () => text('maintained_by').notNull().default('aeci');

/** The CHECK companion to {@link maintainedBy}, so the four tables can't drift. */
const maintainedByCheck = (
  table: 'vendors' | 'products' | 'integrations' | 'connector_evidenced_pairs',
) => check(`${table}_maintained_by_check`, sql`"maintained_by" IN ('aeci', 'vendor')`);

// ===========================================================================
// Health check (proves the per-request DB path — retained from AECI-28)
// ===========================================================================

export const healthCheck = sqliteTable('health_check', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  createdAt: createdAt(),
});

// ===========================================================================
// Core entities (§4)
// ===========================================================================

export const vendors = sqliteTable(
  'vendors',
  {
    id: uuidPk(),
    slug: text('slug').notNull(),
    companyName: text('company_name').notNull(),
    description: text('description'),
    website: text('website'),
    headquarters: text('headquarters'),
    foundedYear: integer('founded_year'),
    publicPrivate: text('public_private'),
    parentCompany: text('parent_company'),
    /**
     * Company facts (AECI-1310, `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.23). No CHECKs: a
     * CHECK change on `vendors` forces a recreate that cascades (`migrations.md` §0),
     * so Zod in `@aeci/shared` holds the vocabularies.
     *
     * `ownership_type` exists because `vendors_public_private_check` allows only two
     * values. `public_private` stays, written alongside it, for promote and the mirror.
     */
    companySize: text('company_size'),
    fundingStage: text('funding_stage'),
    ownershipType: text('ownership_type'),
    /**
     * Each fact's source page and check date. A value with a URL came from AECi
     * research. A vendor or admin write sets the URL to NULL and stamps the date. A
     * NULL value with a URL is a negative check: the page was read and states nothing.
     * `ownership_type` shares the `public_private_*` pair, as it does on the wire.
     */
    headquartersSourceUrl: text('headquarters_source_url'),
    headquartersCheckedAt: text('headquarters_checked_at'),
    foundedYearSourceUrl: text('founded_year_source_url'),
    foundedYearCheckedAt: text('founded_year_checked_at'),
    companySizeSourceUrl: text('company_size_source_url'),
    companySizeCheckedAt: text('company_size_checked_at'),
    publicPrivateSourceUrl: text('public_private_source_url'),
    publicPrivateCheckedAt: text('public_private_checked_at'),
    parentCompanySourceUrl: text('parent_company_source_url'),
    parentCompanyCheckedAt: text('parent_company_checked_at'),
    fundingSourceUrl: text('funding_source_url'),
    fundingCheckedAt: text('funding_checked_at'),

    linkedinUrl: text('linkedin_url'),
    xUrl: text('x_url'),
    facebookUrl: text('facebook_url'),
    instagramUrl: text('instagram_url'),
    youtubeUrl: text('youtube_url'),
    wikiUrl: text('wiki_url'),
    githubOrg: text('github_org'),
    phoneNumber: text('phone_number'),
    contactEmail: text('contact_email'),

    logoUrl: text('logo_url'),
    logoSource: text('logo_source', { enum: ['vendor', 'admin'] }),

    verified: integer('verified', { mode: 'boolean' }).notNull().default(false),
    promotionStatus: text('promotion_status').notNull().default('pending'),
    // AECI-533 stopped declaring the review app's curation columns here: `source_url`,
    // `admin_notes` and the five `vqs_*` scores (`0111`). AECI-1660 dropped them from D1
    // (`0156`). Nothing in the app read them.

    lastReviewedAt: lastReviewedAt(),
    maintainedBy: maintainedBy(),
    /**
     * Record ownership (AECI-1415, ADR 0042). Non-null = the vendor owns this record,
     * every product it holds and the integrations it owns, since this instant. Set
     * once, at claim approval or an admin seat provision (`COALESCE`, in the grant's
     * own batch). Seat loss and license lapse never clear it. Only the admin
     * "Return records to AECi" action (`POST /api/admin/vendors/:id/return-to-aeci`)
     * clears it. Promote refuses every row an owned vendor holds
     * (`REVIEW_APP_PROMOTE_API.md` §4a). Not `maintained_by`: that is the §13.9
     * "who last maintained it" marker, and it flips on the vendor's first edit.
     */
    ownedAt: text('owned_at'),
    /**
     * When this vendor's claim ended (AECI-1618, ADR 0042): set in the batch that
     * leaves it with no unbanned seat or returns its records, cleared when a seat
     * returns. NULL while claimed. The claimed test is `owned_at IS NOT NULL AND
     * claim_ended_at IS NULL` (`lib/claimed-vendors.ts`). A suspension changes nothing.
     */
    claimEndedAt: text('claim_ended_at'),
    /**
     * The company's legal name (AECI-1625), the one `loadCheckoutSigner` copies onto a
     * checkout acceptance. Filled from the claim's `company_legal_name` at approval only
     * while NULL, and set or corrected by an owner seat or an admin
     * (`lib/vendor-legal-name.ts`). Promote never writes it (`REVIEW_APP_PROMOTE_API.md`
     * §4a). Not public. Plain `ADD COLUMN` (0106): `vendors` has FK children.
     */
    legalName: text('legal_name'),
    /** An operator's hold on the removal job. It cannot extend past day 14. */
    brandAssetsHoldAt: text('brand_assets_hold_at'),
    /** Stamped only after R2 cleanup succeeded, so a failed run retries. */
    brandAssetsRemovedAt: text('brand_assets_removed_at'),
    /** The AECi logo, kept when a local save first overwrites it. Promote never writes it. */
    sourcedLogoUrl: text('sourced_logo_url'),
    /**
     * The plan-end mirror (AECI-1614): when this vendor last held no live license. It
     * fed the public "Maintained by {vendor} until {date}" caption on a connector-powered
     * row until AECI-1663 (ruling 14) retired that form, so no public caption reads it
     * now (`STAGE_2_PAID_TIERS_SPEC.md` §2.5). It and its drift check stay. Moves in the
     * one statement that moves {@link verified}, `reconcileVerifiedMirror` in
     * `lib/license.ts`: set when the last live license ends, NULL on any new license.
     * A stored fact, so cached HTML needs no clock. Never a ranking input (§13.4).
     * Plain `ADD COLUMN` (`docs/migrations.md` §0).
     */
    planEndedAt: text('plan_ended_at'),
    /**
     * The listing hide (AECI-1238, ADR 0052). Non-null = AECi has taken this company
     * off the public site, since this instant. Every public read, count, id set and
     * the sitemap filter it out (`lib/listing-visibility.ts`); the data is kept, so a
     * restore is lossless. Written only by `POST /api/admin/vendors/:id/hide` and its
     * restore. Promote never writes it (`REVIEW_APP_PROMOTE_API.md` §4a). The portal
     * keeps working. Plain `ADD COLUMN`, never a CHECK (`docs/migrations.md` §0).
     */
    hiddenAt: text('hidden_at'),
    /** The `listing_hides` row that hid this company. Set and cleared with
     *  {@link hiddenAt}. No FK: the log table has none either. */
    hiddenHideId: text('hidden_hide_id'),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('vendors_slug_key').on(t.slug),
    maintainedByCheck('vendors'),
    index('vendors_company_name_idx').on(t.companyName),
    index('vendors_promotion_status_idx').on(t.promotionStatus),
    index('vendors_verified_idx').on(t.verified),
    index('vendors_updated_at_idx').on(t.updatedAt),
    index('vendors_hidden_idx')
      .on(t.id)
      .where(sql`"hidden_at" IS NOT NULL`),
    check('vendors_public_private_check', sql`"public_private" IN ('public', 'private')`),
    check(
      'vendors_promotion_status_check',
      sql`"promotion_status" IN ('pending', 'ready', 'promoted', 'retracted', 'rejected')`,
    ),
  ],
);

export const products = sqliteTable(
  'products',
  {
    id: uuidPk(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),

    description: text('description'),
    /**
     * The one-line summary the product hero shows (AECI-2198, `DATABASE_SCHEMA.md` §4.2).
     * NULL falls back to the clamped first paragraph of {@link description}. Single line,
     * at most 155 characters: the cap lives in Zod only (`PRODUCT_SUMMARY_MAX`),
     * never a CHECK, because a CHECK recreates `products` (`docs/migrations.md` §0). It
     * joins the description edit group and shares `description_edited_at`. Promote writes
     * it when the key is present. Plain `ADD COLUMN`.
     */
    summary: text('summary'),
    website: text('website'),
    toolIntegrationsUrl: text('tool_integrations_url'),
    apiDocsUrl: text('api_docs_url'),

    // Narrative "how teams use it" blob (§4.2); read whole, never queried by point.
    usefulness: text('usefulness', { mode: 'json' }).$type<unknown>(),
    /** Provenance fence for {@link usefulness}, AECI-963 — the same shape and the
     *  same reason as `logoSource` below (AECI-955 / ADR 0032). `null` means the
     *  field is promote-owned; non-null means a local editor owns it and promote
     *  must leave it alone, which it enforces INSIDE the SQL UPDATE rather than
     *  from a planning read (`routes/promote.ts`). Promote never writes this
     *  column. `'admin'` has no writer yet and is declared so a later admin
     *  editor needs no migration. */
    usefulnessSource: text('usefulness_source', { enum: ['vendor', 'admin'] }),
    /**
     * Provenance fence for the product's data-object list, `product_data_objects`
     * (AECI-2343, `STAGE_1_5_SPEC.md` §14.4). The same shape as {@link usefulnessSource}:
     * NULL means promote owns the list; non-null means a local editor wrote it and
     * promote stops writing it, enforced INSIDE the SQL (`routes/promote.ts`). One-way:
     * nothing clears it. Bare `ADD COLUMN`, no CHECK.
     */
    dataObjectsSource: text('data_objects_source', { enum: ['vendor', 'admin'] }),
    /**
     * Which text a vendor seat wrote (AECI-1912, `STAGE_2_5_SPEC.md` §12.2). A map from a
     * column name (`description`, `summary`, `tool_integrations_url`, `api_docs_url`) to
     * the SHA-256 hex of the value the last vendor save put there. It holds no copy of
     * the text. The removal election counts a field as the vendor's while the hash of what
     * is stored now matches, so an AECi or promote write stops it qualifying without
     * touching this column. Written in the vendor edit and create batches, cleared for
     * the removed fields by the election. Record state, like `usefulness_source`, not an
     * audit record: it outlives the audit rows it replaces (ADR 0058's four-year prune).
     * A bare `ADD COLUMN` with no CHECK (`docs/migrations.md` §0).
     */
    vendorAuthoredHashes: text('vendor_authored_hashes', { mode: 'json' }).$type<
      Record<string, string>
    >(),

    productRole: text('product_role').notNull().default('application'),
    /**
     * The connector kind (AECI-2036, `STAGE_1_5_SPEC.md` §13.13). It tells a Sync
     * Service from an Integration platform, the two public kinds under the one
     * `connector` role (AECI-2035 ruling 1). NULL is unclassified and reads as
     * "Connector". Only an AECi admin sets it, through
     * `PATCH /api/admin/products/:id/connector-kind`, and only on a `connector` or
     * `hybrid` product (ruling 3). Promote never writes or clears it, and the review
     * app does not carry it. Drizzle's `enum` option emits no SQL CHECK: the column is
     * a plain `ADD COLUMN`, as `usefulness_source` was, and must never gain a
     * table-level CHECK (a CHECK recreates `products`, `docs/migrations.md` §0). Zod
     * validates the value instead (`ConnectorKindSchema`).
     */
    connectorKind: text('connector_kind', { enum: ['integration_platform', 'sync_service'] }),
    /**
     * A Sync Service's three curated facts (AECI-2046, ruling 15 on AECI-2035,
     * `STAGE_1_5_SPEC.md` §13.13): how often it syncs, who supports it, and how setup
     * works. Short free text, AECi-curated: only an AECi admin writes them, through
     * `PATCH /api/admin/products/:id/sync-facts`, and only while the product is a Sync
     * Service. The vendor does not edit them (a vendor-editable version is a legal
     * `decision`). Promote never writes or clears them. A kind change keeps them stored,
     * and readers show them only while the product is a Sync Service. Zod caps the
     * length (`SYNC_FACT_MAX_LENGTH`). Plain `ADD COLUMN`s, never a table-level CHECK
     * (a CHECK recreates `products`, `docs/migrations.md` §0).
     *
     * The source and the date go with them because the Terms promise that text we write
     * on a listing a vendor maintains "is marked as ours, with its source and date": the
     * https link the facts came from (required while any fact is set), and when the
     * write last changed them. Both clear with the last fact.
     */
    syncFrequency: text('sync_frequency'),
    syncSupport: text('sync_support'),
    syncSetup: text('sync_setup'),
    syncFactsSourceUrl: text('sync_facts_source_url'),
    syncFactsRecordedAt: text('sync_facts_recorded_at'),
    logoUrl: text('logo_url'),
    logoSource: text('logo_source', { enum: ['vendor', 'admin'] }),
    /** The AECi logo, kept when a local save first overwrites it (AECI-1618). Promote
     *  never writes it. */
    sourcedLogoUrl: text('sourced_logo_url'),

    integrationCount: integer('integration_count').notNull().default(0),
    reviewCount: integer('review_count').notNull().default(0),
    ratingOverallAvg: real('rating_overall_avg'),
    ratingOnboardingAvg: real('rating_onboarding_avg'),

    researchStatus: text('research_status').notNull().default('pending'),
    promotionStatus: text('promotion_status').notNull().default('pending'),

    /**
     * First-promote timestamp, ISO-8601 (AECI-581 / `ADMIN_PANEL_SPEC.md` §13 D6).
     * **Set-once**, via `COALESCE("promoted_at", ?)` in `routes/promote.ts`'s update
     * branch — promote re-asserts `promotion_status='promoted'` on update too, so a
     * naive `promotedAt: now` there would mean *last* promoted and buy nothing over
     * `updated_at`.
     *
     * Nullable and unset for rows created before the column existed until
     * `scripts/ops/backfill-products-promoted-at.sql` runs on that tier; that
     * backfill is `:= created_at` and is **exact**, because promote was D1's only
     * INSERT path into `products` and retraction is a hard delete (§4's correction).
     * Since AECI-1417 an owner's proposal accept also inserts, and sets this column to
     * the accept time, the same request that stamps its `created_at`.
     * Which is also why the column buys nothing *today* — it is future-proofing
     * against a Tier-1 retract endpoint introducing a real un-promote → re-promote
     * cycle, after which `created_at` stops tracking go-live irrecoverably.
     */
    promotedAt: text('promoted_at'),

    // AECI-533 stopped declaring nine review-app curation columns on this table:
    // `tool_integration_check_notes`, `research_notes`, `priority_score`,
    // `score_computed_at`, `search_volume_monthly`, `search_checked_at`,
    // `reddit_mentions_24mo`, `reddit_checked_at` and `admin_notes` (`0111`). AECI-1660
    // dropped them from D1 (`0156`). The two below stay
    // because each carries a CHECK (and `priority_tier` an index), so dropping either
    // forces a `products` recreate that cascades into its children (§3.3a).
    priorityTier: text('priority_tier'),
    googleTrendsIndex: integer('google_trends_index'),

    lastReviewedAt: lastReviewedAt(),
    maintainedBy: maintainedBy(),
    /**
     * When a seat last confirmed this product's integration list with "Looks right"
     * (AECI-1216, `STAGE_2_PAID_TIERS_SPEC.md` §13.9). Written ONLY by
     * `POST /api/vendor/products/:id/integrations/review`. It completes the
     * checklist's "Check the integration list" step even when the vendor maintains
     * zero rows, which is why it is not derived from the rows' own
     * `last_reviewed_at`. Plain column like {@link lastReviewedAt}: no
     * `$defaultFn`, no `$onUpdate`, no backfill. Added by a bare `ADD COLUMN`
     * (`docs/migrations.md` §0), so it must never gain a table-level CHECK.
     */
    integrationsReviewedAt: text('integrations_reviewed_at'),
    /**
     * The per-group edit stamps behind the public field captions (AECI-1614,
     * `lib/field-captions.ts`). Each is the last time a vendor write CHANGED a value in
     * that group: `description`; profile, which is the website and categories; `usefulness`;
     * and Managed, which is the two doc URLs plus trades, audiences and phases. An unchanged resend, "Looks right", promote and
     * every AECi write leave them alone. `updated_at` and `last_reviewed_at` cannot back
     * a caption (`maintenance-marker.ts`). A return to AECi clears `description`, profile
     * and `managed` because promote can write those fields again. `usefulness_edited_at`
     * stays while `usefulness_source` is set, because that fence is one-way. It clears
     * when the source is NULL, as on a proposal accept. Plain `ADD COLUMN`s.
     */
    descriptionEditedAt: text('description_edited_at'),
    profileEditedAt: text('profile_edited_at'),
    usefulnessEditedAt: text('usefulness_edited_at'),
    /** The vendor edit stamp for the data-object list (AECI-2343, §14.4), read by the
     *  public caption. It stays while `data_objects_source` is set, as
     *  `usefulness_edited_at` does. Plain `ADD COLUMN`. */
    dataObjectsEditedAt: text('data_objects_edited_at'),
    managedEditedAt: text('managed_edited_at'),
    /**
     * The plan-end mirror for one product (AECI-1614): when it last lost its live
     * license, so a public page can say "until {date}" without reading `licenses`.
     * Written by the license builders in the batch that moves the license
     * (`lib/license.ts`), NULL while a live license holds the product. A carried product
     * never moves. Never a ranking input (§13.4). Plain `ADD COLUMN`.
     */
    managedEndedAt: text('managed_ended_at'),
    /**
     * The listing hide (AECI-1238, ADR 0052). Non-null = this product is off the
     * public site. A company hide sets it on every product joined to the company
     * (`product_vendors`), each with a child `listing_hides` row. An integration or
     * evidenced pair touching a hidden product is not live (`lib/live-integration.ts`).
     * Promote never writes it. Plain `ADD COLUMN`, never a CHECK.
     */
    hiddenAt: text('hidden_at'),
    /** The `listing_hides` row that hid this product: its own, or the child row of
     *  its company's hide. */
    hiddenHideId: text('hidden_hide_id'),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('products_slug_key').on(t.slug),
    maintainedByCheck('products'),
    index('products_name_idx').on(t.name),
    index('products_promotion_status_idx').on(t.promotionStatus),
    index('products_research_status_idx').on(t.researchStatus),
    index('products_priority_tier_idx').on(t.priorityTier),
    index('products_product_role_idx').on(t.productRole),
    index('products_updated_at_idx').on(t.updatedAt),
    index('products_hidden_idx')
      .on(t.id)
      .where(sql`"hidden_at" IS NOT NULL`),
    check(
      'products_product_role_check',
      sql`"product_role" IN ('application', 'connector', 'hybrid')`,
    ),
    check(
      'products_research_status_check',
      sql`"research_status" IN ('pending', 'in_progress', 'done', 'blocked')`,
    ),
    check(
      'products_promotion_status_check',
      sql`"promotion_status" IN ('pending', 'ready', 'promoted', 'retracted', 'rejected')`,
    ),
    check(
      'products_priority_tier_check',
      sql`"priority_tier" IN ('tier_1', 'tier_2', 'tier_3', 'tier_4', 'tier_5')`,
    ),
    check('products_google_trends_check', sql`"google_trends_index" BETWEEN 0 AND 100`),
  ],
);

export const integrations = sqliteTable(
  'integrations',
  {
    id: uuidPk(),
    name: text('name'),

    sourceProductId: text('source_product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    targetProductId: text('target_product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),

    mechanismKind: text('mechanism_kind'),
    mechanismName: text('mechanism_name'),
    direction: text('direction'),

    builtByVendorId: text('built_by_vendor_id').references(() => vendors.id),
    poweredByProductId: text('powered_by_product_id').references(() => products.id),

    description: text('description'),
    listingUrl: text('listing_url'),
    docsUrl: text('docs_url'),
    website: text('website'),
    mechanismUrl: text('mechanism_url'),
    pricingModel: text('pricing_model'),
    maturity: text('maturity'),
    notes: text('notes'),
    /**
     * The owner's pricing page link (AECI-1154 / `STAGE_2_VENDOR_PORTAL_SPEC.md`
     * §6.17.11). Added by `0052_…` as a plain `ALTER TABLE … ADD COLUMN`: nullable,
     * no default, and NEVER a CHECK (the URL rule lives in `integrationEditValueProblem`).
     * Owner-written only. Not contestable, so it is not in `INTEGRATION_CONTEST_FIELDS`
     * and the contest CHECK does not change. Promote never writes it.
     */
    pricingUrl: text('pricing_url'),
    /**
     * The last time the row's holder changed its content (AECI-1614,
     * `lib/field-captions.ts`): an owner edit, a vendor create, an owner contest accept
     * or a public per-side link. Never "Looks right", promote or an AECi write. Cleared
     * when the row stops being the holder's. Plain `ADD COLUMN`, no CHECK.
     */
    vendorEditedAt: text('vendor_edited_at'),

    lastReviewedAt: lastReviewedAt(),
    maintainedBy: maintainedBy(),

    // ── Vendor ownership (AECI-1005 / ADR 0035) ─────────────────────────────
    // All three were added by `0044_…` as plain `ALTER TABLE … ADD COLUMN`, and
    // none of them may ever gain a table-level `check()` here: drizzle-kit
    // renders any CHECK change on this table as a DROP + recreate, and a
    // recreate's DROP fires `ON DELETE CASCADE` into `claims`, their
    // attestations and `integration_field_challenges` (`docs/migrations.md`
    // §3.3a). `origin`'s CHECK is a COLUMN constraint written by hand into
    // 0044 instead, which drizzle-kit cannot see; `migration-0044.spec.ts`
    // fails if a later recreate drops it.

    /**
     * When the owner took the row, by a claim (`POST /api/vendor/integrations/:id/claim`)
     * or an admin approval of an owner-unknown claim. NULL = not claimed.
     *
     * **The promote fence keys on this column, never on `maintained_by`**
     * (AECI-1003 decision 13). `maintained_by` flips to `'vendor'` whenever
     * either endpoint vendor attests, so it means "a vendor touched this", not
     * "a vendor owns this". Once set, promote writes nothing to the row
     * (`REVIEW_APP_PROMOTE_API.md` §4b). One path clears it: an AECi admin
     * accept of an `owner` contest that reassigns the row to a different vendor (or
     * to "neither"), because the new owner has not acted (`planAcceptWrites` in
     * `routes/admin-contests.ts`). Nothing else un-sets it, promote included.
     */
    claimedAt: text('claimed_at'),
    /**
     * Who created the row: `'aeci'` (promote, the default) or `'vendor'` (a
     * vendor create, AECI-1011, `routes/vendor-integration-create.ts`, which also
     * sets `claimed_at`). The ops tools treat a `'vendor'` row as vendor-held,
     * because such a row has no upstream record and every orphan detector would
     * otherwise call it stranded, and promote's `VENDOR_OWNED_TWIN` guard will not
     * insert a twin of one (`lib/integration-twins.ts`). Enforced by the
     * hand-written column CHECK in 0044.
     */
    origin: text('origin').notNull().default('aeci'),
    /**
     * When the row was retired (AECI-1010), or NULL while it is live. Written only by
     * the owner and admin retire routes (`routes/integration-retire-write.ts`, AECI-1046);
     * promote never writes it. Every count, Algolia id set and public read filters on it
     * through `lib/live-integration.ts` (`STAGE_1_5_SPEC.md` §13.5). Retired implies
     * vendor-held (claimed, or `origin = 'vendor'`), checked by the
     * `retired_integration_unclaimed` data-quality check rather than a CHECK constraint,
     * which would recreate this table.
     */
    retiredAt: text('retired_at'),
    /**
     * Who retired the row (AECI-1046): `'owner'` (the vendor owner, AECI-1010) or
     * `'aeci'` (an AECi admin, `routes/admin-integration-retire.ts`). NULL while
     * the row is live. Set with `retired_at` and cleared with it on restore. The
     * owner restore refuses an `'aeci'` retire; the admin restore refuses an
     * `'owner'` retire. A retired row with NULL here predates 0046 and reads as
     * `'owner'`, because AECI-1010 was the only retire path before it. Enforced
     * by the hand-written column CHECK in 0046, never in this file (a table-level
     * CHECK here would make drizzle-kit recreate the table).
     */
    retiredBy: text('retired_by'),
    /**
     * When an endpoint vendor's veto took this row off the public site (AECI-2042,
     * ruling 8 on AECI-2035), or NULL while no veto is in force. Only on a row whose
     * connector (`powered_by_product_id`) is a Sync Service. Denormalised from
     * `sync_service_pair_vetoes`: the veto, withdraw and lift batches set it to the
     * earliest open veto's `filed_at`, or NULL when none is open, in the same batch.
     * Every public read filters it through `lib/live-integration.ts`, beside
     * `retired_at`. Promote treats a vetoed row as vendor-held: it never writes it.
     * A plain ADD COLUMN with no CHECK, so `integrations` is not recreated.
     */
    vetoedAt: text('vetoed_at'),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    maintainedByCheck('integrations'),
    index('integrations_source_idx').on(t.sourceProductId),
    index('integrations_target_idx').on(t.targetProductId),
    index('integrations_mechanism_kind_idx').on(t.mechanismKind),
    index('integrations_updated_at_idx').on(t.updatedAt),
    index('integrations_built_by_idx')
      .on(t.builtByVendorId)
      .where(sql`"built_by_vendor_id" IS NOT NULL`),
    index('integrations_powered_by_idx')
      .on(t.poweredByProductId)
      .where(sql`"powered_by_product_id" IS NOT NULL`),
    // A CHECK change on D1 is a destructive table recreate, so every edit to this
    // list buys a hand-assembled migration. `integrator` (AECI-721, migration 0027)
    // is AECI-698's replacement for `partner`: an SI or consultancy built it.
    //
    // ── `iPaaS` STAYS. PERMANENTLY. (AECI-735) ─────────────────────────────────
    // It is not a legacy value waiting to drain. Three shipped predicates key off it:
    //
    //   1. `isConnectorPoweredEdge` (`lib/connector-powered.ts`), the AECI-705
    //      attestation gate. An `iPaaS` edge with a NULL `powered_by` is gated by
    //      this value alone, so dropping it asks endpoint vendors to confirm work
    //      an iPaaS did.
    //   2. `routeIntegrationLane` (`apps/web/.../connector-lane-grouping.ts`)
    //      clause (c), §13.2(c). It keeps those same edges off the "direct,
    //      first-party" lane.
    //   3. `MECHANISM_ORDER` (`apps/web/.../powered-hub-grouping.ts`), used as a
    //      FILTER, so a missing member drops edges from the hub silently.
    //
    // The population does not drain on its own. An edge cannot move to
    // `connector_evidenced_pairs` (`connector_product_id` is NOT NULL) while its
    // connector is unpromoted, and Convention-A self-references stay in
    // `integrations` by design. No replacement marker exists short of a new column.
    //
    // ── `partner` stays FOR NOW (AECI-735, blocked on AECI-712) ────────────────
    // AECI-712 is the upstream row-level re-key under AECI-698's rubric. Re-keying
    // here wholesale would invent the classification that rubric exists to prevent.
    // `toMechanismKind` is fail-loud, so narrowing the CHECK ahead of the re-key 500s
    // every read of a surviving row. That retirement is its own later recreate.
    check(
      'integrations_mechanism_kind_check',
      sql`"mechanism_kind" IN ('native', 'iPaaS', 'marketplace-app', 'api', 'webhook', 'partner', 'integrator')`,
    ),
    // ── AECI-921: the claim vocabulary, not a two-value one ───────────────────
    // `a_to_b` / `b_to_a` / `both`, anchored exactly as `claims.direction` is:
    // A = this row's `source_product_id`, B = its `target_product_id`. Identical
    // to `claims.direction`, `connector_pairs.direction` and
    // `connector_evidenced_pairs.direction`.
    //
    // A reverse flow must be expressible because upstream orders a row's endpoints
    // by WHO BUILT the connector. An edge whose builder is the data consumer (Power
    // BI reading BigQuery) would otherwise render backwards (AECI-920).
    //
    // Like the `mechanism_kind` list above, a CHECK change on D1 is a destructive
    // table recreate, so every edit to this line buys a hand-assembled migration.
    check('integrations_direction_check', sql`"direction" IN ('a_to_b', 'b_to_a', 'both')`),
    check('integrations_distinct_endpoints_check', sql`"source_product_id" <> "target_product_id"`),
  ],
);

/**
 * Where a delivered edge USED to sit (AECI-953 / `STAGE_1_5_SPEC.md` §7.2a).
 *
 * The pair page is keyed by two product SLUGS, not by the edge's id. So when a
 * promote re-points an endpoint, the row updates in place and keeps its id, but its
 * **URL moves**. The old URL then serves
 * 200 + `noindex` with no redirect: the indexed page decays over weeks and the new
 * one starts from nothing. This table is the record that lets the pair resolver 301
 * the old URL instead.
 *
 * ── THE KEY IS SLUGS, AND THAT IS AECI-991'S CORRECTION ────────────────────────
 *
 * It was keyed on two product-id FKs with `ON DELETE CASCADE`, which destroyed the
 * feature in the one case it was built for. A redirect is keyed on the thing it
 * points **away from**. A merge-then-retire (AECI-809) re-points every edge and
 * *then* retracts the old record, so the cascade deleted every move row and the
 * indexed pair URLs went to 404. Migration `0041` re-keys the table on the two slugs
 * and drops both foreign keys.
 *
 * A slug also outlives its row in the only sense that matters here: the URL is the
 * identity of a pair page, so a row that names two slugs is self-describing and can
 * still be read after either endpoint is gone. The `moved_at`/`integration_id` half
 * is unchanged.
 *
 * **A retired endpoint reaches a DIFFERENT mechanism.** This table answers "the edge
 * left this pair"; it does not answer "this product's slug retired". The second is
 * `slug_redirects` (§4.3b), which since AECI-991 also rewrites the pair route's path
 * prefix. Keeping the rows readable after a retraction is what stops the two from
 * silently overlapping — the move row stays true whatever happens to the products.
 *
 * ── WHY A TABLE AND NOT A COLUMN PAIR ON `integrations` ────────────────────────
 *
 *   1. **An edge can move twice, and a column pair keeps only the last hop.** The
 *      first URL then silently loses its redirect — which is precisely the equity
 *      this table exists to keep.
 *   2. **The lookup is keyed by the OLD pair**, so it wants its own two-column
 *      index. Putting that on `integrations` — the largest table and the one every
 *      read path touches — buys an index for a query that fires only on a pair page
 *      that resolved to nothing.
 *   3. **It is arm-agnostic.** The delivered tier spans `integrations` AND
 *      `connector_evidenced_pairs` (§13.1), so a column pair would have to be added
 *      to both and kept in lockstep across the AECI-888 cross-table move.
 *
 * ── ONLY THE `from` SIDE IS STORED, DELIBERATELY ───────────────────────────────
 *
 * There is no `moved_to` column. The destination is resolved at read time from the
 * edge's LIVE row, which makes three problems disappear rather than be handled:
 * a stored destination can go stale, a chain of moves needs following, and a 301
 * could point at a page that no longer holds the edge. A live read is none of those
 * — if the edge has since moved again the current row already says where, and if it
 * was deleted there is no row and no redirect.
 *
 * ── NO FOREIGN KEYS AT ALL ─────────────────────────────────────────────────────
 *
 * `integration_id` never had one: it names a row in either anchor table and no single
 * FK target exists. Since AECI-991 the two slug columns have none either, for the
 * reason above — an FK on a column whose whole premise is that the row may be gone
 * makes the row deletable exactly when it becomes useful. An orphan row is inert: the
 * read finds no live location and the resolver serves the ordinary empty pair.
 *
 * The two `from_product_*_slug` columns are stored in canonical **slug** order
 * (`from_product_a_slug < from_product_b_slug`, enforced by CHECK) so the lookup is
 * one equality pair rather than an orientation `OR`. Slugs are lowercase ASCII, so
 * SQLite's default `BINARY` collation is the correct comparison here and `NOCASE`
 * (AECI-825) is not wanted — this is an identity key, not a display ordering.
 */
export const integrationEndpointMoves = sqliteTable(
  'integration_endpoint_moves',
  {
    /** The edge's id — in `integrations` or `connector_evidenced_pairs`. No FK; see above. */
    integrationId: text('integration_id').notNull(),
    /** The alphabetically-first slug of the pair the edge left. No FK; see above. */
    fromProductASlug: text('from_product_a_slug').notNull(),
    /** The alphabetically-second slug of the pair the edge left. No FK; see above. */
    fromProductBSlug: text('from_product_b_slug').notNull(),
    movedAt: text('moved_at')
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    // One row per (edge, old pair). A re-promote that re-states the same move is a
    // no-op on the PK, which is what keeps the ingest's `INSERT OR IGNORE` honest.
    primaryKey({ columns: [t.integrationId, t.fromProductASlug, t.fromProductBSlug] }),
    index('integration_endpoint_moves_from_idx').on(t.fromProductASlug, t.fromProductBSlug),
    check(
      'integration_endpoint_moves_canonical_pair_check',
      sql`"from_product_a_slug" < "from_product_b_slug"`,
    ),
  ],
);

/**
 * Retired slug → surviving slug, for the 301 a detail resolver emits instead of a
 * 404 (AECI-978 / `STAGE_3_SPEC.md` §2.6 option B).
 *
 * The §6.2 slug-immutability default means a RENAME never breaks a URL — promote's
 * update branch reuses the existing slug. What it cannot cover is the row going
 * away: an N:1 consolidation (Autodesk Construction Cloud merging into Autodesk
 * Forma) or a vendor re-parenting (`bluebeam` into `nemetschek-group`) deletes the
 * row, and the indexed URL 404s with no successor.
 *
 * ── THIS IS READ ONLY ON THE NOT-FOUND BRANCH ─────────────────────────────────
 *
 * §2.6 specifies it that way and the reason is a correctness one, not a performance
 * one: a live row must always beat a redirect. A slug that is mapped here AND has a
 * row in `products` renders its page, because the resolver never reaches the lookup.
 * That is what makes the map safe to deploy AHEAD of the data op that retires the
 * row — exactly how the two hardcoded 301s it replaces were deployed — leaving no
 * window where the URL 404s and none where it redirects a live page away.
 *
 * ── NO FOREIGN KEYS, ON PURPOSE ───────────────────────────────────────────────
 *
 * Neither slug is an FK. `from_slug` names a row that is expected to be gone, which
 * is the entire premise; an FK there would make a row insertable only while it is
 * useless and undeletable once it matters. `to_slug` is not an FK either, because
 * the slugs live in six different tables (`products`, `vendors` and, since AECI-979,
 * the four taxonomy tables) and `entity` is what says which — SQLite has no
 * polymorphic FK. A `to_slug` that resolves to nothing
 * 301s the reader onto a 404, which is worse than a 404 but is an operator error
 * this schema cannot prevent; the seeded rows are verified by hand.
 *
 * ── `entity` ADMITS ONLY WHAT IS WIRED ────────────────────────────────────────
 *
 * `product` and `vendor` — the two routes built on `createDetailResolver` — and,
 * since AECI-979, the four taxonomy kinds `category` | `audience` | `phase` |
 * `trade`, read by the taxonomy browse resolver on its own not-found branch. Each
 * value is admitted only because a resolver reads it: a kind with no reader would
 * let an operator seed a row that silently does nothing. The AECI-979 widening was
 * a table recreate (`0112`), cheap and safe here because the table has no cascade
 * children and holds a handful of rows. (`apps/api/src/test/d1.spec.ts` is what
 * watches for a child appearing.)
 */
export const slugRedirects = sqliteTable(
  'slug_redirects',
  {
    /** Which route the slugs belong to: `product` | `vendor` (detail) or
     *  `category` | `audience` | `phase` | `trade` (taxonomy browse, AECI-979). */
    entity: text('entity').notNull(),
    /** The retired slug, as it appears in the URL path. */
    fromSlug: text('from_slug').notNull(),
    /** The surviving slug to 301 to. Resolved through a chain; see `lib/slug-redirect.ts`. */
    toSlug: text('to_slug').notNull(),
    /** Operator prose: why this slug retired. Not rendered anywhere. */
    reason: text('reason'),
    createdAt: text('created_at')
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    // One destination per retired slug per entity kind. The PK is also the lookup
    // index — `(entity, from_slug)` is exactly the resolver's equality pair — so no
    // separate index is declared.
    primaryKey({ columns: [t.entity, t.fromSlug] }),
    check(
      'slug_redirects_entity_check',
      sql`"entity" IN ('product', 'vendor', 'category', 'audience', 'phase', 'trade')`,
    ),
    // A self-redirect is an infinite loop at the edge. The chain walker guards
    // cycles too, but this is the one that cannot be forgotten.
    check('slug_redirects_distinct_check', sql`"from_slug" <> "to_slug"`),
  ],
);

// ===========================================================================
// Taxonomy (§5)
// ===========================================================================

export const taxonomyCategories = sqliteTable(
  'taxonomy_categories',
  {
    id: uuidPk(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    displayOrder: integer('display_order'),
    // AECI-2257: stored counts, recomputed whole-table in every catalog writer's batch
    // (`@aeci/shared/taxonomy-counts`). Derived, so no audit row (ADR 0022).
    productCount: integer('product_count').notNull().default(0),
    integrationCount: integer('integration_count').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('taxonomy_categories_slug_key').on(t.slug)],
);

export const taxonomyAudiences = sqliteTable(
  'taxonomy_audiences',
  {
    id: uuidPk(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    displayOrder: integer('display_order'),
    // AECI-2257: stored counts, recomputed whole-table in every catalog writer's batch
    // (`@aeci/shared/taxonomy-counts`). Derived, so no audit row (ADR 0022).
    productCount: integer('product_count').notNull().default(0),
    integrationCount: integer('integration_count').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('taxonomy_audiences_slug_key').on(t.slug)],
);

export const taxonomyPhases = sqliteTable(
  'taxonomy_phases',
  {
    id: uuidPk(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    displayOrder: integer('display_order'),
    // AECI-2257: stored counts, recomputed whole-table in every catalog writer's batch
    // (`@aeci/shared/taxonomy-counts`). Derived, so no audit row (ADR 0022).
    productCount: integer('product_count').notNull().default(0),
    integrationCount: integer('integration_count').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('taxonomy_phases_slug_key').on(t.slug)],
);

// `trade` controlled vocabulary — the FOURTH taxonomy facet (STAGE_1_SPEC.md §5.5a,
// AECI-538/540): "what work does the company sell?". Mirrors `taxonomyPhases` and adds
// `aliases` exactly as `taxonomyDataObjects` does. Two deliberate divergences from its
// three sibling facets, both from docs/TRADES_VOCABULARY.md:
//   - `description` is NOT NULL: `/trades/:slug` ships as an SEO landing page, so copy
//     is part of the contract. The siblings' descriptions are populated too, but their
//     column stays NULLABLE. Only the constraint differs.
//   - `aliases` is dual-purpose (§4): the promote resolver matches an incoming trade
//     find-only by slug → name → alias (AECI-542, never find-or-create), AND AECI-545
//     flattens them into a searchable-only `trade_aliases` Algolia attribute so
//     "blacktop"/"glazier" reach the right products. It never drives ranking.
// Closed 34-term list; seeded from `apps/api/seed/trades.sql` (UUIDv5-by-slug,
// idempotent upsert, never deletes).
export const taxonomyTrades = sqliteTable(
  'taxonomy_trades',
  {
    id: uuidPk(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull(),
    displayOrder: integer('display_order'),
    aliases: text('aliases', { mode: 'json' }).$type<string[]>(),
    // AECI-2257: stored counts, recomputed whole-table in every catalog writer's batch
    // (`@aeci/shared/taxonomy-counts`). Derived, so no audit row (ADR 0022).
    productCount: integer('product_count').notNull().default(0),
    integrationCount: integer('integration_count').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('taxonomy_trades_slug_key').on(t.slug)],
);

// `data_object` controlled vocabulary (Stage 1.5 — STAGE_1_5_SPEC.md §6.1). Mirrors
// `taxonomyCategories` and adds `aliases`: resolver metadata (JSON array of alternate
// names) the promote ingest matches a claim's `dataObject` against, find-only by slug
// then alias (§6.2, AECI-297). Closed 33-term list; seeded from
// `apps/api/seed/data-objects.sql` (UUIDv5-by-slug, idempotent upsert).
export const taxonomyDataObjects = sqliteTable(
  'taxonomy_data_objects',
  {
    id: uuidPk(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    displayOrder: integer('display_order'),
    aliases: text('aliases', { mode: 'json' }).$type<string[]>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('taxonomy_data_objects_slug_key').on(t.slug)],
);

// ===========================================================================
// Product versions (Stage 2 migration 2 — STAGE_2_ATTESTATIONS_SPEC.md §8 /
// AECI-607). Declared BEFORE `attestations` because that table's version-stamp
// FKs reference it.
// ===========================================================================

// A release of one product, as the vendor names it. The entity AECI-303's
// "source-version × target-version" diff needs and that the dormant
// `attestations.introduced_at` / `deprecated_at` ISO dates cannot stand in for:
// dates cannot answer "what flowed between Procore 2026.1 and BIM 360 v5".
//
// `sort_key` is the load-bearing column and it is NOT optional (§8.2). Version
// labels do not sort lexically — `'2026.10' < '2026.9'` as strings, and
// `'v10' < 'v9'` — so every ordering, every before/after comparison in §9, and
// the "latest" default key off this INTEGER, never off `label` and never off the
// nullable `released_at`. `@aeci/shared/version-sort` owns the derivation
// (`deriveVersionSortKey`) and the comparator; the write API derives on create
// and accepts an explicit override for labels the packer cannot read.
//
// **Authority (§8.2).** A version stamped by an attestation always belongs to the
// ATTESTING SIDE'S OWN endpoint product — a `vendor_a` attestation stamps
// versions of product A. That keeps versioning inside the same boundary as §2.1,
// so no vendor can assert anything about the counterparty's release history. The
// FK alone cannot express it; the §5 write path enforces it through
// `resolveAttestationSlots` (`lib/attestation-authority.ts`).
//
// Vendor-authored only at launch: promote does not ingest versions (§8.3 / §11).
export const productVersions = sqliteTable(
  'product_versions',
  {
    id: uuidPk(),
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    label: text('label').notNull(),
    releasedAt: text('released_at'),
    sunsetAt: text('sunset_at'),
    sortKey: integer('sort_key').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // Label identity within a product. Two products may both ship a `v5.2`.
    uniqueIndex('product_versions_label_key').on(t.productId, t.label),
    // The ordered read (§8.2). Product-id lookups ride the leftmost prefix of
    // either index; this one also serves the ORDER BY.
    index('product_versions_order_idx').on(t.productId, t.sortKey),
  ],
);

// ===========================================================================
// Claims & attestations (Stage 1.5 — STAGE_1_5_SPEC.md §3 / §6.1;
// provenance + authority added by Stage 2 migration 1 —
// STAGE_2_ATTESTATIONS_SPEC.md §2 / AECI-603)
// ===========================================================================

// A claim asserts a `data_object` flows in a `direction` through one MECHANISM row —
// the mechanism row is the anchor (§3.1, ADR 0018). `direction` is stored relative to
// the row's own endpoints (§3.2): A = source_product on `integrations`, but A = the
// lower id (`product_a_id`) on `connector_evidenced_pairs`, so promote flips a claim
// (and its vendor slots) whose source is B there — `lib/claim-frame.ts`, AECI-996. The unique
// `(anchor_id, data_object_id, direction)` index is the claim's immutable identity AND
// the promote-ingest upsert target (§6.2).
//
// ── THE ANCHOR IS POLYMORPHIC SINCE AECI-721 (ADR 0018, amended) ────────────────
// "The mechanism row" now means a row of EITHER delivered-tier table: `integrations`
// for an accountable-party edge, `connector_evidenced_pairs` for one an iPaaS
// delivers (`STAGE_1_5_SPEC.md` §13.1). Both anchor columns are nullable, exactly one
// is set (`claims_anchor_check`), and `anchor_id` is a STORED generated column holding
// whichever it is.
//
// The generated column is load-bearing, not sugar. Put a nullable `integration_id`
// straight into `claims_identity_key` and the index stops working for the moved rows:
// SQLite treats NULLs as DISTINCT, so two claims differing only in a NULL anchor would
// both be accepted and the identity that ADR 0018 calls immutable would silently stop
// being unique. Coalescing into one non-null column before indexing is what preserves it.
//
// The migration passes each moved edge's `integrations.id` VERBATIM as the evidenced
// pair's id, so `anchor_id` keeps the same value across the move. Claims re-home
// without their stored identity changing, and every existing `audit_log` row,
// PostHog log line and attestation keeps resolving.
//
// `origin` + `created_by_vendor_id` are the Stage 2 provenance pair
// (STAGE_2_ATTESTATIONS_SPEC.md §2.2). They exist for WRITE ARBITRATION — promote
// replaces AECi curation without touching vendor-created rows (§3) — and for the AECi
// ops view. Provenance is deliberately NOT a reader-facing trust badge: a
// vendor-created claim renders through the same agreement states as an AECi-seeded one.
// One exception gates VISIBILITY, never a label (AECI-1314): a vendor-created claim
// with no live AECi seed and no live affirming vendor vote is withheld from public
// reads (`isClaimPubliclyBacked` in @aeci/shared). Nobody stands behind it any more.
// The biconditional `origin = 'vendor' ⟺ created_by_vendor_id IS NOT NULL` is a
// two-column invariant enforced in ONE place in application code
// (`lib/attestation-authority.ts`), not by a DB CHECK.
export const claims = sqliteTable(
  'claims',
  {
    id: uuidPk(),
    // Nullable since AECI-721 — see the header. Cascade is retained on BOTH anchors:
    // the AECI-627 freshness cursor leans on it. (`retract-product.ts` deletes claims
    // explicitly since AECI-687, so it no longer depends on the cascade.)
    integrationId: text('integration_id').references(() => integrations.id, {
      onDelete: 'cascade',
    }),
    connectorEvidencedPairId: text('connector_evidenced_pair_id').references(
      () => connectorEvidencedPairs.id,
      { onDelete: 'cascade' },
    ),
    /**
     * The REACH anchor (AECI-891). Operator ruling 2026-09-13: a claim belongs on a
     * reached pair, so AECi stores it there rather than dropping it when I24 retires the
     * delivered row that used to carry it.
     *
     * This is the one anchor whose target asserts NO delivery. `connector_pairs` is the
     * reachable tier (§9a.5); a claim here says "this data object flows if you join these
     * two through this connector", not "somebody built it". Do not read the three anchors
     * as interchangeable when rendering — the delivered two carry a built integration and
     * this one does not.
     *
     * Cascade, like its two siblings, which is what keeps `claims_anchor_check` a DB CHECK
     * rather than an application rule: no anchor is ever nulled out from under a row.
     */
    connectorPairId: text('connector_pair_id').references(() => connectorPairs.id, {
      onDelete: 'cascade',
    }),
    dataObjectId: text('data_object_id')
      .notNull()
      .references(() => taxonomyDataObjects.id, { onDelete: 'restrict' }),
    direction: text('direction').notNull(),
    origin: text('origin').notNull().default('aeci'),
    // SET NULL, not cascade: losing the vendor row must not silently delete the claim.
    // The claim survives as an orphan for AECi to re-curate.
    createdByVendorId: text('created_by_vendor_id').references(() => vendors.id, {
      onDelete: 'set null',
    }),
    /**
     * Whichever anchor is set — the claim's identity column (see the header).
     * Generated rather than written so it can never disagree with the three FKs it
     * derives from; there is no code path that could set it wrongly. The three id spaces
     * cannot collide: `connector_pairs.id` is a review record id, the other two are UUIDs.
     */
    anchorId: text('anchor_id').generatedAlwaysAs(
      sql`coalesce("integration_id", "connector_evidenced_pair_id", "connector_pair_id")`,
      { mode: 'stored' },
    ),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // STORED, not virtual: a virtual generated column cannot be the leading column of a
    // usable index on every SQLite build, and this one carries the identity key.
    // It is also why `claims` can only ever be RECREATED, never `ALTER TABLE ADD COLUMN`ed
    // into this shape — SQLite refuses to add a STORED generated column.
    uniqueIndex('claims_identity_key').on(t.anchorId, t.dataObjectId, t.direction),
    // Pair-page read by data object (§8). The leftmost prefix of `claims_identity_key`
    // serves only `anchor_id` lookups (`ownership-sync.ts`, the vendor attestation and
    // checklist reads, AECI-1484). The relations join on the raw FK columns, and SQLite
    // does not map `integration_id = ?` onto the generated column, so the three raw FK
    // columns each get their own partial index below (AECI-1482).
    index('claims_data_object_idx').on(t.dataObjectId),
    // Serves the `integrations -> claims` relation (product detail, pair page, vendor
    // integrations list) and the admin `NOT EXISTS claims` coverage sample.
    index('claims_integration_idx')
      .on(t.integrationId)
      .where(sql`"integration_id" IS NOT NULL`),
    // Serves the `connector_evidenced_pairs -> claims` relation and promote's cross-table move.
    index('claims_evidenced_pair_idx')
      .on(t.connectorEvidencedPairId)
      .where(sql`"connector_evidenced_pair_id" IS NOT NULL`),
    // Serves the `connector_pairs -> claims` relation (reach-anchored claims, AECI-891).
    index('claims_connector_pair_idx')
      .on(t.connectorPairId)
      .where(sql`"connector_pair_id" IS NOT NULL`),
    check('claims_direction_check', sql`"direction" IN ('a_to_b', 'b_to_a', 'both')`),
    check('claims_origin_check', sql`"origin" IN ('aeci', 'vendor')`),
    // Exactly one anchor. Unlike the `origin`/`created_by_vendor_id` biconditional next
    // door — and unlike `connector_stub_mappings`' two-column rule — this one IS a DB
    // CHECK, because neither anchor is ever nulled by an `ON DELETE SET NULL`: both
    // cascade, so the row disappears with its anchor rather than being re-evaluated
    // against it. Nothing can make this CHECK fail an unrelated delete.
    // AECI-891 made it three arms, so `<>` no longer expresses it: `a <> b <> c` parses as
    // `(a <> b) <> c` and is TRUE for all three set. Summing the three booleans is the
    // only form that says exactly one.
    check(
      'claims_anchor_check',
      sql`(("integration_id" IS NOT NULL) + ("connector_evidenced_pair_id" IS NOT NULL) + ("connector_pair_id" IS NOT NULL)) = 1`,
    ),
  ],
);

// An attestation records who affirms a claim (§3.3). Agreement is computed from the
// attestation set, never stored (§3.4, `packages/shared/src/agreement.ts`).
//
// `vendor_a` / `vendor_b` stopped being dormant with the Stage 2 attestations epic
// (AECI-514): which slot a caller may write is derived from product ownership in
// `product_vendors`, never from the request — `lib/attestation-authority.ts` is the
// single implementation of that rule (STAGE_2_ATTESTATIONS_SPEC.md §2.1).
// `attested_by_vendor_id` records WHICH vendor identity filled the slot, because
// `confirmed` requires two DISTINCT identities (§4) — one company owning both endpoints
// of an integration must never render as bilateral agreement.
//
// Two lifecycle columns that are easy to conflate and must not be:
//   - `introduced_at` / `deprecated_at` are VERSION STAMPS (§3.3) — "this flow existed
//     from v4 until v6". They say nothing about whether the attestation still stands.
//   - `retracted_at` is SUPERSESSION — the vendor withdrew or replaced its assertion.
// Supersession is retract-then-insert, never UPDATE, so the history stays append-only
// for the §9 timeline. Only `retracted_at` may gate the read path.
//
// `introduced_version_id` / `deprecated_version_id` (Stage 2 migration 2, §8.2) are the
// PRECISE form of those version stamps, and they sit ALONGSIDE the ISO dates rather than
// replacing them: the dates stay the coarse fallback for claims carrying no version data,
// which is every claim promote has ever written. The referenced version must belong to the
// attesting side's own endpoint product — see the `productVersions` header.

export const attestations = sqliteTable(
  'attestations',
  {
    id: uuidPk(),
    claimId: text('claim_id')
      .notNull()
      .references(() => claims.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    asserted: integer('asserted', { mode: 'boolean' }).notNull().default(true),
    introducedAt: text('introduced_at'),
    deprecatedAt: text('deprecated_at'),
    // SET NULL, not cascade: deleting a version must degrade the stamp to "no
    // version data" (the row falls back to the ISO dates), never delete the
    // vendor's assertion.
    introducedVersionId: text('introduced_version_id').references(() => productVersions.id, {
      onDelete: 'set null',
    }),
    deprecatedVersionId: text('deprecated_version_id').references(() => productVersions.id, {
      onDelete: 'set null',
    }),
    retractedAt: text('retracted_at'),
    // SET NULL rather than cascade — see the claims note; the historical assertion
    // survives for the §9 timeline even if the vendor row goes away.
    attestedByVendorId: text('attested_by_vendor_id').references(() => vendors.id, {
      onDelete: 'set null',
    }),
    note: text('note'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // One LIVE attestation per slot (§2.1). Partial so retract-then-insert works: any
    // number of retracted rows may share a slot, exactly one non-retracted row may.
    // This is what makes last-write-wins explicit when two accounts on the same vendor
    // target the same slot, instead of silently accumulating duplicate votes.
    uniqueIndex('attestations_slot_key')
      .on(t.claimId, t.source)
      .where(sql`"retracted_at" IS NULL`),
    // Live attestations for a claim (the §8 read). Predicated on `retracted_at`, NOT on
    // the `deprecated_at` version stamp — a vendor recording that a flow was deprecated
    // in v6 must not make the attestation vanish from the read path (AECI-303 reads it).
    index('attestations_active_idx')
      .on(t.claimId)
      .where(sql`"retracted_at" IS NULL`),
    // NON-partial on purpose (AECI-1482): serves the reads that must see retracted rows,
    // the vendor poll's MAX(updated_at) join, the pair timeline and the conflict replay.
    index('attestations_claim_idx').on(t.claimId, t.updatedAt),
    check('attestations_source_check', sql`"source" IN ('aeci', 'vendor_a', 'vendor_b')`),
  ],
);

// The OWNER's answer on a data flow of a Sync Service pair (AECI-2039, ruling 4 on
// AECI-2035, `STAGE_2_ATTESTATIONS_SPEC.md` §14.10). A Sync Service runs both sides of
// its pairs, so the pair's owner confirms or removes the flows on it.
//
// ── WHY A TABLE OF ITS OWN, NOT A FOURTH `attestations.source` ─────────────────
// `attestations_source_check` is a CHECK, and changing a CHECK on D1 recreates the
// table, which fires `ON DELETE CASCADE` from its children (`docs/migrations.md` §0).
// Writing the owner's answer into the `aeci` slot would say AEC Integrations said it,
// and `vendor_a` / `vendor_b` speak for an endpoint vendor. So the answer lives here.
// Every reader that does not know this table keeps reading `attestations` exactly as
// before, and fails safe: a flow the owner confirmed reads "Listed by AEC
// Integrations", and a flow the owner added is withheld (`isClaimPubliclyBacked`).
//
// One LIVE row per claim (`claim_owner_answers_live_key`). Supersession is
// retract-then-insert, never UPDATE, as on `attestations`. An answer counts only while
// `vendor_id` is the anchor row's `built_by_vendor_id`, the row is claimed, and the
// connector product is a Sync Service (`lib/owner-flows.ts`). An answer from an old
// owner therefore never speaks for a new one.
export const claimOwnerAnswers = sqliteTable(
  'claim_owner_answers',
  {
    id: uuidPk(),
    claimId: text('claim_id')
      .notNull()
      .references(() => claims.id, { onDelete: 'cascade' }),
    // SET NULL, as on `attestations.attested_by_vendor_id`: losing the vendor row must
    // not delete the history. A NULL vendor matches no owner, so the answer stops counting.
    vendorId: text('vendor_id').references(() => vendors.id, { onDelete: 'set null' }),
    /** `true` confirms the flow. `false` removes it from public reads. */
    asserted: integer('asserted', { mode: 'boolean' }).notNull(),
    retractedAt: text('retracted_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('claim_owner_answers_live_key')
      .on(t.claimId)
      .where(sql`"retracted_at" IS NULL`),
    index('claim_owner_answers_claim_idx').on(t.claimId, t.updatedAt),
  ],
);

// AECi's correction of ONE data flow on a claimed Sync Service pair (AECI-2139,
// `STAGE_2_ATTESTATIONS_SPEC.md` §14.10). The owner maintains those flows, but AECi
// still corrects one that a verifiable public source shows is wrong. The rest of the
// integration stays listed.
//
// ── WHY A TABLE OF ITS OWN ──────────────────────────────────────────────────
// `claim_owner_answers` cannot hold it: an answer counts only while its vendor is the
// row's owner (`lib/owner-flows.ts`), and this is AECi's finding, not the owner's. A
// new `claims.origin` or `attestations.source` value would be a CHECK change on a
// cascade parent (`docs/migrations.md` §0). So the correction lives here, with no CHECK.
//
// A live row (`retracted_at IS NULL`) withholds `claim_id` from every public read,
// whoever owns the row and whatever the owner answered. The read paths append one
// in-memory entry, `source = AECI_CORRECTION_SOURCE`, to the claim's attestations
// (`withOwnerVote`), and `isClaimPubliclyBacked` returns false on it. A direction
// correction also names the right-direction claim in `replacement_claim_id`. That claim
// is an ordinary public claim, so the owner may still answer it. One LIVE row per claim
// (`claim_aeci_corrections_live_key`). An admin lift stamps `retracted_*`, never DELETE.
export const claimAeciCorrections = sqliteTable(
  'claim_aeci_corrections',
  {
    id: uuidPk(),
    claimId: text('claim_id')
      .notNull()
      .references(() => claims.id, { onDelete: 'cascade' }),
    /** The corrected-direction claim, or NULL for a removal. */
    replacementClaimId: text('replacement_claim_id').references(() => claims.id, {
      onDelete: 'set null',
    }),
    /** Shown to the owner (`reasonVisibility: 'vendor'`). */
    reason: text('reason').notNull(),
    /** Never shown to a vendor. */
    internalNote: text('internal_note'),
    /** The verifiable public source. Required by `AdminCorrectFlowSchema`. No CHECK. */
    sourceUrl: text('source_url').notNull(),
    createdBy: text('created_by').references(() => profiles.id, { onDelete: 'set null' }),
    retractedAt: text('retracted_at'),
    retractedBy: text('retracted_by').references(() => profiles.id, { onDelete: 'set null' }),
    /** Shown to the owner, like `reason`. */
    retractedReason: text('retracted_reason'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('claim_aeci_corrections_live_key')
      .on(t.claimId)
      .where(sql`"retracted_at" IS NULL`),
    index('claim_aeci_corrections_claim_idx').on(t.claimId, t.updatedAt),
  ],
);

// ===========================================================================
// Endpoint rights on a Sync Service pair (AECI-2042, rulings 8 to 10 on AECI-2035,
// `STAGE_2_VENDOR_PORTAL_SPEC.md` §11e)
// ===========================================================================

// One row per veto an endpoint vendor files on a pair a Sync Service delivers. The pair
// key (connector, A, B) is stored with it, so the veto keeps blocking a re-create of
// the same pair even if the row it was filed on is later deleted: the anchor FKs are
// SET NULL, not CASCADE. An open veto (`ended_at IS NULL`) hides the row through the
// denormalised `vetoed_at` on the anchor. One open veto per vendor per pair key.
export const syncServicePairVetoes = sqliteTable(
  'sync_service_pair_vetoes',
  {
    id: uuidPk(),
    integrationId: text('integration_id').references(() => integrations.id, {
      onDelete: 'set null',
    }),
    evidencedPairId: text('evidenced_pair_id').references(() => connectorEvidencedPairs.id, {
      onDelete: 'set null',
    }),
    connectorProductId: text('connector_product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    /** The pair key in canonical order: `product_a_id < product_b_id`. */
    productAId: text('product_a_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    productBId: text('product_b_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    /** The vetoing endpoint vendor. SET NULL keeps the veto in force: only a withdraw
     *  or an AECi lift ends one. */
    vendorId: text('vendor_id').references(() => vendors.id, { onDelete: 'set null' }),
    /** The vendor's name at filing, so the owner's notice survives a vendor delete. */
    vendorName: text('vendor_name'),
    /** The text on record. Since AECI-2192 (0135) it is the English label of
     *  `reason_code`; on an older row it is the vendor's own words. */
    reason: text('reason').notNull(),
    /** AECI-2192 (ruling 66): the fixed reason, one of `REMOVAL_REASON_CODES`. NULL on a
     *  row filed before the fixed list. A plain ADD COLUMN with no CHECK: Zod validates. */
    reasonCode: text('reason_code', {
      enum: ['not_supported', 'not_authorised', 'no_longer_work_with'],
    }),
    filedBy: text('filed_by').references(() => profiles.id, { onDelete: 'set null' }),
    filedAt: text('filed_at').notNull(),
    /** NULL while in force. */
    endedAt: text('ended_at'),
    /** `withdrawn` (the vetoing vendor) or `lifted` (an AECi admin). */
    endedHow: text('ended_how'),
    endedBy: text('ended_by').references(() => profiles.id, { onDelete: 'set null' }),
    /** The admin's required note on a lift. */
    endNote: text('end_note'),
    /** AECI-2192: why AECi ended it, one of `REMOVAL_END_REASONS`. NULL on a withdraw and
     *  on a lift before 0135. A plain ADD COLUMN with no CHECK. */
    endReason: text('end_reason', {
      enum: [
        'unauthorised_account',
        'wrong_product',
        'reason_plainly_false',
        'claim_ended_or_suspended',
        'law_requires',
      ],
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      'sync_service_pair_vetoes_anchor_check',
      sql`("integration_id" IS NULL) OR ("evidenced_pair_id" IS NULL)`,
    ),
    check('sync_service_pair_vetoes_order_check', sql`"product_a_id" < "product_b_id"`),
    check(
      'sync_service_pair_vetoes_ended_how_check',
      sql`"ended_how" IS NULL OR "ended_how" IN ('withdrawn', 'lifted')`,
    ),
    uniqueIndex('sync_service_pair_vetoes_open_key')
      .on(t.connectorProductId, t.productAId, t.productBId, t.vendorId)
      .where(sql`"ended_at" IS NULL`),
    index('sync_service_pair_vetoes_key_idx').on(t.connectorProductId, t.productAId, t.productBId),
    index('sync_service_pair_vetoes_integration_idx').on(t.integrationId),
    index('sync_service_pair_vetoes_pair_idx').on(t.evidencedPairId),
    index('sync_service_pair_vetoes_vendor_idx').on(t.vendorId, t.updatedAt),
  ],
);

// AECI-2192 (ruling 66 on AECI-2035, after counsel's Q73 and Q74): the Sync Service's
// objection to a removal. One ground of three, an explanation, and for
// `reason_plainly_false` a link to the removing vendor's own public material. AECi
// decides it: an accept ends the removal (the veto's `end_reason` is the ground), a
// decline leaves it standing. A removal that ends another way closes an open objection
// in the same batch (`closed`). One open objection per removal, by the partial unique
// index. A new table, so its CHECKs are safe (`docs/migrations.md` §0). Nothing public
// reads it.
export const syncServiceVetoObjections = sqliteTable(
  'sync_service_veto_objections',
  {
    id: uuidPk(),
    vetoId: text('veto_id')
      .notNull()
      .references(() => syncServicePairVetoes.id, { onDelete: 'cascade' }),
    /** The objecting vendor (an owner of a row on the key, or the Sync Service's vendor).
     *  SET NULL keeps the record when the vendor is deleted. */
    vendorId: text('vendor_id').references(() => vendors.id, { onDelete: 'set null' }),
    vendorName: text('vendor_name'),
    ground: text('ground', {
      enum: ['unauthorised_account', 'wrong_product', 'reason_plainly_false'],
    }).notNull(),
    explanation: text('explanation').notNull(),
    sourceUrl: text('source_url'),
    filedBy: text('filed_by').references(() => profiles.id, { onDelete: 'set null' }),
    status: text('status', { enum: ['open', 'accepted', 'declined', 'closed'] })
      .notNull()
      .default('open'),
    decisionNote: text('decision_note'),
    decidedBy: text('decided_by').references(() => profiles.id, { onDelete: 'set null' }),
    decidedAt: text('decided_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      'sync_service_veto_objections_ground_check',
      sql`"ground" IN ('unauthorised_account', 'wrong_product', 'reason_plainly_false')`,
    ),
    check(
      'sync_service_veto_objections_status_check',
      sql`"status" IN ('open', 'accepted', 'declined', 'closed')`,
    ),
    check(
      'sync_service_veto_objections_source_check',
      sql`"ground" <> 'reason_plainly_false' OR "source_url" IS NOT NULL`,
    ),
    uniqueIndex('sync_service_veto_objections_open_key')
      .on(t.vetoId)
      .where(sql`"status" = 'open'`),
    index('sync_service_veto_objections_veto_idx').on(t.vetoId, t.createdAt),
    index('sync_service_veto_objections_status_idx').on(t.status, t.createdAt),
  ],
);

// The two contests an endpoint vendor files on a Sync Service pair that the field
// contest table cannot hold without changing its `field` CHECK (a recreate):
// `existence` ("this does not exist or is no longer offered", always decided by AECi,
// ruling 9) and `data_flow` (one flow is wrong, decided by the owner of a claimed pair,
// ruling 10). The decision and protest columns follow `integration_field_challenges`.
// Nothing public reads this table.
export const syncServicePairContests = sqliteTable(
  'sync_service_pair_contests',
  {
    id: uuidPk(),
    kind: text('kind').notNull(),
    integrationId: text('integration_id').references(() => integrations.id, {
      onDelete: 'cascade',
    }),
    evidencedPairId: text('evidenced_pair_id').references(() => connectorEvidencedPairs.id, {
      onDelete: 'cascade',
    }),
    /** The flow a `data_flow` contest names. NULL on `existence`. */
    claimId: text('claim_id').references(() => claims.id, { onDelete: 'cascade' }),
    /** The flow's stored direction at submit (`a_to_b` | `b_to_a` | `both`). */
    currentDirection: text('current_direction'),
    /** The stored direction the submitter proposes, or NULL for "remove this flow". */
    proposedDirection: text('proposed_direction'),
    reason: text('reason').notNull(),
    submitterVendorId: text('submitter_vendor_id')
      .notNull()
      .references(() => vendors.id, { onDelete: 'cascade' }),
    submittedBy: text('submitted_by').references(() => profiles.id, { onDelete: 'set null' }),
    /** Frozen at submit: `owner` or `aeci`. */
    routedTo: text('routed_to').notNull(),
    ownerVendorId: text('owner_vendor_id').references(() => vendors.id, { onDelete: 'set null' }),
    status: text('status').notNull().default('open'),
    decisionNote: text('decision_note'),
    decidedBy: text('decided_by').references(() => profiles.id, { onDelete: 'set null' }),
    decidedAt: text('decided_at'),
    /** What an accept did: `retired`, `upstream-only`, `flow-removed`, `flow-redirected`. */
    acceptMode: text('accept_mode'),
    protestStatus: text('protest_status'),
    protestBasis: text('protest_basis'),
    protestReason: text('protest_reason'),
    protestedBy: text('protested_by').references(() => profiles.id, { onDelete: 'set null' }),
    protestedAt: text('protested_at'),
    protestDecisionNote: text('protest_decision_note'),
    protestDecidedBy: text('protest_decided_by').references(() => profiles.id, {
      onDelete: 'set null',
    }),
    protestDecidedAt: text('protest_decided_at'),
    /** A JSON array of up to three `http(s)` URLs (AECI-2110, §11b.12.5's rule). */
    protestEvidence: text('protest_evidence'),
    /** `protested_at + 14 days`, stored so a later constant change moves no deadline. */
    protestReplyDueAt: text('protest_reply_due_at'),
    /** The owner's one reply (AECI-2110). */
    protestReply: text('protest_reply'),
    protestReplyEvidence: text('protest_reply_evidence'),
    protestRepliedBy: text('protest_replied_by').references(() => profiles.id, {
      onDelete: 'set null',
    }),
    protestRepliedAt: text('protest_replied_at'),
    /** The report's `correction_request` workflow instance (AECI-2110). */
    workflowId: text('workflow_id').references(() => workflowInstances.id, {
      onDelete: 'set null',
    }),
    /** The protest's own `correction_request` instance, as §11b.12.7. */
    protestWorkflowId: text('protest_workflow_id').references(() => workflowInstances.id, {
      onDelete: 'set null',
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      'sync_service_pair_contests_anchor_check',
      sql`(("integration_id" IS NOT NULL) + ("evidenced_pair_id" IS NOT NULL)) = 1`,
    ),
    check('sync_service_pair_contests_kind_check', sql`"kind" IN ('existence', 'data_flow')`),
    check(
      'sync_service_pair_contests_claim_check',
      sql`("kind" = 'data_flow') = ("claim_id" IS NOT NULL)`,
    ),
    check(
      'sync_service_pair_contests_direction_check',
      sql`"proposed_direction" IS NULL OR "proposed_direction" IN ('a_to_b', 'b_to_a', 'both')`,
    ),
    check('sync_service_pair_contests_routed_check', sql`"routed_to" IN ('owner', 'aeci')`),
    check(
      'sync_service_pair_contests_status_check',
      sql`"status" IN ('open', 'accepted', 'declined', 'withdrawn')`,
    ),
    check(
      'sync_service_pair_contests_protest_status_check',
      sql`"protest_status" IS NULL OR "protest_status" IN ('open', 'upheld', 'rejected', 'withdrawn')`,
    ),
    check(
      'sync_service_pair_contests_protest_basis_check',
      sql`"protest_basis" IS NULL OR "protest_basis" IN ('declined', 'silence')`,
    ),
    // No partial unique index for "one open contest per submitter, kind and target":
    // two of its columns are NULL on most rows, and SQLite treats NULLs as distinct.
    // The submit batch's `pairContestDuplicateSentinel` holds the rule instead.
    index('sync_service_pair_contests_integration_idx').on(t.integrationId),
    index('sync_service_pair_contests_pair_idx').on(t.evidencedPairId),
    index('sync_service_pair_contests_claim_idx').on(t.claimId),
    index('sync_service_pair_contests_submitter_idx').on(t.submitterVendorId, t.updatedAt),
    index('sync_service_pair_contests_owner_idx').on(t.ownerVendorId, t.updatedAt),
    index('sync_service_pair_contests_status_idx').on(t.status, t.routedTo, t.createdAt),
  ],
);

// ===========================================================================
// Join tables (§6) — composite PKs
// ===========================================================================

export const productCategories = sqliteTable(
  'product_categories',
  {
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    categoryId: text('category_id')
      .notNull()
      .references(() => taxonomyCategories.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.productId, t.categoryId] }),
    index('product_categories_category_idx').on(t.categoryId),
  ],
);

export const productAudiences = sqliteTable(
  'product_audiences',
  {
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    audienceId: text('audience_id')
      .notNull()
      .references(() => taxonomyAudiences.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.productId, t.audienceId] }),
    index('product_audiences_audience_idx').on(t.audienceId),
  ],
);

export const productPhases = sqliteTable(
  'product_phases',
  {
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    phaseId: text('phase_id')
      .notNull()
      .references(() => taxonomyPhases.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.productId, t.phaseId] }),
    index('product_phases_phase_idx').on(t.phaseId),
  ],
);

// Product ↔ trade join (AECI-538/540). Clone of `productPhases`. SPARSE BY DESIGN —
// a product is tagged only when it has trade-SPECIFIC value (trade-specific features,
// cost databases, templates, takeoff logic, or integrations). Horizontal platforms
// (Procore, Autodesk Build, Bluebeam) carry ZERO rows here, and most of the catalog
// will: TRADES_VOCABULARY.md §1.1 is the load-bearing constraint of the whole facet.
// Rows are written by the promote flow (AECI-542), the vendor product PATCH (AECI-538)
// and the AECi facet lock (AECI-1382), never by the taxonomy seed.
export const productTrades = sqliteTable(
  'product_trades',
  {
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    tradeId: text('trade_id')
      .notNull()
      .references(() => taxonomyTrades.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.productId, t.tradeId] }),
    index('product_trades_trade_idx').on(t.tradeId),
  ],
);

export const productVendors = sqliteTable(
  'product_vendors',
  {
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    vendorId: text('vendor_id')
      .notNull()
      .references(() => vendors.id, { onDelete: 'cascade' }),
    isPrimary: integer('is_primary', { mode: 'boolean' }).notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.productId, t.vendorId] }),
    index('product_vendors_vendor_idx').on(t.vendorId),
  ],
);

export const productExtensions = sqliteTable(
  'product_extensions',
  {
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    hostProductId: text('host_product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    /**
     * The relation's kind (AECI-2343, `STAGE_1_5_SPEC.md` §14.3). `extension` is "Built
     * within {host}" (§13.3b). `module` is "Part of {platform}": the child runs on the
     * parent's API and tenant, and `host_product_id` is the platform. `member` is
     * specified and reserved, so the enum does not list it. Drizzle's `enum` option
     * emits no SQL CHECK: the column is a bare `ADD COLUMN` and must never gain a
     * table-level CHECK (a CHECK recreates the table, `docs/migrations.md` §0). Every
     * reader and writer scopes by kind (§14.3's table).
     */
    kind: text('kind', { enum: ['extension', 'module'] })
      .notNull()
      .default('extension'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.productId, t.hostProductId] }),
    index('product_extensions_host_idx').on(t.hostProductId),
    // One platform per module (§14.3). It does not limit `extension` rows.
    uniqueIndex('product_extensions_module_key')
      .on(t.productId)
      .where(sql`"kind" = 'module'`),
    check('product_extensions_distinct_check', sql`"product_id" <> "host_product_id"`),
  ],
);

/**
 * The data objects a module or a platform holds (AECI-2343, `STAGE_1_5_SPEC.md` §14.4).
 * A module's list is the data it holds. A platform's list is the data every one of its
 * modules shares (§14.5). A product in no family carries none, and every writer refuses
 * one. Cloned from `product_trades`. The product side cascades, as every product join
 * does. The vocabulary side RESTRICTS, as `claims.data_object_id` does: the vocabulary
 * is closed, and deleting a term a list names must fail loudly, not empty the list.
 * Writers: promote while `products.data_objects_source` is NULL and the record is not
 * owned, proposal accept, and (AECI-2345) the vendor PATCH and the AECi facet lock.
 */
export const productDataObjects = sqliteTable(
  'product_data_objects',
  {
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    dataObjectId: text('data_object_id')
      .notNull()
      .references(() => taxonomyDataObjects.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.productId, t.dataObjectId] }),
    index('product_data_objects_data_object_idx').on(t.dataObjectId),
  ],
);

// ===========================================================================
// User and content (§7)
// ===========================================================================

// `id` is the same UUID as the Supabase `auth.users.id`. Under D1 (ADR 0016)
// there is NO cross-system FK/trigger — provisioning + erasure are app-layer
// seams (AECI-254). No app-generated default: the id is always supplied from
// the verified JWT `sub`.
export const profiles = sqliteTable(
  'profiles',
  {
    id: text('id').primaryKey(),
    displayName: text('display_name'),
    role: text('role').notNull().default('reviewer'),
    vendorId: text('vendor_id').references(() => vendors.id),
    /**
     * "This account proved control of an address on the vendor's own registrable
     * domain." Written ONLY by the seat-invite redeem (`routes/seat-invites.ts`),
     * which evaluates `computeDomainMatch` against the address actually being
     * redeemed — at REDEEM time, because the invite-time domain gate was removed
     * (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11a.3) and an invited address may now
     * legitimately be off-domain. An off-domain redeem leaves it alone; nothing
     * ever clears it. Read by a human on the admin claim queue while deciding
     * whether a claimant really works there, which is why it must track the
     * address rather than the mere fact that a redeem happened.
     */
    workEmailVerified: integer('work_email_verified', { mode: 'boolean' }).notNull().default(false),
    /**
     * The owner/admin distinction `STAGE_2_VENDOR_PORTAL_SPEC.md` §11 deferred,
     * activated by AECI-664 (§11a). Meaningful ONLY on a `vendor_admin` row; it
     * is inert noise on a `reviewer`/`admin` profile and nothing reads it there.
     *
     * `true` = this seat may invite colleagues and remove seats. Set by
     * `grantSeatStatements` only when the vendor has no unbanned owner seat yet
     * (AECI-1367: decided in SQL at commit, never demoting an existing owner), and
     * by the admin provision; cleared by `revokeSeatStatements`. A seat created by
     * ACCEPTING an invite gets `false`, which is what stops an unbounded transitive
     * invite chain from one reviewed human.
     *
     * The `0025` migration backfills every pre-existing `vendor_admin` to `true`
     * — they were all admin-granted, and a default-`false` rollout would ship the
     * invite feature dead (nobody could invite anyone).
     */
    seatOwner: integer('seat_owner', { mode: 'boolean' }).notNull().default(false),
    trustTier: text('trust_tier').notNull().default('standard'),
    themePreference: text('theme_preference').notNull().default('system'),

    /**
     * The user's remembered Cards/Table preference for the product listing
     * surfaces (`?view=` on `/products` + taxonomy browse). Nullable — `null`
     * (the default) means "never toggled", so the site default (`cards`) is a
     * stored fact the user can return to, not a missing value. Written ONLY by
     * `PATCH /api/account` (a toggle click on a listing page); read by the same
     * `GET` so the browser can seed `?view=` post-hydration — never an SSR
     * input, so it cannot poison the URL-keyed edge cache.
     */
    listingViewPreference: text('listing_view_preference').$type<'cards' | 'table' | null>(),

    bannedAt: text('banned_at'),
    banReason: text('ban_reason'),

    /**
     * My stack (AECI-2216, `docs/MY_STACK_SPEC.md` §3, §6): `true` leaves this
     * account's list out of every vendor total (§10). The account-page switch
     * writes it, through `PATCH /api/account/stack/settings`. Integer boolean,
     * default `0`. No CHECK: a CHECK on `profiles` recreates the table
     * (`docs/migrations.md` §0).
     */
    stackExcludedFromTotals: integer('stack_excluded_from_totals', { mode: 'boolean' })
      .notNull()
      .default(false),
    /** My stack (AECI-2216, §6): when the first-save notice was shown. Null until then. */
    stackNoticeSeenAt: text('stack_notice_seen_at'),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('profiles_role_idx').on(t.role),
    index('profiles_vendor_idx')
      .on(t.vendorId)
      .where(sql`"vendor_id" IS NOT NULL`),
    index('profiles_banned_idx')
      .on(t.bannedAt)
      .where(sql`"banned_at" IS NOT NULL`),
    check('profiles_role_check', sql`"role" IN ('reviewer', 'admin', 'vendor_admin')`),
    check('profiles_trust_tier_check', sql`"trust_tier" IN ('standard', 'verified', 'trusted')`),
    check(
      'profiles_theme_preference_check',
      sql`"theme_preference" IN ('system', 'light', 'dark')`,
    ),
    check(
      'profiles_listing_view_preference_check',
      sql`"listing_view_preference" IN ('cards', 'table')`,
    ),
  ],
);

export const reviews = sqliteTable(
  'reviews',
  {
    id: uuidPk(),
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    reviewerId: text('reviewer_id').references(() => profiles.id, { onDelete: 'set null' }),
    /** Stamped when a review is GDPR-anonymized — the reviewer's profile is
     *  hard-deleted and `reviewer_id` is nulled in the same `DELETE /api/account`
     *  batch (`routes/account.ts`). A null `reviewer_id` with a null
     *  `anonymized_at` is a data-integrity defect the §23.1 daily data-quality
     *  job flags (AECI-241). */
    anonymizedAt: text('anonymized_at'),

    ratingOverall: integer('rating_overall').notNull(),
    ratingOnboarding: integer('rating_onboarding').notNull(),

    title: text('title').notNull(),
    body: text('body').notNull(),

    roleAtCompany: text('role_at_company'),
    yearsUsing: integer('years_using'),
    wouldRecommend: text('would_recommend'),
    /** Optional free-text reviewer firm/company (AECI-284). Powers the home
     *  credibility strip's distinct contributing-firms count (normalized
     *  `lower(trim(...))`, approved reviews only — see `home-stats.ts`). Not
     *  exposed on the public per-review API; admin-only for moderation context.
     *  GDPR-nulled in the same `DELETE /api/account` batch that nulls
     *  `reviewer_id` and stamps `anonymized_at` (`routes/account.ts`). */
    reviewerFirm: text('reviewer_firm'),

    status: text('status').notNull().default('pending'),
    rejectionReason: text('rejection_reason'),
    moderatedAt: text('moderated_at'),
    moderatedBy: text('moderated_by').references(() => profiles.id),
    toxicityScore: integer('toxicity_score'),
    /** Stamped when an admin takes a published review down (AECI-1643,
     *  `STAGE_1_SPEC.md` §22.1). Set together with `status = 'removed'` and
     *  `removal_reason`. `moderated_at` / `moderated_by` keep the approve stamp. */
    removedAt: text('removed_at'),
    /** Why the review was removed. Required on remove, shown to the reviewer on
     *  `/account`. Null on every other status. */
    removalReason: text('removal_reason'),
    /** Stamped when an operator withdraws a review at its reviewer's request
     *  (AECI-2339, ruling 83, `STAGE_1_SPEC.md` §22.1). Set together with
     *  `status = 'withdrawn'` and `withdrawal_note`. */
    withdrawnAt: text('withdrawn_at'),
    /** The operator's internal note on a withdrawal: the support request it
     *  answers. Required on withdraw. Admin-only: never on `/account` or any
     *  public or vendor read. Null on every other status. */
    withdrawalNote: text('withdrawal_note'),

    locale: text('locale').notNull().default('en-US'),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('reviews_product_status_idx').on(t.productId, t.status),
    index('reviews_status_created_idx').on(t.status, t.createdAt),
    index('reviews_reviewer_idx')
      .on(t.reviewerId)
      .where(sql`"reviewer_id" IS NOT NULL`),
    uniqueIndex('reviews_unique_per_user_product')
      .on(t.productId, t.reviewerId)
      .where(sql`"reviewer_id" IS NOT NULL AND "status" <> 'archived'`),
    check('reviews_rating_overall_check', sql`"rating_overall" BETWEEN 1 AND 5`),
    check('reviews_rating_onboarding_check', sql`"rating_onboarding" BETWEEN 1 AND 5`),
    check(
      'reviews_role_at_company_check',
      sql`"role_at_company" IN ('practitioner', 'manager', 'IT', 'exec', 'other')`,
    ),
    check('reviews_would_recommend_check', sql`"would_recommend" IN ('yes', 'no', 'maybe')`),
    // `removed` (AECI-1643) is the admin takedown of a published review. It is
    // NOT `archived`: §17 reserves that for reviews of a later-rejected product,
    // and the unique index above ignores it. A removed review keeps blocking a
    // re-post, as a rejected one does (§22.4). Widening this CHECK is a recreate
    // of `reviews`, which cascades into `review_responses` and `review_updates`:
    // see `migrations/0109_*.sql` and `docs/migrations.md` §3.3a.
    // `withdrawn` (AECI-2339, ruling 83) is an operator withdrawal at the
    // reviewer's request. It also keeps blocking a re-post. Added by the second
    // recreate, `migrations/0146_*.sql`.
    check(
      'reviews_status_check',
      sql`"status" IN ('pending', 'approved', 'rejected', 'archived', 'removed', 'withdrawn')`,
    ),
  ],
);

/**
 * A vendor's pre-moderated public reply to one approved review of a product it owns
 * (AECI-1175, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11c, `DATABASE_SCHEMA.md` §7.3).
 *
 * A row renders on the product page only when it is `published`, its review is
 * `approved`, and its vendor still owns the product in `product_vendors` (§11c.11).
 * The state machine lives in `status`. No `workflow_instances` row is written, so
 * the closed `workflow_instances_type_check` stays closed (§11c.7).
 *
 * ── THE CHECK IS WRITTEN ONCE ───────────────────────────────────────────────
 * The status CHECK is table-level because it lands in the CREATE TABLE. Adding a
 * value later is a recreate of this table (`docs/migrations.md` §3.3a). The five
 * values are final for this feature.
 *
 * ── CASCADES ────────────────────────────────────────────────────────────────
 * `review_id` and `vendor_id` both cascade. This was the FIRST cascade child of
 * `reviews` (`review_updates` is the second, AECI-1613): a future recreate of
 * `reviews` in drizzle-kit's generated order would delete every reply, so
 * `test/d1.spec.ts` pins it.
 *
 * ── PROFILES ────────────────────────────────────────────────────────────────
 * `author_profile_id` and `moderated_by` are inbound FKs to
 * `profiles.id`, both `ON DELETE SET NULL` AND nulled explicitly in the
 * `DELETE /api/account` erasure batch (`docs/AUTH_AND_RLS.md` §8). The reply
 * survives its author's erasure: it is the vendor's record, not the person's.
 *
 * Nothing ranks on this table. No count, aggregate, Algolia attribute, sort key
 * or `listing_tier` input reads it (`STAGE_2_PAID_TIERS_SPEC.md` §3.2).
 */
export const reviewResponses = sqliteTable(
  'review_responses',
  {
    id: uuidPk(),
    reviewId: text('review_id')
      .notNull()
      .references(() => reviews.id, { onDelete: 'cascade' }),
    vendorId: text('vendor_id')
      .notNull()
      .references(() => vendors.id, { onDelete: 'cascade' }),
    /** The seat that last wrote the body. */
    authorProfileId: text('author_profile_id').references(() => profiles.id, {
      onDelete: 'set null',
    }),

    /** Plain text, 1..2000 chars after trim (API-validated, §11c.5). */
    body: text('body').notNull(),
    status: text('status').notNull().default('pending'),
    /** Set on reject and remove; shown to the vendor (ruling 7). */
    rejectionReason: text('rejection_reason'),
    moderatedBy: text('moderated_by').references(() => profiles.id, { onDelete: 'set null' }),
    moderatedAt: text('moderated_at'),
    /** Set on approve; cleared on edit, withdraw and remove. */
    publishedAt: text('published_at'),

    createdAt: createdAt(),
    /** On a pending row: when it entered the moderation queue. */
    updatedAt: updatedAt(),
  },
  (t) => [
    // Ruling 4: one reply per (review, vendor). A resubmit reuses the row.
    uniqueIndex('review_responses_review_vendor_key').on(t.reviewId, t.vendorId),
    // The admin queue (AECI-1177): by status, oldest `updated_at` first, because an
    // edit or resubmit re-enters the queue at its `updated_at`.
    index('review_responses_status_updated_idx').on(t.status, t.updatedAt),
    // The vendor portal list and the `reviews` cursor scope (AECI-1176).
    index('review_responses_vendor_updated_idx').on(t.vendorId, t.updatedAt),
    check(
      'review_responses_status_check',
      sql`"status" IN ('pending', 'published', 'rejected', 'withdrawn', 'removed')`,
    ),
  ],
);

/**
 * A reviewer's pre-moderated update to one of their own approved reviews
 * (AECI-1613, `STAGE_1_SPEC.md` §4.7a, `DATABASE_SCHEMA.md` §7.4).
 *
 * The original review never changes. An approved update renders under it on the
 * product page with its own date. The state machine lives in `status`; no
 * `workflow_instances` row is written, so the closed `workflow_instances_type_check`
 * stays closed (the §11c.7 precedent).
 *
 * ── THE STATUS CHECK IS HAND-WRITTEN ────────────────────────────────────────
 * `review_updates_status_check` is a COLUMN constraint written by hand into
 * migration 0108 (the AECI-1005 pattern, `docs/migrations.md` §3.3a). It is
 * deliberately absent here, so drizzle-kit never renders a recreate to change it.
 * `test/migration-0106.spec.ts` asserts it is still in the live DDL and agrees
 * with `REVIEW_UPDATE_STATUSES` in `@aeci/shared`.
 *
 * ── RATINGS ─────────────────────────────────────────────────────────────────
 * Both set or both NULL (`review_updates_ratings_pair_check`). The latest
 * `approved` update that carries ratings is the review's rating in the product's
 * averages (`lib/recompute-counts.ts`); `review_count` never reads this table.
 *
 * ── CASCADES ────────────────────────────────────────────────────────────────
 * `review_id` cascades. This is the SECOND cascade child of `reviews`, after
 * `review_responses`; `test/d1.spec.ts` pins the list. `moderated_by` is an inbound
 * FK to `profiles.id`, `ON DELETE SET NULL` AND nulled explicitly in the
 * `DELETE /api/account` erasure batch (`docs/AUTH_AND_RLS.md` §8).
 */
export const reviewUpdates = sqliteTable(
  'review_updates',
  {
    id: uuidPk(),
    reviewId: text('review_id')
      .notNull()
      .references(() => reviews.id, { onDelete: 'cascade' }),
    /** Plain text, 50..2000 chars after trim (API-validated). */
    body: text('body').notNull(),
    ratingOverall: integer('rating_overall'),
    ratingOnboarding: integer('rating_onboarding'),
    /** `pending | approved | rejected | removed`. CHECK hand-written in 0108. */
    status: text('status').notNull().default('pending'),
    /** Set on reject and remove; shown to the reviewer. */
    rejectionReason: text('rejection_reason'),
    moderatedBy: text('moderated_by').references(() => profiles.id, { onDelete: 'set null' }),
    moderatedAt: text('moderated_at'),
    /** Set on approve; cleared on remove. */
    publishedAt: text('published_at'),
    /** `scoreToxicity` at submit, fail-open to NULL. Admin-only. */
    toxicityScore: integer('toxicity_score'),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // One open update per review. A reviewer may add another after a decision.
    uniqueIndex('review_updates_one_pending_key')
      .on(t.reviewId)
      .where(sql`"status" = 'pending'`),
    // The admin queue: by status, oldest first.
    index('review_updates_status_created_idx').on(t.status, t.createdAt),
    // The public read and the averages: a review's approved updates by date.
    index('review_updates_review_status_published_idx').on(t.reviewId, t.status, t.publishedAt),
    check('review_updates_rating_overall_check', sql`"rating_overall" BETWEEN 1 AND 5`),
    check('review_updates_rating_onboarding_check', sql`"rating_onboarding" BETWEEN 1 AND 5`),
    check(
      'review_updates_ratings_pair_check',
      sql`("rating_overall" IS NULL) = ("rating_onboarding" IS NULL)`,
    ),
  ],
);

// ===========================================================================
// Operations and workflow (§8)
// ===========================================================================

export const vendorRequests = sqliteTable(
  'vendor_requests',
  {
    id: uuidPk(),
    kind: text('kind').notNull(),

    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),

    submitterEmail: text('submitter_email').notNull(),
    submitterName: text('submitter_name'),
    submitterRole: text('submitter_role'),
    // AECI-847: the claimant's own LinkedIn profile URL, an identity signal the
    // reviewer opens during claim review (STAGE_2_VENDOR_PORTAL_SPEC.md §5). Always
    // volunteered and always optional, so nullable; host-anchored to linkedin.com by
    // `ClaimFormSchema` before it reaches here. Physically available to corrections
    // too (same arrangement as `adminNotes`); the API surface is claim-only, since a
    // correction identifies nobody.
    submitterLinkedinUrl: text('submitter_linkedin_url'),
    // AECI-1617 (counsel Q11): the signer's title and the company's legal name, both
    // required on the claim form and copied to the claim's acceptance row. NULL for a
    // correction and for a claim stored before this column. No CHECK: a CHECK change
    // is a recreate, and this table has FK children (docs/migrations.md §0).
    submitterTitle: text('submitter_title'),
    companyLegalName: text('company_legal_name'),
    // AECI-1364: the product page a claim came from. Since decision 1 of
    // docs/VENDOR_SIGNUP_PROCESS.md a claim is on the COMPANY: a claim posted with
    // `target_type: 'product'` is stored with `target_type = 'vendor'` and the
    // product's vendor id, and the product lands here so the reviewer still sees
    // where the claimant started. NULL for a vendor-page claim, a correction, or a
    // claim stored before the normalisation (those keep `target_type = 'product'`).
    // Deliberately NO FK and no CHECK, the `target_id` precedent: an FK or CHECK
    // change is a drizzle-kit table recreate, and this table has FK children
    // (docs/migrations.md §0). Readers resolve it like `target_id`, tolerating a
    // product that has since gone.
    contextProductId: text('context_product_id'),
    // AECI-1368: when a claim on a company that already has an unbanned owner seat
    // was routed to those owners (STAGE_2_VENDOR_PORTAL_SPEC.md §11a.10). Set at submit,
    // cleared by the `claim_owner_fallback` sweep once 7 days pass with no decision.
    // NULL for every other claim. While set, the owners' Seats section lists the claim
    // and the claim-stale-check skips it.
    routedToOwnersAt: text('routed_to_owners_at'),
    // AECI-1368: when the `claim_owner_fallback` sweep handed a routed claim back to
    // AECi after 7 days with no owner decision. NULL otherwise. Both columns are plain
    // nullable ADD COLUMNs, never a CHECK: this table has FK children
    // (docs/migrations.md §0).
    ownerFallbackAt: text('owner_fallback_at'),

    // AECI-1063 (docs/ANALYTICS.md §11b): self-reported "How did you find AEC
    // Integrations?" and its free-text follow-up. Both nullable; NULL = not answered.
    // No CHECK: the enum is validated in Zod (`FoundViaSchema`), and a CHECK change is
    // a drizzle-kit table recreate (docs/migrations.md §0). The detail is erased on
    // account deletion and never leaves D1 (ANALYTICS.md §2).
    foundVia: text('found_via'),
    foundViaDetail: text('found_via_detail'),
    // AECI-2428: the claim offer this claim used (`claim_offers.id`), or NULL. Set only
    // when the claimant was signed in as the offered address and the offer was live.
    // The measure is claims per offer and per label. A plain nullable ADD COLUMN with
    // no FK and no CHECK: this table has FK children, so either would be a recreate
    // (docs/migrations.md §0). Readers tolerate an offer since deleted.
    claimOfferId: text('claim_offer_id'),
    domainMatch: text('domain_match').notNull().default('pending'),

    body: text('body').notNull(),
    sourceUrl: text('source_url'),

    // AECI-739: free-text operator note (STAGE_2_VENDOR_PORTAL_SPEC.md §5.2 step 6) —
    // why a claim is parked, and what was said out of band. Admin-authored, never
    // claimant-facing, never emailed, and not `AdminNote` (that is the closed-enum
    // data-caveat envelope). Nullable; edited in place via
    // PATCH /api/admin/claims/:id/notes, whose audit_log rows ARE its history.
    // Physically available to corrections too; the API surface is claim-only.
    adminNotes: text('admin_notes'),

    status: text('status').notNull().default('open'),
    linearIssueId: text('linear_issue_id'),
    // AECI-261: the linked Linear issue's web permalink (issue.url), persisted so
    // /admin/requests can render a real link. Null until creation/webhook supplies it.
    linearIssueUrl: text('linear_issue_url'),

    // AECI-215 (Phase 6.8): self-FK to the earliest matching open request.
    duplicateOfRequestId: text('duplicate_of_request_id'),

    createdAt: createdAt(),
    resolvedAt: text('resolved_at'),
    resolvedById: text('resolved_by').references(() => profiles.id),
  },
  (t) => [
    foreignKey({
      columns: [t.duplicateOfRequestId],
      foreignColumns: [t.id],
      name: 'vendor_requests_duplicate_of_fk',
    }).onDelete('set null'),
    index('vendor_requests_status_idx').on(t.status),
    index('vendor_requests_target_idx').on(t.targetType, t.targetId),
    index('vendor_requests_created_at_idx').on(t.createdAt),
    /** The Linear webhook's fallback lookup when the workflow instance is gone (AECI-1913:
     *  the legal retention prune deletes it four years after its last action). PARTIAL,
     *  so unlinked requests never widen it. */
    index('vendor_requests_linear_issue_idx')
      .on(t.linearIssueId)
      .where(sql`"linear_issue_id" IS NOT NULL`),
    check('vendor_requests_kind_check', sql`"kind" IN ('claim', 'correction')`),
    check('vendor_requests_target_type_check', sql`"target_type" IN ('product', 'vendor')`),
    check(
      'vendor_requests_domain_match_check',
      sql`"domain_match" IN ('pending', 'match', 'no_match', 'manual_review')`,
    ),
    check(
      'vendor_requests_status_check',
      sql`"status" IN ('open', 'in_review', 'resolved', 'rejected')`,
    ),
  ],
);

/**
 * Listing requests (AECI-1293, `docs/VENDOR_PROGRAM_PAGE_SPEC.md` §15.4): a product or
 * company a visitor typed into the claim dialog because it is not in the catalog
 * ("Not listed? Ask us to add it"). The claimant's identity fields and the comments, plus
 * the name, website and company country they typed. Written by `POST /api/requests/listing`.
 * Since AECI-1705 there is no admin screen: the `listing-request-alert` email is the
 * working record, and the operator works it from the inbox. `status` stays `open`.
 *
 * **Its own table, not a `vendor_requests` kind.** A typed-in listing has no target,
 * and `vendor_requests` has `target_type`/`target_id` NOT NULL plus CHECKs on `kind`
 * and `target_type`. Admitting it there is a drizzle-kit table recreate of a table
 * with FK children, which `docs/migrations.md` §0 forbids without its controls.
 *
 * **Deliberately no FK and no CHECK** (the `field_overrides` precedent below). No FK
 * from `resolved_by` to `profiles`, so the erasure batch has nothing new to null and
 * an admin's id stays on the record, as in audit metadata. No CHECK on `status`: a
 * CHECK change would force a recreate. Zod enforced the vocabulary while the admin
 * moderation endpoint existed (removed by AECI-1705).
 *
 * Domain state (a request): every insert writes its `audit_log` row in the same
 * `db.batch` (ADR 0022). No `workflow_instances` row: that
 * table's `workflow_type` is CHECK-constrained, and the audit rows are the history.
 */
export const listingRequests = sqliteTable(
  'listing_requests',
  {
    id: uuidPk(),
    listingName: text('listing_name').notNull(),
    website: text('website').notNull(),
    submitterEmail: text('submitter_email').notNull(),
    submitterName: text('submitter_name'),
    submitterRole: text('submitter_role'),
    submitterLinkedinUrl: text('submitter_linkedin_url'),
    /** AECI-1617: as on `vendor_requests`. NULL on a row stored before these columns. */
    submitterTitle: text('submitter_title'),
    companyLegalName: text('company_legal_name'),
    /** AECI-1705: the company's country, an ISO 3166-1 alpha-2 code (`ISO_COUNTRY_CODES`).
     *  Required on the form since then. NULL on an older row, and on one confirmed from a
     *  link sent before the field. No CHECK: Zod enforces the list (`docs/migrations.md` §0). */
    companyCountry: text('company_country'),
    /** "Additional comments". NOT NULL, `''` when none, like `vendor_requests.body`. */
    body: text('body').notNull().default(''),
    // AECI-1063 (docs/ANALYTICS.md §11b): self-reported "How did you find AEC
    // Integrations?" and its free-text follow-up. Both nullable; NULL = not answered.
    // No CHECK: the enum is validated in Zod (`FoundViaSchema`), and a CHECK change is
    // a drizzle-kit table recreate (docs/migrations.md §0). The detail is erased on
    // account deletion and never leaves D1 (ANALYTICS.md §2).
    foundVia: text('found_via'),
    foundViaDetail: text('found_via_detail'),
    status: text('status').notNull().default('open'),
    createdAt: createdAt(),
    resolvedAt: text('resolved_at'),
    resolvedById: text('resolved_by'),
  },
  (t) => [index('listing_requests_status_created_idx').on(t.status, t.createdAt)],
);

/**
 * Pending claim and listing submissions (AECI-1435, ADR 0043). An anonymous claim or
 * typed-in listing waits here until the typed address clicks the emailed link. It
 * never enters `vendor_requests` or `listing_requests` before that, so no reader of
 * those tables (the admin queues, owner routing, the fallback cron, the vendor
 * dashboard, the counts) can see an unconfirmed submission.
 *
 * **The id becomes the request id.** The confirm inserts the claim or listing row
 * with this row's `id` as its primary key, so a second confirm trips that PK and
 * writes nothing. The token is single-use for the same reason.
 *
 * **The token is stored hashed.** `token_hash` is the SHA-256 hex of the emailed
 * token, so a read of this table cannot be replayed as a link. `payload` is the
 * validated request body as JSON, nulled on confirm. `terms_version`, `ip` and
 * `user_agent` are a claim's vendor terms evidence captured at submit, written into
 * `agreement_acceptances` at confirm. A listing request carries none since AECI-1705.
 *
 * **No FK and no CHECK** (the `listing_requests` precedent). `kind` is `claim` or
 * `listing`, enforced by the handler. A new table, so its migration is a plain
 * CREATE and recreates nothing (`docs/migrations.md` §0).
 *
 * Domain state (a request in waiting): the insert and the confirm write their
 * `audit_log` rows in the same `db.batch`. The daily expiry sweep deletes rows past
 * `expires_at` with one summary audit row (ADR 0022). The account erasure deletes
 * rows by `submitter_email`, which is stored lowercased.
 */
export const requestConfirmations = sqliteTable(
  'request_confirmations',
  {
    id: uuidPk(),
    /** `claim` | `listing`. Zod and the handler enforce it; no CHECK. */
    kind: text('kind').notNull(),
    /** SHA-256 hex of the emailed token. Never the token. */
    tokenHash: text('token_hash').notNull(),
    /** The typed address, trimmed and lowercased. */
    submitterEmail: text('submitter_email').notNull(),
    /** The validated request body as JSON. NULL once confirmed. */
    payload: text('payload'),
    /** The vendor terms version shown at submit. `''` on a listing request since
     *  AECI-1705: its form shows no terms, and the column is NOT NULL (changing that is
     *  a recreate). */
    termsVersion: text('terms_version').notNull(),
    /** `CF-Connecting-IP` at submit, for the acceptance row. NULL on a listing request
     *  since AECI-1705, which records no acceptance. */
    ip: text('ip'),
    /** The submit's user agent, cut to 512 characters, for the acceptance row. */
    userAgent: text('user_agent'),
    /** AECI-1619 (migration 0118): the Listing Accuracy Policy and Review Guidelines
     *  versions the claim box named at submit (`LEGAL_POLICY_CURRENT_VERSIONS`), copied
     *  into the acceptance row at confirm. NULL on a row written before the columns, and
     *  the acceptance then records NULL rather than a version it cannot prove. */
    listingAccuracyVersion: text('listing_accuracy_version'),
    reviewGuidelinesVersion: text('review_guidelines_version'),
    createdAt: createdAt(),
    /** ISO-8601, `created_at` plus 7 days. Checked in TS, not by a CHECK. */
    expiresAt: text('expires_at').notNull(),
    /** Set once, by the confirm that wrote the request. */
    confirmedAt: text('confirmed_at'),
  },
  (t) => [
    uniqueIndex('request_confirmations_token_hash_key').on(t.tokenHash),
    /** The erasure delete and the per-address daily count. */
    index('request_confirmations_email_idx').on(t.submitterEmail, t.createdAt),
    /** The expiry sweep. */
    index('request_confirmations_expires_idx').on(t.expiresAt),
  ],
);

/**
 * Claim offers (AECI-2428, ADR 0062, `DATABASE_SCHEMA.md` §8.1d). A claim link an
 * admin makes for one email address at one vendor, for an invitation email. The
 * recipient presses the page's button, signs in as that address and sends the usual
 * claim form. The claim skips the emailed confirm link, and with `mode = 'approve'` it
 * is approved on submit (`lib/claim-offers.ts`).
 *
 * **The token is stored hashed** (the `request_confirmations` precedent). The link is
 * shown once, at create. A lost link is cancelled and made again.
 *
 * **The state is derived** from the stamps (`claimOfferState` in `@aeci/shared`):
 * cancelled, claimed, expired (`expires_at`, 30 days), then the furthest funnel step.
 * `opened_at` is a page load and includes mail-scanner traffic, so it is not interest.
 * `started_at` is the button. `signed_in_at` is the first visit signed in as the
 * address. Each stamp is set once, by a guarded UPDATE.
 *
 * **One live offer per address per vendor** is enforced by the create batch (a
 * guarded INSERT … WHERE NOT EXISTS plus a sentinel), not an index: "live" depends on
 * the clock.
 *
 * **No FK and no CHECK** (the `request_confirmations` precedent): a new table, so its
 * migration is a plain CREATE. `mode` is enforced by Zod. A vendor deleted under an
 * offer leaves the offer dead: the public lookup joins the vendor and finds nothing.
 *
 * Domain state: create, cancel and claim write their `audit_log` rows in the same
 * `db.batch`. The three funnel stamps are telemetry and exempt (ADR 0022). The account
 * erasure deletes rows by `email`. The daily confirmation-expiry job deletes an offer
 * that led to no claim 400 days after it ended (`CLAIM_OFFER_RETENTION_DAYS`).
 */
export const claimOffers = sqliteTable(
  'claim_offers',
  {
    id: uuidPk(),
    vendorId: text('vendor_id').notNull(),
    /** The offered address, trimmed and lowercased. */
    email: text('email').notNull(),
    /** SHA-256 hex of the link's token. Never the token. */
    tokenHash: text('token_hash').notNull(),
    /** `approve` | `queue`. Zod enforces it; no CHECK. */
    mode: text('mode').notNull(),
    /** Free text for the invitation wording track, e.g. `A`. NULL when blank. */
    label: text('label'),
    /**
     * Why we may email this address (Chris's outreach rule 1, 2026-12-07): `us` (a
     * United States work address), `group_b` (a group B country, its condition met) or
     * `contacted` (they wrote to us first). Zod enforces it; no CHECK.
     */
    basis: text('basis').notNull(),
    /** Set only when the address had opted out and the person asked us to claim. */
    optOutOverrideNote: text('opt_out_override_note'),
    /** The admin who made it. No FK, so the erasure batch has nothing new to null. */
    createdBy: text('created_by'),
    createdAt: createdAt(),
    /** ISO-8601, `created_at` plus 30 days. */
    expiresAt: text('expires_at').notNull(),
    openedAt: text('opened_at'),
    startedAt: text('started_at'),
    signedInAt: text('signed_in_at'),
    claimedAt: text('claimed_at'),
    /** The claim the offer led to (`vendor_requests.id`). Set with `claimed_at`. */
    claimRequestId: text('claim_request_id'),
    cancelledAt: text('cancelled_at'),
    cancelledBy: text('cancelled_by'),
  },
  (t) => [
    uniqueIndex('claim_offers_token_hash_key').on(t.tokenHash),
    /** The vendor's admin list and the one-live-offer guard. */
    index('claim_offers_vendor_email_idx').on(t.vendorId, t.email),
    /** The account erasure. */
    index('claim_offers_email_idx').on(t.email),
  ],
);

/**
 * Email opt-outs (AECI-2428, Chris's outreach rule 2, 2026-12-07): an address that
 * asked us not to email it again, most often by replying "no" to a claim invitation.
 * Creating a claim offer refuses an address listed here, with the other opt-out
 * stores (`lib/email-opt-outs.ts`). It is kept until the person asks us to delete it.
 * Account erasure does not delete it, so the opt-out keeps working.
 *
 * Domain state (a person's request to us): the insert and the erase write their
 * `audit_log` row in the same `db.batch` (ADR 0022). No FK and no CHECK.
 */
export const emailOptOuts = sqliteTable(
  'email_opt_outs',
  {
    id: uuidPk(),
    /** Trimmed and lowercased. */
    email: text('email').notNull(),
    /** `claim_offer_reply` today. Zod enforces it; no CHECK. */
    source: text('source').notNull(),
    /** What the person said, in the operator's words. */
    note: text('note').notNull(),
    /** The offer whose email they replied to, when there was one. No FK. */
    claimOfferId: text('claim_offer_id'),
    createdBy: text('created_by'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('email_opt_outs_email_key').on(t.email)],
);

/**
 * Product requests (AECI-1377, `docs/STAGE_2_VENDOR_PORTAL_SPEC.md` §4.7.6): a seated
 * vendor asks AECi to add the OTHER product of an integration it wants to list,
 * because the catalog does not have it. Written by `POST /api/vendor/product-requests`
 * from the "Add an integration" form, decided on `/admin/requests`
 * (`PATCH /api/admin/product-requests/:id`). A request never creates an integration:
 * the vendor finishes that itself once the product exists.
 *
 * **Its own table, not `listing_requests`.** A listing request is "I make this
 * product, add it so I can claim it": an anonymous submitter, a plan answer and a
 * claim to follow. This one has a signed-in vendor as its actor, no claim and no
 * plan. Sharing the table would make every reader branch on a `source` column.
 *
 * **Deliberately no FK and no CHECK** (the `listing_requests` precedent). No FK from
 * `requested_by` or `resolved_by` to `profiles`, so the erasure batch has nothing new
 * to null. No CHECK on `status`: a CHECK change would force a recreate. Zod and the
 * handlers enforce the vocabulary (`open`, `added`, `already_listed`, `declined`).
 *
 * Domain state (a request): the insert and the decision each write their
 * `audit_log` row in the same `db.batch` (ADR 0022).
 */
export const productRequests = sqliteTable(
  'product_requests',
  {
    id: uuidPk(),
    /** The requesting vendor. Every seat of it sees the request. */
    vendorId: text('vendor_id').notNull(),
    /** The seat (profile id) that asked. The decision email goes here. */
    requestedBy: text('requested_by').notNull(),
    /** The caller's own product whose Integrations tab the request came from. */
    contextProductId: text('context_product_id').notNull(),
    name: text('name').notNull(),
    maker: text('maker').notNull(),
    website: text('website'),
    /** "Anything we should know?". NOT NULL, `''` when none. */
    body: text('body').notNull().default(''),
    status: text('status').notNull().default('open'),
    /** The promoted product an `added` or `already_listed` decision linked. */
    resolvedProductId: text('resolved_product_id'),
    /** A `declined` decision's reason. Shown to the vendor (ruled 2026-10-15). */
    declineReason: text('decline_reason'),
    createdAt: createdAt(),
    resolvedAt: text('resolved_at'),
    resolvedById: text('resolved_by'),
  },
  (t) => [
    index('product_requests_status_created_idx').on(t.status, t.createdAt),
    index('product_requests_vendor_created_idx').on(t.vendorId, t.createdAt),
  ],
);

/**
 * Integration move requests (AECI-2449, `docs/STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.8): a
 * seated vendor asks AECi to move an integration to another product, when the status
 * check says it cannot make the move itself (lane 3 `company_change`, lane 4
 * `connector_delivered` or `not_owner`). Written by
 * `POST /api/vendor/integrations/:id/move-requests`, withdrawn by
 * `POST /api/vendor/move-requests/:id/withdraw`, closed by a retire of the row, and
 * decided in `/admin/requests` (AECI-2452).
 *
 * **Its own table.** A field contest cannot name the products, because the `field`
 * CHECK on `integration_field_challenges` cannot change without a recreate. A
 * `product_requests` row carries no integration.
 *
 * **Keys.** `integration_id` names a row in either anchor table, so it has no FK, as on
 * `integration_endpoint_moves`: the request outlives a deleted row. `vendor_id`,
 * `from_product_id` and `to_product_id` have none either, as on `product_requests`, so
 * a product retraction or a vendor delete is never blocked by a request. `profile_id`
 * and `decided_by` are `ON DELETE SET NULL` and nulled explicitly by the erasure batch
 * (`AUTH_AND_RLS.md` §8). `workflow_id` is `ON DELETE SET NULL`, so the legal retention
 * prune can delete the instance; the next action re-creates it (`lib/workflow-restore.ts`).
 *
 * **No CHECK.** `status` (`open`, `moved`, `declined`, `withdrawn`, `closed`) and
 * `reason_code` (`company_change`, `connector_delivered`, `not_owner`) are Zod-validated
 * (`packages/shared/src/api/integration-move-requests.ts`). A CHECK change is a table
 * recreate. One open request per vendor and row, by the partial unique index.
 *
 * Domain state (a request): every write emits its `audit_log` row and its workflow
 * transition in the same `db.batch` (ADR 0022).
 */
export const integrationMoveRequests = sqliteTable(
  'integration_move_requests',
  {
    id: uuidPk(),
    /** The row's id, in `integrations` or `connector_evidenced_pairs`. No FK. */
    integrationId: text('integration_id').notNull(),
    /** The asking vendor. Every seat of it sees the request. */
    vendorId: text('vendor_id').notNull(),
    /** The seat that asked. Nulled by account erasure; the request stays. */
    profileId: text('profile_id').references(() => profiles.id, { onDelete: 'set null' }),
    /** The endpoint to change: names the side. */
    fromProductId: text('from_product_id').notNull(),
    toProductId: text('to_product_id').notNull(),
    /** From the status check at submit, never from the body. */
    reasonCode: text('reason_code').notNull(),
    /** The vendor's optional note, at most 2,000 characters. Never sent to the owner. */
    note: text('note'),
    status: text('status').notNull().default('open'),
    /** AECi's answer. Required on a decline, and shown to the vendor. */
    decisionReason: text('decision_reason'),
    decidedBy: text('decided_by').references(() => profiles.id, { onDelete: 'set null' }),
    decidedAt: text('decided_at'),
    /** The `correction_request` workflow instance (the closed type list is a CHECK). */
    workflowId: text('workflow_id').references(() => workflowInstances.id, {
      onDelete: 'set null',
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('integration_move_requests_open_key')
      .on(t.vendorId, t.integrationId)
      .where(sql`"status" = 'open'`),
    index('integration_move_requests_integration_idx').on(t.integrationId, t.status),
    index('integration_move_requests_vendor_created_idx').on(t.vendorId, t.createdAt),
    index('integration_move_requests_status_created_idx').on(t.status, t.createdAt),
  ],
);

/**
 * Billing accounts (AECI-1350, E1.1 of `docs/VENDOR_SIGNUP_PROCESS.md` §5; decisions 5
 * and 16 in §2). The thing Managed licenses are sold on: one bill, one term, one Stripe
 * customer. One row per vendor today, created at claim approval by the seat-grant batch
 * and back-filled for every vendor with a seat or an entitlement row. Teams may add rows
 * later, so the one-per-vendor rule is a unique INDEX, not the primary key.
 *
 * Owner seats are `profiles.seat_owner` (AECI-664). Decision 10 needs no column here.
 *
 * `vendor_id` is NO ACTION on purpose: a billing account is a commercial record, so a
 * vendor holding one refuses retraction (`VENDOR_FK_HANDLING` in `lib/retract-vendor.ts`)
 * rather than cascading it away.
 *
 * `created_by` has no FK: an admin's or owner's id
 * stays on the record and a `profiles` recreate cannot cascade into it. Because there is
 * no FK, SQLite never clears it, so the `DELETE /api/account` erasure batch nulls it (and
 * `licenses.granted_by`) explicitly (`AUTH_AND_RLS.md` §8).
 *
 * No `relations()` entry (the `STAGE_2_PAID_TIERS_SPEC.md` §2.5 rule, see the note under
 * `schema` below). `drizzle-helpers.read-path.spec.ts` keeps it off the read paths.
 * Domain state: every write carries its `audit_log` row (`entity_type =
 * 'billing_account'`) in the same `db.batch`. Written by `lib/billing-account.ts`
 * (AECI-1351), composed into the owner-seat grant batch.
 */
export const billingAccounts = sqliteTable(
  'billing_accounts',
  {
    id: uuidPk(),
    vendorId: text('vendor_id')
      .notNull()
      .references(() => vendors.id),
    name: text('name').notNull(),
    /** Null until an owner (AECI-1389) or AECi (AECI-1381) sets it, or checkout does
     *  (decision 16). */
    billingEmail: text('billing_email'),
    stripeCustomerId: text('stripe_customer_id'),
    createdBy: text('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('billing_accounts_vendor_key').on(t.vendorId),
    uniqueIndex('billing_accounts_stripe_customer_key')
      .on(t.stripeCustomerId)
      .where(sql`"stripe_customer_id" IS NOT NULL`),
  ],
);

/**
 * Licenses (AECI-1350, E1.1; decisions 5, 6, 11, 15, 18 in `VENDOR_SIGNUP_PROCESS.md`
 * §2). One row is one Managed slot on a billing account. Licenses carry their own dates;
 * there is no subscription table. A Stripe subscription of quantity N is N rows sharing
 * `stripe_subscription_id`.
 *
 * DATES. `ends_at` NULL is monthly (renews until cancelled); `ends_at` set is annual,
 * invoice or complimentary. LIVE means `ended_at IS NULL`, stored state only: `ends_at`
 * is the scheduled end that the 11:00 lapse (`lib/license-lapse.ts`, AECI-1404) turns into `ended_at`. Never compute "live"
 * from `ends_at` at read time.
 *
 * ASSIGNMENT. `assigned_product_id` is the product the slot is on. `ON DELETE SET NULL`
 * is only the backstop: the product-retraction lane NULLs it explicitly, with a
 * `license.unassigned` audit row, and a live license needs `--force`
 * (`PRODUCT_FK_HANDLING` outcome `force-detach` in `lib/retract-product.ts`). The license
 * stays on its billing account. The partial unique index lets a product hold
 * at most ONE live license, while ended licenses keep their assignment as history (the
 * hand-back, decision 14, stamps `ended_at` and leaves `assigned_product_id`).
 *
 * `source` is DELIBERATELY UNCONSTRAINED, the old entitlement `tier` posture: the
 * vocabulary is `LICENSE_SOURCES` in `@aeci/shared/entitlements`, and a CHECK change on
 * D1 is a table recreate (`docs/migrations.md` §0). `granted_by` has no FK, as
 * `billing_accounts.created_by` above.
 *
 * `billing_account_id` is NO ACTION: nothing deletes a billing account (the vendor lane
 * refuses on one), so no license can be orphaned by a cascade.
 *
 * No `relations()` entry, as `billingAccounts`. Audit rows are keyed on the ACCOUNT
 * (`entity_type = 'billing_account'`, `metadata.license_id`). Written by
 * `lib/license.ts` (AECI-1352), called by the admin grant, edit and early-unassign
 * routes (AECI-1370, AECI-1371, AECI-1373) and the ban flags (AECI-1374).
 * `ops:retract-product` also NULLs
 * `assigned_product_id` in raw SQL (`lib/retract-product.ts`). Plan resolution reads it
 * since E1.6 (AECI-1355), and so do the expiry sweep and `license_mirror_drift`.
 */
export const licenses = sqliteTable(
  'licenses',
  {
    id: uuidPk(),
    billingAccountId: text('billing_account_id')
      .notNull()
      .references(() => billingAccounts.id),
    /** `LICENSE_SOURCES`: `stripe` | `invoice` | `complimentary`. No CHECK, see header. */
    source: text('source').notNull(),
    /** ISO-8601. */
    startsAt: text('starts_at').notNull(),
    /** Scheduled end. NULL = monthly. */
    endsAt: text('ends_at'),
    /** Stored end. NULL = live. */
    endedAt: text('ended_at'),
    /** Why it ended, set with `ended_at`: `LICENSE_END_REASONS` (`lapsed` | `released` |
     *  `revoked`) in `@aeci/shared/entitlements`. NULL while live. No CHECK, as `source`.
     *  Separate from `cancel_reason`, which says why a LIVE license will not renew. */
    endReason: text('end_reason'),
    /** Invoice number, PO or grant note for non-Stripe sources. */
    reference: text('reference'),
    stripeSubscriptionId: text('stripe_subscription_id'),
    assignedProductId: text('assigned_product_id').references(() => products.id, {
      onDelete: 'set null',
    }),
    assignedAt: text('assigned_at'),
    /** Decision 11: the owner asked to free this slot at the next renewal. */
    releaseAtRenewal: integer('release_at_renewal', { mode: 'boolean' }).notNull().default(false),
    /** Decision 15: ends at term end instead of renewing (ban, or an owner cancel). */
    cancelAtTermEnd: integer('cancel_at_term_end', { mode: 'boolean' }).notNull().default(false),
    cancelReason: text('cancel_reason'),
    /** Pointer to the accepted Managed agreement version. The acceptance record is
     *  `agreement_acceptances` below (AECI-1362). */
    termsVersion: text('terms_version'),
    grantedBy: text('granted_by'),
    /** The term-end notice job's idempotency fence (AECI-1356, kept by E6). */
    expiryNoticeSentAt: text('expiry_notice_sent_at'),
    /** AECI-1615: the `license_grants.id` whose activation wrote this license. NULL on a
     *  Stripe license and on every grant live before AECI-1615 (ruling R3). NO FK, a plain
     *  `ADD COLUMN`, like `granted_by`. */
    licenseGrantId: text('license_grant_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('licenses_account_idx').on(t.billingAccountId),
    // One live license per product. Ended licenses keep their assignment as history.
    uniqueIndex('licenses_live_product_idx')
      .on(t.assignedProductId)
      .where(sql`"ended_at" IS NULL`),
    // The daily term-end scans (the lapse and the 45-day notice, E6). Monthly and ended rows are invisible to it.
    index('licenses_ends_idx')
      .on(t.endsAt)
      .where(sql`"ended_at" IS NULL AND "ends_at" IS NOT NULL`),
    index('licenses_stripe_subscription_idx')
      .on(t.stripeSubscriptionId)
      .where(sql`"stripe_subscription_id" IS NOT NULL`),
  ],
);

/**
 * License grants (AECI-1615, counsel Q5; `DATABASE_SCHEMA.md` §8.6h). One row per AECi
 * grant of complimentary or invoice subscriptions, and per ban-term grant (AECI-1589).
 * A grant starts `pending_acceptance` and writes NO license. Its licenses are written
 * only by the activation batch (`activateLicenseGrantStatements` in
 * `lib/license-grants.ts`): an owner seat's in-portal accept, or a signed deal the admin
 * records at create. That batch writes the `agreement_acceptances` row, the licenses
 * (`licenses.license_grant_id`) and the status flip together, so no grant is live
 * without an acceptance row. A pending grant expires at `ends_at` (the 11:00 sweep,
 * `lib/license-grant-sweep.ts`) or is withdrawn by AECi.
 *
 * `id` is the form-minted `grant_id`, so the grant's license ids stay
 * `grantLicenseIds(id, n)` and a replay trips this primary key.
 *
 * `kind`, `source` and `status` have NO CHECK: a CHECK change on D1 is a table recreate
 * (`docs/migrations.md` §0). The vocabularies are `LICENSE_GRANT_KINDS`,
 * `ADMIN_GRANT_LICENSE_SOURCES` and `LICENSE_GRANT_STATUSES` in `@aeci/shared`.
 * `granted_by`, `decided_by` and `acceptance_id` have no FK, as `licenses.granted_by`.
 * `items_json` holds the ban-term items (`LicenseGrantItem[]`), `[]` on a `grant`.
 *
 * Domain state: every write carries its `license_grant.*` audit row in the same
 * `db.batch` (ADR 0022). Deleted only by the legal retention prune (AECI-1638,
 * `lib/legal-retention-prune.ts`): five years after the grant ends and six after the vendor
 * account ends, with its ids in the run's `retention.pruned` audit row.
 */
export const licenseGrants = sqliteTable(
  'license_grants',
  {
    id: text('id').primaryKey(),
    billingAccountId: text('billing_account_id')
      .notNull()
      .references(() => billingAccounts.id),
    vendorId: text('vendor_id').notNull(),
    /** `grant` | `ban_term`. No CHECK. */
    kind: text('kind').notNull(),
    /** `complimentary` | `invoice`. No CHECK. */
    source: text('source').notNull(),
    quantity: integer('quantity').notNull(),
    /** The requested start, ISO. NULL: the licenses start at activation. */
    startsAt: text('starts_at'),
    /** The term end, ISO. A ban-term grant stores its latest item end. */
    endsAt: text('ends_at').notNull(),
    reference: text('reference'),
    notes: text('notes'),
    itemsJson: text('items_json').notNull().default('[]'),
    /** The Managed Plan Agreement version current at create. It governs the whole term. */
    termsVersion: text('terms_version').notNull(),
    /** `pending_acceptance` | `accepted` | `withdrawn` | `expired`. No CHECK. */
    status: text('status').notNull(),
    grantedBy: text('granted_by'),
    acceptanceId: text('acceptance_id'),
    decidedAt: text('decided_at'),
    decidedBy: text('decided_by'),
    withdrawReason: text('withdraw_reason'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('license_grants_status_ends_idx').on(t.status, t.endsAt),
    index('license_grants_account_idx').on(t.billingAccountId),
  ],
);

/**
 * AECI-1623 (ruling 1 of 2026-11-05, `VENDOR_SIGNUP_PROCESS.md` §2): one row per
 * suspension of a vendor. An open row (`resolved_at IS NULL`) locks every seat out of
 * the portal (`findVendorProfile` in `lib/authz.ts`). The partial unique index holds a
 * vendor to one open suspension.
 *
 * `notice_sent_at` is the first confirmed send of the written notice. The window of 7
 * business days is computed from it, never stored, and a NULL means no clock has started.
 * `rule` and `evidence` are written for the vendor and are emailed. `reason` is the
 * internal note and is never sent. `kind`, `resolution` and the actor ids have no CHECK
 * and no FK, as `licenses.source` and `listing_requests.resolved_by`: a CHECK change on
 * D1 is a table recreate (`docs/migrations.md` §0).
 *
 * `vendor_id` is NO ACTION, deliberately not CASCADE: a suspension is a legal record.
 *
 * Domain state: every write carries its `audit_log` row in the same `db.batch`
 * (ADR 0022). No `workflow_instances` row, as `listing_requests`: that table's
 * `workflow_type` is CHECK-constrained, and the audit rows are the history.
 */
export const vendorSuspensions = sqliteTable(
  'vendor_suspensions',
  {
    id: uuidPk(),
    vendorId: text('vendor_id')
      .notNull()
      .references(() => vendors.id),
    /** `VENDOR_SUSPENSION_KINDS`: `breach` | `false_claim`. */
    kind: text('kind').notNull(),
    rule: text('rule').notNull(),
    evidence: text('evidence').notNull(),
    reason: text('reason').notNull(),
    suspendedAt: text('suspended_at').notNull(),
    suspendedBy: text('suspended_by').notNull(),
    noticeSentAt: text('notice_sent_at'),
    /** `lifted` | `terminated`. NULL while open. */
    resolution: text('resolution'),
    resolvedAt: text('resolved_at'),
    resolvedBy: text('resolved_by'),
    /** The lift's reason. A termination leaves it NULL. */
    resolutionReason: text('resolution_reason'),
    /** Stage 2 (a false-claim finding stage 1 did not resolve): the finding, and the
     *  first confirmed send of its own notice, which starts its own window. */
    stage2Finding: text('stage_2_finding'),
    stage2NoticeSentAt: text('stage_2_notice_sent_at'),
    /** The statement the vendor was sent, set by Terminate. */
    statement: text('statement', { mode: 'json' }).$type<unknown>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('vendor_suspensions_open_idx')
      .on(t.vendorId)
      .where(sql`"resolved_at" IS NULL`),
    index('vendor_suspensions_vendor_idx').on(t.vendorId, t.suspendedAt),
  ],
);

/**
 * AECI-1623 (counsel's Q13 follow-up, 2026-11-05): the abuse cost log. Entries are
 * written at the time, by task: `logged_at` is stamped by the server, so the log proves
 * it is contemporaneous. Append-only: a wrong entry is voided, never edited. `recovery`
 * is money recovered elsewhere, credited against the cost. Terminate reads this table
 * and nothing else for the cost. Domain state: each write has its audit row in its batch.
 */
export const vendorAbuseCostEntries = sqliteTable(
  'vendor_abuse_cost_entries',
  {
    id: uuidPk(),
    suspensionId: text('suspension_id')
      .notNull()
      .references(() => vendorSuspensions.id),
    /** `staff` | `third_party` | `recovery`. */
    kind: text('kind').notNull(),
    /** `YYYY-MM-DD`: the day of the work or the payment. */
    workDate: text('work_date').notNull(),
    description: text('description').notNull(),
    /** Set on `staff`. */
    minutes: integer('minutes'),
    /** Set on `third_party` and `recovery`. */
    amountCents: integer('amount_cents'),
    loggedAt: text('logged_at').notNull(),
    loggedBy: text('logged_by').notNull(),
    voidedAt: text('voided_at'),
    voidedBy: text('voided_by'),
    voidReason: text('void_reason'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('vendor_abuse_cost_entries_suspension_idx').on(t.suspensionId)],
);

/**
 * AECI-1623: one row per payment Terminate refunds. `refund_cents` is what the vendor
 * gets: `gross_cents` less `cost_applied_cents`. `pending` is written in the terminate
 * batch and settled after commit. `manual` is an invoice-paid subscription the operator
 * pays by hand. The row id is the Stripe idempotency key, so a retry can never pay twice.
 */
export const vendorTerminationRefunds = sqliteTable(
  'vendor_termination_refunds',
  {
    id: uuidPk(),
    suspensionId: text('suspension_id')
      .notNull()
      .references(() => vendorSuspensions.id),
    /** Set on a `manual` row: the invoice-paid subscription. */
    licenseId: text('license_id'),
    stripeSubscriptionId: text('stripe_subscription_id'),
    stripeInvoiceId: text('stripe_invoice_id'),
    stripePaymentIntentId: text('stripe_payment_intent_id'),
    paidCents: integer('paid_cents').notNull(),
    grossCents: integer('gross_cents').notNull(),
    costAppliedCents: integer('cost_applied_cents').notNull(),
    refundCents: integer('refund_cents').notNull(),
    currency: text('currency').notNull(),
    /** `pending` | `succeeded` | `failed` | `manual`. */
    status: text('status').notNull(),
    stripeRefundId: text('stripe_refund_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('vendor_termination_refunds_suspension_idx').on(t.suspensionId)],
);

/**
 * Early-unassign requests (AECI-1373, E4.4; `VENDOR_SIGNUP_PROCESS.md` §2 decision 11
 * and §3 step 8). An owner seat asks AECi to take a live license off its product
 * before renewal. Written by `POST /api/vendor/licenses/:id/release-request`, decided
 * on `/admin/requests` (`PATCH /api/admin/license-release-requests/:id`,
 * `ADMIN_PANEL_SPEC.md` §5.17). An approve unassigns the license through
 * `unassignLicenseStatements` (`lib/license.ts`): it stays live, keeps its term dates
 * and goes back to the pool. A decline changes nothing on the license.
 *
 * ONE OPEN REQUEST PER LICENSE. The partial unique index
 * `license_release_requests_open_license_key` is the race guard: two concurrent asks
 * for one license cannot both commit. A decided request does not block a new one.
 *
 * `status` IS CHECK constrained (`open | approved | declined`). This is a new table, so
 * the CHECK costs nothing today. A later vocabulary change is a table recreate
 * (`docs/migrations.md` §0). Nothing references this table, so that recreate would
 * cascade into nothing.
 *
 * `license_id` is NO ACTION to `licenses`: nothing deletes a license. `vendor_id`,
 * `billing_account_id` and `product_id` are snapshots taken at request time, with no
 * FK, so a vendor or product retraction never cascades into the request history.
 * `requested_by` and `decided_by` hold a `profiles.id` with no FK, so the
 * `DELETE /api/account` erasure batch nulls them (`AUTH_AND_RLS.md` §8).
 *
 * Domain state (a request): the insert and the decision each write their `audit_log`
 * row in the same `db.batch` (ADR 0022), filed under the billing account
 * (`entity_type = 'billing_account'`, `metadata.license_id`). No `relations()` entry.
 */
export const licenseReleaseRequests = sqliteTable(
  'license_release_requests',
  {
    id: uuidPk(),
    licenseId: text('license_id')
      .notNull()
      .references(() => licenses.id),
    /** The requesting vendor. Snapshot, no FK. */
    vendorId: text('vendor_id').notNull(),
    /** The license's billing account at request time. Snapshot, no FK. */
    billingAccountId: text('billing_account_id').notNull(),
    /** The product the license was on when the owner asked. Snapshot, no FK. */
    productId: text('product_id'),
    /** The owner seat that asked. No FK; nulled by the erasure batch. */
    requestedBy: text('requested_by'),
    /** Why the owner wants the slot back. Shown to the operator. */
    reason: text('reason').notNull(),
    status: text('status').notNull().default('open'),
    /** The deciding admin's `profiles.id`. No FK; nulled by the erasure batch. */
    decidedBy: text('decided_by'),
    decidedAt: text('decided_at'),
    /** A decline's reason, shown to the vendor. NULL on an approve. */
    decisionNote: text('decision_note'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      'license_release_requests_status_check',
      sql`"status" IN ('open', 'approved', 'declined')`,
    ),
    uniqueIndex('license_release_requests_open_license_key')
      .on(t.licenseId)
      .where(sql`"status" = 'open'`),
    index('license_release_requests_status_created_idx').on(t.status, t.createdAt),
    index('license_release_requests_vendor_created_idx').on(t.vendorId, t.createdAt),
  ],
);

/**
 * Product proposals (AECI-1416, E6b.4; ADR 0042, `REVIEW_APP_PROMOTE_API.md` §4a). Once
 * a vendor owns its record (`vendors.owned_at`), promote writes nothing about it. The one
 * thing the review app may still send for an owned company is a NEW product, and it lands
 * here as a proposal the owner accepts or declines (AECI-1417) instead of being created.
 *
 * FROZEN ON SEND, AND WHOLE. `payload` is a `ProductProposalPayload`
 * (`@aeci/shared`): the product exactly as `PromoteProductSchema` validated it, plus
 * every vendor the payload named, owned and unowned, each with the AECi id it resolved
 * to. An accept (AECI-1417) creates exactly that (ruled 2026-10-19). Its taxonomy is not
 * resolved and nothing is minted. No writer updates `payload`, `ref`, `vendor_id` or
 * `proposed_at` after the insert. Integrations in the same payload that touch the
 * product are skipped, never stored (ruling Q4, 2026-10-19).
 *
 * The admin "Return records to AECi" deletes the vendor's OPEN rows in its own batch.
 * Decided rows stay.
 *
 * ONE SEND PER REF, EVER (ruling Q5). `ref` is the review app's `p:rec…` product ref, and the
 * unique index on it is the race guard: two promotes of one ref cannot both commit. A
 * re-send while open, after a decline or after an accept is refused at plan time.
 *
 * `decision` IS CHECK constrained (`accepted | declined`, NULL while open). A new table,
 * so the CHECK costs nothing today. A later vocabulary change is a table recreate
 * (`docs/migrations.md` §0). Nothing references this table, so that recreate would
 * cascade into nothing.
 *
 * `vendor_id` is NO ACTION to `vendors`. A proposal only exists on an owned vendor, and
 * an owned vendor already holds a NO ACTION `billing_accounts` row, so a vendor delete
 * is refused either way and leaves no orphan. NO ACTION also survives a `vendors`
 * recreate, where CASCADE would empty this table. `decided_by` holds a `profiles.id`
 * with no FK, so the `DELETE /api/account` erasure batch nulls it (`AUTH_AND_RLS.md`
 * §8). `created_product_id` (set on accept, AECI-1417) and `promote_job_id` have no FK:
 * both are history pointers that must survive a product retraction or a ledger prune.
 *
 * Domain state (a request): the insert, the decision and the return's delete each write
 * their `audit_log` row in the same `db.batch` (ADR 0022): `product_proposal.created`
 * from promote, `vendor.records_returned` from the return. No
 * `relations()` entry.
 */
export const productProposals = sqliteTable(
  'product_proposals',
  {
    id: uuidPk(),
    /** The owned vendor the product would join. NO ACTION FK. */
    vendorId: text('vendor_id')
      .notNull()
      .references(() => vendors.id),
    /** The review app's product ref: the identity a re-send is refused on (Q5). */
    ref: text('ref').notNull(),
    /** The validated `product` sub-object, frozen at insert. */
    payload: text('payload', { mode: 'json' }).$type<unknown>().notNull(),
    proposedAt: text('proposed_at').notNull(),
    /** The promote job that sent it. No FK. NULL only on a promote run without a job id. */
    promoteJobId: text('promote_job_id'),
    /** NULL while open, then `accepted` or `declined`. */
    decision: text('decision', { enum: ['accepted', 'declined'] }),
    decidedAt: text('decided_at'),
    /** The deciding owner seat's `profiles.id`. No FK; nulled by the erasure batch. */
    decidedBy: text('decided_by'),
    /** The product an accept created (AECI-1417). No FK. */
    createdProductId: text('created_product_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      'product_proposals_decision_check',
      sql`"decision" IS NULL OR "decision" IN ('accepted', 'declined')`,
    ),
    uniqueIndex('product_proposals_ref_key').on(t.ref),
    // The owner's "Proposed changes" list: open proposals by vendor, newest first.
    index('product_proposals_vendor_open_idx')
      .on(t.vendorId, t.proposedAt)
      .where(sql`"decision" IS NULL`),
  ],
);

/**
 * Agreement acceptances (AECI-1362, E2.4; `VENDOR_SIGNUP_PROCESS.md` §4, decisions 3, 9
 * and 17). One row is one acceptance of one version of one legal agreement: the vendor
 * terms at claim (`source = 'claim'`) or the Managed Plan Agreement at Stripe checkout
 * (`source = 'checkout'`). This table IS the acceptance record. `licenses.terms_version`
 * is only a pointer to the version a license was sold under.
 *
 * EVIDENCE, NOT AN ACCOUNT LINK. `email` is the accepting person's address and is kept.
 * `profile_id` has NO FK to `profiles`: there is no profile at claim time (E3 fills it at
 * approval), and the row must survive the person's erasure as evidence of what they
 * accepted (`AUTH_AND_RLS.md` §8). `vendor_id` has no FK either, so a vendor retraction
 * never cascades into it. `ip` and `user_agent` are recorded on the claim path only; the
 * checkout acceptance is written from the Stripe webhook and has neither.
 *
 * `document` and `source` are DELIBERATELY UNCONSTRAINED (the `listing_requests`
 * precedent above): a CHECK change on D1 is a table recreate (`docs/migrations.md` §0).
 * The vocabularies are `LEGAL_AGREEMENT_DOCUMENTS` and `AGREEMENT_ACCEPTANCE_SOURCES` in
 * `packages/shared/src/api/agreements.ts`, enforced by the one writer,
 * `lib/agreement-acceptances.ts`.
 *
 * `billing_account_id` is NO ACTION, like `licenses.billing_account_id`: nothing deletes
 * a billing account. `vendor_request_id` is SET NULL, so a deleted claim leaves the
 * acceptance standing. `listing_request_id` (AECI-1366, migration 0078) is the same for a
 * typed-in listing request: a claim-source acceptance names exactly one of the two. The partial unique index on `stripe_checkout_session_id` makes a
 * replayed checkout webhook fail its batch instead of writing a second acceptance.
 *
 * Domain state: every insert carries its `agreement.accepted` audit row in the same
 * `db.batch`. Append-only but for the 90-day evidence sweep (AECI-1636) and the legal
 * retention prune (AECI-1638, `lib/legal-retention-prune.ts`), which deletes a row six
 * years after the vendor account ends, or five after its grant ends if later. AECI-1914: no
 * row is kept forever. A claim never approved goes six years after its rejection, a row with
 * no vendor and no claim six years after acceptance, and a row whose vendor row is gone six
 * years after its `vendor.deleted` audit row. No `relations()` entry.
 */
export const agreementAcceptances = sqliteTable(
  'agreement_acceptances',
  {
    id: uuidPk(),
    /** `LEGAL_AGREEMENT_DOCUMENTS`: `vendor_terms` | `managed_plan`. No CHECK. */
    document: text('document').notNull(),
    /** The version accepted, e.g. `'1.0'`. Must be current at write time. */
    version: text('version').notNull(),
    /** `AGREEMENT_ACCEPTANCE_SOURCES`: `claim` | `checkout` | `grant` | `portal`. No CHECK. */
    source: text('source').notNull(),
    email: text('email').notNull(),
    /** A `profiles.id`, NO FK. Null at claim time until E3 fills it at approval. */
    profileId: text('profile_id'),
    /** A `vendors.id`, NO FK. */
    vendorId: text('vendor_id'),
    billingAccountId: text('billing_account_id').references(() => billingAccounts.id),
    vendorRequestId: text('vendor_request_id').references(() => vendorRequests.id, {
      onDelete: 'set null',
    }),
    /** AECI-1366: the typed-in listing request this acceptance was given on (that path
     *  has no claim row). SET NULL, like the claim link. AECI-1705: no new rows set it,
     *  because a listing request no longer shows the vendor terms box. */
    listingRequestId: text('listing_request_id').references(() => listingRequests.id, {
      onDelete: 'set null',
    }),
    stripeCheckoutSessionId: text('stripe_checkout_session_id'),
    /** ISO-8601. */
    acceptedAt: text('accepted_at').notNull(),
    /** `CF-Connecting-IP` on the claim path. Null on checkout. */
    ip: text('ip'),
    /** Truncated to 512 characters. Null on checkout. */
    userAgent: text('user_agent'),
    /** AECI-1617 (counsel Q11): who signed, as typed on the claim form. All three are
     *  NULL on a checkout acceptance (the Stripe webhook has no form) and on a row
     *  written before these columns. Evidence: never forwarded in the audit row. */
    signerName: text('signer_name'),
    signerTitle: text('signer_title'),
    companyLegalName: text('company_legal_name'),
    /** AECI-1615: a `grant` acceptance. All NULL on claim and checkout rows. The grant it
     *  activated (NO FK) and that grant's term end. No product (ruling R2): a grant lands
     *  in the pool, and later assignments stay in the audit log. */
    licenseGrantId: text('license_grant_id'),
    grantEndsAt: text('grant_ends_at'),
    /** `AGREEMENT_ACCEPTANCE_METHODS`: `portal_checkbox` | `signed_deal`. No CHECK. */
    method: text('method'),
    /** SHA-256 of the agreement text at `version` (`LEGAL_AGREEMENT_TEXT_SHA256`). */
    textSha256: text('text_sha256'),
    /** `owner` on a portal acceptance. NULL on a signed deal. */
    seatRole: text('seat_role'),
    /** A signed deal's reference and signing time. NULL on a portal acceptance. */
    dealReference: text('deal_reference'),
    dealSignedAt: text('deal_signed_at'),
    /** AECI-1615 ruling 16: the checkbox the acceptance was given on. The SHA-256 of the
     *  exact label shown (`AGREEMENT_CHECKBOX_LABELS`), and 1 when the box started
     *  unticked. Both NULL on a signed deal and on a row written before these columns. */
    checkboxLabelSha256: text('checkbox_label_sha256'),
    checkboxDefaultUnticked: integer('checkbox_default_unticked', { mode: 'boolean' }),
    /** AECI-1619 (ruling 16, migration 0118): the exact label text beside the box, the
     *  same string `checkbox_label_sha256` hashes. NULL where the hash is NULL, and on a
     *  claim under an older terms version, whose label this code no longer holds. */
    checkboxLabel: text('checkbox_label'),
    /** AECI-1619 (counsel Q14): the versions of the two policies the Vendor Terms
     *  incorporate, as the claim box named them (`LEGAL_POLICY_KNOWN_VERSIONS`). Claim
     *  rows only. NULL on a claim confirmed from a submit made before the columns. */
    listingAccuracyVersion: text('listing_accuracy_version'),
    reviewGuidelinesVersion: text('review_guidelines_version'),
    /** AECI-1619 (ruling 16): the Plans page version current at acceptance, and the
     *  SHA-256 of that version's snapshot file (`PLANS_PAGE_SHA256`). Checkout and grant
     *  rows only. NULL on a checkout whose session predates the `plans_version`
     *  metadata. */
    plansPageVersion: text('plans_page_version'),
    plansPageSha256: text('plans_page_sha256'),
    /** AECI-1636 (ruling 11, counsel Q27b): when the daily sweep nulled `ip` and
     *  `user_agent`, 90 days after `accepted_at`. NULL while they are kept, and on a row
     *  that never held either (checkout, signed deal). Lets the admin view tell
     *  "removed" from "never recorded". */
    evidenceRemovedAt: text('evidence_removed_at'),
    createdAt: createdAt(),
  },
  (t) => [
    index('agreement_acceptances_vendor_idx').on(t.vendorId),
    index('agreement_acceptances_billing_account_idx').on(t.billingAccountId),
    uniqueIndex('agreement_acceptances_stripe_session_key')
      .on(t.stripeCheckoutSessionId)
      .where(sql`"stripe_checkout_session_id" IS NOT NULL`),
  ],
);

/**
 * Published legal versions (AECI-1688, `STAGE_1_SPEC.md` §27.5, `DATABASE_SCHEMA.md`
 * §8.6i, ADR 0054). One row is one version of the vendor terms, the Managed plan
 * agreement or, since AECI-1637, the Terms of Service or the Privacy Policy, that an
 * operator published on `/admin/legal` before it takes effect. The
 * publish sends nothing: the notice email (AECI-1620), the acceptance screen (AECI-1677)
 * and reader accounts (AECI-1637) read this row later.
 *
 * `effective_at` is 12:00 UTC of the upcoming map's `effectiveOn` day
 * (`legalEffectiveAtMs`). `summary_json` is a JSON array of 1 to 10 plain-text bullets,
 * each up to 300 characters (`LegalSummarySchema`). `material` and `requires_acceptance`
 * are the operator's two answers, 0/1, and `requires_acceptance` implies `material`.
 * `expedited_reason` is `law` | `error` on a later Vendor Terms or policy version published
 * inside the 30-day window, NULL otherwise. `short_window_reason` is `first_version` on a
 * document's first version published inside it (AECI-2478), NULL otherwise. Never both. `pdf_key` names the CI-built copy in `UPLOADS`
 * (`legal/<slug>/v<version>.pdf`), and `pdf_sha256` / `pdf_bytes` describe the exact
 * bytes read at publish. `notice_enqueued_at` and `notice_vendor_count` are NULL until
 * AECI-1620 records its fan-out.
 *
 * No CHECK on `document` or `expedited_reason`, the house rule for enum-like text
 * (`agreement_acceptances.document` above): Zod owns the vocabulary, and a CHECK change
 * on D1 is a table recreate (`docs/migrations.md` §0). No FK: `published_by` is a
 * `profiles.id`, as `listing_requests.resolved_by`. The insert is
 * `routes/admin-legal-versions.ts`, which carries its `legal_version.published` audit row
 * in the same `db.batch`. Since AECI-1870 the daily `legal_first_effective_notice` job
 * also stamps `first_effective_notice_enqueued_at`, with its own audit row in its batch.
 * Nothing deletes a row.
 */
export const legalVersions = sqliteTable(
  'legal_versions',
  {
    id: uuidPk(),
    /** `LEGAL_PUBLISHABLE_DOCUMENTS`: `vendor_terms` | `managed_plan` | `terms` |
     *  `privacy` (the last two since AECI-1637). No CHECK. */
    document: text('document').notNull(),
    /** e.g. `'1.4'`. */
    version: text('version').notNull(),
    /** Epoch ms, 12:00 UTC of the manifest's `effectiveOn` day. */
    effectiveAt: integer('effective_at').notNull(),
    /** JSON array of strings. */
    summaryJson: text('summary_json').notNull(),
    material: integer('material', { mode: 'boolean' }).notNull(),
    requiresAcceptance: integer('requires_acceptance', { mode: 'boolean' }).notNull(),
    /** `LEGAL_EXPEDITED_REASONS`: `law` | `error`. Vendor Terms or (AECI-1969) a policy only. No CHECK. */
    expeditedReason: text('expedited_reason'),
    /** `LEGAL_SHORT_WINDOW_REASONS`: `first_version` (AECI-2478). Set only when a document's
     *  first version was published less than 30 days before its moment. Never set with
     *  `expedited_reason`. NULL on every earlier row. No CHECK. */
    shortWindowReason: text('short_window_reason'),
    pdfKey: text('pdf_key').notNull(),
    /** 64 lowercase hex characters. */
    pdfSha256: text('pdf_sha256').notNull(),
    pdfBytes: integer('pdf_bytes').notNull(),
    /** A `profiles.id`, NO FK. */
    publishedBy: text('published_by').notNull(),
    /** ISO-8601. */
    publishedAt: text('published_at').notNull(),
    /** ISO-8601. AECI-1620 fills it when the notice fan-out is queued. */
    noticeEnqueuedAt: text('notice_enqueued_at'),
    /** AECI-1620 fills it with the number of vendors queued. For a `terms` or `privacy`
     *  row (AECI-1637) it is the number of ACCOUNTS queued: the column keeps its name. */
    noticeVendorCount: integer('notice_vendor_count'),
    /** ISO-8601. AECI-1870: when the daily `legal_first_effective_notice` job queued the
     *  day-of notice for this row's moment (`legal-first-effective`). NULL until then, and
     *  for good on a row that is not a first in-force version. Set with its
     *  `legal_version.first_effective_notice_enqueued` audit row in one `db.batch`. */
    firstEffectiveNoticeEnqueuedAt: text('first_effective_notice_enqueued_at'),
  },
  (t) => [uniqueIndex('legal_versions_document_version_key').on(t.document, t.version)],
);

/**
 * The copyright notice log (AECI-1665, counsel Q38, `DATABASE_SCHEMA.md` §8.14,
 * `ADMIN_PANEL_SPEC.md` §5.23). One row is one DMCA notice or one counter-notice we
 * received. The Terms "Copyright complaints" section promises this log exists, and the
 * repeat-infringer count on `/admin/users/:id` reads it (`lib/dmca-notices.ts`).
 *
 * `kind` is `notice` or `counter_notice`. A counter-notice names the notice it answers in
 * `notice_id`. A notice has none. `action` is `pending`, `removed`, `disabled` or
 * `no_action`. The restore clock of a counter-notice is computed by the API from
 * `received_at`, never stored. `closed_at` starts the three-year retention. The legal
 * retention prune (`lib/legal-retention-prune.ts`, AECI-1905) deletes a notice and its
 * counter-notices together three years after the last of them closed.
 *
 * No CHECK on `kind`, `action` or `restore_outcome`, the house rule for enum-like text
 * (`legal_versions.document` above): Zod owns the vocabulary, and a CHECK change on D1 is a
 * table recreate (`docs/migrations.md` §0). No FK. `account_id` is a `profiles.id` that the
 * account-deletion batch nulls and the row stays (`AUTH_AND_RLS.md` §8, ruling 1A of
 * 2026-11-17). `vendor_id`, `notice_id`, `created_by` and `updated_by` are plain ids too.
 * The one writer is `routes/admin-dmca-notices.ts`: each insert and update carries its
 * `dmca_notice.*` audit row in the same `db.batch`. Nothing deletes a row yet. Never public.
 */
export const dmcaNotices = sqliteTable(
  'dmca_notices',
  {
    id: uuidPk(),
    /** `DMCA_NOTICE_KINDS`: `notice` | `counter_notice`. No CHECK. */
    kind: text('kind').notNull(),
    /** On a counter-notice: the `dmca_notices.id` of the notice it answers. NULL on a notice. */
    noticeId: text('notice_id'),
    /** ISO-8601. The restore clock of a counter-notice counts from it. */
    receivedAt: text('received_at').notNull(),
    /** NULL when the notice did not give it: every notice is logged on receipt. */
    submitterName: text('submitter_name'),
    /** Email, postal address and phone, as given. NULL when the notice did not give it. */
    submitterContact: text('submitter_contact'),
    /** URLs or a description of the material. NULL when the notice did not identify it.
     *  Required when `action` is `removed` or `disabled` (Zod and the route, no CHECK). */
    contentIdentified: text('content_identified'),
    /** On a notice: the copyrighted work claimed. */
    workClaimed: text('work_claimed'),
    /** A `profiles.id`, NO FK. Nulled by account deletion; the row stays. */
    accountId: text('account_id'),
    /** A `vendors.id`, NO FK. Set when the material is a vendor's logo or screenshot. */
    vendorId: text('vendor_id'),
    /** `DMCA_ACTIONS`: `pending` | `removed` | `disabled` | `no_action`. No CHECK. */
    action: text('action').notNull().default('pending'),
    /** ISO-8601. When the action was taken. */
    actionAt: text('action_at'),
    /** ISO-8601. Notice: the uploader was told. Counter-notice: sent on to the complainant. */
    forwardedAt: text('forwarded_at'),
    /** ISO-8601. Counter-notice: the complainant reported a court action. */
    courtActionAt: text('court_action_at'),
    /** `DMCA_RESTORE_OUTCOMES`: `restored` | `not_restored`. Counter-notice only. No CHECK. */
    restoreOutcome: text('restore_outcome'),
    /** ISO-8601. */
    restoreOutcomeAt: text('restore_outcome_at'),
    /** ISO-8601. Nothing more will happen. Retention counts three years from it. */
    closedAt: text('closed_at'),
    /** Operator notes. Never public. */
    notes: text('notes'),
    /** A `profiles.id`, NO FK. */
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
    /** A `profiles.id`, NO FK. */
    updatedBy: text('updated_by').notNull(),
    /** The race sentinel of the PATCH (`expected_updated_at`). */
    updatedAt: updatedAt(),
  },
  (t) => [
    index('dmca_notices_account_kind_idx')
      .on(t.accountId, t.kind)
      .where(sql`"account_id" IS NOT NULL`),
    index('dmca_notices_notice_id_idx').on(t.noticeId),
    index('dmca_notices_received_at_idx').on(t.receivedAt),
  ],
);

/**
 * Litigation holds (AECI-1638, counsel Q23a, `DATABASE_SCHEMA.md` §8.15, ADR 0058). One row
 * is one hold an admin placed on `/admin/legal`. An open row (`released_at IS NULL`) stops
 * the legal retention prune (`lib/legal-retention-prune.ts`):
 *
 *   - a `vendor` hold keeps that vendor's `audit_log` rows (`auditRowOfVendor`), its
 *     `agreement_acceptances` and `license_grants`. Other rows go on schedule (ruling 55,
 *     AECI-1970).
 *   - a `global` hold keeps everything: the run deletes nothing.
 *
 * `scope` is `global` or `vendor`, with no CHECK (the house rule for enum-like text, a CHECK
 * change on D1 is a table recreate, `docs/migrations.md` §0). `vendor_id` is a `vendors.id`,
 * NULL on a global hold, with NO FK, so a vendor retraction never cascades into a legal
 * record. The partial unique indexes hold the table to one open global hold and one open
 * hold per vendor. A release stamps the three `released_*` columns. The legal prune deletes a
 * row four years after its release, with its audit rows, because `reason` can name a person.
 *
 * Domain state: the one writer is `routes/admin-litigation-holds.ts`, and each insert and
 * release carries its `litigation_hold.*` audit row in the same `db.batch` (ADR 0022). Those
 * audit rows go only with their hold, four years after release. Never public.
 */
export const litigationHolds = sqliteTable(
  'litigation_holds',
  {
    id: uuidPk(),
    /** `LITIGATION_HOLD_SCOPES`: `global` | `vendor`. No CHECK. */
    scope: text('scope').notNull(),
    /** A `vendors.id`, NO FK. NULL on a global hold. */
    vendorId: text('vendor_id'),
    /** Why the hold was placed. Internal, never sent. */
    reason: text('reason').notNull(),
    /** The matter it serves, e.g. a Linear issue id or a case number. */
    matterReference: text('matter_reference'),
    /** A `profiles.id`, NO FK. */
    placedBy: text('placed_by').notNull(),
    /** ISO-8601. */
    placedAt: text('placed_at').notNull(),
    /** ISO-8601. NULL while the hold is open. */
    releasedAt: text('released_at'),
    /** A `profiles.id`, NO FK. */
    releasedBy: text('released_by'),
    releaseReason: text('release_reason'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('litigation_holds_open_global_idx')
      .on(t.scope)
      .where(sql`"released_at" IS NULL AND "scope" = 'global'`),
    uniqueIndex('litigation_holds_open_vendor_idx')
      .on(t.vendorId)
      .where(sql`"released_at" IS NULL AND "vendor_id" IS NOT NULL`),
    index('litigation_holds_placed_at_idx').on(t.placedAt),
  ],
);

/**
 * Where each company's change notice stands (AECI-1620, `DATABASE_SCHEMA.md` §8.6j). One row
 * per published version and company, written by `lib/legal-notice.ts`: `queued` just before
 * the company's message is sent to `aeci-legal-notice-{env}`, then `delivered` when the
 * consumer finished every recipient, or a terminal `no_recipients`, `dropped` (with
 * `last_reason`) or `expired`. `/admin/legal` counts and lists them, and the re-send skips
 * `delivered` companies.
 *
 * LOG-CLASS (ADR 0022, amendment 2026-11-12): the publish and the re-send that cause these
 * writes carry their own `audit_log` rows, and a row only records how a send went. No
 * CHECK (Zod owns `status`), no FK (a log row outlives its subjects), no prune: one row per
 * company per version is the record of a legal notice.
 */
export const legalNoticeDeliveries = sqliteTable(
  'legal_notice_deliveries',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    /** A `legal_versions.id`. No FK. */
    legalVersionId: text('legal_version_id').notNull(),
    /** A `vendors.id`. No FK. */
    vendorId: text('vendor_id').notNull(),
    /** `LEGAL_NOTICE_DELIVERY_STATUSES`. No CHECK. */
    status: text('status').notNull(),
    /** `message.attempts` of the last consumer run for this company; 0 until one runs. */
    attempts: integer('attempts').notNull().default(0),
    /** `LEGAL_NOTICE_DELIVERY_REASONS`: why the last attempt did not deliver. NULL otherwise. */
    lastReason: text('last_reason'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('legal_notice_deliveries_version_vendor_key').on(t.legalVersionId, t.vendorId),
  ],
);

/**
 * Where each ACCOUNT's change notice stands for a Terms of Service or Privacy Policy version
 * (AECI-1637, `DATABASE_SCHEMA.md` §8.6l). The account twin of `legal_notice_deliveries`:
 * one row per published version and `profiles.id`, written by `lib/legal-notice.ts` only,
 * with the same statuses (`LEGAL_NOTICE_DELIVERY_STATUSES`) and reasons. A table of its own
 * because making `legal_notice_deliveries.vendor_id` nullable would be a D1 table recreate
 * (`docs/migrations.md` §0).
 *
 * LOG-CLASS (ADR 0022, as `legal_notice_deliveries`): the publish and the re-send carry
 * their own `audit_log` rows. No CHECK, no FK (a log row outlives its subjects, and the
 * account may be deleted), no prune.
 */
export const legalNoticeReaderDeliveries = sqliteTable(
  'legal_notice_reader_deliveries',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    /** A `legal_versions.id`. No FK. */
    legalVersionId: text('legal_version_id').notNull(),
    /** A `profiles.id`. No FK. */
    profileId: text('profile_id').notNull(),
    /** `LEGAL_NOTICE_DELIVERY_STATUSES`. No CHECK. */
    status: text('status').notNull(),
    /** `message.attempts` of the last consumer run for this account; 0 until one runs. */
    attempts: integer('attempts').notNull().default(0),
    /** `LEGAL_NOTICE_DELIVERY_REASONS`. NULL when the last attempt delivered. */
    lastReason: text('last_reason'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('legal_notice_reader_deliveries_version_profile_key').on(
      t.legalVersionId,
      t.profileId,
    ),
  ],
);

/**
 * Sign-in acceptances of a Terms of Service version (AECI-1637, counsel Q34, ruling 12;
 * `DATABASE_SCHEMA.md` §8.6k). Signing in is the acceptance (ruling of 2026-11-13): the
 * login page shows one line beside the sign-in buttons, and one row is one account holder
 * signing in while one Terms version was in force. A version published with
 * `requires_acceptance` reduces rights: at the first sign-in after it an existing account
 * gets no line row and ticks a box instead (counsel Q63, ruling 53), and the tick writes the
 * row with the box label and `checkbox_default_unticked = 1`. That row is the moment the
 * version starts to apply to that account.
 *
 * EVIDENCE, NOT AN ACCOUNT LINK (ruling 1 of 2026-11-13, the vendor rule). `profile_id` has
 * NO FK to `profiles`, so the row survives the account's deletion, and keeps the user, the
 * email, the version and the time for the life of the account plus 6 years. `ip` and
 * `user_agent` are nulled 90 days after `accepted_at` by the daily sweep
 * (`lib/acceptance-evidence-removal.ts`), which stamps `evidence_removed_at`.
 *
 * `document` is `terms` only, and has no CHECK (Zod owns it, and a CHECK change on D1 is a
 * table recreate). `legal_version_id` names the `legal_versions` row of the version, NO FK,
 * and is NULL only for a version with no row. `pdf_sha256` is that row's PDF hash: the copy
 * the account holder could read. The unique `(profile_id, document, version)` index keeps
 * it once per account per version: a racing second sign-in fails its batch whole.
 *
 * Domain state: one module writes it, `lib/reader-legal-acceptance.ts`, called from
 * `POST /api/auth/profile/ensure` (the line row) and `POST /api/auth/terms/accept` (the
 * tick-box row). Each inserts with its `terms.accepted` audit row in one `db.batch`. Append-only but for the evidence sweep. The legal retention prune
 * (`lib/legal-retention-prune.ts`, AECI-1718) deletes a row six years after the account's
 * `account.deleted` audit row, once the profile is gone.
 */
export const termsAcceptances = sqliteTable(
  'terms_acceptances',
  {
    id: uuidPk(),
    /** `terms`. No CHECK. */
    document: text('document').notNull(),
    /** The version accepted, e.g. `'1.2'`. */
    version: text('version').notNull(),
    /** A `legal_versions.id`, NO FK. NULL for a version with no row. */
    legalVersionId: text('legal_version_id'),
    /** A `profiles.id`, NO FK: the row outlives the account. */
    profileId: text('profile_id').notNull(),
    /** The account's email at acceptance, from the verified session. */
    email: text('email').notNull(),
    /** ISO-8601. */
    acceptedAt: text('accepted_at').notNull(),
    /** `CF-Connecting-IP`. Nulled 90 days after `accepted_at`. */
    ip: text('ip'),
    /** Truncated to 512 characters. Nulled 90 days after `accepted_at`. */
    userAgent: text('user_agent'),
    /** The exact text the reader agreed to: the line beside the sign-in buttons
     *  (`SIGN_IN_TERMS_LINE`), or on a tick-box row the box label (`TERMS_CHANGE_BOX_LABEL`,
     *  ruling 53). The name is the vendor table's. */
    checkboxLabel: text('checkbox_label').notNull(),
    /** SHA-256 (lowercase hex, UTF-8) of `checkbox_label`. */
    checkboxLabelSha256: text('checkbox_label_sha256').notNull(),
    /** 0 on a line row: no box, the sign-in is the act. 1 on a tick-box row: the reader
     *  ticked a box that started unticked, at the first sign-in after a version that reduces
     *  their rights (counsel Q63, ruling 53, `POST /api/auth/terms/accept`). */
    checkboxDefaultUnticked: integer('checkbox_default_unticked', { mode: 'boolean' }).notNull(),
    /** The published version's `legal_versions.pdf_sha256`. NULL with `legal_version_id`. */
    pdfSha256: text('pdf_sha256'),
    /** When the daily sweep nulled `ip` and `user_agent`. NULL while they are kept. */
    evidenceRemovedAt: text('evidence_removed_at'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('terms_acceptances_profile_document_version_key').on(
      t.profileId,
      t.document,
      t.version,
    ),
  ],
);

/**
 * Stripe webhook events (AECI-1500, E9.2 of the AECI-1339 epic; `DATABASE_SCHEMA.md`
 * §8.6g). One row per Stripe event the webhook handled: the dedup ledger, exactly like
 * `promote_jobs` for promote. The INSERT is the FIRST statement of the handler's
 * `db.batch`, so a replayed event trips the primary key, the batch rolls back whole and
 * the handler answers 200 `replay`. A batch that rolled back for any other reason left
 * no row, so Stripe's retry runs the event again. Never `ON CONFLICT DO NOTHING`: that
 * would let a replay commit its license writes a second time.
 *
 * LOG-CLASS (ADR 0022, 2026-10-28 amendment): no `audit_log` row. The license, billing
 * and acceptance writes the event causes carry their own rows in the same batch; this
 * row records only that Stripe told us. An event type the handler ignores writes no row.
 *
 * `outcome` and `type` are DELIBERATELY UNCONSTRAINED (the `licenses.source` posture):
 * the vocabulary is `StripeEventOutcome` in `lib/stripe-webhook-events.ts`.
 * `subscription_id` has no FK and no index: nothing joins on it today, and the reconcile
 * (E9.5) reads Stripe, not this table. Append-only: nothing updates or deletes a row.
 * No `relations()` entry.
 */
export const stripeEvents = sqliteTable('stripe_events', {
  /** Stripe's event id, `evt_…`. */
  id: text('id').primaryKey(),
  /** Stripe's event type, e.g. `invoice.paid`. */
  type: text('type').notNull(),
  /** ISO-8601. When the webhook committed the row. */
  receivedAt: text('received_at').notNull(),
  /** What the handler did: `synced`, `no_change`, `unlinked`, `notified`, `skipped`,
   *  `ban-dead` (AECI-1589: a live subscription a ban ended, cancelled, nothing granted). */
  outcome: text('outcome').notNull(),
  /** The subscription the event is about, when it names one. */
  subscriptionId: text('subscription_id'),
});

/**
 * Vendor seat invites — the self-serve half of the §6 seat roster (AECI-664 /
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §11a). A row is an INTENT, never an account:
 * this table is why the vendor portal can add a colleague without the vendor ever
 * triggering a Supabase account create.
 *
 * ── THE ROW GRANTS NOTHING ──────────────────────────────────────────────────
 * Acceptance requires the redeemer's VERIFIED JWT email to equal `email` here, so
 * a forwarded or leaked `token` is inert — whoever holds it still has to prove
 * control of that mailbox through the ordinary sign-in. The token is an opaque
 * lookup handle, not a bearer credential, which is also why it is safe to put in
 * a URL. Shape and discipline are `mailing_list.unsubscribe_token`'s: an opaque
 * `crypto.randomUUID()`, a unique index for the direct lookup, and SOFT-delete
 * (`revoked_at`) rather than a row delete, so a revoked invite stays auditable.
 *
 * ── NO FK ON THE INVITEE ────────────────────────────────────────────────────
 * `email` is deliberately not a `profiles` reference: at insert time the invitee
 * usually has no account at all, and inventing one is the exact thing this design
 * avoids. Who actually redeemed it is recorded on the `audit_log` row
 * (`vendor_seat.invite_accepted`, `actor_id` = the redeemer), not here. So this
 * table adds one inbound FK to `profiles`, not two.
 *
 * `invited_by_id` is that one. Like
 * `reviews.reviewer_id` it is `ON DELETE SET NULL` **and** nulled
 * explicitly in the `DELETE /api/account` erasure batch (`routes/account.ts`;
 * `docs/AUTH_AND_RLS.md` §8, which is the live register) — miss either and account
 * deletion FK-fails for anyone who ever sent an invite.
 */
export const vendorSeatInvites = sqliteTable(
  'vendor_seat_invites',
  {
    id: uuidPk(),
    vendorId: text('vendor_id')
      .notNull()
      .references(() => vendors.id, { onDelete: 'cascade' }),

    /** The invitee's address, lowercased at the handler (GoTrue stores lowercase
     *  and the accept comparison must be exact — see `normalizeEmail`). */
    email: text('email').notNull(),

    /** Opaque lookup handle. Unique so the accept path is one indexed read. */
    token: text('token')
      .notNull()
      .$defaultFn(() => crypto.randomUUID()),

    invitedById: text('invited_by_id').references(() => profiles.id, { onDelete: 'set null' }),

    /** ISO-8601. Checked in TS on redeem, not by a CHECK — a CHECK change on
     *  SQLite is a full table rebuild (§1.2 / R1) and expiry is not a data
     *  integrity rule, it is a policy that may well be tuned. */
    expiresAt: text('expires_at').notNull(),

    /** Terminal states. Both null = pending; either set = spent. */
    acceptedAt: text('accepted_at'),
    revokedAt: text('revoked_at'),

    /** When the invite was last RE-sent (AECI-927). `null` means it has only
     *  ever been mailed once, at `created_at` — so every read of "when did this
     *  last go out?" is `last_sent_at ?? created_at`. Nullable rather than
     *  backfilled to `created_at` because `ALTER TABLE ADD COLUMN` on SQLite
     *  accepts only a constant default, and a nullable column keeps the
     *  migration a plain ALTER instead of a table rebuild (§1.2 / R1). */
    lastSentAt: text('last_sent_at'),

    /** Total sends including the original, so a fresh row is `1` (AECI-927).
     *  Bounds the lifetime mail per invite — the cooldown alone bounds bursts,
     *  not volume. A constant default, so the ALTER stays additive. */
    sendCount: integer('send_count').notNull().default(1),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('vendor_seat_invites_token_key').on(t.token),
    /** The roster's "pending invites for this vendor" read, and the per-vendor
     *  daily rate-limit count, which scans by `vendor_id` + `created_at`. */
    index('vendor_seat_invites_vendor_idx').on(t.vendorId, t.createdAt),
    /** The duplicate probe: "is there already a live invite for this address on
     *  this vendor?" PARTIAL, so spent rows never widen it. */
    index('vendor_seat_invites_pending_idx')
      .on(t.vendorId, t.email)
      .where(sql`"accepted_at" IS NULL AND "revoked_at" IS NULL`),
  ],
);

export const workflowInstances = sqliteTable(
  'workflow_instances',
  {
    id: uuidPk(),
    workflowType: text('workflow_type').notNull(),
    entityId: text('entity_id').notNull(),

    currentState: text('current_state').notNull(),
    linearIssueId: text('linear_issue_id'),

    initiatedBy: text('initiated_by').references(() => profiles.id),
    initiatedAt: text('initiated_at')
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    completedAt: text('completed_at'),
    finalOutcome: text('final_outcome'),
  },
  (t) => [
    index('workflow_instances_type_entity_idx').on(t.workflowType, t.entityId),
    index('workflow_instances_state_idx')
      .on(t.workflowType, t.currentState)
      .where(sql`"completed_at" IS NULL`),
    index('workflow_instances_linear_idx')
      .on(t.linearIssueId)
      .where(sql`"linear_issue_id" IS NOT NULL`),
    check(
      // The app writes all four types. The list is closed: opening it is a table
      // recreate, which is why contests and protests reuse `correction_request`.
      'workflow_instances_type_check',
      sql`"workflow_type" IN ('vendor_claim', 'review_moderation', 'correction_request', 'reviewer_ban')`,
    ),
    check(
      'workflow_instances_final_outcome_check',
      sql`"final_outcome" IN ('approved', 'rejected', 'cancelled', 'completed')`,
    ),
  ],
);

export const workflowTransitions = sqliteTable(
  'workflow_transitions',
  {
    id: uuidPk(),
    workflowId: text('workflow_id')
      .notNull()
      .references(() => workflowInstances.id, { onDelete: 'cascade' }),

    fromState: text('from_state'),
    toState: text('to_state').notNull(),
    actorId: text('actor_id').references(() => profiles.id),
    reason: text('reason'),
    metadata: text('metadata', { mode: 'json' }).$type<unknown>(),

    createdAt: createdAt(),
  },
  (t) => [index('workflow_transitions_workflow_idx').on(t.workflowId, t.createdAt)],
);

/**
 * The contestable integration fields (AECI-1008 / `STAGE_2_VENDOR_PORTAL_SPEC.md`
 * §11b). Eleven content columns on `integrations` plus `owner`, which names
 * `built_by_vendor_id`. The wire list (`INTEGRATION_CONTEST_FIELDS` in
 * `@aeci/shared`) and the CHECK below must agree; `integration-contests.spec.ts`
 * asserts it against `sqlite_master`, because a CHECK change here is a table
 * recreate.
 */
const CONTEST_FIELD_CHECK = sql`"field" IN ('name', 'mechanism_kind', 'mechanism_name', 'direction', 'description', 'listing_url', 'docs_url', 'website', 'mechanism_url', 'pricing_model', 'maturity', 'owner')`;

/**
 * Integration field contests (AECI-1008 / `STAGE_2_VENDOR_PORTAL_SPEC.md` §11b).
 *
 * A seated endpoint vendor that does NOT own an integration says "this field is
 * wrong, here is the right value, here is why". One row per challenge. The row is
 * a REQUEST, never the value: nothing here is read by a public page, and the
 * catalog changes when the owner accepts (routed to `owner`). An AECi accept files a
 * `REVIEW - ` Linear issue, and since AECI-1005 writes here only when the row is
 * claimed or it approves an owner (`routes/admin-contests.ts` header).
 *
 * ── ROUTING IS FROZEN AT SUBMIT ─────────────────────────────────────────────
 * `routed_to` and `owner_vendor_id` are snapshots taken at insert, so a later
 * change to `built_by_vendor_id` (a promote, or AECI-1005's claim flow) cannot
 * silently hand an open contest to a different decider. `current_value` is a
 * snapshot for the same reason: the decider judges what the submitter saw.
 *
 * ── `direction` IS STORED CANONICAL ─────────────────────────────────────────
 * `a_to_b | b_to_a | both`, anchored exactly as `integrations.direction` is. The
 * vendor wire speaks `inbound | outbound | both`; the translation happens at the
 * API boundary through `claimDirectionFromContext` / `…ForContext`.
 *
 * ── `proposed_value` IS NULL IN EXACTLY ONE CASE ────────────────────────────
 * An `owner` contest proposing "neither endpoint vendor owns this" (an SI or a
 * connector offers it). Every other field requires a value; the handler enforces it.
 *
 * ── TWO ANCHORS, EXACTLY ONE SET (AECI-1092) ───────────────────────────────
 * A contest sits on an `integrations` row (`integration_id`) or on a
 * `connector_evidenced_pairs` row (`evidenced_pair_id`), never both and never
 * neither: `integration_field_challenges_anchor_check` is the sum-form CHECK
 * `claims_anchor_check` uses. `0050_…` rebuilt the table to add the second anchor
 * (SQLite cannot relax a NOT NULL in place). NOTHING holds a foreign key INTO this
 * table, which is what made that rebuild safe; `test/d1.spec.ts` pins the empty
 * list. A future rebuild must re-check it first (`docs/migrations.md` §3.3a).
 *
 * ── CASCADE ─────────────────────────────────────────────────────────────────
 * Both anchors are `ON DELETE CASCADE`: a retraction deletes the anchor row and takes
 * its contests with it. Accepted for rows that are not vendor-held, which carry no
 * owner-side state; AECI-1005 and AECI-1088 fence moves and deletes on vendor-held ones.
 * A promote cross-table move (AECI-888) does NOT lose them: since AECI-1110 it
 * re-anchors every contest onto the destination row before it drops the source
 * (`routes/promote-contests.ts`). `SET NULL` is not an option: it would leave a row with
 * no anchor, which the CHECK refuses, so the parent DELETE would fail instead. This
 * table is therefore a cascade child of `integrations` (with `claims` and
 * `integration_vendor_links`) AND of `connector_evidenced_pairs` (with `claims`),
 * and `test/d1.spec.ts` pins both lists — the next recreate of either parent must
 * carry it out of the way first (`docs/migrations.md` §3.3a).
 *
 * ── PROFILES ────────────────────────────────────────────────────────────────
 * `submitted_by`, `decided_by`, `protested_by`, `protest_replied_by` and
 * `protest_decided_by` are inbound FKs to `profiles.id`, all `ON DELETE SET NULL`
 * AND nulled explicitly in the `DELETE /api/account` erasure batch
 * (`docs/AUTH_AND_RLS.md` §8).
 *
 * `workflow_id` points at a `correction_request` instance whose `entity_id` is this
 * row's id. That type is REUSED rather than added, because
 * `workflow_instances_type_check` is closed and opening it is a table recreate.
 */
export const integrationFieldChallenges = sqliteTable(
  'integration_field_challenges',
  {
    id: uuidPk(),
    /** The `integrations` anchor. NULL when the contest sits on an evidenced pair. */
    integrationId: text('integration_id').references(() => integrations.id, {
      onDelete: 'cascade',
    }),
    /** The `connector_evidenced_pairs` anchor (AECI-1092). NULL on an `integrations`
     *  contest. `direction` values on such a row are in the pair's canonical A/B
     *  frame (`product_a_id < product_b_id`). */
    evidencedPairId: text('evidenced_pair_id').references(() => connectorEvidencedPairs.id, {
      onDelete: 'cascade',
    }),
    field: text('field').notNull(),
    /** What the integration held at submit time, in storage form. */
    currentValue: text('current_value'),
    proposedValue: text('proposed_value'),
    reason: text('reason').notNull(),

    submitterVendorId: text('submitter_vendor_id')
      .notNull()
      .references(() => vendors.id, { onDelete: 'cascade' }),
    submittedBy: text('submitted_by').references(() => profiles.id, { onDelete: 'set null' }),

    routedTo: text('routed_to').notNull(),
    /** Snapshot of `integrations.built_by_vendor_id` at submit. */
    ownerVendorId: text('owner_vendor_id').references(() => vendors.id, { onDelete: 'set null' }),

    status: text('status').notNull().default('open'),
    decisionNote: text('decision_note'),
    decidedBy: text('decided_by').references(() => profiles.id, { onDelete: 'set null' }),
    decidedAt: text('decided_at'),

    /** The `REVIEW - ` issue an AECi accept files (routed_to = 'aeci' only). The
     *  URL rides along for the same reason `vendor_requests.linear_issue_url` does
     *  (AECI-261): an admin screen cannot build a Linear link from a node id. */
    upstreamLinearIssueId: text('upstream_linear_issue_id'),
    upstreamLinearIssueUrl: text('upstream_linear_issue_url'),

    workflowId: text('workflow_id').references(() => workflowInstances.id, {
      onDelete: 'set null',
    }),

    /**
     * Set while this contest sits with AECi ONLY because its owner vendor has no
     * unbanned `vendor_admin` seat (AECI-989, migration 0048). A revoke that leaves
     * no unbanned seat re-routes open owner contests here, and a contest submitted in
     * that window routes here too; both carry the stamp. A termination does not
     * stamp: since AECI-1589 it returns the records and moves the contests unstamped. An unban routes every
     * stamped open contest back to the owner and clears it, when the row has been
     * claimed by that owner since before the stamp. Revoking the last seat keeps the
     * stamp and routes nothing back, because the hand-back ends the claim the return
     * requires (`lib/vendor-handback.ts`). NULL on every other row.
     */
    ownerSeatLapsedAt: text('owner_seat_lapsed_at'),

    // ── Protest to AECi (AECI-1009, §11b.12; migration 0047, hand-authored) ──
    // `protest_status` and `protest_basis` carry COLUMN-level CHECKs written by
    // hand into the migration, never a table-level `check()` here: declaring one
    // would make every later `db:generate` render a recreate of this cascade child.
    // The four FK columns likewise got their `ON DELETE SET NULL` by hand, because
    // drizzle-kit's `ADD … REFERENCES` drops the clause (`docs/migrations.md` §0).
    protestStatus: text('protest_status'),
    protestBasis: text('protest_basis'),
    protestReason: text('protest_reason'),
    /** JSON array of up to three http(s) URLs. */
    protestEvidence: text('protest_evidence'),
    protestedBy: text('protested_by').references(() => profiles.id, { onDelete: 'set null' }),
    protestedAt: text('protested_at'),
    /** `protested_at + 14 days`, stored so a later constant cannot move it. */
    protestReplyDueAt: text('protest_reply_due_at'),
    protestReply: text('protest_reply'),
    /** JSON array of up to three http(s) URLs. */
    protestReplyEvidence: text('protest_reply_evidence'),
    protestRepliedBy: text('protest_replied_by').references(() => profiles.id, {
      onDelete: 'set null',
    }),
    protestRepliedAt: text('protest_replied_at'),
    protestDecisionNote: text('protest_decision_note'),
    protestDecidedBy: text('protest_decided_by').references(() => profiles.id, {
      onDelete: 'set null',
    }),
    protestDecidedAt: text('protest_decided_at'),
    /** The protest's own `correction_request` instance (the contest's second). */
    protestWorkflowId: text('protest_workflow_id').references(() => workflowInstances.id, {
      onDelete: 'set null',
    }),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // AECI-1009: the admin Protests view and the badge's open-protest term.
    index('integration_field_challenges_protest_idx')
      .on(t.protestStatus, t.protestedAt)
      .where(sql`"protest_status" IS NOT NULL`),
    // One OPEN contest per (integration, field, submitting vendor). Partial, so a
    // decided or withdrawn row never blocks a fresh challenge.
    uniqueIndex('integration_field_challenges_open_key')
      .on(t.integrationId, t.field, t.submitterVendorId)
      .where(sql`"status" = 'open'`),
    // AECI-1092: the same rule on the evidenced-pair anchor. The index above cannot
    // cover it: its leading column is NULL on these rows, and SQLite treats NULLs as
    // distinct in a unique index.
    uniqueIndex('integration_field_challenges_open_evidenced_key')
      .on(t.evidencedPairId, t.field, t.submitterVendorId)
      .where(sql`"status" = 'open' AND "evidenced_pair_id" IS NOT NULL`),
    // The owner's "received" list and its cursor.
    index('integration_field_challenges_owner_idx').on(t.ownerVendorId, t.status),
    // The admin queue: AECi-routed rows by status, newest first.
    index('integration_field_challenges_queue_idx').on(t.routedTo, t.status, t.createdAt),
    // The submitter's "submitted" list and its cursor.
    index('integration_field_challenges_submitter_idx').on(t.submitterVendorId, t.updatedAt),
    check('integration_field_challenges_field_check', CONTEST_FIELD_CHECK),
    // AECI-1092: exactly one anchor, in the sum form `claims_anchor_check` uses.
    check(
      'integration_field_challenges_anchor_check',
      sql`(("integration_id" IS NOT NULL) + ("evidenced_pair_id" IS NOT NULL)) = 1`,
    ),
    check('integration_field_challenges_routed_to_check', sql`"routed_to" IN ('owner', 'aeci')`),
    check(
      'integration_field_challenges_status_check',
      sql`"status" IN ('open', 'accepted', 'declined', 'withdrawn')`,
    ),
  ],
);

/**
 * Per-side integration links (AECI-1007 / ADR 0035 decision 6). Each endpoint vendor
 * stores its OWN marketplace listing and docs link on an integration, beside the
 * other side's. Written only by `PUT`/`DELETE /api/vendor/integrations/:id/links/…`;
 * promote never writes it (`promote-vendor-links.spec.ts` asserts that).
 *
 * **The side is an endpoint PRODUCT id, never `a`/`b` or source/target.** Promote
 * swaps an unclaimed row's source and target in bulk (AECI-920's direction
 * corrections), so a positional key would silently re-attribute one vendor's link to
 * the other. A product id survives a swap unchanged. An endpoint RE-POINT (the row
 * now joins a different product) leaves the old product's link stored and unread:
 * every reader joins on the row's current endpoints.
 *
 * **`product_id` carries no foreign key, deliberately.** The link cannot outlive its
 * product anyway, because deleting an endpoint product cascades the integration and
 * the integration cascades this row. An FK would add a second path into `products`
 * that `retract-product.ts` must decide for, and buy nothing.
 *
 * **A leaf child of `integrations`** (`ON DELETE CASCADE`). A recreate of
 * `integrations` would empty it (`docs/migrations.md` §3.3a), which is why
 * `src/test/d1.spec.ts` pins it in the child list. It has no children of its own,
 * and its `kind` CHECK is table-level because a recreate of THIS table is cheap.
 *
 * No profile id is stored: the acting seat is on the audit row, so GDPR erasure has
 * nothing to do here. `vendor_id` is provenance (which company wrote it), `SET NULL`
 * so a vendor retraction detaches rather than deletes it.
 */
export const integrationVendorLinks = sqliteTable(
  'integration_vendor_links',
  {
    id: uuidPk(),
    integrationId: text('integration_id')
      .notNull()
      .references(() => integrations.id, { onDelete: 'cascade' }),
    productId: text('product_id').notNull(),
    kind: text('kind').notNull(),
    url: text('url').notNull(),
    vendorId: text('vendor_id').references(() => vendors.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('integration_vendor_links_side_kind_key').on(t.integrationId, t.productId, t.kind),
    check('integration_vendor_links_kind_check', sql`"kind" IN ('listing', 'docs')`),
  ],
);

// ===========================================================================
// Private row threads (AECI-1145 / AECI-1534, STAGE_2_ATTESTATIONS_SPEC.md §15.5,
// DATABASE_SCHEMA.md §8.10)
// ===========================================================================

/**
 * One private thread per data row (`claims.id`) between the two endpoint vendors.
 * Created on the first message, never in advance (§15.2).
 *
 * **`claim_id` is `ON DELETE SET NULL`, not cascade.** Claims get deleted by
 * promote's reconcile, the connector-catalog arm, `retract-product.ts` and a vendor
 * deleting a row it added, and the thread must outlive them all (§15.5, ruling 5). A thread whose claim is gone is
 * still reached through `vendor_a_id` / `vendor_b_id`, and `anchor_snapshot` names
 * the row it was about. A recreate of `claims` therefore NULLs every `claim_id` on
 * its DROP, so it must carry this table through a `__carry_*` table
 * (`docs/migrations.md` §3.3a). `d1.spec.ts` pins the inbound list of `claims`.
 *
 * **The three vendor FKs are NO ACTION, deliberately.** A thread is two companies'
 * record. CASCADE would let one company's deletion take the other company's
 * messages with it, uncounted. SET NULL would leave a message that can no longer
 * say "{Company} · {date}" (§15.4) and a thread no vendor can reach. NO ACTION makes
 * D1 refuse the vendor DELETE while any thread names the vendor, so
 * `retract-vendor.ts` classifies all three as `refuse`. The 2-year retention sweep
 * (§15.10) is the only path that removes a thread.
 *
 * **CHECKs are hand-written COLUMN constraints in `0100`, absent from here.** A
 * table-level `check()` makes every later `db:generate` that touches one render a
 * recreate, and a recreate of this table fires the cascade below
 * (`docs/migrations.md` §3.3a). `migration-0100.spec.ts` asserts they are still in
 * the live DDL:
 *   - `claim_threads_closed_reason_check`: the §15.5 vocabulary.
 *   - `claim_threads_closed_pair_check`: `closed_at` and `closed_reason` are set
 *     together or not at all.
 *   - `claim_threads_distinct_vendors_check`: the two companies differ (§15.2).
 *
 * No `relations()` entry: the routes read with explicit joins, like the contest
 * table. Never public: nothing in search, Algolia, ranking or a cached SSR page
 * reads it (§15.3).
 */
export const claimThreads = sqliteTable(
  'claim_threads',
  {
    id: uuidPk(),
    claimId: text('claim_id').references(() => claims.id, { onDelete: 'set null' }),
    vendorAId: text('vendor_a_id')
      .notNull()
      .references(() => vendors.id),
    vendorBId: text('vendor_b_id')
      .notNull()
      .references(() => vendors.id),
    /** `{ anchorId, dataObjectId }`. Written only when the thread closes
     *  `claim_removed`, so the admin read can still name the row (§15.5). */
    anchorSnapshot: text('anchor_snapshot', { mode: 'json' }).$type<unknown>(),
    closedAt: text('closed_at'),
    /** `retired | withdrawn | claim_removed | not_attestable` (§15.10). */
    closedReason: text('closed_reason'),
    helpRequestedAt: text('help_requested_at'),
    createdAt: createdAt(),
  },
  (t) => [
    // One thread per claim. Partial, so any number of claim-less threads may exist.
    uniqueIndex('claim_threads_claim_key')
      .on(t.claimId)
      .where(sql`"claim_id" IS NOT NULL`),
    // "The caller's threads", by either side: the `threads` cursor scope (§15.9)
    // and the digest. Also serves D1's NO ACTION check on a vendor DELETE.
    index('claim_threads_vendor_a_idx').on(t.vendorAId),
    index('claim_threads_vendor_b_idx').on(t.vendorBId),
  ],
);

/**
 * Messages on a thread (§15.4). Plain text, 1..2000 chars after trim
 * (API-validated). No edits. A soft delete sets `deleted_at` and the body leaves
 * every vendor read. The text stays here for AECi until the 2-year delete. No
 * `audit_log` row carries it (§15.7, ruled 2026-10-29).
 *
 * `thread_id` cascades: the thread row, its messages and its read markers go
 * together, and only the retention sweep deletes a thread (§15.10).
 * `author_profile_id` is SET NULL and is ALSO nulled explicitly by the
 * `DELETE /api/account` batch (§15.5). The body and `author_vendor_id` stay.
 */
export const claimThreadMessages = sqliteTable(
  'claim_thread_messages',
  {
    id: uuidPk(),
    threadId: text('thread_id')
      .notNull()
      .references(() => claimThreads.id, { onDelete: 'cascade' }),
    authorProfileId: text('author_profile_id').references(() => profiles.id, {
      onDelete: 'set null',
    }),
    /** The author's company, stamped at post time. NO ACTION, see `claimThreads`. */
    authorVendorId: text('author_vendor_id')
      .notNull()
      .references(() => vendors.id),
    body: text('body').notNull(),
    createdAt: createdAt(),
    deletedAt: text('deleted_at'),
  },
  (t) => [
    // The thread read, oldest first (§15.5). Also serves the retention sweep's
    // per-thread `max(created_at)` and the cursor's per-thread max (§15.9, §15.10).
    index('claim_thread_messages_thread_created_idx').on(t.threadId, t.createdAt, t.id),
  ],
);

/**
 * Per-seat read markers (§15.8). Written when a seat opens a thread. A derived
 * service write, exempt from audit under ADR 0022 (2026-10-29 amendment), like
 * `user_activity_daily`. Both FKs cascade: the marker goes with its thread (the
 * retention sweep) and with its person (account erasure).
 */
export const claimThreadReads = sqliteTable(
  'claim_thread_reads',
  {
    threadId: text('thread_id')
      .notNull()
      .references(() => claimThreads.id, { onDelete: 'cascade' }),
    profileId: text('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    readAt: text('read_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.threadId, t.profileId] }),
    // The digest's "seats with an unread thread" and the erasure cascade.
    index('claim_thread_reads_profile_idx').on(t.profileId),
  ],
);

/**
 * First-use acknowledgments of the private-thread rules (AECI-1616, counsel Q9,
 * `STAGE_2_ATTESTATIONS_SPEC.md` §15.17). One row per company, per integration,
 * per other company, per accepted text version: the acknowledgment names the
 * company the messages go to, and a co-owned endpoint can give two rows on one
 * integration different counterparties (ruled 2026-11-06). Written in the batch of
 * the company's first post to that company on that integration, with one
 * `thread.acknowledged` audit row. A row older than `THREAD_ACK_MATERIAL_SINCE` no
 * longer counts, so the next first post writes a new row (AECI-1641). A post with
 * no counting row and no acknowledgment answers `409 THREAD_ACK_REQUIRED`.
 *
 * **No FK on `vendor_id`, `other_vendor_id` or `integration_id`.** The row is the
 * record that a company accepted the rules. It must outlive a deleted integration
 * or vendor, like `audit_log.vendor_id`, and no cascade may take it silently. So no
 * retraction lane or coverage map names it. `profile_id` is the acknowledging seat:
 * SET NULL, and nulled explicitly by the `DELETE /api/account` batch (§15.5).
 */
export const claimThreadAcknowledgments = sqliteTable(
  'claim_thread_acknowledgments',
  {
    id: uuidPk(),
    vendorId: text('vendor_id').notNull(),
    integrationId: text('integration_id').notNull(),
    otherVendorId: text('other_vendor_id').notNull(),
    profileId: text('profile_id').references(() => profiles.id, { onDelete: 'set null' }),
    /** `THREAD_ACK_TEXT_VERSION` of the text the seat accepted. */
    textVersion: text('text_version').notNull(),
    acknowledgedAt: text('acknowledged_at').notNull(),
  },
  (t) => [
    // AECI-1641: the version is in the key, so a material bump adds a new row and
    // keeps the older acceptance on record.
    uniqueIndex('claim_thread_acknowledgments_key').on(
      t.vendorId,
      t.integrationId,
      t.otherVendorId,
      t.textVersion,
    ),
    // The account-erasure null.
    index('claim_thread_acknowledgments_profile_idx').on(t.profileId),
  ],
);

export const auditLog = sqliteTable(
  'audit_log',
  {
    id: uuidPk(),

    actorId: text('actor_id').references(() => profiles.id),
    actorType: text('actor_type').notNull(),

    action: text('action').notNull(),
    entityType: text('entity_type'),
    entityId: text('entity_id'),

    beforeState: text('before_state', { mode: 'json' }).$type<unknown>(),
    afterState: text('after_state', { mode: 'json' }).$type<unknown>(),
    metadata: text('metadata', { mode: 'json' }).$type<unknown>(),

    // AECI-1192 / AECI-1193 (DATABASE_SCHEMA.md §8.4). The vendor the row is ABOUT
    // (acting vendor on a vendor-actor row; the vendor HOLDING the entity on an
    // admin/system row; the recipient on `notification.sent`), the one product the
    // row is about, and the vendor's plan at write time. Deliberately no FK (a
    // retraction must not erase or block attribution) and no CHECK (a CHECK change
    // forces a D1 table recreate, docs/migrations.md §0). Old rows stay NULL: no
    // backfill (ruling 2026-10-04).
    vendorId: text('vendor_id'),
    productId: text('product_id'),
    vendorTier: text('vendor_tier'),
    vendorEntitlementStatus: text('vendor_entitlement_status'),
    // AECI-1376 (DATABASE_SCHEMA.md §8.4). The plan, at write time, of the write's
    // CAUSE product: the product whose license decides search-engine resubmission
    // (STAGE_2_PAID_TIERS_SPEC.md §3.3(d)). NULL when the write names no product or
    // was written before this change. Same no-CHECK, no-backfill rules as above.
    productTier: text('product_tier'),
    productEntitlementStatus: text('product_entitlement_status'),

    createdAt: createdAt(),
  },
  (t) => [
    index('audit_log_entity_idx').on(t.entityType, t.entityId, t.createdAt),
    index('audit_log_action_idx').on(t.action, t.createdAt),
    index('audit_log_created_at_idx').on(t.createdAt),
    index('audit_log_actor_idx')
      .on(t.actorId, t.createdAt)
      .where(sql`"actor_id" IS NOT NULL`),
    index('audit_log_vendor_idx')
      .on(t.vendorId, t.createdAt)
      .where(sql`"vendor_id" IS NOT NULL`),
    index('audit_log_product_idx')
      .on(t.productId, t.createdAt)
      .where(sql`"product_id" IS NOT NULL`),
    check(
      'audit_log_actor_type_check',
      sql`"actor_type" IN ('user', 'admin', 'system', 'workflow')`,
    ),
    // NOTE: audit_log.entity_type is intentionally UNCONSTRAINED (freeform) — the
    // app writes 'review', 'vendor_request', 'profile', etc. The entity_type CHECK
    // belongs to `translations`, not here (Postgres baseline §audit_log).
  ],
);

/**
 * AECi field corrections with a lock (AECI-1237, ADR 0039, `DATABASE_SCHEMA.md` §8.9,
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.5).
 *
 * One row per correction. While `lifted_at` is NULL the lock is active: a vendor write
 * that would change `field` on the entity answers `409 FIELD_LOCKED_BY_AECI`. A lift
 * stamps the three `lifted_*` columns and keeps the row as history, so a field can be
 * locked again later under a new row. At most ONE active lock per (entity, field), by
 * the partial unique index.
 *
 * `entity_type` is promote's vocabulary: `vendor`, `product`, `integration` or
 * `connector_evidenced_pair`. `field` is the record's wire name (`phone_number`,
 * `docs_url`). `value` is the JSON of what AECi wrote (text, a year, or `null`), kept
 * so the lock says what it locks even after the column moves on (promote after an
 * un-claim, say).
 *
 * **Deliberately no FK and no CHECK.** No FK into the four entity tables: a lock row is
 * history, and an FK would cascade it away with a retraction or block one (the retract
 * scripts' FK-coverage specs would also have to own it). No FK from `set_by` /
 * `lifted_by` to `profiles`: as with audit metadata, an admin's id stays on the record.
 * No CHECK: a CHECK change forces a D1 table recreate (`docs/migrations.md` §0); the
 * vocabulary is enforced by `AdminSetFieldOverrideSchema`.
 */
export const fieldOverrides = sqliteTable(
  'field_overrides',
  {
    id: uuidPk(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    field: text('field').notNull(),
    /** A facet lock (AECI-1382) stores its sorted slug array here. No migration:
     *  the column was always JSON. */
    value: text('value', { mode: 'json' }).$type<string | number | null | string[]>(),
    /** Shown to the vendor (AECI-1159's `reasonVisibility: 'vendor'` rule). */
    reason: text('reason').notNull(),
    /** Never shown to a vendor. */
    internalNote: text('internal_note'),
    /** Where AECi read the corrected value (AECI-1614). Public, beside the "Corrected"
     *  caption. Required on a new correction by `AdminSetFieldOverrideSchema`, NULL on an
     *  older row, which renders the date alone. No CHECK: the schema owns the rule. */
    sourceUrl: text('source_url'),
    /** The vendor that held the entity when the lock was set. Who was told. */
    vendorId: text('vendor_id'),
    setBy: text('set_by'),
    setAt: text('set_at').notNull(),
    liftedBy: text('lifted_by'),
    liftedAt: text('lifted_at'),
    /** Shown to the vendor, like `reason`. */
    liftReason: text('lift_reason'),
  },
  (t) => [
    uniqueIndex('field_overrides_active_key')
      .on(t.entityType, t.entityId, t.field)
      .where(sql`"lifted_at" IS NULL`),
    index('field_overrides_entity_idx').on(t.entityType, t.entityId),
    index('field_overrides_vendor_idx')
      .on(t.vendorId, t.setAt)
      .where(sql`"vendor_id" IS NOT NULL`),
  ],
);

/**
 * The listing-hide log (AECI-1238, ADR 0052). One row per hide of a company or a
 * product, never deleted: a restore stamps `restored_*` on the row instead. The live
 * state is the `hidden_at` / `hidden_hide_id` pair on `vendors` and `products`; this
 * table is the record of when AECi received the request, why it hid the listing and
 * when it restored it.
 *
 * A company hide writes one `vendor` row plus one `product` CHILD row (`parent_id`
 * = the company's row) for every joined product it hid. A product already hidden by
 * its own hide keeps it and gets no child row, so a company restore re-shows exactly
 * the products it hid.
 *
 * No FK and no CHECK, on the `field_overrides` precedent: the Zod schemas in
 * `@aeci/shared` (`api/listing-hides.ts`) own the vocabulary, and a CHECK change would
 * force a recreate (`docs/migrations.md` §0).
 */
export const listingHides = sqliteTable(
  'listing_hides',
  {
    id: uuidPk(),
    /** `vendor` | `product`. */
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    /** The company row this product row cascaded from. NULL on a direct hide. */
    parentId: text('parent_id'),
    /** `complaint_under_review` | `lawful_order` | `defunct`. */
    kind: text('kind').notNull(),
    /** Shown to the vendor (§11d.2 `reasonVisibility: 'vendor'`). */
    reason: text('reason').notNull(),
    /** Never shown to a vendor. */
    internalNote: text('internal_note'),
    /** When AECi received the request (ISO date or instant). */
    receivedAt: text('received_at').notNull(),
    /** The public source behind a complaint. Required for `complaint_under_review`. */
    sourceUrl: text('source_url'),
    setBy: text('set_by'),
    setAt: text('set_at').notNull(),
    restoredBy: text('restored_by'),
    restoredAt: text('restored_at'),
    /** Shown to the vendor, like `reason`. */
    restoreReason: text('restore_reason'),
  },
  (t) => [
    index('listing_hides_entity_idx').on(t.entityType, t.entityId, t.setAt),
    index('listing_hides_parent_idx')
      .on(t.parentId)
      .where(sql`"parent_id" IS NOT NULL`),
  ],
);

/**
 * The single-value hide (AECI-1238 section B, ADR 0052 amendment, §11d.7). One row per
 * hide of one field on a vendor-held record, never deleted: a clear stamps `cleared_*`
 * on the row instead. While `cleared_at` is NULL the public read masks the field to
 * null and lists it in `under_review`.
 *
 * Its own table, not a `field_overrides` kind: a hide is not an edit lock (the vendor's
 * own edit ends it), and a kind column would need a filter on every lock reader and on
 * `field_overrides_active_key`.
 *
 * `clear_kind` is `restored` (an admin decided the value stands), `corrected` (an AECi
 * correction replaced it) or `vendor_edit` (the vendor changed it). No FK and no CHECK,
 * on the `field_overrides` precedent: `@aeci/shared` `api/field-hides.ts` owns the
 * vocabulary, and a CHECK change would force a recreate (`docs/migrations.md` §0).
 */
export const fieldHides = sqliteTable(
  'field_hides',
  {
    id: uuidPk(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    /** The wire field name the record's own vendor PATCH uses. */
    field: text('field').notNull(),
    /** Shown to the vendor (§11d.2 `reasonVisibility: 'vendor'`). Never public. */
    reason: text('reason').notNull(),
    /** Never shown to a vendor. */
    internalNote: text('internal_note'),
    /** The public source behind the request. Shown to the vendor, never public. */
    sourceUrl: text('source_url').notNull(),
    /** When AECi received the request (ISO date or instant). The clocks run from it. */
    receivedAt: text('received_at').notNull(),
    /** The vendor that held the record when it was hidden. Who was told. */
    vendorId: text('vendor_id'),
    setBy: text('set_by'),
    setAt: text('set_at').notNull(),
    clearedBy: text('cleared_by'),
    clearedAt: text('cleared_at'),
    /** `restored` | `corrected` | `vendor_edit`. */
    clearKind: text('clear_kind'),
    /** Shown to the vendor on a restore. NULL on a vendor edit. */
    clearReason: text('clear_reason'),
    /**
     * AECI-2315. `json_quote()` of the live value when the hide was set, written in SQL
     * from the record in the same INSERT. The public read masks only while the live
     * value still equals it, so a new value (a promote, on an AECi-held record) ends the
     * hide without promote touching this table. NULL on a hide set before AECI-2315:
     * that hide masks until it is cleared, as before.
     */
    hiddenValue: text('hidden_value'),
  },
  (t) => [
    uniqueIndex('field_hides_active_key')
      .on(t.entityType, t.entityId, t.field)
      .where(sql`"cleared_at" IS NULL`),
    index('field_hides_vendor_idx')
      .on(t.vendorId, t.setAt)
      .where(sql`"vendor_id" IS NOT NULL`),
  ],
);

/**
 * Exactly-once guard for the async promote ingest (AECI-571 / ADR 0021).
 *
 * Cloudflare Workflows guarantee a step runs *at least* once: if the engine dies in
 * the window between the ingest's `db.batch` committing and the step result being
 * persisted, the step callback re-executes on resume. The plan phase then mints fresh
 * `crypto.randomUUID()`s and re-derives the slug against the row it just committed, so
 * an unguarded replay lands a *created* product twice — as `revit` AND `revit-2`.
 *
 * The guard is this primary key, not application logic. `runPromoteIngest` pushes the
 * INSERT as the FIRST statement of the same atomic `db.batch` as the promote's writes,
 * so a replayed batch trips the PK and D1 rolls the WHOLE batch back — the duplicate is
 * impossible rather than detected afterwards. `result` then lets the replay return an
 * identical `PromoteIngestResult` (same ids, same slug), so the job still completes and
 * the post-commit hooks — which never fired for the lost attempt, being dispatched from
 * `run()` *after* the step — fire exactly once.
 *
 * Internal bookkeeping, NOT a curation-tool key: `job_id` is AECi's own promote job id
 * (= the Workflow instance id), so the AECI-562 ruling that no curation-tool record
 * id belongs in this schema is untouched (ADR 0029).
 *
 * Deliberately has NO foreign keys: a cascade delete would silently drop the guard and
 * re-open the window. For the same reason, deleting a row is a safety regression rather
 * than housekeeping — any future prune floor must be >= 90 days, the TTL of the KV
 * result mirror this row backstops (`PROMOTE_RESULT_TTL_SECONDS`).
 */
export const promoteJobs = sqliteTable(
  'promote_jobs',
  {
    /** The caller-supplied promote job id, which is also the Workflow instance id.
     *  Deliberately not `uuidPk()`: the value is always supplied, never generated here
     *  (`PromoteJobIdSchema` — 8-100 chars of `[A-Za-z0-9_-]`). */
    jobId: text('job_id').primaryKey(),
    /** The committed `PromoteJobLedger` envelope (`routes/promote.ts`) — the ID map plus
     *  everything the post-commit hooks read, minus the per-session D1 bookmark. Typed
     *  `unknown` here, like `stats_cache.value`, so this module stays a leaf: narrowing
     *  belongs to the ingest that owns the envelope. */
    result: text('result', { mode: 'json' }).$type<unknown>().notNull(),
    createdAt: createdAt(),
  },
  // The write path is served by the PK; this indexes the only sane ops query on the
  // table (time-windowed) and makes a future range-delete prune cheap.
  (t) => [index('promote_jobs_created_at_idx').on(t.createdAt)],
);

// ===========================================================================
// Analytics and caching (§9)
// ===========================================================================

export const pageViews = sqliteTable(
  'page_views',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),

    // `path` is the route the WRITER named: the pattern (`/products/:slug`) when it
    // knows one (the gateway's arrival on a detail, pair or browse page, parsed from
    // the URL since AECI-1297), the concrete path otherwise (the browser tracker,
    // any other page). `concrete_path` is always
    // the real URL path — locale-stripped, no query or hash — so a taxonomy row can
    // say WHICH term was viewed even when nothing joins (AECI-585 / §7.3). The two
    // are stored side by side rather than one replacing the other: grouping "top
    // pages" wants the pattern, naming a row wants the concrete path.
    path: text('path').notNull(),
    concretePath: text('concrete_path'),

    // The product or vendor the page is about. From an explicit `entity_type`, or by
    // slug from the concrete path: an arrival's since AECI-1297, an in-app (SPA)
    // view's since AECI-940 (2026-12-16). SPA rows before that hold NULL here, which
    // `scripts/ops/2026-12-spa-entity-backfill/` can fill.
    productId: text('product_id').references(() => products.id),
    vendorId: text('vendor_id').references(() => vendors.id),

    // The two endpoint products of an integration PAIR page (AECI-929 /
    // `ADMIN_PANEL_SPEC.md` §13 D25). A pair page is about two products and
    // `product_id` holds one, so pair rows used to store no product at all and every
    // pair-page view and crawl went unattributed. `product_id` stays NULL on these
    // rows, which keeps the product/vendor XOR readers in `lib/admin-analytics.ts`
    // correct.
    //
    // An UNORDERED pair stored in a canonical order: the lower id (BINARY `<`) in
    // `_a`. Both URL orientations of one pair therefore land on the same two
    // values. When only one slug resolved, it sits in `_a`; readers never rely on
    // position and probe both columns.
    //
    // Product ids, never an integration row id. A delivered edge can move between
    // `integrations` and `connector_evidenced_pairs` (AECI-888), and a pair page
    // with no edge at all still renders (noindex, not 404), so no edge row is a
    // stable key for "this pair page".
    //
    // Derived at INGEST from `concrete_path` (`parsePairPagePath` in `@aeci/shared`),
    // not sent by the writer. That covers the SSR arrival, the browser tracker's SPA
    // hop and crawler fetches with one rule. An unknown slug stores NULL on that side
    // and the row is still written.
    //
    // FKs to `products`, like `product_id`, so retraction must clear them:
    // `lib/retract-product.ts` NULLs the matching side and KEEPS the row (detach,
    // never delete), so the surviving endpoint keeps its credit for the view.
    pairProductAId: text('pair_product_a_id').references(() => products.id),
    pairProductBId: text('pair_product_b_id').references(() => products.id),

    // Which taxonomy term a facet browse page showed (AECI-585 / §7.3). The SSR
    // resolvers have always sent `entity_type: 'category'|'audience'|'phase'|'trade'`
    // plus the term id; ingest used to drop them, so ~600 rows could say a taxonomy
    // page was viewed but not which one.
    //
    // Two columns for four facets, and deliberately NOT a foreign key: SQLite cannot
    // point one column at four tables, and a hard FK would block ever deleting a term
    // (`lib/retract-product.ts` has to NULL `page_views.product_id` for exactly that
    // reason on products). Integrity comes from the ingest-time existence check
    // in `routes/page-views.ts` instead — an unknown id stores as null, never as a
    // lie. No CHECK on `taxonomy_kind` for the same reason the write is swallowed on
    // error: this is a log table, and a constraint violation would silently drop the
    // row. The value comes from a closed server-side map.
    taxonomyKind: text('taxonomy_kind'),
    taxonomyId: text('taxonomy_id'),

    // How the visitor got here (AECI-585 / §7.3): `'arrival'` = full-document load
    // (the SSR gateway's `firePageView`), `'spa'` = in-app navigation (the browser
    // `PageViewTracker`). Null = unknown — every row written before this shipped, and
    // any POST that omits it. NEVER inferred: the same-origin `Referer` on an SPA hop
    // classifies as `Direct`, which is precisely the conflation this column exists to
    // undo, so guessing would recreate the bug in a new column.
    navigation: text('navigation'),

    referrer: text('referrer'),

    // Campaign attribution (AECI-243 / §11.2). Populated only when a visitor
    // arrives via a tagged link (e.g. the waitlist launch email's
    // `?ref=waitlist&token=xyz`); null for ordinary views.
    refSource: text('ref_source'),
    refToken: text('ref_token'),

    cfCountry: text('cf_country'),
    cfColo: text('cf_colo'),
    cfAsn: integer('cf_asn'),
    // The AS *holder name* beside the number (AECI-585 / §13 D10), mirroring
    // `mailing_list.as_organization`. An ASN cannot label itself, so without this the
    // internal-traffic filter reads "excluding AS23700" and the bot classifier's
    // weekly audit is a list of bare numbers. `POST_LAUNCH_MONITORING.md` §3b names
    // holder-name capture as the durable fix for the bot/human split — "not a longer
    // list". READ-side signal only: it never feeds `is_bot` at ingest.
    cfAsOrganization: text('cf_as_organization'),
    cfBotScore: integer('cf_bot_score'),
    // AECI-1301. The eyeball request's Ray ID (the join key to Cloudflare's own
    // logs) and Cloudflare's verified-bot category. Forwarded by the SSR Worker over
    // trusted headers only, never read off the API's own hop. No index (an index
    // ships with the read that needs it).
    // `cf_verified_bot` is RETIRED (AECI-1348) and always NULL. Its source,
    // `request.cf.botManagement.verifiedBot`, exists only with Bot Management, which
    // we do not license (AECI-1300). The category is the verification signal. Nothing
    // writes the column; it is kept because a drop is a D1 table recreate.
    cfRay: text('cf_ray'),
    cfVerifiedBot: integer('cf_verified_bot', { mode: 'boolean' }),
    cfVerifiedBotCategory: text('cf_verified_bot_category'),

    userAgentHash: text('user_agent_hash'),
    locale: text('locale'),

    // Traffic classification (AECI-526 follow-up). Set at ingest from the raw UA +
    // ASN (`lib/bot-classification.ts`) so the daily digest can report human-only
    // metrics and a crawler breakdown grouped by `bot_name`. Nullable: rows written
    // before the column existed read as human (`is_bot IS NOT 1`) until the one-time
    // ASN backfill (`scripts/ops/backfill-page-view-bots.sql`) classifies them.
    isBot: integer('is_bot', { mode: 'boolean' }),
    botName: text('bot_name'),
    // AECI-762. What the crawler fetched the page for: `index`, `training`,
    // `assistant_fetch`, `preview` or `other` (`BOT_PURPOSES` in
    // `lib/bot-classification.ts`). Set at ingest from `bot_name` by `botPurposeOf`.
    // NULL on a row that is not a bot, and on every row written before migration 0159
    // that the one-time backfill could not reach (a label that mixed purposes, see
    // `LEGACY_MERGED_LABELS`). Not a classifier input. No CHECK constraint and no index,
    // for the reasons `client_verdict` records: a CHECK edit is a D1 table recreate.
    botPurpose: text('bot_purpose'),

    // Traffic source (AECI-526 follow-up). Derived at ingest from the eyeball's
    // `Referer` (`lib/referrer-classification.ts`) so the digest can break arrivals
    // down by LinkedIn / Twitter/X / Google / other search engines / Direct / Other.
    // `referrer` (declared above) now stores the external referrer host (privacy: host
    // only, no path/query); `referrer_source` is the coarse label the digest groups on.
    // Null on rows captured before this shipped — not backfillable (the header was
    // never stored) — so those are excluded from the digest's Traffic-sources table.
    referrerSource: text('referrer_source'),

    // Whether the request that produced this view carried a VERIFIED admin session
    // (`ADMIN_PANEL_SPEC.md` §13 D13). Set at ingest by `lib/operator-session.ts`:
    // the JWT is verified against Supabase's JWKS and `profiles.role` is re-read
    // from D1, exactly as `lib/authz.ts` does — so this is a server-derived fact
    // about the request, never a client-supplied claim.
    //
    // It exists because the §9.6 path exclusion only catches the operator while they
    // are ON `/admin/*`. The operator ALSO browses the public site to check their own
    // work, and those rows are indistinguishable from visitor traffic. The operator's
    // network moves across ASNs and countries, which is why `ANALYTICS_INTERNAL_ASNS`
    // cannot be the answer here.
    //
    // This is NOT the `profile_role` column D7 dropped, and must not become it. That
    // one stored a per-visitor ATTRIBUTE and was rejected because `user_id` is
    // unreachable on the SSR arrival path — "right half the time". This stores one
    // boolean whose only consumer is an exclusion predicate, it carries no identity
    // (no id, no role string, nothing that singles a visitor out), and the arrival-path
    // gap is closed at the source: `firePageView` now forwards the inbound `Cookie`.
    //
    // NULL = unknown, and reads as NOT operator. Every row written before this shipped
    // is NULL and is not backfillable — nothing stored on those rows implies a session.
    isOperator: integer('is_operator', { mode: 'boolean' }),

    // Whether the request carried a VERIFIED `vendor_admin` session whose vendor owns
    // the entity this row is about (AECI-934, `ADMIN_PANEL_SPEC.md` §13 D26). The
    // session half comes from the same check as `is_operator` above
    // (`lib/operator-session.ts`); the ownership half is `lib/owner-visit.ts`: the
    // row's vendor, any `product_vendors` row for its product or for either pair
    // endpoint, or, for a row that stores no entity id, the `/products/:slug` or
    // `/vendors/:slug` in its path (every SPA hop before AECI-940, 2026-12-16).
    //
    // It is `is_operator`'s shape, not D7's `profile_role`: one boolean whose only
    // consumer is an exclusion predicate (`NOT_OWNER_VISIT`,
    // `lib/page-view-predicates.ts`). The vendor id is never stored. Signed-out
    // self-visits stay unknowable.
    //
    // NULL = unknown, and reads as NOT an owner visit. Every row written before
    // migration 0068 is NULL and is never backfilled — nothing stored on those rows
    // implies a session. New rows always store true or false.
    isOwnerVisit: integer('is_owner_visit', { mode: 'boolean' }),

    // Whether the request carried a privacy signal, `Sec-GPC: 1` or `DNT: 1`
    // (AECI-1386, `hasPrivacySignal` in `@aeci/shared`). A true row is an anonymous
    // counter: it keeps the page, the coarse verdicts and the country. It never
    // stores the UA hash, the network, the colo, the Ray ID, the referrer host, the
    // link token, the request-shape facts or a dedupe key. Its `created_at` is cut
    // to the UTC hour, and it writes no raw R2 envelope.
    //
    // `is_owner_visit`'s shape: NULL = unknown, and reads as false. Every row
    // written before migration 0089 is NULL and is never backfilled. New rows
    // always store true or false. No CHECK and no index: nothing filters on it
    // yet except the AECI-868 coverage read, which already scans the window.
    privacySignal: integer('privacy_signal', { mode: 'boolean' }),

    // ─── Request-shape signals (AECI-658, `lib/client-signals.ts`) ───────────
    //
    // How browser-shaped the request was. These exist because the two levers we
    // already had cannot see a rotating residential-proxy swarm. `cf_bot_score`
    // needs Bot Management, which we do not license (`docs/waf-rate-limits.md`
    // §3b), and the swarm's ASNs are genuine
    // consumer ISPs, so `DATACENTER_ASNS` must not be widened to reach them (that
    // map drives LIVE ingest — see the `bot-classification.ts` header). What a
    // rotating proxy cannot launder is the shape of the request itself.
    //
    // ANNOTATION ONLY, exactly like `cf_as_organization`. Nothing here feeds
    // `classifyTraffic()` and no value here changes `is_bot`. That separation is
    // load bearing: `is_bot` is decided once and costs a one-way backfill to
    // revise, while an annotation can be re-read and re-interpreted for free.
    // Audit `client_verdict` against known-good traffic before anyone proposes
    // promoting it into a verdict.
    //
    // Computed at ingest because headers are unrecoverable afterwards, so every
    // row written before this shipped is NULL and is NOT backfillable — the same
    // property `navigation` and `referrer_source` already have.
    //
    // Carries no identity: no cookie, no canvas, no durable id. `page_views`
    // holds no user linkage at all (§13 D7) and that is what keeps the write
    // consent-independent. A fingerprinting library would classify better and
    // cost us exactly that; these headers do not.

    // `Sec-Fetch-Dest` verbatim. THE browser-agnostic signal: Chrome, Edge,
    // Firefox and Safari 16.4+ all send `document` on a top-level navigation.
    // Stored raw (not as a boolean) because the value distinguishes an arrival
    // (`document`) from the tracker's own fetch (`empty`) at a glance.
    secFetchDest: text('sec_fetch_dest'),

    // Presence-only, because the VALUE is personal-ish (a language list is a
    // weak identifier) while the mere fact of the header is the whole signal.
    hasAcceptLanguage: integer('has_accept_language', { mode: 'boolean' }),

    // Presence of `sec-ch-ua`, which is CHROMIUM-ONLY. Firefox and Safari
    // legitimately never send it, so this must only ever be read against a UA
    // that claims Chrome/Edge — a bare presence test would label every Safari
    // visitor a bot. `classifyClientSignals` encodes that conditional; do not
    // re-derive it at a call site.
    hasSecChUa: integer('has_sec_ch_ua', { mode: 'boolean' }),

    // Two connection facts we get without Bot Management. DELIBERATELY LOW
    // ENTROPY: the negotiated cipher is largely the server's choice and the version
    // set is tiny, so this is nothing like JA3/JA4 (Bot Management). Corroboration only.
    tlsVersion: text('tls_version'),
    httpProtocol: text('http_protocol'),

    // The derived label: 'browser' | 'inconsistent' | 'non-browser' | 'unknown'.
    // No CHECK constraint, deliberately: this is a log table, a constraint
    // violation would silently drop the row, and on D1 a CHECK edit triggers
    // drizzle-kit's destructive table recreate. The value comes from a closed
    // server-side union.
    clientVerdict: text('client_verdict'),

    // Which of our two writers originated this row: 'ssr-arrival' (the SSR
    // Worker's post-render capture) or 'browser-spa' (the browser tracker's POST,
    // proxied through the SSR `/api/*` passthrough). AECI-871 / §13 D18.
    //
    // WRITTEN FROM A TRUSTED HEADER ONLY — `PAGE_VIEW_WRITER_HEADER` in
    // `@aeci/shared`, which the SSR Worker sets after stripping any client-supplied
    // copy, exactly as it does for the `x-aeci-cf-*` set. It is NOT a copy of the
    // body's `navigation` field and must never be derived from one. That is the
    // whole point: `navigation` is client-controlled, and until AECI-871 a body
    // saying `'spa'` was handed `client_verdict = 'browser'` with every header check
    // skipped — the strongest verdict the system issues, on the one column built to
    // catch the traffic that would forge it. `navigation` stays, as the writer's
    // CLAIM; this is the trusted fact beside it.
    //
    // Null = no trusted statement, read as NO EVIDENCE — the §13 D16 rule for a
    // null `client_verdict`, applied here for the same reason. Null on every row
    // written before AECI-871 and not backfillable: nothing stored on an older row
    // says which writer produced it (`navigation` is the claim, not the fact).
    //
    // No CHECK constraint, for the two reasons `client_verdict` above records: a
    // log table must not drop a row on a constraint violation, and on D1 a CHECK
    // edit triggers drizzle-kit's destructive table recreate.
    writerProvenance: text('writer_provenance'),

    // Cloudflare Turnstile's per-view verdict (AECI-1457): 'pass' | 'fail' |
    // 'unknown', from `TURNSTILE_VERDICTS` in `@aeci/shared`. The invisible widget
    // runs in the browser and the API checks its token with siteverify
    // (`lib/turnstile.ts`). Two writers: a `browser-spa` row gets it at insert,
    // verified before the write; an `ssr-arrival` row gets it later from
    // `POST /api/page-views/turnstile`, matched on `cf_ray` (AECI-1330).
    //
    // EVIDENCE, NEVER AN EXCLUSION AXIS. It feeds the D19 traffic classifier as
    // one more input; nothing reads it as "drop this row". `unknown` means the
    // check could not run (siteverify timeout, outage, a spent token) and is
    // never automation evidence.
    //
    // Null = no verdict: Turnstile is off on this tier (no web site key),
    // the visitor sent DNT/GPC (no script loads, and the column is in
    // `PRIVACY_NULLED`), an in-app beacon that carried no token, a landing view
    // whose verdict post never arrived, or any row written before AECI-1457.
    //
    // No CHECK constraint and no index, for the reasons `client_verdict` above
    // records: a log table must not drop a row on a constraint violation, and on
    // D1 a CHECK edit triggers drizzle-kit's destructive table recreate. The
    // arrival UPDATE narrows by `created_at` instead of indexing this column.
    turnstileVerdict: text('turnstile_verdict'),

    // AECI-1713 (epic AECI-1711). What the browser reported about this page load:
    // `ran` (our page script ran) or `interacted` (a person then touched the page),
    // `BROWSER_EVIDENCE_VALUES` in `@aeci/shared`. Only `interacted` is the planned
    // human floor. `ran` is not human evidence (AECI-1710 Phase 0: crawlers run our
    // bundle). A `browser-spa` row is written with `ran`, because the insert is itself
    // proof the script ran. An `ssr-arrival` row starts NULL and is upgraded by
    // `POST /api/page-views/browser-evidence`, matched on `cf_ray`. Upgrade only:
    // NULL -> `ran` -> `interacted`, never back.
    //
    // NULL = no report arrived, or none was collected: a privacy-signal row (the
    // column is in `PRIVACY_NULLED`), a held region, or any row written before
    // migration 0127. Never backfilled.
    //
    // No CHECK constraint and no index, for the reasons `client_verdict` above
    // records. A CHECK here made drizzle-kit emit a full `__new_page_views` recreate
    // (tried and discarded in AECI-1713), whose DROP fires ON DELETE CASCADE
    // (`docs/migrations.md` §0). The two words are enforced by
    // `BrowserEvidencePostSchema` and by the handler, which writes only them.
    browserEvidence: text('browser_evidence'),
    // ISO server time of the last accepted report: the insert time on a `browser-spa`
    // row, the UPDATE time on an upgrade. Never the browser's clock.
    browserEvidenceAt: text('browser_evidence_at'),

    // NOTE: `user_id`, `session_id` and `profile_role` were dropped by AECI-585
    // (§13 D7). All three were declared at init and never written by any code path,
    // and the decision was to drop rather than fill: there is no client-side session
    // id anywhere in `apps/web`, and minting one would create a durable first-party
    // identifier — exactly what makes this table's write defensible as
    // consent-independent today. `user_id` is reachable on the browser POST but never
    // on the SSR arrival path, so it would have been right half the time. `page_views`
    // now holds no user linkage at all, which is also the strongest form of the GDPR
    // erasure story (`AUTH_AND_RLS.md` §8). Do not reintroduce them. `is_operator`
    // and `is_owner_visit` (above) are deliberately none of the three: read their
    // comments before concluding otherwise.

    // AECI-743 — the one-arrival-one-row guard. A deterministic
    // `sha256(concrete_path | user_agent_hash | cf_asn | 10s bucket)` computed at
    // ingest, protected by the UNIQUE index below, so a second write for the same
    // visitor + page inside the window is refused by SQLite rather than by a
    // read-then-write check the duplicate can race past (production held two
    // identical `arrival` rows 83 ms apart, both landing from `waitUntil`).
    //
    // NULLABLE and deliberately so: SQLite treats NULLs as DISTINCT under a UNIQUE
    // index, which is what makes the column an opt-in guard rather than a
    // constraint on the whole table. Ingest leaves it null for bot-classified rows
    // (their volume series must stay a raw count) and for rows with no
    // `user_agent_hash` (an unidentifiable visitor is not evidence of a duplicate,
    // and an empty hash would collide two strangers into one row). Null on every
    // row written before this shipped.
    //
    // `navigation` is NOT part of the key: an SSR `arrival` and the browser
    // tracker's `spa` row for the same document are the same view seen twice, and
    // collapsing them was half the point.
    dedupeKey: text('dedupe_key'),

    createdAt: createdAt(),
  },
  (t) => [
    index('page_views_path_idx').on(t.path, t.createdAt),
    // AECI-2261: `page_views_country_idx` (cf_country, created_at) is gone. Its only
    // readers are the GROUP BY country panels, which `page_views_bot_idx` serves at the
    // same cost on a prod-sized table, and it cost one index write per insert.
    // Serves window-only reads (arrival coverage, traffic=all, traffic_classify cron), AECI-1482.
    index('page_views_created_at_idx').on(t.createdAt),
    index('page_views_product_idx')
      .on(t.productId, t.createdAt)
      .where(sql`"product_id" IS NOT NULL`),
    // Serves the retract-vendor footprint read and its UPDATE, mirroring the product index.
    index('page_views_vendor_idx')
      .on(t.vendorId, t.createdAt)
      .where(sql`"vendor_id" IS NOT NULL`),
    // AECI-929 — one per pair column, mirroring `page_views_product_idx`. Two, not
    // one composite: a per-product read must find the product on EITHER side, and
    // a composite leading on `_a` cannot serve the `_b` probe. PARTIAL for the same
    // write-cost reason as `page_views_operator_pair_idx` below: only pair-page
    // rows pay for an index entry.
    index('page_views_pair_a_idx')
      .on(t.pairProductAId, t.createdAt)
      .where(sql`"pair_product_a_id" IS NOT NULL`),
    index('page_views_pair_b_idx')
      .on(t.pairProductBId, t.createdAt)
      .where(sql`"pair_product_b_id" IS NOT NULL`),
    // Serves the digest's human/bot split + crawler grouping over a day window.
    index('page_views_bot_idx').on(t.isBot, t.createdAt),
    // Serves DISTINCT cf_asn as a covering-index read (asnRegistryFreshness, distinctPageViewAsns).
    index('page_views_asn_idx').on(t.cfAsn),
    // Serves the operator-pair retro-join (AECI-683): `NOT_INTERNAL`'s correlated
    // subquery seeks on `(user_agent_hash, cf_asn)` and then ranges on
    // `created_at`, which is exactly this key order.
    //
    // PARTIAL on purpose. The rule below says to add an index only with the read
    // that needs it, because `page_views` is the hottest write path and D1 bills
    // indexes as rows written. `WHERE is_operator = 1` means SQLite stores an
    // entry only for operator rows, so the write cost for the anonymous traffic
    // that dominates this table is zero.
    index('page_views_operator_pair_idx')
      .on(t.userAgentHash, t.cfAsn, t.createdAt)
      .where(sql`"is_operator" = 1`),
    // AECI-818 — the search console's crawled-path read (`readLastFetchByPath` in
    // `lib/seo-queue.ts`), run on every `/api/admin/seo/queue` request and by the
    // 00:15 snapshot. It groups crawler rows by `(bot_name, concrete_path)` back to
    // `CONCRETE_PATH_SINCE`. Without this index the only seek is
    // `page_views_bot_idx`, and `is_bot = 1` is most of the table, so the read
    // range-scanned nearly every bot row. COVERING (every column the read touches)
    // and PARTIAL, so the write cost lands only on bot rows that carry a concrete
    // path. The read spells `is_bot = 1` as a literal: a bound `?` would not let
    // SQLite prove the index's WHERE.
    index('page_views_crawl_path_idx')
      .on(t.botName, t.concretePath, t.createdAt, t.cfVerifiedBotCategory)
      .where(sql`"is_bot" = 1 AND "concrete_path" IS NOT NULL`),
    // AECI-743 — the constraint that makes the de-duplication atomic, plus the
    // seek ingest uses to probe the current and previous bucket for its metric.
    // UNIQUE is the load-bearing word: `ON CONFLICT DO NOTHING` against it settles
    // the race between two concurrent `waitUntil` inserts, which no amount of
    // read-before-write can.
    //
    // AECI-2261: a non-partial UNIQUE index stores a b-tree entry for every row, NULL
    // keys included, so every bot and privacy row (over half the table) paid one index
    // write for a key it does not have. The partial index below skips them. The
    // insert uses an untargeted `ON CONFLICT DO NOTHING` (`lib/page-view-ingest.ts`),
    // which backs onto any unique index, partial included, verified on workerd's
    // SQLite. A targeted clause would have to repeat the WHERE, which Drizzle cannot
    // render for DO NOTHING.
    //
    // Expand/contract (`docs/migrations.md` §3.2): the AECI-2261 migration added the
    // partial index beside the full one, so the Worker still running the old
    // `ON CONFLICT (dedupe_key)` kept working while the new one deployed. AECI-2269
    // dropped the full `page_views_dedupe_key_idx` once that code was on production. Code
    // older than AECI-2261 now fails every insert here, so never roll back past it.
    uniqueIndex('page_views_dedupe_key_partial_idx')
      .on(t.dedupeKey)
      .where(sql`"dedupe_key" IS NOT NULL`),
    // No index on the AECI-585 columns: nothing groups or filters on them yet, and
    // `page_views` is the hottest write path in the app (D1 bills rows written,
    // indexes included). Add one with the read that needs it, not before.
  ],
);

/**
 * The versioned traffic classification record (AECI-1345, `DATABASE_SCHEMA.md` §9.7,
 * `ADMIN_PANEL_SPEC.md` §13 D19). One row says: this page view was placed in this
 * class, by this classifier version, for these reasons, over this evidence window.
 *
 * Written only by the nightly `traffic_classify` job
 * (`lib/traffic-classification-writer.ts`). Append-only: a row is never updated. A
 * re-run of the same version inserts nothing; a new version writes a second row
 * beside the first, so "flagged, never blended" (D19(c)) is checkable in the data.
 *
 * Derived and log-class under ADR 0022: no `audit_log` row on write. The §7.4
 * prune deletes these rows explicitly, before their `page_views`, so the cascade
 * below is never the thing that does the work.
 *
 * No internal-traffic flag is stored. Readers apply `NOT_INTERNAL` when they read,
 * because a later operator anchor can turn a row internal after this row exists.
 */
export const pageViewClassifications = sqliteTable(
  'page_view_classifications',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    // ON DELETE CASCADE, accepted with D19 alongside its hazard: a future
    // `page_views` table recreate DROPs the parent and fires this cascade
    // (`docs/migrations.md` §0). Any migration touching `page_views` is reviewed
    // against that.
    pageViewId: integer('page_view_id')
      .notNull()
      .references(() => pageViews.id, { onDelete: 'cascade' }),
    // 'identified_automation' | 'suspected_automation'
    // | 'browser_with_human_evidence' | 'unresolved'. `unresolved` is a class, never
    // a null. No CHECK constraint, for `client_verdict`'s two reasons: a log table
    // must not drop a row on a violation, and a CHECK edit on D1 triggers
    // drizzle-kit's destructive recreate.
    class: text('class').notNull(),
    // JSON array of stable `REASON_CODES` (`lib/traffic-classifier.ts`). Renaming a
    // code is a data migration, not a refactor.
    reasonCodes: text('reason_codes', { mode: 'json' }).$type<string[]>().notNull(),
    // Opaque to SQL. Ordered by the release that set it, never parsed.
    classifierVersion: text('classifier_version').notNull(),
    // When the judgement was made, not when the view happened.
    evaluatedAt: text('evaluated_at').notNull(),
    // The evidence window the classifier looked at, [from, to) UTC ISO.
    evidenceFrom: text('evidence_from').notNull(),
    evidenceTo: text('evidence_to').notNull(),
    // `substr(page_views.created_at, 1, 10)`, denormalized so the day filter is
    // served from this table. Safe only because `page_views.created_at` is immutable.
    viewDay: text('view_day').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('page_view_classifications_view_version_idx').on(t.pageViewId, t.classifierVersion),
    index('page_view_classifications_day_idx').on(t.viewDay, t.classifierVersion, t.class),
    // No other index. Write volume tracks `page_views`, and D1 bills index rows.
  ],
);

/**
 * The classification-day ledger (AECI-940, `DATABASE_SCHEMA.md` §9.7a). One row per
 * `(view_day, classifier_version)` that has `page_view_classifications` rows, with the
 * greatest `evaluated_at` among them. It is exactly what `latestVersionPerDay`
 * (`lib/admin-classification.ts`) used to compute by grouping every classification
 * row of a window, about 8M rows for a 400-day window and its previous period.
 *
 * Per version, not per day: the reader needs each version's last evaluation across
 * the window to order versions for the D19(c) seam, and a day's non-latest version
 * still counts there.
 *
 * Written only by `classifyDay` (`lib/traffic-classification-writer.ts`), in the same
 * `db.batch` as each chunk of classification rows it describes, and re-derived from
 * the stored rows, never from the run's clock, so a same-version re-run that inserts
 * nothing changes nothing. The §7.4 prune deletes a row in the same batch as the last
 * classification row of its `(day, version)`. A one-time backfill fills days written
 * before the ledger existed (`scripts/ops/2026-12-classification-day-ledger-backfill/`).
 * Until it runs, the reader falls back to the scan for a classified day the ledger
 * does not hold.
 *
 * Derived and exempt from `audit_log` (ADR 0022, 2026-12-15 amendment). No FK: a
 * composite parent key does not exist, and the prune keeps the two in step.
 */
export const pageViewClassificationDays = sqliteTable(
  'page_view_classification_days',
  {
    /** `YYYY-MM-DD`, UTC. `page_view_classifications.view_day`. */
    viewDay: text('view_day').notNull(),
    /** `page_view_classifications.classifier_version`. Opaque to SQL. */
    classifierVersion: text('classifier_version').notNull(),
    /** The greatest `evaluated_at` among the day's rows at this version. */
    lastEvaluatedAt: text('last_evaluated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.viewDay, t.classifierVersion] })],
);

/**
 * The `page_views` archive ledger (AECI-1228, ADR 0050, `DATABASE_SCHEMA.md` §9.15).
 * One row per UTC day whose `page_views` and `page_view_classifications` rows the
 * 03:00 retention job copied to the `PAGE_VIEWS_ARCHIVE` R2 bucket, written only
 * after R2 confirmed both objects and a recount in D1 matched what was written
 * (`lib/page-views-archive.ts`).
 *
 * The §7.4 prune reads it as a gate: it refuses to delete a day with `page_views`
 * rows but no ledger row, or a day with more rows in D1 than the ledger counted.
 *
 * Log-class and exempt from `audit_log` (ADR 0022, 2026-10-29 amendment). It is
 * never pruned. One row a day, kept for as long as the archive is.
 */
export const pageViewsArchiveDays = sqliteTable('page_views_archive_days', {
  /** `YYYY-MM-DD`, UTC. The day of `page_views.created_at`. */
  day: text('day').primaryKey(),
  /** `page_views` rows written to the archive, recounted in D1 before this row. */
  pageViewsRows: integer('page_views_rows').notNull(),
  /** `page_view_classifications` rows of that day's views, written beside them. */
  classificationRows: integer('classification_rows').notNull(),
  /** The `page_views` object's R2 key. The classifications key is the same with
   *  `page_view_classifications` in both places. */
  objectKey: text('object_key').notNull(),
  /** Size in bytes of the gzipped `page_views` object. */
  bytes: integer('bytes').notNull(),
  /** Lowercase hex SHA-256 of the gzipped `page_views` object. */
  sha256: text('sha256').notNull(),
  archivedAt: text('archived_at').notNull(),
});

/**
 * The per-product daily page-view rollup (AECI-2262, `DATABASE_SCHEMA.md` §9.18).
 * One row per closed UTC day, attributed product, and population cell, holding how
 * many `page_views` rows fall in it. It exists so the home "Most viewed" and
 * "Trending" reads stop walking 7 to 30 days of raw `page_views` on every run.
 *
 * Only rows that pass `NOT_INTERNAL` are counted. `product_id` is the ATTRIBUTED
 * product: a product page's `product_id`, or each endpoint of a pair page, the same
 * fan-out as `productAttributedViews`. `traffic_class` is the row's class at the
 * day's build version (`page_view_product_daily_builds.classifier_version`), or
 * `unclassified` when it has none at that version.
 *
 * Written only by `lib/page-view-product-daily.ts`, which rebuilds a whole day in
 * one `db.batch` (delete the day, insert it from `page_views`, upsert the ledger
 * row). Derived and exempt from `audit_log` (ADR 0022, 2026-12-06 amendment). The
 * 03:00 prune deletes a day with its `page_views` rows, under the run's one
 * `retention.pruned` row.
 */
export const pageViewProductDaily = sqliteTable(
  'page_view_product_daily',
  {
    /** `YYYY-MM-DD`, UTC. The day of `page_views.created_at`. */
    day: text('day').notNull(),
    // ON DELETE CASCADE: a retraction detaches the product from its raw rows, so its
    // views leave the product. The cascade does the same to the rollup. A future
    // `products` recreate fires it too (`docs/migrations.md` §0); the nightly
    // rebuild restores the last 32 days, and older days are rebuilt by a backfill.
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    /** 1 when the row passes `HUMAN` (`is_bot` NULL or 0), else 0. */
    human: integer('human').notNull(),
    /** 1 when `is_owner_visit = 1`, else 0 (NULL reads as not owner). */
    ownerVisit: integer('owner_visit').notNull(),
    /** A `TrafficClass` at the build's version, or `unclassified`. */
    trafficClass: text('traffic_class').notNull(),
    views: integer('views').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.day, t.productId, t.human, t.ownerVisit, t.trafficClass] }),
    // The two population seeks: trending reads `human = 1`, popular reads two classes.
    index('page_view_product_daily_human_idx').on(t.human, t.day),
    index('page_view_product_daily_class_idx').on(t.trafficClass, t.day),
  ],
);

/**
 * The build ledger for {@link pageViewProductDaily}: one row per day that has been
 * built, written in the same batch as the day's rows. A reader uses a day from the
 * rollup only when it has a row here, and, when it filters on class, only when the
 * row's `classifier_version` is the one it reads. Any other day is read raw.
 *
 * Derived bookkeeping like `page_views_archive_days`. Never pruned: a ledger row for
 * a pruned day is harmless, because the raw rows are gone too.
 */
export const pageViewProductDailyBuilds = sqliteTable('page_view_product_daily_builds', {
  /** `YYYY-MM-DD`, UTC. */
  day: text('day').primaryKey(),
  /** The `TRAFFIC_CLASSIFIER_VERSION` whose classes the day's rows carry. */
  classifierVersion: text('classifier_version').notNull(),
  builtAt: text('built_at').notNull(),
});

// ===========================================================================
// Outbound link checks (AECI-1060, DATABASE_SCHEMA.md §9.19)
//
// The latest result of the weekly dead-link check, one row per outbound URL. Log-class
// and exempt from the §26.1 audit invariant under ADR 0022 (2026-12-07 amendment): a
// probe log, read only by the data-quality digest and `/admin/system`, and rebuilt by
// two weekly runs. Written only by the link-check consumer (`lib/outbound-links.ts`) as
// an upsert. Nothing deletes from it: a URL that leaves the catalog stops being
// reported because the digest joins against the current public URL set.
// ===========================================================================

export const outboundLinkChecks = sqliteTable(
  'outbound_link_checks',
  {
    /** The URL as stored on the catalog row, trimmed. */
    url: text('url').primaryKey(),
    /** `ok`, `blocked`, `dead` or `unverifiable` (`LinkOutcome`). No CHECK: a CHECK
     *  recreates. */
    lastOutcome: text('last_outcome').notNull(),
    /** The final HTTP status, or NULL when the request threw. */
    lastStatus: integer('last_status'),
    /** The thrown error's message, or `timeout`. NULL when a response came back. */
    lastError: text('last_error'),
    /** Consecutive weekly runs that found the link in the same bad state, `dead` or
     *  `unverifiable` (AECI-2515; the name predates the second). In the digest at 2. */
    deadStreak: integer('dead_streak').notNull().default(0),
    /** When the current bad streak began. NULL when the streak is 0. */
    firstDeadAt: text('first_dead_at'),
    lastCheckedAt: text('last_checked_at').notNull(),
    /** The run that wrote the row. A queue retry of the same run does not add a streak. */
    lastRunId: text('last_run_id').notNull(),
  },
  (t) => [index('outbound_link_checks_outcome_idx').on(t.lastOutcome, t.deadStreak)],
);

// ===========================================================================
// Search-console per-URL storage (AECI-936, VENDOR_PERFORMANCE_SPEC.md §3.6,
// DATABASE_SCHEMA.md §9.20–§9.24)
//
// What Google Search Console and Bing Webmaster Tools report per URL. Five tables:
// the daily figures, the latest index state, the top queries per window, the day
// pull ledger, and the window pull ledger (migration 0162). Exempt from `audit_log` under ADR 0022 (2026-12-15 amendment, by the
// 2026-11-24 route for operator-only readings of an external system): every row is
// a copy of an engine's own aggregate, and the ledger is run bookkeeping. No
// visitor data: a row names a URL, never a person, session or `page_views` row.
//
// ENTITY COLUMNS. `product_id`, `vendor_id`, `pair_product_a_id` and
// `pair_product_b_id` are resolved from the URL at write time by
// `lib/search-console-url-entity.ts`, which follows `slug_redirects`. A product page
// sets `product_id`, a vendor page `vendor_id`, a pair page the two pair columns in
// `canonicalPairIds` order with `product_id` NULL (the `page_views` rule, §13 D25).
// Any other URL keeps all four NULL. The row and its URL stay either way.
//
// ON DELETE SET NULL, all four. A retraction detaches the entity and keeps the row:
// these tables are the only copy of the data, and the engines do not give history
// back. The retraction lanes leave it to the FK action (`fk-action` in
// `PRODUCT_FK_HANDLING` / `VENDOR_FK_HANDLING`). A `products` or `vendors` table
// recreate fires the same SET NULL (`docs/migrations.md` §0), so plan a re-resolve
// of the entity columns with any recreate of either parent.
//
// NO CHECK constraints: SQLite cannot ALTER one, and adding a value later would
// force a table recreate. The TypeScript unions are the guard.
//
// The Google pull (`lib/search-console-pages.ts`, AECI-936) writes the daily, window
// and ledger tables. The Bing lane (AECI-938) and URL Inspection (AECI-937) are the
// planned writers of the rest. Retained indefinitely (§3.7): no prune.
// ===========================================================================

/** `google` or `bing`. Never blended: every figure is labelled with its engine. */
export type SearchConsoleEngine = 'google' | 'bing';

/** Who wrote a `search_console_pulls` or `search_console_window_pulls` row: the weekly
 *  run, the history backfill, or an operator re-pull (`ops:search-console-repull`,
 *  AECI-936). No CHECK, so a new value needs no migration. */
export type SearchConsolePullSource = 'weekly' | 'backfill' | 'repull';

/** One entry of `search_console_query_windows.top_queries`. */
export interface SearchConsoleTopQuery {
  query: string;
  clicks: number;
  impressions: number;
  position: number | null;
}

/**
 * Per-URL search figures, one row per day, engine, host and URL.
 *
 * `day` is the engine's reporting day, `YYYY-MM-DD`. Google's Search Analytics day is
 * Pacific time. Bing's per-page shape is NOT verified yet (AECI-938): its page stats
 * may cover a week rather than a day. `period_days` states the span a row covers
 * from `day` forward. NULL means one day, which is what every Google row is.
 */
export const searchConsoleDaily = sqliteTable(
  'search_console_daily',
  {
    day: text('day').notNull(),
    engine: text('engine').notNull().$type<SearchConsoleEngine>(),
    /** The host filter the row was pulled under, e.g. `www.aecintegrations.com`. */
    host: text('host').notNull(),
    /** The absolute URL as the engine reported it. */
    url: text('url').notNull(),
    /** Days the row covers, from `day`. NULL = one day. For a Bing weekly figure. */
    periodDays: integer('period_days'),
    productId: text('product_id').references(() => products.id, { onDelete: 'set null' }),
    vendorId: text('vendor_id').references(() => vendors.id, { onDelete: 'set null' }),
    pairProductAId: text('pair_product_a_id').references(() => products.id, {
      onDelete: 'set null',
    }),
    pairProductBId: text('pair_product_b_id').references(() => products.id, {
      onDelete: 'set null',
    }),
    impressions: integer('impressions').notNull(),
    clicks: integer('clicks').notNull(),
    /** Clicks over impressions, as the engine reported it. NULL when it did not. */
    ctr: real('ctr'),
    /** Average position, as the engine reported it. NULL when it did not. */
    position: real('position'),
    fetchedAt: text('fetched_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.day, t.engine, t.host, t.url] }),
    // The per-vendor read: one product's, one vendor's, or one pair side's days.
    // PARTIAL like `page_views_product_idx`: only rows that name the entity pay.
    index('search_console_daily_product_idx')
      .on(t.productId, t.day)
      .where(sql`"product_id" IS NOT NULL`),
    index('search_console_daily_vendor_idx')
      .on(t.vendorId, t.day)
      .where(sql`"vendor_id" IS NOT NULL`),
    index('search_console_daily_pair_a_idx')
      .on(t.pairProductAId, t.day)
      .where(sql`"pair_product_a_id" IS NOT NULL`),
    index('search_console_daily_pair_b_idx')
      .on(t.pairProductBId, t.day)
      .where(sql`"pair_product_b_id" IS NOT NULL`),
  ],
);

/**
 * The latest index state of one URL in one engine. One row per `(engine, url)`,
 * overwritten by each check: no history is kept (an unruled default, AECI-936).
 * Google's fields come from URL Inspection (AECI-937), Bing's from its URL info
 * call (AECI-938). A field an engine does not report stays NULL.
 */
export const searchConsoleUrlStatus = sqliteTable(
  'search_console_url_status',
  {
    engine: text('engine').notNull().$type<SearchConsoleEngine>(),
    url: text('url').notNull(),
    host: text('host').notNull(),
    /** The engine's verdict, as it words it (e.g. Google's `PASS`, `NEUTRAL`, `FAIL`). */
    verdict: text('verdict'),
    /** Google's `coverageState` text, e.g. "Submitted and indexed". */
    coverageState: text('coverage_state'),
    lastCrawledAt: text('last_crawled_at'),
    discoveredAt: text('discovered_at'),
    /** The canonical the engine chose. */
    canonicalUrl: text('canonical_url'),
    /** The HTTP status the engine last saw. */
    httpStatus: integer('http_status'),
    productId: text('product_id').references(() => products.id, { onDelete: 'set null' }),
    vendorId: text('vendor_id').references(() => vendors.id, { onDelete: 'set null' }),
    pairProductAId: text('pair_product_a_id').references(() => products.id, {
      onDelete: 'set null',
    }),
    pairProductBId: text('pair_product_b_id').references(() => products.id, {
      onDelete: 'set null',
    }),
    /** When the answer was stored. On a row with no `verdict`, the engine never answered,
     *  and this is when it was first asked. */
    checkedAt: text('checked_at').notNull(),
    /** When a check last failed for this URL (AECI-937). NULL once one succeeds. */
    lastFailedAt: text('last_failed_at'),
  },
  (t) => [
    primaryKey({ columns: [t.engine, t.url] }),
    index('search_console_url_status_product_idx')
      .on(t.productId)
      .where(sql`"product_id" IS NOT NULL`),
    index('search_console_url_status_vendor_idx')
      .on(t.vendorId)
      .where(sql`"vendor_id" IS NOT NULL`),
    index('search_console_url_status_pair_a_idx')
      .on(t.pairProductAId)
      .where(sql`"pair_product_a_id" IS NOT NULL`),
    index('search_console_url_status_pair_b_idx')
      .on(t.pairProductBId)
      .where(sql`"pair_product_b_id" IS NOT NULL`),
  ],
);

/**
 * The query aggregate of one URL over one window (`VENDOR_PERFORMANCE_SPEC.md` §6.1,
 * §2.4): how many distinct queries it showed for, and the engine's own top ten.
 * Never joined to a visitor, a session or a `page_views` row. Operator-only until
 * Chris rules otherwise (an unruled default, AECI-936).
 *
 * `named_clicks` and `named_impressions` sum the query rows the engine returned.
 * Google leaves anonymized queries out of query rows, so these can be lower than the
 * page's own totals in {@link searchConsoleDaily}. `truncated` is 1 when the pull hit
 * the engine's row limit, so `distinct_queries` is a lower bound.
 */
export const searchConsoleQueryWindows = sqliteTable(
  'search_console_query_windows',
  {
    engine: text('engine').notNull().$type<SearchConsoleEngine>(),
    host: text('host').notNull(),
    url: text('url').notNull(),
    /** Last day of the window, `YYYY-MM-DD`, inclusive. */
    windowEnd: text('window_end').notNull(),
    /** First day of the window, `YYYY-MM-DD`, inclusive. */
    windowStart: text('window_start').notNull(),
    distinctQueries: integer('distinct_queries').notNull(),
    namedClicks: integer('named_clicks').notNull(),
    namedImpressions: integer('named_impressions').notNull(),
    /** JSON array of at most 10 {@link SearchConsoleTopQuery}, highest clicks first. */
    topQueries: text('top_queries', { mode: 'json' }).$type<SearchConsoleTopQuery[]>().notNull(),
    truncated: integer('truncated', { mode: 'boolean' }).notNull().default(false),
    productId: text('product_id').references(() => products.id, { onDelete: 'set null' }),
    vendorId: text('vendor_id').references(() => vendors.id, { onDelete: 'set null' }),
    pairProductAId: text('pair_product_a_id').references(() => products.id, {
      onDelete: 'set null',
    }),
    pairProductBId: text('pair_product_b_id').references(() => products.id, {
      onDelete: 'set null',
    }),
    fetchedAt: text('fetched_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.engine, t.host, t.url, t.windowEnd] }),
    index('search_console_query_windows_product_idx')
      .on(t.productId, t.windowEnd)
      .where(sql`"product_id" IS NOT NULL`),
    index('search_console_query_windows_vendor_idx')
      .on(t.vendorId, t.windowEnd)
      .where(sql`"vendor_id" IS NOT NULL`),
    index('search_console_query_windows_pair_a_idx')
      .on(t.pairProductAId, t.windowEnd)
      .where(sql`"pair_product_a_id" IS NOT NULL`),
    index('search_console_query_windows_pair_b_idx')
      .on(t.pairProductBId, t.windowEnd)
      .where(sql`"pair_product_b_id" IS NOT NULL`),
  ],
);

/**
 * The pull ledger: one row per engine, host and day that a pull completed. It is how
 * a reader tells "zero impressions" (a ledger row, no daily rows) from "never pulled"
 * (no ledger row), as `VENDOR_PERFORMANCE_SPEC.md` §2.3 rule 7 requires. The backfill
 * pulls every day since launch that has no row. Written after the day's
 * {@link searchConsoleDaily} rows, as the last statement of the day's last batch
 * (`lib/search-console-pages.ts`).
 */
export const searchConsolePulls = sqliteTable(
  'search_console_pulls',
  {
    engine: text('engine').notNull().$type<SearchConsoleEngine>(),
    host: text('host').notNull(),
    day: text('day').notNull(),
    /** Daily rows the pull returned for the day. 0 is a real answer. */
    rows: integer('rows').notNull(),
    /** 1 when the engine's row limit cut the answer short. */
    truncated: integer('truncated', { mode: 'boolean' }).notNull().default(false),
    fetchedAt: text('fetched_at').notNull(),
    source: text('source').notNull().$type<SearchConsolePullSource>(),
  },
  (t) => [primaryKey({ columns: [t.engine, t.host, t.day] })],
);

/**
 * The query-window ledger (AECI-936): one row per engine, host and 28-day window whose
 * pull completed. The window twin of {@link searchConsolePulls}. A window with no row
 * was never pulled, or its pull did not finish; the backfill pulls it again. A row with
 * `rows = 0` is a real answer: Google named no query for any `www.` URL in the window.
 * Written after the window's {@link searchConsoleQueryWindows} rows, as the last
 * statement of the window's last batch (`lib/search-console-pages.ts`).
 */
export const searchConsoleWindowPulls = sqliteTable(
  'search_console_window_pulls',
  {
    engine: text('engine').notNull().$type<SearchConsoleEngine>(),
    host: text('host').notNull(),
    /** Last day of the window, `YYYY-MM-DD`, inclusive. */
    windowEnd: text('window_end').notNull(),
    /** First day of the window, `YYYY-MM-DD`, inclusive. */
    windowStart: text('window_start').notNull(),
    /** URL rows the pull wrote for the window. 0 is a real answer. */
    rows: integer('rows').notNull(),
    /** 1 when the engine's row limit cut the answer short. */
    truncated: integer('truncated', { mode: 'boolean' }).notNull().default(false),
    fetchedAt: text('fetched_at').notNull(),
    source: text('source').notNull().$type<SearchConsolePullSource>(),
  },
  (t) => [primaryKey({ columns: [t.engine, t.host, t.windowEnd] })],
);

/** Who spent a URL Inspection request. No CHECK, so a new lane needs no migration. */
export type GoogleInspectionLane = 'gsc-inspect' | 'sweep' | 'repair';

/**
 * Google URL Inspection requests per UTC hour and lane (AECI-937, `DATABASE_SCHEMA.md`
 * §9.27). The budget ledger both inspection jobs reserve from before each request
 * (`lib/google-inspection-budget.ts`). Run bookkeeping, no audit row (ADR 0022). A few
 * rows a day, never pruned.
 */
export const googleInspectionUsage = sqliteTable(
  'google_inspection_usage',
  {
    /** `YYYY-MM-DDTHH`, UTC. */
    hour: text('hour').notNull(),
    lane: text('lane').notNull().$type<GoogleInspectionLane>(),
    requests: integer('requests').notNull(),
  },
  (t) => [primaryKey({ columns: [t.hour, t.lane] })],
);

// ===========================================================================
// Outbound clicks, daily totals from PostHog (AECI-940, DATABASE_SCHEMA.md §9.25,
// VENDOR_PERFORMANCE_SPEC.md §3.8)
//
// Outbound clicks exist only as the consented PostHog event `external_link_clicked`.
// ADR 0024 keeps every PostHog key out of the Workers, so a GitHub Actions job asks
// PostHog for daily totals and posts them to `POST /api/internal/outbound-clicks/day`
// (`lib/outbound-clicks.ts`). Only totals arrive: no person, session, IP or event row.
//
// Exempt from the §26.1 audit invariant under ADR 0022's 2026-12-16 amendment, on the
// 2026-11-24 operator-only route: a reading of an external system, shown only on the
// admin Insights tab until the vendor handoff (AECI-2499) re-runs the test.
//
// The raw event keys (`source_key`, `owner_key`) are the primary key, so a day replaces
// whole and a retraction never collides two rows. The entity columns beside them are
// resolved at write time, existence-checked, and `ON DELETE SET NULL`: a retraction
// detaches the entity and keeps the row, exactly as `search_console_daily` does. A
// reader credits only through the entity columns.
//
// Pruned at 730 days (`OUTBOUND_CLICKS_RETENTION_DAYS`), the privacy policy's two years
// for product analytics events, by every ingest write (`writeOutboundClickDay` in
// `lib/outbound-clicks.ts`). The ledger row goes first, so a half-pruned day reads as a gap.
// ===========================================================================

/**
 * One day's clicks for one source page, link owner, link origin and link purpose.
 * `day` is the UTC day of the click. A row always counts at least one click.
 */
export const outboundClickDaily = sqliteTable(
  'outbound_click_daily',
  {
    day: text('day').notNull(),
    /** `product`, `vendor` or `pair`: the kind of page the click came from. */
    sourceEntityType: text('source_entity_type').notNull().$type<OutboundClickSourceType>(),
    /** The event's `source_entity_id`, lowercased: a uuid, or a canonical pair key `a:b`. */
    sourceKey: text('source_key').notNull(),
    /** The event's `owner_vendor_id`, lowercased, or '' when the owner was unknown. */
    ownerKey: text('owner_key').notNull(),
    linkOrigin: text('link_origin').notNull().$type<OutboundClickOrigin>(),
    linkPurpose: text('link_purpose').notNull().$type<OutboundClickPurpose>(),
    /** The source product page, when it still exists. */
    productId: text('product_id').references(() => products.id, { onDelete: 'set null' }),
    /** The source vendor profile page, when it still exists. */
    vendorId: text('vendor_id').references(() => vendors.id, { onDelete: 'set null' }),
    /** The source pair page's endpoints, canonical order, each when it still exists. */
    pairProductAId: text('pair_product_a_id').references(() => products.id, {
      onDelete: 'set null',
    }),
    pairProductBId: text('pair_product_b_id').references(() => products.id, {
      onDelete: 'set null',
    }),
    /** The vendor whose site the link leads to, when known and it still exists. */
    ownerVendorId: text('owner_vendor_id').references(() => vendors.id, {
      onDelete: 'set null',
    }),
    clicks: integer('clicks').notNull(),
    pulledAt: text('pulled_at').notNull(),
  },
  (t) => [
    primaryKey({
      columns: [t.day, t.sourceEntityType, t.sourceKey, t.ownerKey, t.linkOrigin, t.linkPurpose],
    }),
    // The per-vendor read, one seek per entity, like `search_console_daily`'s indexes.
    index('outbound_click_daily_product_idx')
      .on(t.productId, t.day)
      .where(sql`"product_id" IS NOT NULL`),
    index('outbound_click_daily_vendor_idx')
      .on(t.vendorId, t.day)
      .where(sql`"vendor_id" IS NOT NULL`),
    index('outbound_click_daily_pair_a_idx')
      .on(t.pairProductAId, t.day)
      .where(sql`"pair_product_a_id" IS NOT NULL`),
    index('outbound_click_daily_pair_b_idx')
      .on(t.pairProductBId, t.day)
      .where(sql`"pair_product_b_id" IS NOT NULL`),
  ],
);

/**
 * The day ledger: one row per UTC day whose totals are stored. A day with no row is
 * unavailable, never zero (`VENDOR_PERFORMANCE_SPEC.md` §2.3 rule 7). A row with
 * `rows = 0` is a real zero. Written as the last statement of the day's last batch,
 * after the first batch deleted the day's old rows and old ledger row
 * (`lib/outbound-clicks.ts`), so a write that stopped part-way reads as a gap.
 */
export const outboundClickPulls = sqliteTable('outbound_click_pulls', {
  day: text('day').primaryKey(),
  /** `outbound_click_daily` rows stored for the day. 0 is a real answer. */
  rows: integer('rows').notNull(),
  /** Sum of the day's `clicks`. */
  clicks: integer('clicks').notNull(),
  /** The day's events with no usable ownership properties: counted, never attributed. */
  unattributed: integer('unattributed').notNull(),
  /** Clicks in rows dropped at write time: a source page or owner id the catalog does
   *  not hold (a forged or stale id). Never stored as rows. */
  unresolved: integer('unresolved').notNull().default(0),
  /** True when the runner cut the day at the row cap or PostHog's row limit, folding the
   *  rest into `unattributed` (a flood of forged ids, most likely). */
  truncated: integer('truncated', { mode: 'boolean' }).notNull().default(false),
  pulledAt: text('pulled_at').notNull(),
  source: text('source').notNull().$type<OutboundClickPullSource>(),
});

// ===========================================================================
// Plan-change ranking evidence (AECI-1621, ADR 0056, DATABASE_SCHEMA.md §9.16)
//
// Log-class and exempt from the §26.1 audit-in-batch invariant under ADR 0022: the
// license write's own `audit_log` row records the event, and this row only schedules
// the evidence snapshot. Inserted by `assemble()` in `lib/license.ts`, in the SAME
// batch as the license change, so no plan start or end can miss its row. The sweep
// (`lib/plan-snapshot-sweep.ts`) writes each snapshot to R2 under `evidence/` and
// stamps `r2_key`. Rows are never deleted: the R2 objects sit under a 4-year bucket
// lock, and this ledger is how an operator finds them.
// ===========================================================================

/**
 * One scheduled ranking snapshot of one product, taken because a live license reached
 * it (`kind = 'start'`) or left it (`kind = 'end'`). Each move inserts two rows: the
 * `event` row, due at once, and the `followup` row, due 30 days later. No FK: a
 * product can be retracted, and its evidence must outlive it.
 *
 * No CHECK on `kind` or `phase`: SQLite cannot ALTER a CHECK, so a new value would need
 * a table recreate (`docs/migrations.md` §0). The TypeScript unions are the guard.
 */
export const planChangeSnapshots = sqliteTable(
  'plan_change_snapshots',
  {
    id: uuidPk(),
    /** A `products.id`, NO FK. */
    productId: text('product_id').notNull(),
    kind: text('kind').notNull().$type<'start' | 'end'>(),
    /** The license that reached or left the product. A `licenses.id`, NO FK. */
    licenseId: text('license_id').notNull(),
    /** The license write's audit action, e.g. `license.lapsed`. */
    cause: text('cause').notNull(),
    /** ISO-8601. The license write's `now`. */
    eventAt: text('event_at').notNull(),
    phase: text('phase').notNull().$type<'event' | 'followup'>(),
    /** ISO-8601. `event_at` for the event row, `event_at` + 30 days for the follow-up. */
    dueAt: text('due_at').notNull(),
    /** The snapshot's R2 key in `UPLOADS`. NULL until the sweep writes it. */
    r2Key: text('r2_key'),
    /** ISO-8601. When the sweep confirmed the object. */
    writtenAt: text('written_at'),
    /** Failed sweep attempts. */
    attempts: integer('attempts').notNull().default(0),
    /** The last failure's message, truncated. Cleared on success. */
    lastError: text('last_error'),
  },
  (t) => [
    // The sweep: `r2_key IS NULL AND due_at <= now ORDER BY due_at`.
    index('plan_change_snapshots_r2_key_due_at_idx').on(t.r2Key, t.dueAt),
    // The runbook read: one product's snapshots by date.
    index('plan_change_snapshots_product_event_at_idx').on(t.productId, t.eventAt),
  ],
);

// ===========================================================================
// The acceptance chain (AECI-1680, ADR 0057, DATABASE_SCHEMA.md §9.17)
//
// Log-class and exempt from the §26.1 audit-in-batch invariant under ADR 0022: they
// record what the nightly export wrote to R2, and the acceptance and grant writes
// carry their own `audit_log` rows. Written only by `lib/acceptance-chain-export.ts`,
// after R2 confirmed the night's file. Never pruned. The R2 files are the evidence:
// the verify command (`ops:verify-acceptance-chain`) walks R2 and never trusts these
// tables, so editing them only causes a re-export.
// ===========================================================================

/**
 * One row per nightly chain file under `evidence/acceptance-chain/` in `UPLOADS`. `seq`
 * is the primary key, so a second run for the same file trips it.
 *
 * `tsa_status` is the DigiCert RFC 3161 timestamp's state: `granted` (the token is in R2
 * at `tsa_key`), `failed` (the request failed, and a later run retries it) or `pending`
 * (not asked yet). No CHECK: a CHECK change on D1 is a table recreate
 * (`docs/migrations.md` §0). The TypeScript union is the guard.
 */
export const acceptanceChainExports = sqliteTable(
  'acceptance_chain_exports',
  {
    /** 1, 2, 3, … The file's place in the chain. */
    seq: integer('seq').primaryKey(),
    /** `YYYY-MM-DD`, UTC. The night the file was written. */
    day: text('day').notNull(),
    /** The file's R2 key in `UPLOADS`. */
    objectKey: text('object_key').notNull(),
    /** Lowercase hex SHA-256 of the file bytes. The next file's `prev_sha256`. */
    sha256: text('sha256').notNull(),
    /** The previous file's SHA-256. NULL at seq 1. */
    prevSha256: text('prev_sha256'),
    /** SHA-256 over every live row's `table:id:fingerprint` line, sorted. */
    stateSha256: text('state_sha256').notNull(),
    /** Entries in the file: changed rows plus tombstones. 0 on a quiet night. */
    entries: integer('entries').notNull(),
    tsaStatus: text('tsa_status').notNull().$type<'pending' | 'granted' | 'failed'>(),
    /** The timestamp token's R2 key. NULL until DigiCert granted one. */
    tsaKey: text('tsa_key'),
    /** ISO-8601. When R2 confirmed the file. */
    exportedAt: text('exported_at').notNull(),
  },
  (t) => [
    // The backfill read: the latest files whose timestamp is not granted.
    index('acceptance_chain_exports_tsa_status_idx').on(t.tsaStatus, t.seq),
  ],
);

/**
 * The last fingerprint exported for each acceptance and grant row. It drives the
 * nightly diff and nothing else: the verify command reads the fingerprints from R2.
 * `deleted` is 1 once a tombstone was written for the row.
 */
export const acceptanceChainRows = sqliteTable(
  'acceptance_chain_rows',
  {
    /** `agreement_acceptances` | `license_grants`. */
    tableName: text('table_name').notNull(),
    rowId: text('row_id').notNull(),
    /** Lowercase hex SHA-256 of the row's hashed columns (`lib/acceptance-chain.ts`). */
    fingerprint: text('fingerprint').notNull(),
    /** The chain file that last carried this row. */
    seq: integer('seq').notNull(),
    deleted: integer('deleted', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.tableName, t.rowId] })],
);

export const statsCache = sqliteTable('stats_cache', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).$type<unknown>().notNull(),
  computedAt: text('computed_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

/**
 * The admin panel's long memory (AECI-581 / `ADMIN_PANEL_SPEC.md` §7.1). One row
 * per (UTC day, metric): a narrow key-value shape mirroring `stats_cache`'s key
 * convention, so adding a metric never needs a migration.
 *
 * It exists because nothing else in D1 can answer "how many did we have on July
 * 3rd" (§4). `stats_cache` is overwritten by the 07:00 cron, so no history
 * survives; `audit_log` records genuine *additions* but not net totals, because the
 * 2026-07-25 catalog reset removed rows without per-row audit. Written daily by the `snapshot` cron
 * (`lib/metrics-snapshot.ts`), which captures the prior COMPLETE UTC day.
 *
 * Three properties are load-bearing:
 *
 * **`source` is stored, not inferred.** §7.1 proposed marking a backfilled row
 * through its `computed_at`; that mislabels a legitimate late re-run of a missed
 * day, whose sources are still intact. The column yields one precedence rule the
 * cron and the backfill both obey: a `measured` write always wins, a
 * `reconstructed` write applies only over an absent or `reconstructed` row.
 *
 * **No `audit_log` row.** Derived bookkeeping, exempt from the §26.1
 * audit-in-batch invariant under ADR 0022 / §13 D11. Writes go per key, OUTSIDE
 * any batch, so one failing metric never aborts the others.
 *
 * **Retention is indefinite** (§7.4 / §13 D5). The retention prune never touches
 * this table, and refuses to prune raw `page_views` for a day it has not captured.
 */
export const metricsDaily = sqliteTable(
  'metrics_daily',
  {
    /** `YYYY-MM-DD`, UTC. Text, so it sorts lexically = chronologically and can be
     *  compared directly against `substr(created_at, 1, 10)` elsewhere. The search
     *  ingest's daily and 28-day keys are the exception: their day is Google's or
     *  Bing's Pacific date (AECI-820, AECI-821, `SEARCH_INGEST_METRIC_KEYS`). */
    day: text('day').notNull(),
    /** One of `ADMIN_SNAPSHOT_METRIC_KEYS` or, since AECI-820,
     *  `SEARCH_INGEST_METRIC_KEYS` (`@aeci/shared`). Deliberately NOT a
     *  CHECK constraint: the whole point of the key-value shape is that a new
     *  metric costs no migration, and a SQLite CHECK change forces a table rebuild. */
    metric: text('metric').notNull(),
    /** REAL so a future ratio/average metric needs no migration. Every metric in
     *  the vocabulary today is a count, so readers round. */
    value: real('value').notNull(),
    /** `measured` | `reconstructed` — see the docblock above. */
    source: text('source').notNull().default('measured'),
    computedAt: text('computed_at')
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    // Leading `day` serves the retention prune's "is this day captured?" probe.
    primaryKey({ columns: [t.day, t.metric] }),
    // The read pattern of GET /api/admin/metrics/timeseries: one metric, day range.
    index('metrics_daily_metric_day_idx').on(t.metric, t.day),
    check('metrics_daily_source_check', sql`"source" IN ('measured', 'reconstructed')`),
  ],
);

// ===========================================================================
// Cron bookkeeping (ADMIN_PANEL_SPEC.md §7.2)
//
// Derived, log-class, cron-written, and **exempt from the §26.1 audit-in-batch
// invariant under ADR 0022** — `job_runs` IS the observability record, so an
// `audit_log` row about it would be auditing the audit. Written per row,
// OUTSIDE any `db.batch`, each inside its own try/catch (`lib/job-runs.ts`),
// exactly as `stats_cache` is (`lib/home-stats.ts` `upsertStat`): a bookkeeping
// write must never abort the job it records.
// ===========================================================================

/**
 * One row per execution of a `scheduled.ts` cron job (§7.2).
 * The row is inserted on ENTRY and completed on EXIT, so a run the isolate never
 * came back from (CPU/wall-clock limit, eviction) stays durably visible as
 * `finished_at IS NULL` rather than vanishing — that unfinished row is the
 * signal, and it is lost if the row is only written on success.
 */
export const jobRuns = sqliteTable(
  'job_runs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),

    /**
     * An `AdminCronJob` id (`packages/shared/src/api/admin-panel.ts`) — the same
     * vocabulary `CRON_SCHEDULES` keys on and `GET /api/admin/system` renders,
     * NOT the internal `ScheduledJob` union `scheduled.ts` dispatches on
     * (`ADMIN_CRON_JOB` in `lib/cron-schedules.ts` is the mapping).
     *
     * Deliberately CHECK-free, following `audit_log.action`: the vocabulary grows
     * every time a cron is added and SQLite cannot ALTER a CHECK, so a new cron
     * would need a table-recreate migration. The `Record<ScheduledJob, …>` map and
     * the Zod enum are the enforcement; this column is the storage.
     *
     * One value is not a cron (AECI-1476): `indexnow-send`, the GitHub Actions
     * IndexNow runner, written by its result route (`recordJobRun` in
     * `lib/job-runs.ts`). It is deliberately outside `AdminCronJob`, and needed no
     * migration because the column has no CHECK.
     */
    job: text('job').notNull().$type<AdminCronJob | 'indexnow-send'>(),

    startedAt: text('started_at').notNull(),

    /** Null while the run is in flight — and PERMANENTLY null if the isolate was
     *  reclaimed mid-run. See the table doc above. */
    finishedAt: text('finished_at'),

    /**
     * Null while in flight; one of the three terminal values after.
     *
     * There is deliberately **no `'running'` member**: in-flight is already
     * representable as `finished_at IS NULL AND outcome IS NULL`, and a second
     * encoding of the same state would let the two disagree. It also assigns
     * straight into `AdminCronRunSchema.last_outcome` with no translation.
     *
     * NULL passes the CHECK below — SQLite satisfies a CHECK when the expression
     * is true *or* NULL, and `NULL IN (…)` is NULL. Same construction as
     * `vendors.public_private`.
     */
    outcome: text('outcome').$type<'ok' | 'failed' | 'skipped'>(),

    /** Per-job payload: the data-quality run's full `DataQualityCheckResult[]`,
     *  the 09:00 run's drift + orphan-sweep result, the reconcile counts. Typed
     *  `unknown` at the schema layer (as `stats_cache.value` and
     *  `audit_log.metadata` are) because every reader crosses a process boundary
     *  and must parse rather than assume; `JobRunDetail` in `lib/job-runs.ts` is
     *  the writer's shape and the typed accessors there are the readers'. */
    detail: text('detail', { mode: 'json' }).$type<unknown>(),
  },
  (t) => [
    // §7.2's `INDEX (job, started_at)`. Serves the read side's "newest run per
    // job" as an equality seek + descending scan of one job's slice
    // (`SEARCH … USING INDEX (job=?)` + LIMIT 1, one row read per cron regardless
    // of table size) and the §7.4 prune's cutoff scan.
    index('job_runs_job_started_at_idx').on(t.job, t.startedAt),
    check('job_runs_outcome_check', sql`"outcome" IN ('ok', 'failed', 'skipped')`),
  ],
);

// ===========================================================================
// Notification send ledger (AECI-1202, DATABASE_SCHEMA.md §9.9)
//
// Log-class and **exempt from the §26.1 audit-in-batch invariant under ADR
// 0022**, like `page_views` and `job_runs`: the row IS the record of the send,
// so an `audit_log` row about it would audit the audit. Written per row,
// OUTSIDE any `db.batch`, each inside its own try/catch
// (`lib/notifications/send-ledger.ts`): a ledger write must never stop or fail
// the send it records. A ledger DB error fails OPEN — the mail still goes.
// ===========================================================================

/**
 * What happened to one send attempt to one recipient.
 *
 * - `sending`: reserved, and the Resend call has not come back. A row that stays
 *   here means the isolate died mid-send. It keeps its dedupe key, so it blocks a
 *   resend: at-most-once by design.
 * - `sent`: Resend accepted it. `provider_message_id` holds the Resend id.
 * - `failed`: Resend answered with a non-2xx status, so it did not take the mail.
 *   The dedupe key is released, so a retry can send.
 * - `unknown`: the call timed out or threw after the request may have reached
 *   Resend. The mail may or may not have gone. The dedupe key stays held, exactly as
 *   for a stuck `sending` row, so a retry cannot send it twice (at-most-once).
 * - `skipped`: nothing to send with (no key, sender or recipient).
 * - `suppressed`: the tier delivery policy refused the recipient (AECI-1198).
 * - `duplicate`: the dedupe key was already held, so nothing was sent.
 * - `paused`: an operator paused this template, or the support copy, on this tier
 *   (AECI-1224, `notification_settings`). Nothing was sent and no key is held.
 *   A TypeScript-only addition: the column has no CHECK, so no migration.
 */
export type NotificationSendOutcome =
  | 'sending'
  | 'sent'
  | 'failed'
  | 'unknown'
  | 'skipped'
  | 'suppressed'
  | 'duplicate'
  | 'paused';

/**
 * One row per send attempt per recipient, for every Resend email (AECI-1202).
 * Answers "what did we send to this person, and did Resend take it" from our own
 * data. A one-call send to several recipients (the cron digests) writes one row
 * per recipient, all sharing the Resend id.
 */
export const notificationSends = sqliteTable(
  'notification_sends',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),

    /** The registry id (`lib/notifications/registry.ts`). No FK and no CHECK: the
     *  registry is code, and the type system enforces the vocabulary. */
    notificationId: text('notification_id').notNull(),

    /** Unsalted SHA-256 hex of the trimmed, lowercased bare address
     *  (`lib/hash.ts` `recipientHash`). Pseudonymous, not anonymous: support
     *  answers "what did we send to X" by hashing X. The address is never stored. */
    recipientHash: text('recipient_hash').notNull(),

    /** `tierLabel(env)`: `production`, `staging`, … or `non-production`. */
    tier: text('tier').notNull(),

    /**
     * Deliberately CHECK-free, following `job_runs.job` and `audit_log.action`: the
     * vocabulary is young and will grow, and SQLite cannot ALTER a CHECK, so a new
     * member would need a table-recreate migration. The TypeScript union is the
     * enforcement; this column is the storage.
     */
    outcome: text('outcome').notNull().$type<NotificationSendOutcome>(),

    /** The Resend message id on `sent`. Null on every other outcome, and on a
     *  2xx whose body did not parse. */
    providerMessageId: text('provider_message_id'),

    /**
     * The sender's idempotency key, e.g. `attestation-digest:{vendor}:{seat}:{day}`.
     * NULLABLE on purpose, exactly as `page_views.dedupe_key`: SQLite treats NULLs as
     * distinct under a UNIQUE index, so a send with no key never conflicts. Released
     * (set NULL) when Resend refuses the send (`failed`), so a retry can claim it.
     * Kept on `unknown`, because the mail may already be out. A `duplicate` row
     * always stores NULL here, or it would collide with the row that holds the key.
     */
    dedupeKey: text('dedupe_key'),

    /** The thing the mail is about (`claim`, `vendor_seat_invite`, …), when the
     *  sender names one. Free text, no FK: a log row must outlive its entity. */
    entityType: text('entity_type'),
    entityId: text('entity_id'),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // `INSERT … ON CONFLICT(dedupe_key) DO NOTHING` needs a plain (non-partial)
    // UNIQUE index as its conflict target — same constraint as page_views.
    uniqueIndex('notification_sends_dedupe_key_idx').on(t.dedupeKey),
    // "What did we send to this person": equality on the hash, newest first.
    index('notification_sends_recipient_idx').on(t.recipientHash, t.createdAt),
    // "Every send of this notification in a window". The §7.4 prune pages the PK.
    index('notification_sends_notification_idx').on(t.notificationId, t.createdAt),
    // The delivery webhook's join (AECI-1222): every Resend event looks its id up here.
    // A plain CREATE INDEX, so adding it recreated nothing (docs/migrations.md §0).
    index('notification_sends_provider_message_idx').on(t.providerMessageId),
  ],
);

// ===========================================================================
// Resend delivery events (AECI-1222, DATABASE_SCHEMA.md §9.9a)
//
// LOG-CLASS, like `notification_sends`: no `audit_log` row (ADR 0022). Written by
// `POST /api/webhooks/resend` (`lib/notifications/delivery-events.ts`). A new table, so
// its migration is a pure CREATE: nothing existing is recreated (docs/migrations.md §0).
// ===========================================================================

/** The delivery event, without Resend's `email.` prefix. Opens and clicks are never stored. */
export type NotificationDeliveryEventType =
  | 'sent'
  | 'delivered'
  | 'delivery_delayed'
  | 'bounced'
  | 'complained';

/**
 * One row per Resend delivery event per impacted recipient. Resend's `data.to` lists the
 * impacted recipients, so an event for a several-recipient digest can write several rows.
 */
export const notificationDeliveryEvents = sqliteTable(
  'notification_delivery_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),

    /** The `svix-id` header. Unique per delivery attempt of one event; a retry repeats it. */
    svixId: text('svix_id').notNull(),

    /** Resend's `data.email_id`, which is `notification_sends.provider_message_id`. */
    providerMessageId: text('provider_message_id').notNull(),

    /** CHECK-free, like `notification_sends.outcome`: the union is the enforcement. */
    eventType: text('event_type').notNull().$type<NotificationDeliveryEventType>(),

    /**
     * The joined `notification_sends.id`, or null when no ledger row matches (a BCC copy,
     * a ledger outage, the Supabase sign-in email). Deliberately NO foreign key: a log row
     * must outlive its parent, and an FK would put this table on the ON DELETE path of any
     * future `notification_sends` recreate.
     */
    notificationSendId: integer('notification_send_id'),

    /** The registry id: the joined row's, else the `notification_id` tag when it names a
     *  registry entry, else `unknown`. `supabase-sign-in` for the sign-in stream. */
    notificationId: text('notification_id').notNull(),

    /** The receiving tier's `tierLabel(env)`, or `auth` for the Supabase sign-in stream. */
    tier: text('tier').notNull(),

    /** `recipientHash()` of the impacted address, the ledger's own normalization. '' when
     *  the event named no recipient. */
    recipientHash: text('recipient_hash').notNull(),

    /** `data.bounce.type` / `data.bounce.subType` on a bounce (`Permanent`, `Suppressed`, …). */
    bounceType: text('bounce_type'),
    bounceSubtype: text('bounce_subtype'),

    /** Resend's event time (`created_at` on the envelope). */
    occurredAt: text('occurred_at').notNull(),

    createdAt: createdAt(),
  },
  (t) => [
    // Idempotency: a Resend retry repeats the svix id, so the repeat inserts nothing.
    // Per recipient, because one event can name several.
    uniqueIndex('notification_delivery_events_svix_recipient_idx').on(t.svixId, t.recipientHash),
    // "What happened to this message".
    index('notification_delivery_events_message_idx').on(t.providerMessageId),
    // "What happened to mail for this person", newest first.
    index('notification_delivery_events_recipient_idx').on(t.recipientHash, t.createdAt),
  ],
);

// ===========================================================================
// Ownership sync delivery ledger (AECI-1418, DATABASE_SCHEMA.md §9.14)
//
// LOG-CLASS, exempt from the §26.1 audit-in-batch rule (ADR 0022, 2026-10-20
// amendment): it records an outbound HTTP call, not a change of domain state. The
// ownership change it reports carried its own audit row in its own batch. Written
// outside any batch, one plain INSERT per delivery attempt, swallowed on failure.
// No foreign keys, so a row outlives a retracted vendor and sits on no ON DELETE
// path. Pruned at 400 days by the §7.4 retention job.
// ===========================================================================

/**
 * What one delivery attempt of an ownership record ended as. CHECK-free, like
 * `notification_sends.outcome`: the union is the enforcement.
 *
 * - `delivered`: the receiver answered 2xx.
 * - `stale`: the receiver answered 409, it already holds a newer version. Success.
 * - `retry`: 408, 429, 5xx, a timeout or a network error. The message is retried.
 * - `exhausted`: retryable, but this was the last attempt the queue allows.
 * - `permanent`: any other 4xx. Acked, never retried.
 * - `unconfigured`: the receiver URL or token is not set on this tier. Acked.
 * - `vendor_missing`: the vendor no longer exists in D1. Acked, nothing sent.
 */
export type OwnershipSyncOutcome =
  | 'delivered'
  | 'stale'
  | 'retry'
  | 'exhausted'
  | 'permanent'
  | 'unconfigured'
  | 'vendor_missing';

export const ownershipSyncDeliveries = sqliteTable(
  'ownership_sync_deliveries',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    /** The vendor the record is about. No FK, on purpose (see the block comment). */
    vendorId: text('vendor_id').notNull(),
    /** `OwnershipSyncReason`. CHECK-free. */
    reason: text('reason').notNull(),
    /** The Cloudflare Queues message id. Every attempt of one message shares it. */
    messageId: text('message_id'),
    /** `message.attempts`: 1 on the first delivery. */
    attempt: integer('attempt').notNull(),
    outcome: text('outcome').notNull().$type<OwnershipSyncOutcome>(),
    /** The receiver's status. NULL when no response arrived or nothing was sent. */
    httpStatus: integer('http_status'),
    /** The record's `version`. NULL when no record was built. */
    recordVersion: integer('record_version'),
    /** The record's owner, `vendor` or `aeci`. NULL when no record was built. */
    owner: text('owner'),
    productCount: integer('product_count'),
    integrationCount: integer('integration_count'),
    /** A short cause on a non-success outcome. Never the token, never a body. */
    error: text('error'),
    durationMs: integer('duration_ms'),
    /** AECI-1413: the record's `schemaVersion` (1 or 2). NULL when no record was built,
     *  and on every row written before this column existed. */
    schemaVersion: integer('schema_version'),
    /** AECI-1413: the v2 record's `recordHash`. NULL on every v1 delivery. */
    recordHash: text('record_hash'),
    createdAt: createdAt(),
  },
  (t) => [
    // "What did we last tell the review app about this vendor", newest first.
    index('ownership_sync_deliveries_vendor_idx').on(t.vendorId, t.createdAt),
  ],
);

// ===========================================================================
// Per-profile notification preferences (AECI-1204, AECI-1305, DATABASE_SCHEMA.md §9.10)
//
// DOMAIN state: a mute is a choice a person made, so every change to it writes
// its `audit_log` row in the same `db.batch` (`lib/notification-preferences.ts`).
// A new table rather than a column on `profiles`, because `profiles` carries
// CHECKs and any change to it risks a drizzle-kit recreate (`docs/migrations.md`
// §0). The reverse hazard is real too: a future recreate of `profiles` fires this
// table's ON DELETE CASCADE and wipes every mute. Statement order in such a
// migration is the control.
// ===========================================================================

/**
 * One row per profile that has ever been emailed a nudge digest, touched the
 * toggle, or been sent the `vendor-claim-nudge` marketing email (AECI-1305). No row
 * means "not muted, no token yet". The row is created lazily, with its nudge token,
 * by the first digest send, the first toggle, or the first marketing send. The
 * marketing token is minted separately, by the first marketing send.
 */
export const notificationPreferences = sqliteTable(
  'notification_preferences',
  {
    /** The seat's `profiles.id` (the Supabase auth uid). */
    profileId: text('profile_id')
      .primaryKey()
      .references(() => profiles.id, { onDelete: 'cascade' }),

    /** When the seat muted the attestation nudge digest. Null = not muted. The
     *  mute covers nudges only: seat invites, claim decisions and plan-expiry
     *  notices still send. Marketing email has its own opt-out below. */
    nudgesMutedAt: text('nudges_muted_at'),

    /** Opaque bearer token for the one-click mute link in the digest footer
     *  (`crypto.randomUUID()`). A capability: never logged, never audited. */
    muteToken: text('mute_token')
      .notNull()
      .$defaultFn(() => crypto.randomUUID()),

    /** When the account opted out of marketing email (AECI-1305). Null = not opted
     *  out. Covers marketing email only, today `vendor-claim-nudge`. It does not
     *  touch `nudges_muted_at`, and the nudge mute does not touch it. */
    marketingMutedAt: text('marketing_muted_at'),

    /** Opaque bearer token for the one-click marketing opt-out link
     *  (`crypto.randomUUID()`). A capability: never logged, never audited. Null
     *  until the first marketing send mints it. Its own token, apart from
     *  `mute_token`, because a nudge unmute rotates `mute_token` and that must not
     *  break the link in a marketing email already sent. */
    marketingMuteToken: text('marketing_mute_token'),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('notification_preferences_mute_token_key').on(t.muteToken),
    uniqueIndex('notification_preferences_marketing_mute_token_key').on(t.marketingMuteToken),
  ],
);

// ===========================================================================
// Account onboarding: "About you" (AECI-1296, ACCOUNT_ONBOARDING_SPEC.md,
// DATABASE_SCHEMA.md §7.1)
//
// DOMAIN state: the person told us these facts, so every change writes its
// `audit_log` row in the same `db.batch` (`routes/account.ts`, `profile.updated`).
// That row names the touched answers and never holds their values (AECI-1869).
// Side tables rather than columns on `profiles`, for the same reason as
// `notification_preferences` above: a later change to `profiles` must not force
// a drizzle-kit recreate (`docs/migrations.md` §0). The reverse hazard holds too.
// A future recreate of `profiles` fires both tables' ON DELETE CASCADE, so
// statement order in such a migration is the control.
//
// No CHECK constraints on purpose. The allowed values live in Zod
// (`packages/shared/src/api/profile-details.ts`), so a list can change without
// a migration. Written ONLY by `PATCH /api/account`. `ensureProfileRow` never
// touches them (its no-clobber contract). Erased with the profile by cascade.
// Private: never read by search, ranking, Algolia or any public surface. The
// admin user detail is the one other reader.
// ===========================================================================

/** One row per profile that has answered, skipped, or edited "About you". No
 *  row means onboarding is still pending. */
export const profileDetails = sqliteTable('profile_details', {
  /** The `profiles.id` (the Supabase auth uid). */
  profileId: text('profile_id')
    .primaryKey()
    .references(() => profiles.id, { onDelete: 'cascade' }),
  /** `CompanyTypeSchema` value, or null when unanswered. `undisclosed` is the
   *  explicit "I'd rather not say" answer. */
  companyType: text('company_type'),
  /** `CompanySizeSchema` value, or null. Never asked of a software company. */
  companySize: text('company_size'),
  /** `ProfilePrimaryRoleSchema` value: the `reviews.role_at_company` list, the
   *  `vendor_*` software company roles and `undisclosed`. A review never takes
   *  the last two. */
  primaryRole: text('primary_role'),
  /** Free text, up to 100 characters. Private. Pre-fills the review form. */
  firmName: text('firm_name'),
  /** Normalized `https://www.linkedin.com/in/<handle>`. Private. Admin detail only. */
  linkedinUrl: text('linkedin_url'),
  /** Set when the user saved the onboarding form. */
  onboardingCompletedAt: text('onboarding_completed_at'),
  /** Set when the user chose "Skip for now". */
  onboardingSkippedAt: text('onboarding_skipped_at'),
  /** AECI-2208: the "How did you find AEC Integrations?" channel from About you
   *  (`FoundViaSchema`, no CHECK), or null when not answered (`docs/ANALYTICS.md`
   *  §11b). Audited by value in `profile.updated` (AECI-2208 ruling 1). */
  foundVia: text('found_via'),
  /** AECI-2208: the follow-up answer, at most 200 characters, only for a channel
   *  that takes one. Never in an event, audit metadata or the PostHog Logs forward. */
  foundViaDetail: text('found_via_detail'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** The audience terms a person says describe them. Replace-set on write. */
export const profileAudiences = sqliteTable(
  'profile_audiences',
  {
    profileId: text('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    audienceId: text('audience_id')
      .notNull()
      .references(() => taxonomyAudiences.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.profileId, t.audienceId] }),
    index('profile_audiences_audience_idx').on(t.audienceId),
  ],
);

// ===========================================================================
// My stack (AECI-2216, `docs/MY_STACK_SPEC.md` §3, DATABASE_SCHEMA.md §7.5)
//
// A signed-in reader's private list of the catalog products their firm uses,
// in optional groups with a free-text label. Only the owner reads it (§4): no
// admin surface, export, data-quality check or ops script reads a row or a
// label. Search, ranking and every public read are firewalled from both tables
// (`lib/ranking-firewall.spec.ts`). Both tables key to `profiles(id)` ON DELETE
// CASCADE and are ALSO deleted explicitly by the erasure batch
// (`routes/account.ts`, `stackErasureStatements`, §11.1).
// ===========================================================================

/** One group in a reader's stack. The label never leaves the account (§5). */
export const stackGroups = sqliteTable(
  'stack_groups',
  {
    id: uuidPk(),
    profileId: text('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    /** Trimmed, 1 to 40 characters. The cap lives in Zod (`StackGroupLabelSchema`). */
    label: text('label').notNull(),
    /** Display order, 0-based. Rewritten whole by the reorder route. */
    position: integer('position').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('stack_groups_profile_idx').on(t.profileId, t.position)],
);

/**
 * One saved product in a reader's stack. `group_id` null means "no group". A product
 * may sit in several groups, and once in "no group". A product that leaves the catalog
 * keeps its row and reads as "no longer listed". A product deleted outright cascades
 * the row away.
 */
export const stackItems = sqliteTable(
  'stack_items',
  {
    id: uuidPk(),
    profileId: text('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    groupId: text('group_id').references(() => stackGroups.id, { onDelete: 'cascade' }),
    addedAt: text('added_at')
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    // Unique on (profile, product, group). SQLite treats NULLs as distinct in a
    // UNIQUE index, so "no group" takes its own partial index.
    uniqueIndex('stack_items_profile_product_group_uq')
      .on(t.profileId, t.productId, t.groupId)
      .where(sql`"group_id" IS NOT NULL`),
    uniqueIndex('stack_items_profile_product_nogroup_uq')
      .on(t.profileId, t.productId)
      .where(sql`"group_id" IS NULL`),
    index('stack_items_group_idx')
      .on(t.groupId)
      .where(sql`"group_id" IS NOT NULL`),
    index('stack_items_product_idx').on(t.productId),
    // The plain index for every read by account (AECI-2468). Both unique indexes are
    // partial, so SQLite cannot use either for `WHERE profile_id = ?` alone, and the
    // list read, the caps and the erasure deletes scanned the table.
    // `my-stack-plan.spec.ts` pins the plans.
    index('stack_items_profile_group_idx').on(t.profileId, t.groupId),
  ],
);

// ===========================================================================
// Per-user daily activity (AECI-1208, DATABASE_SCHEMA.md §9.11)
//
// A PER-USER SERVICE LOG (ADR 0022, 2026-10-02 amendment): it records that a
// signed-in user used the service on a day, never what they own or decided. It
// is exempt from the §26.1 audit-in-batch invariant, never shown to the user or
// the public, erased with the account (`routes/account.ts`), and pruned at 400
// days (`lib/retention-prune.ts`, `ADMIN_PANEL_SPEC.md` §7.4).
//
// Operator-only. Nothing in search, Algolia, ranking, home stats or a public
// listing may read it (`lib/ranking-firewall.spec.ts`). Never joined to
// `page_views` (`ADMIN_PANEL_SPEC.md` §13 D7).
//
// No FK to `profiles` on purpose: erasure deletes the rows explicitly, a FK
// would add a recreate-cascade hazard (`docs/migrations.md` §0), and both
// writers gate their upsert on the profile still existing
// (`lib/user-activity.ts`).
// ===========================================================================

/**
 * One row per signed-in user per UTC day. The first authenticated request of the
 * day inserts it; later requests advance `last_seen_at` and OR new bits into
 * `surfaces`. `role`, `vendor_id` and `first_seen_at` are fixed at first sight.
 * The arrival columns are written once, by the first `POST /api/activity/arrival`
 * of the day.
 */
export const userActivityDaily = sqliteTable(
  'user_activity_daily',
  {
    /** `profiles.id`, the Supabase auth uid. */
    userId: text('user_id').notNull(),
    /** `YYYY-MM-DD`, UTC. Same format as `metrics_daily.day`. */
    day: text('day').notNull(),
    /** `profiles.role` at first sight that day. */
    role: text('role').notNull(),
    /** `profiles.vendor_id` at first sight that day. */
    vendorId: text('vendor_id'),
    firstSeenAt: text('first_seen_at').notNull(),
    /** Advanced at most once per 5 minutes per isolate, unless a new surface
     *  appears (`lib/user-activity.ts`). */
    lastSeenAt: text('last_seen_at').notNull(),
    /** Bitmask of `USER_ACTIVITY_SURFACE_BITS` (`@aeci/shared`). Read it through
     *  `decodeUserActivitySurfaces`, never as a raw integer. */
    surfaces: integer('surfaces').notNull().default(0),
    /** The landing URL's `utm_source`, first arrival of the day. */
    arrivalUtmSource: text('arrival_utm_source'),
    /** The landing URL's `utm_campaign`, first arrival of the day. */
    arrivalUtmCampaign: text('arrival_utm_campaign'),
    /** The landing URL's `n`: a `notification_sends.id` (AECI-1209). */
    arrivalNotificationId: text('arrival_notification_id'),
    /** When the arrival was recorded. Non-null = the arrival group is fixed. */
    arrivalAt: text('arrival_at'),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.day] }),
    // The vendor snapshot (AECI-1210): distinct users per vendor over a day window.
    index('user_activity_daily_vendor_day_idx').on(t.vendorId, t.day),
    // The §7.4 prune: `day < cutoff`.
    index('user_activity_daily_day_idx').on(t.day),
  ],
);

// ===========================================================================
// Per-vendor daily snapshot (AECI-1210, DATABASE_SCHEMA.md §9.12)
//
// Derived and log-class: every column is computed from rows already in the
// database by the 00:30 UTC `vendor_snapshot` job (`lib/vendor-snapshot.ts`), and
// re-running the job for a day replaces that day's rows. It passes the §26.1
// three-part test as `metrics_daily` does, so it writes no `audit_log` row.
//
// Retention is indefinite (`ADMIN_PANEL_SPEC.md` §7.4): it is NOT in the prune's
// `PRUNABLE` list. It holds no user id, so account erasure never touches it.
//
// Operator-only. Nothing in search, Algolia, ranking, home stats or a public
// listing may read it (`lib/ranking-firewall.spec.ts`).
//
// No FK to `vendors` on purpose: a vendor delete must not cascade away its
// history, and a FK would add a recreate-cascade hazard (`docs/migrations.md` §0).
// ===========================================================================

/**
 * One row per ACTIVATED vendor per UTC day: a vendor with at least one unbanned
 * seat, a license, or a live invite. A catalog vendor with none of these
 * gets no row.
 *
 * `day` is the snapshot day, yesterday at run time. The activity counts cover
 * whole days ending on `day`. Every other count is a stock read at
 * `computed_at`, about 30 minutes after `day` ended.
 */
export const vendorActivityDaily = sqliteTable(
  'vendor_activity_daily',
  {
    /** `YYYY-MM-DD`, UTC. Same format as `metrics_daily.day`. */
    day: text('day').notNull(),
    vendorId: text('vendor_id').notNull(),
    /** `profiles` with `role = 'vendor_admin'`, this `vendor_id`, and
     *  `banned_at IS NULL`. Unlike `seatsOf`, banned seats are excluded. */
    seats: integer('seats').notNull(),
    /** `vendor_seat_invites` not accepted, not revoked, and unexpired at
     *  `computed_at` (`liveInvites`). */
    pendingInvites: integer('pending_invites').notNull(),
    /** Distinct `user_activity_daily.user_id` with `role = 'vendor_admin'` and this
     *  `vendor_id`, on `day` only. */
    activeUsers1d: integer('active_users_1d').notNull(),
    /** The same, over the 7 days ending on `day`. */
    activeUsers7d: integer('active_users_7d').notNull(),
    /** The same, over the 30 days ending on `day`. */
    activeUsers30d: integer('active_users_30d').notNull(),
    /** The raw plan tier from the vendor's licenses (`sessionPlanFromLicenses`).
     *  NULL = no license, which is the Free plan. Named for the retired entitlement
     *  row it used to copy (AECI-1355, AECI-1358). */
    entitlementTier: text('entitlement_tier'),
    /** The plan status from the vendor's licenses. NULL = no license. */
    entitlementStatus: text('entitlement_status'),
    /** The effective tier: `unclaimed` (Free) unless a license is live. */
    effectiveTier: text('effective_tier').notNull(),
    /** Open `integration_field_challenges` this vendor must answer. */
    openContestsOwned: integer('open_contests_owned').notNull(),
    /** Open `integration_field_challenges` this vendor filed. */
    openContestsFiled: integer('open_contests_filed').notNull(),
    /** Live `attestations` (`retracted_at IS NULL`) by this vendor. */
    dataFlowsConfirmed: integer('data_flows_confirmed').notNull(),
    /** `product_vendors` rows for this vendor. */
    productsTotal: integer('products_total').notNull(),
    /** Owned products the checklist calls checked: `maintained_by = 'vendor'` and
     *  `last_reviewed_at` set (`lib/vendor-checklist.ts`). Any vendor edit also
     *  sets `last_reviewed_at`, not only "Looks right". */
    productsConfirmed: integer('products_confirmed').notNull(),
    /** When the job computed this row. */
    computedAt: text('computed_at').notNull(),
  },
  (t) => [
    // The upsert target: a same-day rerun replaces the row.
    primaryKey({ columns: [t.day, t.vendorId] }),
    // One vendor's trend over a day range.
    index('vendor_activity_daily_vendor_day_idx').on(t.vendorId, t.day),
  ],
);

// ===========================================================================
// Operator sending switches (AECI-1224, DATABASE_SCHEMA.md §9.13)
//
// DOMAIN state: a switch changes who receives mail, so every change writes its
// `audit_log` row in the same `db.batch` (`lib/notifications/switches.ts`). A new
// table, so its migration is a pure CREATE: nothing existing is recreated
// (docs/migrations.md §0). NOT the per-seat mute above: that is a seat's own
// choice about one digest, this is an operator's choice about a whole template
// on one tier.
// ===========================================================================

/**
 * One row per switch an operator has touched. No row means enabled. The key is a
 * notification registry id (`lib/notifications/registry.ts`) or the reserved
 * `support-copy`, which covers the `EMAIL_BCC` blind copy and the operator `COPY:`.
 */
export const notificationSettings = sqliteTable('notification_settings', {
  /** A registry id, or `support-copy`. No CHECK and no FK: the registry is code, and
   *  the API refuses any key it does not know. */
  key: text('key').primaryKey(),

  /** False means paused on this tier. */
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),

  /** The admin's `profiles.id` that made the last change. Deliberately NO foreign key:
   *  a `profiles` recreate would otherwise cascade here and silently resume paused mail. */
  updatedBy: text('updated_by'),

  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/**
 * External classification of the ASNs we have actually seen (AECI-624).
 *
 * ─── What this is NOT ─────────────────────────────────────────────────────────
 *
 * It is **not** a second `DATACENTER_ASNS`, and nothing here ever writes
 * `page_views.is_bot`. That column is decided once at ingest from a hand-curated
 * list whose membership rule is deliberately strict (`lib/bot-classification.ts`),
 * the raw User-Agent is discarded after hashing, and so every change to that list
 * costs a one-way backfill. Feeding a weekly external refresh into it would mean
 * rewriting history every Monday against an upstream we do not control.
 *
 * So this table is joined at READ time only, to *annotate* a row: "AS30058 is
 * registered as `Content`, not an eyeball network." Improve the source and every
 * historical row improves with it — no backfill, no rewritten verdicts. It is the
 * same seam `page_views.cf_as_organization` already occupies (`routes/page-views.ts`).
 *
 * ─── Why only the ASNs we have seen ───────────────────────────────────────────
 *
 * PeeringDB carries ~35,000 networks; production `page_views` has seen 878 distinct
 * ASNs. The join domain is the second set, so the refresh intersects the feed with
 * `SELECT DISTINCT cf_asn FROM page_views` and stores only that. A first-sighting
 * ASN is simply unannotated until the next Monday — which is the honest state
 * anyway, and cheaper than carrying 34,000 rows nothing will ever join against.
 *
 * ─── Audit ────────────────────────────────────────────────────────────────────
 *
 * Derived, log-class, cron-written bookkeeping — **exempt from the §26.1
 * audit-in-batch invariant under ADR 0022**, exactly like `metrics_daily` and
 * `job_runs`. Its refresh is recorded in `job_runs`, not `audit_log`.
 */
export const asnRegistry = sqliteTable(
  'asn_registry',
  {
    /** The AS number. PK because there is exactly one classification per ASN and
     *  the only read is an equality seek from `page_views.cf_asn`. */
    asn: integer('asn').primaryKey(),

    /**
     * The upstream's classification, stored **verbatim** — PeeringDB's `info_type`
     * (`Cable/DSL/ISP`, `NSP`, `Content`, `Enterprise`, `Educational/Research`,
     * `Non-Profit`, `Government`, `Network Services`, `Route Server`, …).
     *
     * Deliberately not normalized on the way in and deliberately CHECK-free. The
     * vocabulary belongs to the source, not to us: re-coding it at write time would
     * bake today's reading of their taxonomy into stored data, and a SQLite CHECK
     * change forces a full table rebuild the moment they add a value. The mapping
     * onto our own coarse buckets is a pure function on the read side
     * (`networkClassOf` in `lib/asn-registry.ts`), so it can be revised without a
     * migration.
     *
     * Null is a real, distinct state: ~29% of PeeringDB records carry a blank
     * `info_type`. "Registered, but unclassified" is not "not registered", and the
     * read side must not collapse them.
     */
    infoType: text('info_type'),

    /** The registered network name, for display beside the number. */
    asName: text('as_name'),

    /** Which feed this row came from (`peeringdb` today). Present so a future
     *  second source is distinguishable per row rather than per table. */
    source: text('source').notNull(),

    /** When the refresh that wrote this row ran. Drives the §5.6 staleness note —
     *  an annotation from a registry that stopped refreshing must be readable as
     *  stale rather than silently trusted. */
    fetchedAt: text('fetched_at').notNull(),
  },
  (t) => [
    // Serves the System screen's "how stale is the registry" probe (MAX) without
    // scanning, and any future "what did the last refresh touch" read.
    index('asn_registry_fetched_at_idx').on(t.fetchedAt),
  ],
);

/**
 * The stored logos each vendor uploaded (AECI-1912, `STAGE_2_5_SPEC.md` §11, ADR 0051).
 *
 * One row per `/api/logos/<hash>` path a vendor seat saved on its profile or a product,
 * by edit or create. The brand asset removal job (`lib/brand-asset-removal.ts`) reads it
 * to find replaced uploads after a claim ends, because a replaced object stays in R2. The
 * job used to find them only in the vendor's audit history, which the four-year audit
 * prune (ADR 0058) would empty. Admin logos are AECi's and are never listed.
 *
 * An inventory of objects, not a record of who changed what: no actor, no time, no
 * before and after. Written `INSERT OR IGNORE` in the same batch as the audited save,
 * so it is derived bookkeeping under ADR 0022's consolidated exemption list. No row is
 * deleted when its object is: a scheduled `DELETE` would need audit rows, and a stale row
 * costs one R2 delete of a missing key.
 *
 * **No FK.** A drizzle-kit recreate of `vendors` fires `ON DELETE CASCADE` on its
 * children (`docs/migrations.md` §0), and losing these rows would silently leave a
 * vendor's uploads in R2. A row whose vendor is gone is harmless.
 */
export const vendorLogoUploads = sqliteTable(
  'vendor_logo_uploads',
  {
    vendorId: text('vendor_id').notNull(),
    /** The stored path, `/api/logos/<sha256>.<ext>`, as `logo_url` holds it. */
    path: text('path').notNull(),
  },
  (t) => [primaryKey({ columns: [t.vendorId, t.path] })],
);

/**
 * The IndexNow submission buffer (AECI-826).
 *
 * ─── Why a buffer exists at all ───────────────────────────────────────────────
 *
 * The promote used to call `api.indexnow.org` once per promote, and a bulk curation
 * session's burst of requests was refused with HTTP 429. Request FREQUENCY was the
 * problem, never payload size. So the promote appends the affected public URLs here,
 * and the drain sends them as ONE request a day, highest tier first
 * (`priority ASC, queued_at ASC, id ASC`, ADR 0025). Since AECI-1476 that request
 * leaves from a GitHub Actions runner at 00:20 UTC. The Worker still reads and
 * deletes these rows through the runner's two internal routes. The full history is
 * in the header of `lib/indexnow-drain.ts`.
 *
 * ─── What `id` is for ─────────────────────────────────────────────────────────
 *
 * `id` is the drain's delete handle and the final sort tiebreaker. The drain
 * reads in tier order, so the sent rows are not a contiguous id range, and
 * it deletes by id list in chunks of 100 (`INDEXNOW_DELETE_IDS_PER_STATEMENT`, the
 * D1 bound-parameter cap). A row buffered while the request is in flight was never
 * read, so its id is not in the list and it survives to the next run.
 *
 * The **write** side chunks too. Four columns are bound per row, so
 * `enqueueIndexNowUrls` chunks at `INDEXNOW_INSERT_ROWS_PER_STATEMENT` (25) —
 * a promote emits one URL per integration in its payload and the largest
 * production submission carried 107. The in-memory spec harness binds 32,766
 * parameters happily, so `indexnow-drain.spec.ts` asserts the emitted
 * parameter count per statement rather than only that the rows land.
 *
 * ─── Dedupe is the free win ───────────────────────────────────────────────────
 *
 * `url` is UNIQUE. A product promoted three times before the daily drain is
 * submitted once. The conflict clause is `DO UPDATE` only so the tier can rise
 * (`min(existing, incoming)`); `queued_at` keeps its first value.
 *
 * ─── Audit ────────────────────────────────────────────────────────────────────
 *
 * Derived, log-class and publicly invisible, so the INSERTs are **exempt from the
 * §26.1 audit-in-batch invariant under ADR 0022**, exactly like `stats_cache` and
 * `job_runs`. The drain's **DELETE is not exempt** — §26.1's scheduled-deletion
 * exception applies — so each drain run that removes rows emits exactly one
 * summary `audit_log` row (`action='indexnow.drained'`) in the SAME `db.batch` as
 * the delete, and a run that removes nothing writes no row at all.
 */
export const indexnowQueue = sqliteTable(
  'indexnow_queue',
  {
    /** The drain's delete handle and final sort tiebreaker. See "What `id` is for"
     *  above. */
    id: integer('id').primaryKey({ autoIncrement: true }),

    /** The absolute public URL to announce, e.g.
     *  `https://www.aecintegrations.com/products/procore`. Absolute rather than a
     *  path because IndexNow submits absolute URLs and the drain must be able to
     *  drop a row whose host no longer matches `PUBLIC_SITE_URL` (an env re-point)
     *  without re-deriving it. UNIQUE — see the dedupe note above. */
    url: text('url').notNull(),

    /** When the promote buffered it. Drives the staleness sweep: a URL that has sat
     *  here past `INDEXNOW_QUEUE_MAX_AGE_DAYS` is dropped rather than submitted,
     *  because the sitemap has long since covered it and an unbounded buffer is a
     *  worse failure than a missed ping. */
    queuedAt: text('queued_at')
      .notNull()
      .$defaultFn(() => new Date().toISOString()),

    /** What appended the row: `promote` or `vendor`. Present so a second writer is
     *  distinguishable per row rather than only per deploy. */
    source: text('source').notNull().default('promote'),

    /** 1 (most important) … 4 (least), the SAME tiers as
     *  `gsc_recrawl_queue.priority` (AECI-1136). Assigned by
     *  `indexNowEntriesByTier` from the `GSC_RECRAWL_PRIORITY` map in
     *  `lib/gsc-recrawl-priority.ts`; a URL that map does not rank (a hub page such
     *  as `/products`) is tier 4. The daily drain reads `priority ASC`, so tier 4
     *  goes last and is the tier left behind if a day ever exceeds 10,000 URLs.
     *
     *  Defaults to 4 so rows buffered before this column existed sort last rather
     *  than jumping the queue. No CHECK constraint, for the reason
     *  `gsc_recrawl_queue.priority` gives: a CHECK change is a D1 table recreate
     *  (`docs/migrations.md` §0). On conflict the value may only improve, see
     *  `enqueueIndexNowUrls`. */
    priority: integer('priority').notNull().default(4),
  },
  (t) => [
    // The dedupe constraint AND the conflict target for `ON CONFLICT DO UPDATE`.
    uniqueIndex('indexnow_queue_url_idx').on(t.url),
    // The staleness sweep's cutoff scan.
    index('indexnow_queue_queued_at_idx').on(t.queuedAt),
    // The daily drain read, exactly: `ORDER BY priority ASC, queued_at ASC, id ASC`
    // with a keyset cursor over the same three columns. `id` is the rowid, which
    // SQLite appends to every index entry, so this composite already carries the
    // third sort key (AECI-1136).
    index('indexnow_queue_priority_queued_at_idx').on(t.priority, t.queuedAt),
  ],
);

/**
 * The search-engine submission log (AECI-1183, `DATABASE_SCHEMA.md` §9.6a).
 *
 * One row per URL per submission attempt. The IndexNow drain (since AECI-1476, its
 * result route) writes a row for every URL it sends, in the same `db.batch` as its queue delete on success, and
 * in a batch of its own on a refusal or a transport failure (the queue rows stay
 * buffered, so tomorrow's attempt adds a second row per URL). Retired-slug rows
 * are never sent and never logged. AECI-1185 adds the `gsc_manual` writer.
 *
 * ─── Why it exists ────────────────────────────────────────────────────────────
 *
 * The drain used to delete what it sent and keep only counts. IndexNow and the
 * Google worklist are Managed-plan benefits, so we must be able to show a vendor
 * which of its pages we told search engines about. History not logged on the day
 * cannot be rebuilt.
 *
 * ─── Class, and the four rules (ADR 0022, 2026-10-04 amendment) ───────────────
 *
 * Log class: no per-URL `audit_log` row. Every row of one run shares a
 * `batch_id`, and the run's one `indexnow.drained` audit row carries the same
 * value as `metadata.batchId`. The exemption holds only while all four rules do:
 * rows are never updated, never deleted (`retention-prune` excludes the table),
 * written only by the drain and the admin reindex clear, and every batch is tied
 * to an audited row by `batch_id`. A failed attempt has no audit row today; its
 * `batch_id` is in that run's `job_runs.detail` instead (the `indexnow-send` row the
 * result route writes since AECI-1476).
 *
 * No foreign keys. Evidence must outlive a retracted vendor, and a table with no
 * FK cannot be emptied by a D1 recreate cascade (`docs/migrations.md` §0).
 */
export const recrawlSubmissions = sqliteTable(
  'recrawl_submissions',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),

    /** The absolute public URL that was submitted, copied from `indexnow_queue`. */
    url: text('url').notNull(),

    /** `indexnow` (the drain) or `gsc_manual` (the admin worklist clear, AECI-1185). */
    channel: text('channel').notNull(),

    /** `accepted` (2xx), `refused` (4xx, a 429 included), `failed` (5xx or no
     *  response), or `requested` (an operator asked Google by hand). */
    outcome: text('outcome').notNull(),

    /** The HTTP status IndexNow returned. NULL for a transport error and for
     *  `gsc_manual`. */
    httpStatus: integer('http_status'),

    /** One UUID per drain run or per admin clear. Joins the run's rows to its
     *  `indexnow.drained` audit row (`metadata.batchId`) and `job_runs.detail` (the
     *  `indexnow-send` row since AECI-1476, when the batch route started minting it). */
    batchId: text('batch_id').notNull(),

    /** The queue tier the URL was sent at, 1..4. NULL where the writer has none. */
    priority: integer('priority'),

    /** When the request was made, ISO 8601. One value for the whole batch. */
    submittedAt: text('submitted_at').notNull(),
  },
  (t) => [
    // A URL's history, newest first: the vendor and admin reads (AECI-1187/1188).
    index('recrawl_submissions_url_submitted_at_idx').on(t.url, t.submittedAt),
    // One run's rows, and the cause copy keyed by batch (AECI-1184).
    index('recrawl_submissions_batch_id_idx').on(t.batchId),
    // Date-range reads across every URL.
    index('recrawl_submissions_submitted_at_idx').on(t.submittedAt),
    check('recrawl_submissions_channel_check', sql`"channel" IN ('indexnow', 'gsc_manual')`),
    check(
      'recrawl_submissions_outcome_check',
      sql`"outcome" IN ('accepted', 'refused', 'failed', 'requested')`,
    ),
  ],
);

/**
 * Why a queued URL is queued (AECI-1184, `DATABASE_SCHEMA.md` §9.6b). Transient.
 *
 * One row per (producer write, URL, queue). A URL queued by two vendor edits
 * before the drain occupies ONE queue row and TWO cause rows, because the queues
 * dedupe on `url` and the causes must not. Written post-commit and best-effort,
 * after the queue upsert, by `bufferVendorRecrawl` and `bufferIndexNowAfterPromote`.
 *
 * Joined to the queue by `(channel, url)`, never by queue id: the queue upsert
 * keeps the first row's id, and a cause written for a URL that was already queued
 * must still attach. When the drain sends a URL it copies its causes into
 * `recrawl_submission_causes` in the same batch, then sweeps every cause whose
 * URL is no longer queued (the orphan sweep). The 9-day expiry, the all-retired
 * path and the admin worklist clear run the same sweep.
 *
 * Ordinary ADR 0022 derived log class: its rows are reconstructable intent, never
 * read by a vendor directly, and deleted by the sweep. No foreign keys.
 */
export const recrawlQueueCauses = sqliteTable(
  'recrawl_queue_causes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),

    /** Which queue the URL went to: `indexnow` (`indexnow_queue`) or `gsc`
     *  (`gsc_recrawl_queue`). */
    channel: text('channel').notNull(),

    /** The absolute public URL, byte-equal to the queue row's `url`. */
    url: text('url').notNull(),

    /** `vendor` (a vendor-portal write), `admin` (an admin write through the vendor
     *  seam), or `promote` (the review-app promote). */
    source: text('source').notNull(),

    /** The `audit_log.id` of the write's first audit row. NULL for promote. */
    auditLogId: text('audit_log_id'),

    /** The session vendor. NULL for admin-origin and promote writes. */
    vendorId: text('vendor_id'),

    /** The session vendor's own product the write touched. NULL when none. */
    productId: text('product_id'),

    /** The promote Workflow's job id. NULL for vendor and admin writes. */
    promoteJobId: text('promote_job_id'),

    /** When the cause was written, ISO 8601. */
    queuedAt: text('queued_at').notNull(),
  },
  (t) => [
    // The drain's copy join and the orphan sweep both key on (channel, url).
    index('recrawl_queue_causes_channel_url_idx').on(t.channel, t.url),
    // Serves the vendor history page's per-chunk follow-up read (lib/vendor-history-follow-up.ts).
    index('recrawl_queue_causes_vendor_audit_idx').on(t.vendorId, t.auditLogId),
    check('recrawl_queue_causes_channel_check', sql`"channel" IN ('indexnow', 'gsc')`),
    check('recrawl_queue_causes_source_check', sql`"source" IN ('vendor', 'promote', 'admin')`),
  ],
);

/**
 * The cause of each logged submission (AECI-1184, `DATABASE_SCHEMA.md` §9.6b).
 * Permanent and append-only, on the same ADR 0022 evidence-log footing as
 * `recrawl_submissions`: never updated, never deleted (`retention-prune` excludes
 * it), written only in the same batch as the submission rows it points at.
 *
 * One row per (submission, cause). Copied from `recrawl_queue_causes` by
 * `copyCausesToSubmissions`, keyed by the run's `batch_id`. A submission with no
 * cause row was queued before AECI-1184 shipped, or its cause write failed.
 *
 * No foreign keys, for the same reasons as `recrawl_submissions`.
 */
export const recrawlSubmissionCauses = sqliteTable(
  'recrawl_submission_causes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),

    /** `recrawl_submissions.id`. No FK by design. */
    submissionId: integer('submission_id').notNull(),

    /** Copied from `recrawl_queue_causes.source`. */
    source: text('source').notNull(),
    auditLogId: text('audit_log_id'),
    vendorId: text('vendor_id'),
    productId: text('product_id'),
    promoteJobId: text('promote_job_id'),

    /** When the cause was queued, copied from `recrawl_queue_causes.queued_at`. */
    queuedAt: text('queued_at').notNull(),
  },
  (t) => [
    // A submission's causes (the admin history, AECI-1188).
    index('recrawl_submission_causes_submission_id_idx').on(t.submissionId),
    // One vendor's submissions (the vendor read, AECI-1187).
    index('recrawl_submission_causes_vendor_id_submission_id_idx').on(t.vendorId, t.submissionId),
  ],
);

/**
 * The Google re-crawl worklist (AECI-945).
 *
 * ─── What it is, and why it is not `indexnow_queue` ───────────────────────────
 *
 * The sibling table above is drained by a cron and submitted to an API. This one
 * is drained by a **person**, because Google has no API that accepts our content
 * types: its Indexing API is documented for `JobPosting` / `BroadcastEvent` only,
 * which is why AECI-747 deleted the ping we used to make. The only way to ask
 * Google to look *now* is Search Console → URL Inspection → Request Indexing, run
 * by hand, one URL at a time.
 *
 * So this table is the operator's list of what still needs that treatment. The
 * `/admin/reindex` screen (AECI-946) reads it in priority order; the Done button
 * deletes the row.
 *
 * **Two structural reasons it is a separate table rather than a column on
 * `indexnow_queue`.**
 *
 *  1. **That drain deletes.** It removes exactly the rows it submitted, by id.
 *     Retaining rows for a second,
 *     slower consumer would force the drain to learn a status column it has no
 *     reason to know about.
 *  2. **The two consumers want opposite things.** IndexNow is batched and
 *     deduped, and empties daily. Request Indexing is
 *     quota-capped — the ceiling is real, per-property, and Google does not
 *     publish it — so this list has to be *ordered*, and a row may sit here for
 *     weeks without ever being reached. Those are different lifecycles.
 *
 * ─── Dedupe RAISES priority; it does not ignore the conflict ──────────────────
 *
 * `url` is UNIQUE, so a page edited five times before the operator reaches it is
 * one row rather than five. But the conflict target is **`DO UPDATE`, not
 * `DO NOTHING`** — see `enqueueGscRecrawl` for the statement. A page that got a
 * logo swap (priority 4) and is then renamed (priority 2) must *rise* to 2. Under
 * `DO NOTHING` it would keep the logo swap's priority and stay buried at the
 * bottom of a list the operator never reaches, which is indistinguishable from
 * never having queued it.
 *
 * `queuedAt` deliberately keeps its **original** value on conflict. Ordering
 * inside a tier is oldest-first, so refreshing the timestamp would let a
 * repeatedly-edited page starve an older one forever.
 *
 * ─── No age-based prune; one evidence-based close (AECI-1236) ─────────────────
 *
 * `indexnow_queue` ages rows out after `INDEXNOW_QUEUE_MAX_AGE_DAYS` because a
 * missed ping is recoverable — the sitemap covers it eventually. **Here an
 * aged-out row is work silently discarded that nobody ever saw**, so nothing
 * removes a row for being old.
 *
 * The one scheduled delete is the daily URL Inspection run
 * (`lib/gsc-inspect-job.ts`). It removes a row only when Google reports the page
 * indexed AND crawled after `lastChangedAt`, which is evidence the request is no
 * longer needed, not age. Every other row stays until a human clears it, and the
 * run tags it with what Google said (`inspectReason`, `lastCrawlAt`).
 *
 * ─── Audit ────────────────────────────────────────────────────────────────────
 *
 * The INSERTs are derived and log-class (they are computed from a write that
 * already audited), so they are **exempt from the §26.1 audit-in-batch invariant
 * under ADR 0022**, exactly like the IndexNow buffer and `job_runs`. The **DELETE
 * is not exempt and is not the scheduled-deletion case either** — it is an
 * operator action on an admin screen, so it audits **per row**
 * (`action='reindex.cleared'`), in the same `db.batch` as the delete, attributed
 * to the admin rather than to `'system'`. The inspection run's delete IS the
 * scheduled case, so it writes one summary row per batch
 * (`action='reindex.auto_cleared'`, `actor_type='system'`) whose `metadata`
 * lists every cleared row. Its tag UPDATEs are derived from Google's answer and
 * exempt like the INSERTs.
 *
 * Like `indexnowQueue` and `metricsDaily`, this table is deliberately absent from
 * the `schema` barrel at the foot of this file: every access is a direct
 * `db.insert()` / `db.select()` / `db.delete()`, never `db.query.*`, so it needs
 * no relational-query registration.
 */
export const gscRecrawlQueue = sqliteTable(
  'gsc_recrawl_queue',
  {
    /** Surrogate key: the row handle the Done button posts back. */
    id: integer('id').primaryKey({ autoIncrement: true }),

    /** The absolute public URL to request indexing for, e.g.
     *  `https://www.aecintegrations.com/products/procore`. **Absolute, not a
     *  path**, because Search Console's URL Inspection bar rejects a relative
     *  URL: a Domain property spans several hosts and will not guess one. It is
     *  also what lets a row whose host no longer matches `PUBLIC_SITE_URL` (an
     *  env re-point) be recognised and dropped without re-deriving it. */
    url: text('url').notNull(),

    /** 1 (most important) … 4 (least). Assigned from `reason` by the
     *  `GSC_RECRAWL_PRIORITY` map in `lib/gsc-recrawl-priority.ts` — never
     *  computed at the call site, so re-tuning is one edit.
     *
     *  No CHECK constraint: the map is the enforcement, it is exhaustive over
     *  the reason union at the type level, and a CHECK here would mean a
     *  destructive table recreate every time the tier count changed
     *  (`docs/migrations.md` §0). */
    priority: integer('priority').notNull(),

    /** Why the row was queued, e.g. `product.created`, `product.updated`,
     *  `attestation.added`. Drives BOTH the priority lookup and the operator-
     *  facing "why is this here" column, which is why it is a stable slug rather
     *  than prose. */
    reason: text('reason').notNull(),

    /** What queued it — `promote` or `vendor`. Same purpose as
     *  `indexnow_queue.source`: a second writer is distinguishable per row
     *  rather than only per deploy. */
    source: text('source').notNull(),

    /** When the change happened. Oldest-first inside a priority tier, and the
     *  age the screen displays. Preserved on conflict — see the dedupe note
     *  above. */
    queuedAt: text('queued_at')
      .notNull()
      .$defaultFn(() => new Date().toISOString()),

    /** When the page LAST changed (AECI-1236). Set on insert AND refreshed on
     *  every conflict, unlike `queuedAt`. The inspection run compares Google's
     *  last crawl with THIS, because a row queued on the 20th, crawled on the
     *  25th and edited again on the 28th still reads `queuedAt` = the 20th, and
     *  comparing with that would close the row with the 28th's change unseen.
     *  Nullable only so migration 0064 could add it without a table recreate;
     *  the migration backfilled it with its own run time, NOT `queued_at` (a row
     *  re-enqueued before 0064 kept its first `queued_at`, which can predate
     *  the real last change), and readers fall back to
     *  `queuedAt` when it is null. */
    lastChangedAt: text('last_changed_at'),

    /** When the inspection run last asked Google about this URL. Null = never,
     *  or reset by a newer change. Drives the run's order (never-inspected
     *  first) and its three-day skip. */
    inspectedAt: text('inspected_at'),

    /** Google's `lastCrawlTime` at the last inspection. Null when Google has
     *  never crawled the page. */
    lastCrawlAt: text('last_crawl_at'),

    /** Google's `coverageState` text at the last inspection, verbatim, e.g.
     *  `Discovered - currently not indexed`. Kept for the operator; decisions
     *  read `inspectReason`. */
    coverageState: text('coverage_state'),

    /** Why the row still needs a person, from the last inspection: one of the
     *  `GscInspectReason` slugs (`crawl_predates_change`, `unknown_to_google`,
     *  `page_fetch_failed`, …). No CHECK, for the same recreate reason as
     *  `priority`; the TypeScript union is the guard. */
    inspectReason: text('inspect_reason'),
  },
  (t) => [
    // The dedupe constraint AND the conflict target for `ON CONFLICT DO UPDATE`.
    uniqueIndex('gsc_recrawl_queue_url_idx').on(t.url),
    // The worklist read, exactly: `ORDER BY priority ASC, queued_at ASC`. A
    // composite in that column order serves it without a sort step.
    index('gsc_recrawl_queue_priority_queued_at_idx').on(t.priority, t.queuedAt),
    // The inspection run's read: never-inspected first, then oldest inspection.
    index('gsc_recrawl_queue_inspected_at_idx').on(t.inspectedAt),
  ],
);

// ===========================================================================
// Connector lane (Stage 1.5 Addendum C §13 / AECI-714)
//
// A PROJECTION of the review app's connector-lane model (`aec-integrations-review`,
// AECI-719, its migration 0004). Same column names, same semantics, deliberately:
// review → AECi is a copy, not a transformation, which is what lets the AECI-720
// per-iPaaS cutoff be "freeze a lane" rather than "migrate data". Rows arrive only
// via `POST /api/promote/connector-catalog`; nothing else writes these tables.
//
// TWO TIERS live here and conflating them is the failure this lane exists to
// prevent (§13.1):
//   • DELIVERED: `connector_evidenced_pairs`. A working integration exists TODAY.
//     AECI-721 moved the powered-by edges of `integrations` into it.
//   • REACHABLE — NOT a table. Derived at read time from `connector_stubs` +
//     `connector_stub_mappings`, and gated for publication by
//     `connector_pairs.surface`. Never stored as delivered, and **never counted** —
//     not in a heading, not in `integration_count`, not in a facet, not in the home
//     stats (§13.5).
//
// IDS ARE THE REVIEW-SIDE RECORD IDS, not `uuidPk()` — the same shape, and the same
// reason, as `promote_jobs.job_id`: the value is always supplied by the caller and
// never generated here.
//
// The decisive argument is not convenience, it is that `connector_stub_mappings` has
// NO OTHER USABLE UPSERT TARGET. Its natural key is `(stub_id, product_id)` with a
// NULLABLE `product_id`, and SQLite treats NULLs as distinct — so
// `ON CONFLICT (stub_id, product_id)` can never match a stub-level decision row. A
// re-sent page would try to insert a second `no_record`, the partial unique index
// below would reject it, and D1 would roll the whole page back. With the review id as
// the key every statement in the sync is one shape: `onConflictDoUpdate({ target:
// <table>.id })`. Two lesser benefits follow: a mapping names its stub across page
// boundaries with no ref graph, and the AECI-720 cutoff is a skip rather than an id
// mapping that has to survive a vendor handover.
//
// The natural-key unique indexes below are the loud guard — if the review app ever
// re-mints ids the way its own migration 0004 did for catalogues, the insert collides
// there and the batch fails visibly instead of silently duplicating a catalogue.
//
// This is not the AECI-562 Airtable-key ban: the review app's `server/db/ids.ts` is
// explicit that these are its OWN D1 ids, which merely keep Airtable's format.
//
// Relations for these tables live in the connector-lane relations block below
// (AECI-721, AECI-722).
// ===========================================================================

/** See the section header. The review app supplies every id; we never mint one. */
const reviewRecordPk = () => text('id').primaryKey();

/**
 * One row per iPaaS. The catalogue as a whole, never one of its index pages — which
 * is what gives `managed_by` somewhere to live, because a vendor takes over a
 * CATALOGUE and not an index URL (AECI-720).
 *
 * `managed_by` is held AND enforced on this side on purpose: the review app is the
 * component being decommissioned, so the surviving system owns who-controls-what.
 * Promote refuses a vendor-managed catalogue's pages with `CATALOG_VENDOR_MANAGED`
 * (AECI-720).
 *
 * `connector_authorship` is a property of the vendor's business model, not of a
 * surface. Zapier inverts what every other row here assumes — the app vendors write
 * the connectors, not Zapier — and a reader assuming `platform` would attribute nine
 * thousand connectors to the wrong party.
 */
export const connectorCatalogs = sqliteTable(
  'connector_catalogs',
  {
    id: reviewRecordPk(),
    /** `cascade`: a catalogue describes one product's published listings and means
     *  nothing without it. NOT NULL is deliberate — a catalogue whose connector is not
     *  promoted yet is reported in the sync's `skipped[]`, never stored half-formed.
     *  Whether an unpromoted connector may ever be named is AECI-721's open question
     *  (`aec-integrations-review` `docs/connector-vendors.md`). */
    connectorProductId: text('connector_product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    connectorAuthorship: text('connector_authorship'),
    managedBy: text('managed_by').notNull().default('review'),
    notes: text('notes'),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('connector_catalogs_product_idx').on(t.connectorProductId),
    check(
      'connector_catalogs_authorship_check',
      sql`"connector_authorship" IN ('platform', 'partner', 'mixed')`,
    ),
    check('connector_catalogs_managed_by_check', sql`"managed_by" IN ('review', 'vendor')`),
  ],
);

/**
 * One row per index SURFACE — a URL the review-side ingest crawls.
 *
 * Vendors publish more than one: Aquifer and Kroo split sources from destinations,
 * MindCloud and Agave publish an app index and a pair index. Keying on the catalogue
 * alone would collapse those and lose which URL produced which entries, so
 * `surface_role` is part of the row identity.
 *
 * There are deliberately NO count columns. A count here is a maintained number that
 * goes stale on the first truncated fetch and that nobody can date. `last_ingested_at`
 * is the exception and it is a timestamp, not a count — `STAGE_2_SPEC.md` §8.9(4)
 * names it as the catalogue-freshness signal the connector-vendor seat is judged on.
 */
export const connectorCatalogSurfaces = sqliteTable(
  'connector_catalog_surfaces',
  {
    id: reviewRecordPk(),
    catalogId: text('catalog_id')
      .notNull()
      .references(() => connectorCatalogs.id, { onDelete: 'cascade' }),
    /** `all` is the neutral value for a vendor publishing ONE combined index — the
     *  2026-08-27 survey found Aquifer and Kroo each facet by industry, never by
     *  direction, so without it the directional pair would stay empty forever. */
    surfaceRole: text('surface_role').notNull(),
    indexKind: text('index_kind'),
    indexUrl: text('index_url'),
    lastIngestedAt: text('last_ingested_at'),
    notes: text('notes'),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('connector_catalog_surfaces_role_idx').on(t.catalogId, t.surfaceRole),
    // `surface_role` and `index_kind` are deliberately NOT CHECKed, and neither is
    // `connector_stubs.direction_role`. The rule this section follows: a column the
    // DB CHECKs, the wire schema enums; a column the wire schema leaves a loose
    // string, the DB leaves unconstrained. These three are scraper vocabulary and
    // have a demonstrated history of moving — the review app added `all` only after
    // the 2026-08-27 Aquifer/Kroo survey found neither publishes a directional
    // index, and re-measured Zapier on 2026-08-31. A CHECK change is a destructive
    // D1 recreate (docs/migrations.md §0), the sync is the only writer, and the
    // fail-loud read coercers catch a bad value at the surface that renders it.
  ],
);

/**
 * Every listing in a catalogue, not only the ones that match one of our products.
 *
 * The question this lane answers is "is this new listing one of ours?", and that
 * needs the misses present too — MindCloud alone is ~3,395 rows, most of which will
 * never map to anything. Holding the full set is also what makes AECI-720's cutoff a
 * freeze rather than a migration, and what gives AECI-722's triage queue its rows.
 *
 * The stub is a FACT — the iPaaS publishes this listing — which is why it carries no
 * decision columns at all. Everything anybody CONCLUDES about it lives in
 * `connector_stub_mappings`.
 *
 * The timestamps are current-state-plus-history, NOT a snapshot per crawl:
 * `last_seen_at` moves on every run that sees the stub, `removed_at` is stamped when
 * a run stops seeing it, and re-appearance clears it. All three are computed
 * review-side and copied here — the sync does no diffing of its own, and never
 * deletes (`REVIEW_APP_PROMOTE_API.md` §5.1).
 */
export const connectorStubs = sqliteTable(
  'connector_stubs',
  {
    id: reviewRecordPk(),
    catalogId: text('catalog_id')
      .notNull()
      .references(() => connectorCatalogs.id, { onDelete: 'cascade' }),
    /** Identity within ONE catalogue — half a dozen vendors all publish a
     *  `quickbooks`, and `adp` on MindCloud is not `adp` on Zapier. Mutable (iPaaS
     *  sites rename and merge listings), so nothing keys on it except the guard
     *  index below. */
    slug: text('slug').notNull(),
    label: text('label'),
    /** The vendor's own page for this listing. */
    url: text('url'),
    /** NULL where the surface does not say. Aquifer and Kroo publish directional
     *  indexes; MindCloud does not, and inventing `both` for it would fabricate a
     *  claim the vendor never made. */
    directionRole: text('direction_role'),
    actionCount: integer('action_count'),
    /** JSON action inventory. **NULL means NEVER FETCHED, not "no actions".** The
     *  lazy fetch is the scope cut that makes Zapier survivable: an index ingest is
     *  one cheap enumeration of slugs, while the per-listing inventory is ~73k
     *  actions across MindCloud alone. */
    actions: text('actions', { mode: 'json' }).$type<unknown>(),
    /** Hash of the fetched inventory, so a refetch tells "unchanged" from "never
     *  looked". */
    actionsHash: text('actions_hash'),
    actionsFetchedAt: text('actions_fetched_at'),
    /** JSON string array. Vendors rename listings and mappings key on the stub ROW,
     *  so old names are kept as search fodder rather than as identity. */
    previousLabels: text('previous_labels', { mode: 'json' }).$type<string[]>(),
    /** JSON. Per-adapter extras — category, logo, whatever the surface carried. */
    meta: text('meta', { mode: 'json' }).$type<unknown>(),
    /** Both NOT NULL with **no default**, unlike the review side, which defaults them
     *  to `now()` because rows are born there from a crawl. Here every row arrives
     *  from a sync that already knows both, so a default would only ever mask a
     *  sender bug as a plausible timestamp. */
    firstSeenAt: text('first_seen_at').notNull(),
    lastSeenAt: text('last_seen_at').notNull(),
    /** Tombstone. Review-side rule: may only be stamped by a diff against a run that
     *  finished `complete`, because a sitemap fetch that truncates halfway is
     *  indistinguishable from a vendor deleting half their catalogue. */
    removedAt: text('removed_at'),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('connector_stubs_catalog_slug_idx').on(t.catalogId, t.slug),
    // Every "is this listing one of ours?" lookup arrives with a label, not a slug.
    index('connector_stubs_label_idx').on(t.label),
  ],
);

/**
 * What somebody CONCLUDED about a stub — many-to-many (AECI-719).
 *
 * One listing may be several of our products and one product may appear as several
 * listings in the same catalogue: MindCloud's single `adp` listing is ADP Workforce
 * Now and any edition built within it, and Procore's seven SKU records sit behind one
 * `procore` listing over one API and one developer portal.
 *
 * There is NO `pending` status — the ABSENCE of a row is pending. A row per
 * unreviewed stub would be ~3,300 rows of nothing before anybody had decided
 * anything.
 *
 * Five statuses in TWO families:
 *   PER-PRODUCT ASSERTIONS, `product_id` set — `mapped` (this listing IS that
 *     product) and `ruled_out` (considered and rejected; the row exists so the
 *     review-side auto pass does not re-propose the same wrong product every run).
 *   STUB-LEVEL DECISIONS, `product_id` NULL, at most ONE per stub —
 *     `out_of_scope`, `no_record`, `ambiguous_parked`.
 *
 * The two-column invariant `status IN ('mapped','ruled_out') ⟺ product_id IS NOT
 * NULL` is enforced in application code and in the wire schema, **never as a DB
 * CHECK** — the same shape, and for a sharper reason, as the `origin`/
 * `created_by_vendor_id` biconditional on `claims`. `product_id` goes NULL under
 * ON DELETE SET NULL, so a CHECK would be re-evaluated by that update and would make
 * deleting a mapped product FAIL. A `mapped` row left holding NULL is a visible
 * integrity signal, not something to tidy away by breaking deletes.
 *
 * The publication gate is PROVENANCE, not confidence: reachability the public site
 * carries is only what somebody stands behind, so it reads `decided_by` (the review
 * app's auto pass writes the reserved `auto-name-match`, a human writes their name).
 * `confidence` would publish hundreds of machine guesses at `medium`.
 */
export const connectorStubMappings = sqliteTable(
  'connector_stub_mappings',
  {
    id: reviewRecordPk(),
    stubId: text('stub_id')
      .notNull()
      .references(() => connectorStubs.id, { onDelete: 'cascade' }),
    /** Denormalised copy of `connector_stubs.catalog_id`, written from the stub at
     *  insert time and never independently edited. It exists for one index: the
     *  triage counts are "how many of this catalogue's stubs sit in each state", and
     *  without the column that GROUP BY joins every mapping row back to its stub. */
    catalogId: text('catalog_id')
      .notNull()
      .references(() => connectorCatalogs.id, { onDelete: 'cascade' }),
    /** `set null`, deliberately. The decision trail — who decided, when, on what —
     *  outlives the product row; `cascade` would delete the evidence that this
     *  listing was ever recognised and hand the next sweep the same ambiguity from
     *  scratch. */
    productId: text('product_id').references(() => products.id, { onDelete: 'set null' }),
    status: text('status').notNull(),
    confidence: text('confidence'),
    /** Per ROW, not per stub: an edition inherits a platform's reach but not its
     *  evidence, so each assertion cites its own (AECI-697). */
    evidenceUrl: text('evidence_url'),
    /** The publication gate — see the doc comment above. */
    decidedBy: text('decided_by'),
    decidedAt: text('decided_at'),
    /** Drives the review side's self-healing sweeps; moves on every re-examination,
     *  decided or not. */
    checkedAt: text('checked_at'),
    notes: text('notes'),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('connector_stub_mappings_pair_idx').on(t.stubId, t.productId),
    // SQLite treats NULLs as DISTINCT, so the index above does NOT make the
    // stub-level decision a singleton — it would happily take five `no_record` rows
    // on one stub. Hence a partial index, keyed on STATUS rather than on
    // `product_id IS NULL`: under ON DELETE SET NULL a stub whose two mapped products
    // were both deleted would collide on a null-keyed index and make the product
    // delete FAIL. Keying on status leaves those orphans alone, visible.
    uniqueIndex('connector_stub_mappings_decision_idx')
      .on(t.stubId)
      .where(sql`"status" IN ('out_of_scope', 'no_record', 'ambiguous_parked')`),
    index('connector_stub_mappings_product_idx').on(t.productId),
    index('connector_stub_mappings_status_idx').on(t.catalogId, t.status),
    check(
      'connector_stub_mappings_status_check',
      sql`"status" IN ('mapped', 'ruled_out', 'out_of_scope', 'no_record', 'ambiguous_parked')`,
    ),
    check(
      'connector_stub_mappings_confidence_check',
      sql`"confidence" IN ('low', 'medium', 'high')`,
    ),
  ],
);

/**
 * A pair of STUBS the connector asserts a relationship between — for three of the
 * four `surface` values, one it publishes a page for — filtered review-side to pairs
 * where both sides map to one of our products. That filter is the difference between
 * ~2,000 rows and MindCloud's 104,186; the full index scale is not lost, it is
 * recorded as a count on the review side's run log.
 *
 * This table is NOT the reachable tier and does not assert delivery. It exists for
 * one reason the mapping graph cannot supply: `surface`. Reachability is derivable
 * from stubs + mappings alone (§13.1), but PUBLICATION is not — §13.7 publishes the
 * curated set, and curated-vs-generated is a classification on the vendor's own
 * published pair row (AECI-677). Without this table the only derivable thing is the
 * auto-generated cross-product that §13.7 and AECI-716 explicitly refuse to publish.
 *
 * `derived` (AECI-906) is the one value that names a pair the vendor never published
 * a page for. The review app enumerates it from a CLOSED, published connector list,
 * so both endpoints are things that connector demonstrably reaches even though no
 * per-pair page exists. It asserts REACH, not delivery — so it is NOT interchangeable
 * with `curated`, and a reader that publishes `derived` as though a page existed is
 * making a claim the upstream never made. A `derived` row normally carries neither
 * `url_a_to_b` nor `url_b_to_a`, because there is no page to cite.
 *
 * `surface` defaults to `unknown` on purpose: appearing in an index says a page
 * exists, not that anyone read it.
 *
 * The canonical `stub_a_id < stub_b_id` ordering is a CHECK rather than a convention
 * because vendors publish both directions as separate pages — without it every pair
 * arrives twice and the unique index cannot see the collision. Keeping both page
 * URLs means the ordering costs no information.
 */
export const connectorPairs = sqliteTable(
  'connector_pairs',
  {
    id: reviewRecordPk(),
    catalogId: text('catalog_id')
      .notNull()
      .references(() => connectorCatalogs.id, { onDelete: 'cascade' }),
    stubAId: text('stub_a_id')
      .notNull()
      .references(() => connectorStubs.id, { onDelete: 'cascade' }),
    stubBId: text('stub_b_id')
      .notNull()
      .references(() => connectorStubs.id, { onDelete: 'cascade' }),
    /** The vendor's page for the a→b direction, and for b→a. Either may be absent. */
    urlAToB: text('url_a_to_b'),
    urlBToA: text('url_b_to_a'),
    surface: text('surface').notNull().default('unknown'),
    classifiedAt: text('classified_at'),
    firstSeenAt: text('first_seen_at').notNull(),
    lastSeenAt: text('last_seen_at').notNull(),
    removedAt: text('removed_at'),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('connector_pairs_pair_idx').on(t.catalogId, t.stubAId, t.stubBId),
    // "Which pairs involve stub X" has to look at both columns, and the canonical
    // ordering guarantees roughly half the answers sit on the b side.
    index('connector_pairs_stub_b_idx').on(t.stubBId),
    check('connector_pairs_canonical_order', sql`"stub_a_id" < "stub_b_id"`),
    // Lockstep with `CONNECTOR_PAIR_SURFACES` in `@aeci/shared`. Changing this list is
    // a destructive table recreate on D1 (there is no ALTER for a CHECK), which is why
    // `surface_role` / `index_kind` / `direction_role` deliberately carry none — see
    // the "deliberately ACCEPTS unfamiliar scraper vocabulary" case in `test/d1.spec.ts`.
    check(
      'connector_pairs_surface_check',
      sql`"surface" IN ('curated', 'generated', 'derived', 'unknown')`,
    ),
  ],
);

/**
 * The DELIVERED tier of the connector lane: a working, evidenced integration that a
 * named connector delivers between two of our products (§13.1). The one table here
 * with no review-side counterpart. AECI-721 moved the `integrations` edges with a
 * `powered_by_product_id` into it, evidence intact.
 *
 * `id` is a locally generated `uuidPk()`, unlike its five neighbours: nothing upstream
 * supplies one. Its SHAPE is what let claims re-home in ONE `claims` recreate:
 *
 *   1. A single-column surrogate key. A composite PK
 *      `(connector_product_id, product_a_id, product_b_id)` would force a
 *      THREE-column FK from `claims`, and adding a surrogate afterwards would mean
 *      recreating this table too.
 *   2. `uuidPk()`'s `$defaultFn` is overridden by an explicit value, so a move
 *      supplies the source `integrations.id` VERBATIM as the new row's id. A
 *      claim's stored anchor value never changes, only which table it points at,
 *      with no id remapping table anywhere.
 *
 * The pair is canonicalised (`product_a_id < product_b_id`) so per-connector
 * uniqueness is expressible, and `direction` carries orientation against that
 * ordering using the same `a_to_b | b_to_a | both` vocabulary as `claims.direction`
 * rather than inventing a second one.
 */
export const connectorEvidencedPairs = sqliteTable(
  'connector_evidenced_pairs',
  {
    id: uuidPk(),
    connectorProductId: text('connector_product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    productAId: text('product_a_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    productBId: text('product_b_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),

    name: text('name'),
    /**
     * The accountable builder, when there is one. Mirrors
     * `integrations.built_by_vendor_id`, including its lack of an `onDelete`.
     *
     * Some powered edges have an accountable builder (§13.2): AnyWare Apps' two
     * Ramp↔Sage edges are `marketplace-app` WITH a `powered_by`, built and
     * maintained by Cherry Bekaert.
     */
    builtByVendorId: text('built_by_vendor_id').references(() => vendors.id),
    mechanismName: text('mechanism_name'),
    /**
     * Orientation, against the canonical `product_a_id < product_b_id` ordering —
     * the same `a_to_b | b_to_a | both` vocabulary as `claims.direction`, and for
     * the identical reason: once a pair is canonicalised, `one-way` alone no longer
     * says which way.
     *
     * `integrations.direction` uses the same vocabulary (AECI-921) but anchors A/B
     * to its own source/target, while this table anchors to the id-sorted canonical
     * order. A move between the two tables therefore re-anchors: `a_to_b` on an edge
     * whose source is B becomes `b_to_a` here (`lib/claim-frame.ts` does the same
     * for claims).
     */
    direction: text('direction'),
    description: text('description'),
    website: text('website'),
    /** The evidence. §13.1: reach scraped from a published spec is *spec-published*,
     *  not *exercised* — a delivered claim needs a page that says so. */
    listingUrl: text('listing_url'),
    docsUrl: text('docs_url'),
    mechanismUrl: text('mechanism_url'),
    pricingModel: text('pricing_model'),
    maturity: text('maturity'),
    notes: text('notes'),
    /** AECI-1154: the owner's pricing page link, as on `integrations`. A plain
     *  `ADD COLUMN` in `0052_…`, nullable, no CHECK. Owner-written only. */
    pricingUrl: text('pricing_url'),
    /** The same stamp, on the same rule, as `integrations.vendor_edited_at` (AECI-1614). */
    vendorEditedAt: text('vendor_edited_at'),

    lastReviewedAt: lastReviewedAt(),
    maintainedBy: maintainedBy(),

    // ── Vendor ownership (AECI-1088, the AECI-1040 owner carve-out) ─────────
    // The same four columns `0044` and `0046` gave `integrations`, with the same
    // meaning. All four were added by `0049_…` as plain `ALTER TABLE … ADD COLUMN`,
    // and none may ever gain a table-level `check()` here: drizzle-kit renders any
    // CHECK change as a DROP + recreate, and this table is a cascade parent of
    // `claims`, which cascade into `attestations` (`docs/migrations.md` §3.3a).
    // The `origin` and `retired_by` CHECKs are COLUMN constraints written by hand
    // into 0049; `migration-0049.spec.ts` fails if a later recreate drops them.
    //
    // **Vendor-held** means exactly what it means on `integrations`: `claimed_at IS
    // NOT NULL OR origin = 'vendor'` (`vendorHeldEvidencedPairWhere` in
    // `lib/integration-twins.ts`, `isVendorHeld` in `lib/integration-claims.ts`).
    // Promote never writes any of the four (`REVIEW_APP_PROMOTE_API.md` §4b).

    /** When the owner took the pair by a claim. NULL = not claimed. The promote
     *  fence keys on it, never on `maintained_by`. Set by the vendor claim route
     *  (`routes/vendor-integration-claims.ts`, AECI-1089) for the owner, on any plan
     *  since AECI-1663. */
    claimedAt: text('claimed_at'),
    /** Who created the row: `'aeci'` from promote, or `'vendor'` when a Sync Service
     *  added its own pair (AECI-2040, `routes/vendor-sync-service-pair-create.ts`).
     *  Every other vendor create stays closed on connector-powered rows
     *  (`STAGE_2_SPEC.md` §8.10(8), ruling 1, reopened for Sync Services only). The
     *  vendor-held predicate reads it identically on both tables, and the ops lanes'
     *  `notVendorHeldSql` switches on only when both `claimed_at` and `origin` exist.
     *  Enforced by the hand-written CHECK. */
    origin: text('origin').notNull().default('aeci'),
    /** When the pair was retired, or NULL while it is live. Written only by the
     *  retire routes (AECI-1091); promote never writes it. Every count, id set and
     *  public read filters it through `liveEvidencedPairWhere` /
     *  `liveEvidencedPairSql` (`lib/live-integration.ts`, `STAGE_1_5_SPEC.md` §13.5
     *  rule 2). */
    retiredAt: text('retired_at'),
    /** Who retired the pair: `'owner'` or `'aeci'`. NULL while live. Enforced by
     *  the hand-written column CHECK in 0049. */
    retiredBy: text('retired_by'),
    /** When an endpoint vendor's veto took the pair off the public site (AECI-2042),
     *  or NULL. Same rule as `integrations.vetoed_at`: denormalised from
     *  `sync_service_pair_vetoes`, filtered by `liveEvidencedPairWhere`, and a promote
     *  fence. Plain ADD COLUMN, no CHECK. */
    vetoedAt: text('vetoed_at'),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('connector_evidenced_pairs_pair_idx').on(
      t.connectorProductId,
      t.productAId,
      t.productBId,
    ),
    maintainedByCheck('connector_evidenced_pairs'),
    index('connector_evidenced_pairs_product_a_idx').on(t.productAId),
    index('connector_evidenced_pairs_product_b_idx').on(t.productBId),
    index('connector_evidenced_pairs_connector_idx').on(t.connectorProductId),
    index('connector_evidenced_pairs_built_by_idx')
      .on(t.builtByVendorId)
      .where(sql`"built_by_vendor_id" IS NOT NULL`),
    check('connector_evidenced_pairs_canonical_order', sql`"product_a_id" < "product_b_id"`),
    // §13.2(a), structurally. Review-side Convention A stores "product X ships a
    // connector on platform C" as ONE edge whose `powered_by` IS one of its own
    // endpoints. Those stay in the DIRECT list; letting
    // one in here would render "Via Aquifer → Aquifer".
    check(
      'connector_evidenced_pairs_distinct_connector',
      sql`"connector_product_id" <> "product_a_id" AND "connector_product_id" <> "product_b_id"`,
    ),
    check(
      'connector_evidenced_pairs_direction_check',
      sql`"direction" IN ('a_to_b', 'b_to_a', 'both')`,
    ),
  ],
);

// ===========================================================================
// Future-ready (§10)
// ===========================================================================

export const translations = sqliteTable(
  'translations',
  {
    id: uuidPk(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    locale: text('locale').notNull(),
    field: text('field').notNull(),
    value: text('value').notNull(),

    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('translations_entity_type_entity_id_locale_field_key').on(
      t.entityType,
      t.entityId,
      t.locale,
      t.field,
    ),
    index('translations_lookup_idx').on(t.entityType, t.entityId, t.locale),
    // NOTE (AECI-540): 'trade' is deliberately NOT in this list. The trade facet is
    // resolve-only at promote time, so no runtime path writes a translation for one,
    // and this table has no writer at all today (en-US only at launch — §7a). Adding a
    // value to a SQLite CHECK forces a full table rebuild, so it is deferred to
    // whichever issue actually wires i18n for taxonomy terms — add 'trade' there.
    check(
      'translations_entity_type_check',
      sql`"entity_type" IN ('product', 'vendor', 'category', 'audience', 'phase', 'integration')`,
    ),
  ],
);

// ===========================================================================
// Lead-capture tables. Written by the API Worker's POST /api/feedback and
// /api/subscribe handlers (routes/landing-forms.ts). The callers are the apps/web
// signup band, `/updates` and the home's feedback dialog.
// ===========================================================================

export const feedback = sqliteTable(
  'feedback',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    features: text('features'),
    tools: text('tools'),
    email: text('email'),
    subscribed: integer('subscribed', { mode: 'boolean' }).notNull().default(false),
    country: text('country'),
    city: text('city'),
    region: text('region'),
    timezone: text('timezone'),
    referrer: text('referrer'),
    // AECI-1063 (docs/ANALYTICS.md §11b): self-reported "How did you find AEC
    // Integrations?" and its free-text follow-up. Both nullable; NULL = not answered.
    // No CHECK: the enum is validated in Zod (`FoundViaSchema`), and a CHECK change is
    // a drizzle-kit table recreate (docs/migrations.md §0). The detail is erased on
    // account deletion and never leaves D1 (ANALYTICS.md §2).
    foundVia: text('found_via'),
    foundViaDetail: text('found_via_detail'),
    createdAt: createdAt(),
  },
  // AECI-586: this table's first index, added with its first read surface
  // (`GET /api/admin/feedback`), which orders the whole inbox by `created_at`.
  // `page_views` and `audit_log` have carried the equivalent since 0000.
  (t) => [index('feedback_created_at_idx').on(t.createdAt)],
);

export const mailingList = sqliteTable(
  'mailing_list',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    email: text('email').notNull(),
    country: text('country'),
    city: text('city'),
    region: text('region'),
    timezone: text('timezone'),
    asOrganization: text('as_organization'),
    asn: integer('asn'),
    metroCode: integer('metro_code'),
    utmSource: text('utm_source'),
    utmMedium: text('utm_medium'),
    utmCampaign: text('utm_campaign'),
    referrer: text('referrer'),
    // Opaque per-subscriber unsubscribe token (AECI-537). Set on insert
    // (`crypto.randomUUID()`); backfilled for pre-existing rows via the 0006
    // migration. Powers the `/unsubscribe?token=…` page link + the RFC 8058
    // one-click `List-Unsubscribe-Post` header on the welcome email.
    unsubscribeToken: text('unsubscribe_token'),
    // Soft-delete / suppression (AECI-537). Null = active subscriber; an
    // ISO-8601 timestamp = opted out (never re-emailed). A resubscribe clears
    // this back to null (`createSubscribeHandler` reactivation path).
    unsubscribedAt: text('unsubscribed_at'),
    // AECI-1063 (docs/ANALYTICS.md §11b): self-reported "How did you find AEC
    // Integrations?" and its free-text follow-up. Both nullable; NULL = not answered.
    // No CHECK: the enum is validated in Zod (`FoundViaSchema`), and a CHECK change is
    // a drizzle-kit table recreate (docs/migrations.md §0). The detail is erased on
    // account deletion and never leaves D1 (ANALYTICS.md §2).
    foundVia: text('found_via'),
    foundViaDetail: text('found_via_detail'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('mailing_list_email_key').on(t.email),
    uniqueIndex('mailing_list_unsubscribe_token_key').on(t.unsubscribeToken),
    // AECI-586: the §5.4 Audience section buckets signups by day on `created_at`
    // and churn by day on `unsubscribed_at`, and computes the active population
    // at a window boundary from both. Without these every one of those is a full
    // scan — the two lead-capture tables were the only ones in the schema with no
    // `created_at` index at all.
    index('mailing_list_created_at_idx').on(t.createdAt),
    index('mailing_list_unsubscribed_at_idx').on(t.unsubscribedAt),
  ],
);

// ===========================================================================
// Relations power the Drizzle relational query builder (`db.query.*`). Multi-FK
// targets (a product referenced by both source/target on integrations; reviewer
// vs moderator on reviews) carry an explicit `relationName` so the two sides
// disambiguate.
// ===========================================================================

export const vendorsRelations = relations(vendors, ({ many }) => ({
  productVendors: many(productVendors),
  builtIntegrations: many(integrations, { relationName: 'IntegrationBuiltByVendor' }),
  // Stage 2 provenance/authority back-relations (AECI-603). Named because a vendor is
  // reachable from two different tables here, same as the built-by disambiguation above.
  createdClaims: many(claims, { relationName: 'ClaimCreatedByVendor' }),
  attestationsMade: many(attestations, { relationName: 'AttestationAttestedByVendor' }),
  // The ~20-row accountable residue §13.2 records: an evidenced pair may name a
  // builder (AnyWare's two Ramp↔Sage edges are Cherry Bekaert's). Inverse of
  // `connectorEvidencedPairs.builtByVendor`, and the read side of the vendor
  // `integration_count` rule, which counts BOTH tables after AECI-721.
  builtEvidencedPairs: many(connectorEvidencedPairs, {
    relationName: 'EvidencedPairBuiltByVendor',
  }),
}));

export const productsRelations = relations(products, ({ many }) => ({
  productVendors: many(productVendors),
  productCategories: many(productCategories),
  productAudiences: many(productAudiences),
  productPhases: many(productPhases),
  productTrades: many(productTrades),
  productDataObjects: many(productDataObjects),
  reviews: many(reviews),
  sourceIntegrations: many(integrations, { relationName: 'IntegrationSource' }),
  targetIntegrations: many(integrations, { relationName: 'IntegrationTarget' }),
  // Stage 2 §8 — the product's declared releases. Order with `sort_key`, never
  // by insertion or by label.
  versions: many(productVersions),
  // Integrations this product POWERS as the connector/mechanism (Stage 1.5
  // Addendum B) — the inverse of `integrations.poweredByProduct`, so the
  // product detail query can hydrate a connector's edges.
  poweredIntegrations: many(integrations, { relationName: 'IntegrationPoweredByProduct' }),
  // ── Connector-evidenced pairs (AECI-721) ──────────────────────────────────
  // A product appears in this table in one of two unrelated capacities and they
  // must not be conflated:
  // as the CONNECTOR that delivers a pair, or as one of the two ENDPOINTS.
  //
  // The endpoint side needs two relations rather than one because the pair is
  // canonicalised (`product_a_id < product_b_id`), so which slot a product
  // occupies carries no meaning — a reader wanting "every evidenced pair this
  // product is an endpoint of" must union both, exactly as it unions
  // `sourceIntegrations` + `targetIntegrations` today.
  evidencedPairsAsConnector: many(connectorEvidencedPairs, {
    relationName: 'EvidencedPairConnector',
  }),
  evidencedPairsAsA: many(connectorEvidencedPairs, { relationName: 'EvidencedPairProductA' }),
  evidencedPairsAsB: many(connectorEvidencedPairs, { relationName: 'EvidencedPairProductB' }),
  // Connector lane, the rest of it (AECI-722). The inverses of the `one(products)`
  // sides on the catalogue and stub-mapping relation blocks, so a product can be
  // read from either end of the lane.
  connectorCatalogs: many(connectorCatalogs, { relationName: 'ConnectorCatalogProduct' }),
  connectorStubMappings: many(connectorStubMappings, { relationName: 'ConnectorMappingProduct' }),
}));

/** The connector lane's evidenced pairs (AECI-721): endpoints, connector, builder
 *  and the claims anchored here. */
export const connectorEvidencedPairsRelations = relations(
  connectorEvidencedPairs,
  ({ one, many }) => ({
    connectorProduct: one(products, {
      fields: [connectorEvidencedPairs.connectorProductId],
      references: [products.id],
      relationName: 'EvidencedPairConnector',
    }),
    productA: one(products, {
      fields: [connectorEvidencedPairs.productAId],
      references: [products.id],
      relationName: 'EvidencedPairProductA',
    }),
    productB: one(products, {
      fields: [connectorEvidencedPairs.productBId],
      references: [products.id],
      relationName: 'EvidencedPairProductB',
    }),
    builtByVendor: one(vendors, {
      fields: [connectorEvidencedPairs.builtByVendorId],
      references: [vendors.id],
      relationName: 'EvidencedPairBuiltByVendor',
    }),
    // The claims anchored HERE rather than on `integrations` (AECI-721 PR-B). Same
    // relation `integrations` has had since Stage 1.5 §6.1 — the anchor is
    // polymorphic, so both tables carry it.
    claims: many(claims),
  }),
);

export const integrationsRelations = relations(integrations, ({ one, many }) => ({
  sourceProduct: one(products, {
    fields: [integrations.sourceProductId],
    references: [products.id],
    relationName: 'IntegrationSource',
  }),
  targetProduct: one(products, {
    fields: [integrations.targetProductId],
    references: [products.id],
    relationName: 'IntegrationTarget',
  }),
  builtByVendor: one(vendors, {
    fields: [integrations.builtByVendorId],
    references: [vendors.id],
    relationName: 'IntegrationBuiltByVendor',
  }),
  poweredByProduct: one(products, {
    fields: [integrations.poweredByProductId],
    references: [products.id],
    relationName: 'IntegrationPoweredByProduct',
  }),
  // Stage 1.5 (§6.1): claims anchor to the mechanism row. Relations-only — no
  // `integrations`-table change — so the pair page can hydrate claims per integration.
  claims: many(claims),
  // AECI-1007: each endpoint vendor's own links, for the pair page.
  vendorLinks: many(integrationVendorLinks),
}));

export const integrationVendorLinksRelations = relations(integrationVendorLinks, ({ one }) => ({
  integration: one(integrations, {
    fields: [integrationVendorLinks.integrationId],
    references: [integrations.id],
  }),
}));

export const taxonomyCategoriesRelations = relations(taxonomyCategories, ({ many }) => ({
  productCategories: many(productCategories),
}));
export const taxonomyAudiencesRelations = relations(taxonomyAudiences, ({ many }) => ({
  productAudiences: many(productAudiences),
}));
export const taxonomyPhasesRelations = relations(taxonomyPhases, ({ many }) => ({
  productPhases: many(productPhases),
}));
export const taxonomyTradesRelations = relations(taxonomyTrades, ({ many }) => ({
  productTrades: many(productTrades),
}));

export const taxonomyDataObjectsRelations = relations(taxonomyDataObjects, ({ many }) => ({
  claims: many(claims),
  productDataObjects: many(productDataObjects),
}));
export const claimsRelations = relations(claims, ({ one, many }) => ({
  integration: one(integrations, {
    fields: [claims.integrationId],
    references: [integrations.id],
  }),
  // The evidenced-pair arm of the polymorphic anchor (ADR 0018, 2026-08-31
  // amendment). Declare both sides of a relation: a one-sided relation is silent
  // until a read config asks for it, then Drizzle throws "not enough information to
  // infer relation". Exactly one of the three anchor FKs is non-null per row;
  // `claims_anchor_check` guarantees it.
  connectorEvidencedPair: one(connectorEvidencedPairs, {
    fields: [claims.connectorEvidencedPairId],
    references: [connectorEvidencedPairs.id],
  }),
  // The THIRD arm (AECI-891). Declared together with its `many(claims)` inverse on
  // `connectorPairsRelations`, for the reason given on the arm above.
  connectorPair: one(connectorPairs, {
    fields: [claims.connectorPairId],
    references: [connectorPairs.id],
  }),
  dataObject: one(taxonomyDataObjects, {
    fields: [claims.dataObjectId],
    references: [taxonomyDataObjects.id],
  }),
  createdByVendor: one(vendors, {
    fields: [claims.createdByVendorId],
    references: [vendors.id],
    relationName: 'ClaimCreatedByVendor',
  }),
  attestations: many(attestations),
  // AECI-2039: the owner's answer on a Sync Service pair's flow.
  ownerAnswers: many(claimOwnerAnswers),
  // AECI-2139: AECi's correction of this flow. Named, because the table holds a second
  // FK into `claims` (`replacement_claim_id`) that no read joins.
  aeciCorrections: many(claimAeciCorrections, { relationName: 'ClaimAeciCorrection' }),
}));
export const claimOwnerAnswersRelations = relations(claimOwnerAnswers, ({ one }) => ({
  claim: one(claims, { fields: [claimOwnerAnswers.claimId], references: [claims.id] }),
  vendor: one(vendors, { fields: [claimOwnerAnswers.vendorId], references: [vendors.id] }),
}));
export const claimAeciCorrectionsRelations = relations(claimAeciCorrections, ({ one }) => ({
  claim: one(claims, {
    fields: [claimAeciCorrections.claimId],
    references: [claims.id],
    relationName: 'ClaimAeciCorrection',
  }),
}));
export const attestationsRelations = relations(attestations, ({ one }) => ({
  claim: one(claims, { fields: [attestations.claimId], references: [claims.id] }),
  attestedByVendor: one(vendors, {
    fields: [attestations.attestedByVendorId],
    references: [vendors.id],
    relationName: 'AttestationAttestedByVendor',
  }),
  // Two FKs into the SAME table, so both sides need an explicit `relationName`
  // to disambiguate — the pattern `IntegrationSource`/`IntegrationTarget`
  // already uses. Without it Drizzle cannot tell which relation a
  // `productVersions` back-reference belongs to.
  introducedVersion: one(productVersions, {
    fields: [attestations.introducedVersionId],
    references: [productVersions.id],
    relationName: 'AttestationIntroducedVersion',
  }),
  deprecatedVersion: one(productVersions, {
    fields: [attestations.deprecatedVersionId],
    references: [productVersions.id],
    relationName: 'AttestationDeprecatedVersion',
  }),
}));

export const productVersionsRelations = relations(productVersions, ({ one, many }) => ({
  product: one(products, { fields: [productVersions.productId], references: [products.id] }),
  introducedAttestations: many(attestations, { relationName: 'AttestationIntroducedVersion' }),
  deprecatedAttestations: many(attestations, { relationName: 'AttestationDeprecatedVersion' }),
}));

export const productCategoriesRelations = relations(productCategories, ({ one }) => ({
  product: one(products, { fields: [productCategories.productId], references: [products.id] }),
  category: one(taxonomyCategories, {
    fields: [productCategories.categoryId],
    references: [taxonomyCategories.id],
  }),
}));
export const productAudiencesRelations = relations(productAudiences, ({ one }) => ({
  product: one(products, { fields: [productAudiences.productId], references: [products.id] }),
  audience: one(taxonomyAudiences, {
    fields: [productAudiences.audienceId],
    references: [taxonomyAudiences.id],
  }),
}));
export const productPhasesRelations = relations(productPhases, ({ one }) => ({
  product: one(products, { fields: [productPhases.productId], references: [products.id] }),
  phase: one(taxonomyPhases, {
    fields: [productPhases.phaseId],
    references: [taxonomyPhases.id],
  }),
}));
export const productTradesRelations = relations(productTrades, ({ one }) => ({
  product: one(products, { fields: [productTrades.productId], references: [products.id] }),
  trade: one(taxonomyTrades, {
    fields: [productTrades.tradeId],
    references: [taxonomyTrades.id],
  }),
}));
export const productDataObjectsRelations = relations(productDataObjects, ({ one }) => ({
  product: one(products, { fields: [productDataObjects.productId], references: [products.id] }),
  dataObject: one(taxonomyDataObjects, {
    fields: [productDataObjects.dataObjectId],
    references: [taxonomyDataObjects.id],
  }),
}));

export const productVendorsRelations = relations(productVendors, ({ one }) => ({
  product: one(products, { fields: [productVendors.productId], references: [products.id] }),
  vendor: one(vendors, { fields: [productVendors.vendorId], references: [vendors.id] }),
}));

export const reviewsRelations = relations(reviews, ({ one }) => ({
  product: one(products, { fields: [reviews.productId], references: [products.id] }),
  reviewer: one(profiles, {
    fields: [reviews.reviewerId],
    references: [profiles.id],
    relationName: 'ReviewReviewer',
  }),
  moderator: one(profiles, {
    fields: [reviews.moderatedBy],
    references: [profiles.id],
    relationName: 'ReviewModerator',
  }),
}));

export const workflowInstancesRelations = relations(workflowInstances, ({ many }) => ({
  transitions: many(workflowTransitions),
}));
export const workflowTransitionsRelations = relations(workflowTransitions, ({ one }) => ({
  workflow: one(workflowInstances, {
    fields: [workflowTransitions.workflowId],
    references: [workflowInstances.id],
  }),
}));

// ---------------------------------------------------------------------------
// Connector lane (AECI-714 tables, relations added by AECI-722)
//
// Added for the `/admin/connectors` read surface, with the inverse entries on
// `productsRelations`.
//
// Note what is deliberately NOT related: `connectorStubMappings.productId` is
// nullable (`ON DELETE SET NULL`), so `product` is a `one(...)` that legitimately
// resolves to null on a mapped row whose product was deleted — §9a.4 says that
// row "is meant to be visible, not tidied away", and a relation is what lets a
// read render it as such instead of dropping it on an inner join.
// ---------------------------------------------------------------------------

export const connectorCatalogsRelations = relations(connectorCatalogs, ({ one, many }) => ({
  connectorProduct: one(products, {
    fields: [connectorCatalogs.connectorProductId],
    references: [products.id],
    relationName: 'ConnectorCatalogProduct',
  }),
  surfaces: many(connectorCatalogSurfaces),
  stubs: many(connectorStubs),
  mappings: many(connectorStubMappings),
  pairs: many(connectorPairs),
}));

export const connectorCatalogSurfacesRelations = relations(connectorCatalogSurfaces, ({ one }) => ({
  catalog: one(connectorCatalogs, {
    fields: [connectorCatalogSurfaces.catalogId],
    references: [connectorCatalogs.id],
  }),
}));

export const connectorStubsRelations = relations(connectorStubs, ({ one, many }) => ({
  catalog: one(connectorCatalogs, {
    fields: [connectorStubs.catalogId],
    references: [connectorCatalogs.id],
  }),
  mappings: many(connectorStubMappings),
}));

export const connectorStubMappingsRelations = relations(connectorStubMappings, ({ one }) => ({
  stub: one(connectorStubs, {
    fields: [connectorStubMappings.stubId],
    references: [connectorStubs.id],
  }),
  catalog: one(connectorCatalogs, {
    fields: [connectorStubMappings.catalogId],
    references: [connectorCatalogs.id],
  }),
  product: one(products, {
    fields: [connectorStubMappings.productId],
    references: [products.id],
    relationName: 'ConnectorMappingProduct',
  }),
}));

export const connectorPairsRelations = relations(connectorPairs, ({ one, many }) => ({
  // AECI-891's reach anchor. A claim here asserts reach, never delivery.
  claims: many(claims),
  catalog: one(connectorCatalogs, {
    fields: [connectorPairs.catalogId],
    references: [connectorCatalogs.id],
  }),
  // Two separate relations to the SAME table, so each needs its own
  // `relationName` — exactly the arrangement `integrations` uses for
  // source/target. Without them Drizzle cannot tell the two joins apart.
  stubA: one(connectorStubs, {
    fields: [connectorPairs.stubAId],
    references: [connectorStubs.id],
    relationName: 'ConnectorPairStubA',
  }),
  stubB: one(connectorStubs, {
    fields: [connectorPairs.stubBId],
    references: [connectorStubs.id],
    relationName: 'ConnectorPairStubB',
  }),
}));

// ---------------------------------------------------------------------------
// Aggregate export — passed to `drizzle(env.DB, { schema })` so the relational
// query builder + types are available app-wide.
// ---------------------------------------------------------------------------

export const schema = {
  healthCheck,
  // AECI-2042. No relations entries: every read joins explicitly.
  syncServicePairVetoes,
  syncServicePairContests,
  // AECI-2192.
  syncServiceVetoObjections,
  // AECI-2449.
  integrationMoveRequests,
  vendorSuspensions,
  vendorAbuseCostEntries,
  vendorTerminationRefunds,
  vendors,
  products,
  integrations,
  integrationEndpointMoves,
  slugRedirects,
  taxonomyCategories,
  taxonomyAudiences,
  taxonomyPhases,
  taxonomyTrades,
  taxonomyDataObjects,
  productVersions,
  claims,
  attestations,
  claimOwnerAnswers,
  claimAeciCorrections,
  productCategories,
  productAudiences,
  productPhases,
  productTrades,
  productDataObjects,
  productVendors,
  productExtensions,
  profiles,
  reviews,
  reviewResponses,
  vendorRequests,
  listingRequests,
  requestConfirmations,
  claimOffers,
  emailOptOuts,
  billingAccounts,
  licenses,
  licenseGrants,
  agreementAcceptances,
  legalVersions,
  dmcaNotices,
  litigationHolds,
  legalNoticeDeliveries,
  vendorSeatInvites,
  workflowInstances,
  workflowTransitions,
  integrationFieldChallenges,
  integrationVendorLinks,
  claimThreads,
  claimThreadMessages,
  claimThreadReads,
  auditLog,
  fieldOverrides,
  listingHides,
  fieldHides,
  promoteJobs,
  productProposals,
  pageViews,
  statsCache,
  jobRuns,
  notificationSends,
  userActivityDaily,
  // AECI-2216 My stack. No relations entries: every read joins explicitly.
  stackGroups,
  stackItems,
  translations,
  connectorCatalogs,
  connectorCatalogSurfaces,
  connectorStubs,
  connectorStubMappings,
  connectorPairs,
  connectorEvidencedPairs,
  feedback,
  mailingList,
  // NOTE: `billingAccounts` and `licenses` (AECI-1350) deliberately have NO relations()
  // entry, and that is load-bearing rather than an oversight. A relation is exactly what
  // would make a `with:` join of plan data into a catalog read type-check and
  // autocomplete — the read path `STAGE_2_PAID_TIERS_SPEC.md` §2.5 forbids. Plan
  // resolution reads them with explicit joins, never `with:`. Every other ops/ledger
  // table here (auditLog, pageViews, statsCache, vendorRequests) has no relations entry
  // either.
  // relations
  vendorsRelations,
  productsRelations,
  integrationsRelations,
  integrationVendorLinksRelations,
  connectorEvidencedPairsRelations,
  taxonomyCategoriesRelations,
  taxonomyAudiencesRelations,
  taxonomyPhasesRelations,
  taxonomyTradesRelations,
  taxonomyDataObjectsRelations,
  claimsRelations,
  attestationsRelations,
  claimOwnerAnswersRelations,
  claimAeciCorrectionsRelations,
  productVersionsRelations,
  productCategoriesRelations,
  productAudiencesRelations,
  productPhasesRelations,
  productTradesRelations,
  productDataObjectsRelations,
  productVendorsRelations,
  reviewsRelations,
  workflowInstancesRelations,
  workflowTransitionsRelations,
  connectorCatalogsRelations,
  connectorCatalogSurfacesRelations,
  connectorStubsRelations,
  connectorStubMappingsRelations,
  connectorPairsRelations,
};
