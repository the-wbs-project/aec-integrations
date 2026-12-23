/**
 * retract-vendor — the testable core of the Tier-0 vendor-retraction ops CLI
 * (`apps/api/scripts/retract-vendor.ts`).
 *
 * WHY THIS EXISTS. There is no vendor-delete path anywhere: `POST /api/promote` only
 * upserts, the retraction journal (`docs/REVIEW_APP_PROMOTE_API.md` §5.1) carries only
 * products and integrations, and the review app refuses to delete a vendor that is live
 * in production. So a vendor row that ends up owning nothing — the AECI-1016 re-triage
 * left eight of them, and the daily strand audit has been red on `vendorNoLiveProducts`
 * ever since — can only be removed by hand against the deployed D1. This module holds
 * the *pure* pieces (SQL builders, footprint classification, the audit INSERT, cache-tag
 * set, report formatting) so they can be unit-tested without a live database or
 * `wrangler`; the CLI shell supplies argv, the `wrangler d1 execute` I/O, Algolia
 * credentials, and `console`. Same split as `retract-product.ts`.
 *
 * THE RULE THIS LANE ENFORCES (owner ruling, 2026-09-18, AECI-1024). A vendor is
 * retractable only if it owns **nothing**: zero products and zero owned edges. "Owned
 * edges" means BOTH `integrations.built_by_vendor_id` AND
 * `connector_evidenced_pairs.built_by_vendor_id` — the AECI-721 two-table rule, which
 * this repo has been bitten by three times when a check read only one of them. There is
 * no `--force` for products or edges. There is no legitimate reason to cascade a vendor
 * that owns something: the fix for that vendor is a merge or a product-level retraction,
 * not a delete.
 *
 * WHAT POINTS AT `vendors` (the latest drizzle-kit snapshot under `apps/api/migrations-pg/meta/`).
 * Every one of them has an explicit outcome in `VENDOR_FK_HANDLING`, and
 * `retract-vendor-fk-coverage.spec.ts` fails when the latest snapshot carries one that
 * does not, so the next table cannot become a silent cascade (AECI-1226):
 *
 *   table                         column                   on delete   this lane
 *   ────────────────────────────  ───────────────────────  ──────────  ─────────────────────
 *   product_vendors               vendor_id                cascade     REFUSE (the products check)
 *   integrations                  built_by_vendor_id       —           REFUSE (owned edge)
 *   connector_evidenced_pairs     built_by_vendor_id       —           REFUSE (owned edge)
 *   profiles                      vendor_id                —           REFUSE (claimed, or was)
 *   vendor_seat_invites           vendor_id                cascade     REFUSE (a seat is pending)
 *   billing_accounts              vendor_id                —           REFUSE (a commercial record)
 *   product_proposals             vendor_id                —           REFUSE (an owner's proposal)
 *   vendor_suspensions            vendor_id                —           REFUSE (a legal record, AECI-1623)
 *   claim_threads                 vendor_a_id              —           REFUSE (two companies' record)
 *   claim_threads                 vendor_b_id              —           REFUSE (two companies' record)
 *   claim_thread_messages         author_vendor_id         —           REFUSE (two companies' record)
 *   review_responses              vendor_id                cascade     allowed; deleted + counted
 *   integration_field_challenges  submitter_vendor_id      cascade     allowed; deleted + counted
 *   integration_field_challenges  owner_vendor_id          set null    allowed; NULLed + counted
 *   claims                        created_by_vendor_id     set null    allowed; reported + NULLed
 *   attestations                  attested_by_vendor_id    set null    allowed; reported + NULLed
 *   page_views                    vendor_id                —           allowed; NULLed, never deleted
 *   integration_vendor_links      vendor_id                set null    allowed; NULLed by the FK action
 *   search_console_daily, _url_status, _query_windows
 *                                 vendor_id                set null    allowed; NULLed by the FK action
 *   outbound_click_daily          vendor_id, owner_vendor_id
 *                                                          set null    allowed; NULLed by the FK action
 *
 * Vendor replies (`review_responses`, AECI-1175, migration 0058) and the contests the
 * vendor filed are deleted EXPLICITLY, before the vendor row, and counted on the
 * `vendor.deleted` tombstone (AECI-1226). Contests where it was the snapshotted owner
 * survive with `owner_vendor_id` NULLed: they are the submitter's record. A retractable
 * vendor owns no product, so none of its replies can render (`STAGE_2_VENDOR_PORTAL_SPEC.md`
 * §11c.11), but the tombstone still has to say how much vendor-authored text went.
 * Neither table has a seat-free writer, so a vendor with rows in either almost always
 * trips the `profiles` refusal first. The reply table is named only where it exists
 * (`reviewResponsesTable`), because a tier without 0058 would fail the whole batch.
 *
 * As built (AECI-1358, 2026-10-17): `vendor_entitlements` is gone. Licenses replaced
 * it, and migration 0082 dropped the table, so its line above and its `fk-action` entry are
 * removed. The plan never named the table. A seat or a billing account still refuses.
 *
 * `integration_vendor_links` (AECI-1007, migration 0045) is the one row above the plan
 * does NOT null by hand. Its `ON DELETE SET NULL` does it, which D1 enforces, and an
 * explicit UPDATE would fail the whole batch on a tier that has not applied 0045 yet.
 * The link itself survives: it describes the product, not the company that typed it.
 *
 * `product_proposals` (AECI-1416, migration 0084) refuses too. A proposal exists only on a
 * vendor that owns its record, and its `vendor_id` is NO ACTION. Probed like billing
 * accounts (`productProposalsTable`, from {@link retractVendorSchemaOptions}).
 *
 * The three private-thread FKs (AECI-1534, migration 0100, `STAGE_2_ATTESTATIONS_SPEC.md`
 * §15.5) refuse. A thread is the record of BOTH companies, so a delete of one must not
 * take the other's messages, and only the 2-year retention sweep removes a thread. All
 * three are NO ACTION, so D1 itself fails the vendor DELETE while a thread names the
 * vendor. Since AECI-1536 the footprint counts them (`claim_threads`, every thread that
 * names the vendor on either side or carries a message it wrote), so the dry run names
 * the refusal instead of the apply failing on the FK. A vendor with a thread almost
 * always trips the `profiles` refusal first, because only a seat can post. Probed like
 * billing accounts (`claimThreadsTable`, from {@link retractVendorSchemaOptions}).
 *
 * `billing_accounts` (AECI-1350, migration 0073) refuses. It is a commercial record with
 * licenses under it, and its `vendor_id` is NO ACTION, so the vendor DELETE would fail
 * on it anyway. The footprint names the table only where it exists
 * (`billingAccountsTable`, from {@link retractVendorSchemaOptions}): migration 0073
 * reaches each tier at its next deploy, and a tier without it has no account to count.
 *
 * D1 ENFORCES FOREIGN KEYS. `PRAGMA foreign_keys = on|off` is not available on D1 (only
 * `defer_foreign_keys`, and that defers violation *reporting*, not cascade *actions* —
 * migrations `0023`/`0027`/`0033` are all written around that fact). So the
 * no-action references are genuine blockers: `page_views.vendor_id` must be NULLed before
 * the vendor row goes or the DELETE fails outright. `buildVendorDeleteStatements` orders
 * child→parent and writes every SET NULL explicitly rather than leaning on the FK action,
 * so the statement list is correct and readable regardless of what the engine does.
 *
 * AUDIT (§26.1). Like `retract-product.ts` (since AECI-687), this lane writes an `audit_log` row —
 * one per deleted vendor, in the SAME `wrangler d1 execute` batch as the delete, in the
 * shape `scripts/ops/2026-09-retraction-consumer/consume.mjs` writes. A vendor delete is
 * catalog domain state and the row is the only surviving account of it.
 *
 * HOW THE SQL IS BUILT (AECI-2612). As in `retract-product.ts`: Drizzle `sql` templates
 * with every value bound, rendered to text by `renderSqlText` (`db/dialect.ts`). The
 * table and column flags come from the Drizzle schema ({@link retractVendorSchemaOptions}),
 * and the CLI proves the tier carries them before it reads the footprint.
 *
 * WHAT THIS LANE DOES NOT DO:
 *   - It does not touch the review app. Clearing `supabase_vendor_id` upstream and
 *     deleting the upstream record is a separate, manual step (§5.1).
 *   - It does not merge, re-point, or re-curate anything. It only deletes a vendor that
 *     already owns nothing.
 *   - It does not repair `claims.origin`. See `VENDOR_ORIGIN_RESIDUE_NOTE`.
 *   - It does not purge the edge cache itself (no Worker cache context); it prints the
 *     `POST /admin/purge` command for the operator to run on each cached tier.
 */

import { licensePlanSnapshot } from '@aeci/shared/entitlements';
import { sql, type SQL } from 'drizzle-orm';

import { renderSqlText } from '../db/dialect';
import { escapeSqlLiteral, schemaMeets, type SchemaRequirement } from './retract-product';

export { escapeSqlLiteral };

/**
 * Every optional table or column the vendor plan names, keyed by the plan option it
 * sets (AECI-2612). The CLI reads each answer off the Drizzle schema
 * ({@link retractVendorSchemaOptions}) and proves the tier carries them with
 * `buildSchemaPreflightStatements(RETRACT_VENDOR_SCHEMA)` before any read. Until
 * AECI-2612 it probed `sqlite_master` on the tier instead.
 */
export const RETRACT_VENDOR_SCHEMA = {
  /** AECI-1226: migration 0058's vendor replies. */
  reviewResponsesTable: { table: 'review_responses' },
  /** AECI-1350: migration 0073's billing accounts. */
  billingAccountsTable: { table: 'billing_accounts' },
  /** AECI-1416: migration 0084's product proposals. */
  productProposalsTable: { table: 'product_proposals' },
  /** AECI-1536: migration 0100's private row threads. */
  claimThreadsTable: { table: 'claim_threads' },
  /** AECI-1623: migration 0102's suspension records. */
  vendorSuspensionsTable: { table: 'vendor_suspensions' },
  /** AECI-2039: migration 0131's owner answers. */
  claimOwnerAnswersTable: { table: 'claim_owner_answers' },
  /** AECI-1192: migration 0063's columns on `audit_log`. */
  auditVendorColumns: {
    table: 'audit_log',
    columns: ['vendor_id', 'vendor_tier', 'vendor_entitlement_status'],
  },
} as const satisfies Record<string, SchemaRequirement>;

/** Every vendor plan option the schema sets, one boolean per {@link RETRACT_VENDOR_SCHEMA} key. */
export type RetractVendorSchemaOptions = Record<keyof typeof RETRACT_VENDOR_SCHEMA, boolean>;

/** The vendor plan options, read off the Drizzle schema. */
export function retractVendorSchemaOptions(): RetractVendorSchemaOptions {
  return Object.fromEntries(
    Object.entries(RETRACT_VENDOR_SCHEMA).map(([k, req]) => [k, schemaMeets(req)]),
  ) as RetractVendorSchemaOptions;
}

// ─── FK handling (the table in the header, as data) ─────────────────────────

/**
 * What this lane does with one foreign key into `vendors`.
 *  - `refuse`     counted; any row refuses the retraction. There is no override.
 *  - `delete`     counted; deleted explicitly before the vendor, counted on its tombstone.
 *  - `detach`     counted; the column is NULLed explicitly, the row survives.
 *  - `fk-action`  handled by the FK's own action, never named in the plan: NULLed by
 *                 `ON DELETE SET NULL` (`integration_vendor_links`). See the header.
 */
export type VendorFkOutcome = 'refuse' | 'delete' | 'detach' | 'fk-action';

/** Every FK into `vendors`, keyed `table.column`. Pinned to the latest migration
 *  snapshot by `retract-vendor-fk-coverage.spec.ts`. */
export const VENDOR_FK_HANDLING: Readonly<Record<string, VendorFkOutcome>> = {
  'product_vendors.vendor_id': 'refuse',
  'integrations.built_by_vendor_id': 'refuse',
  'connector_evidenced_pairs.built_by_vendor_id': 'refuse',
  'profiles.vendor_id': 'refuse',
  'vendor_seat_invites.vendor_id': 'refuse',
  'billing_accounts.vendor_id': 'refuse',
  'product_proposals.vendor_id': 'refuse',
  // AECI-1623 (0102): NO ACTION. A suspension is a legal record, kept with its statement.
  'vendor_suspensions.vendor_id': 'refuse',
  // AECI-1534 (0100): NO ACTION, so D1 refuses the DELETE. Counted since AECI-1536.
  'claim_threads.vendor_a_id': 'refuse',
  'claim_threads.vendor_b_id': 'refuse',
  'claim_thread_messages.author_vendor_id': 'refuse',
  'review_responses.vendor_id': 'delete',
  'integration_field_challenges.submitter_vendor_id': 'delete',
  'integration_field_challenges.owner_vendor_id': 'detach',
  'claims.created_by_vendor_id': 'detach',
  'attestations.attested_by_vendor_id': 'detach',
  // AECI-2039 (0131): an owner's answer on a Sync Service pair's flow. A NULL vendor
  // matches no owner, so the answer stops counting and its history stays.
  'claim_owner_answers.vendor_id': 'detach',
  'page_views.vendor_id': 'detach',
  'integration_vendor_links.vendor_id': 'fk-action',
  // AECI-2042 (0132). A report the vendor filed goes with it (CASCADE, uncounted). A
  // report routed to it as owner, and a veto it filed, are NULLed by SET NULL: the
  // veto stays in force, because only a withdraw or an AECi lift ends one.
  'sync_service_pair_contests.submitter_vendor_id': 'fk-action',
  'sync_service_pair_contests.owner_vendor_id': 'fk-action',
  'sync_service_pair_vetoes.vendor_id': 'fk-action',
  // AECI-2192 (0135): an objection the vendor filed to a removal is NULLed by SET NULL
  // and survives, with its `vendor_name` snapshot.
  'sync_service_veto_objections.vendor_id': 'fk-action',
  // AECI-936 (0161): search-console per-URL rows for a vendor page. ON DELETE SET NULL
  // detaches the vendor and keeps the row and its URL, the only copy of the data.
  'search_console_daily.vendor_id': 'fk-action',
  'search_console_url_status.vendor_id': 'fk-action',
  'search_console_query_windows.vendor_id': 'fk-action',
  // AECI-940 (0163): outbound click totals for a vendor page, and for a link the vendor
  // owned. SET NULL detaches the vendor and keeps the row and its raw keys.
  'outbound_click_daily.vendor_id': 'fk-action',
  'outbound_click_daily.owner_vendor_id': 'fk-action',
};

/**
 * `claims` carries a two-column invariant — `origin = 'vendor' ⟺ created_by_vendor_id IS
 * NOT NULL` — that is enforced in application code (`lib/attestation-authority.ts`) and
 * NOT by a DB CHECK (see the `claims` header in `db/schema.ts`). NULLing the vendor id
 * therefore leaves any vendor-origin claim reading `origin = 'vendor'` with no vendor,
 * which the schema comment accepts on purpose ("the claim survives as an orphan for AECi
 * to re-curate"). The lane reports the count loudly rather than silently rewriting
 * `origin` to `'aeci'`, which would assert AECi curated a row it did not.
 */
export const VENDOR_ORIGIN_RESIDUE_NOTE =
  "claims.origin stays 'vendor' with a NULL created_by_vendor_id — an application-level " +
  'invariant this delete breaks by design; re-curate or re-origin those claims by hand.';

/** How the operator named the vendor(s) to retract: by slug (one) or by id (one or many). */
export type RetractVendorTarget = { slug: string } | { id: string };

function targetPredicate(target: RetractVendorTarget): SQL {
  return 'slug' in target ? sql`"slug" = ${target.slug}` : sql`"id" = ${target.id}`;
}

/** The identity row read first — resolves a target to a concrete id + slug and surfaces
 *  the name/status/verified bit for the confirmation report. */
export interface VendorRow {
  id: string;
  slug: string;
  company_name: string;
  promotion_status: string;
  verified: number;
}

const VENDOR_COLUMNS = sql.raw(`"id", "slug", "company_name", "promotion_status", "verified"`);

export function buildVendorLookupSql(target: RetractVendorTarget): string {
  return renderSqlText(
    sql`SELECT ${VENDOR_COLUMNS} FROM "vendors" WHERE ${targetPredicate(target)} LIMIT 1;`,
  );
}

/**
 * Batch identity read. One statement for the whole cohort so the plan is resolved from a
 * single consistent read — the eight-vendor AECI-1024 run is the immediate case. Ordered
 * by id so the plan, the report and `--confirm-count` all see the same sequence.
 */
export function buildVendorLookupSqlForIds(ids: readonly string[]): string {
  const list = sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );
  return renderSqlText(
    sql`SELECT ${VENDOR_COLUMNS} FROM "vendors" WHERE "id" IN (${list}) ORDER BY "id";`,
  );
}

/**
 * One-row footprint: every table that references the vendor. All scalar subqueries in a
 * single SELECT (not a compound UNION — D1 caps compound-SELECT terms at 5). The vendor
 * id is a bound value, written into every subquery as an escaped literal by
 * `renderSqlText` (AECI-2612).
 *
 * `products` is counted through `product_vendors`, which is the ownership edge; there is
 * no `products.vendor_id`. `integrations` and `connector_evidenced_pairs` are counted
 * SEPARATELY and both are blockers — a single-table edge check is the AECI-721 trap.
 *
 * The `integrations` count deliberately includes RETIRED rows (AECI-1010). This is a
 * foreign-key blocker, not a catalogue count: a retired row still references the
 * vendor, so filtering it here would let a delete proceed into a constraint failure,
 * or cascade away a row its owner can restore.
 *
 * `page_views` stays a `count(*)`, not an `EXISTS`: the dry run prints how many rows
 * the apply step will detach, and the report lists it. The partial
 * `page_views_vendor_idx` (AECI-1484) serves it, so it no longer scans the table.
 */
export function buildVendorFootprintSql(
  id: string,
  opts: {
    /** AECI-1226: `review_responses` exists (migration 0058). Defaults to true, the
     *  schema at HEAD; the CLI passes the schema's answer
     *  ({@link retractVendorSchemaOptions}). */
    reviewResponsesTable?: boolean;
    /** AECI-1350: `billing_accounts` exists (migration 0073). Defaults to true; the CLI
     *  passes the schema's answer ({@link retractVendorSchemaOptions}). */
    billingAccountsTable?: boolean;
    /** AECI-1416: `product_proposals` exists (migration 0084). Defaults to true; the CLI
     *  passes the schema's answer ({@link retractVendorSchemaOptions}). */
    productProposalsTable?: boolean;
    /** AECI-1536: `claim_threads` exists (migration 0100). Defaults to true; the CLI
     *  passes the schema's answer ({@link retractVendorSchemaOptions}). */
    claimThreadsTable?: boolean;
    /** AECI-1623: `vendor_suspensions` exists (migration 0102). Defaults to true; the CLI
     *  passes the schema's answer ({@link retractVendorSchemaOptions}). */
    vendorSuspensionsTable?: boolean;
  } = {},
): string {
  const v = sql`${id}`;
  const reviewResponses =
    (opts.reviewResponsesTable ?? true)
      ? sql`(SELECT count(*) FROM "review_responses" WHERE "vendor_id" = ${v})`
      : sql`0`;
  const billingAccounts =
    (opts.billingAccountsTable ?? true)
      ? sql`(SELECT count(*) FROM "billing_accounts" WHERE "vendor_id" = ${v})`
      : sql`0`;
  const productProposals =
    (opts.productProposalsTable ?? true)
      ? sql`(SELECT count(*) FROM "product_proposals" WHERE "vendor_id" = ${v})`
      : sql`0`;
  const vendorSuspensions =
    (opts.vendorSuspensionsTable ?? true)
      ? sql`(SELECT count(*) FROM "vendor_suspensions" WHERE "vendor_id" = ${v})`
      : sql`0`;
  // All three NO ACTION thread FKs in one count of threads. A message's author vendor
  // is one of the thread's two in practice, so the third arm adds nothing but safety.
  const claimThreads =
    (opts.claimThreadsTable ?? true)
      ? sql`(SELECT count(*) FROM "claim_threads" WHERE "vendor_a_id" = ${v} OR "vendor_b_id" = ${v} OR "id" IN (SELECT "thread_id" FROM "claim_thread_messages" WHERE "author_vendor_id" = ${v}))`
      : sql`0`;
  return renderSqlText(sql`SELECT
    (SELECT count(*) FROM "product_vendors" WHERE "vendor_id" = ${v}) AS products,
    (SELECT count(*) FROM "integrations" WHERE "built_by_vendor_id" = ${v}) AS integrations,
    (SELECT count(*) FROM "connector_evidenced_pairs" WHERE "built_by_vendor_id" = ${v}) AS evidenced_pairs,
    (SELECT count(*) FROM "profiles" WHERE "vendor_id" = ${v}) AS profiles,
    (SELECT count(*) FROM "vendor_seat_invites" WHERE "vendor_id" = ${v}) AS seat_invites,
    ${billingAccounts} AS billing_accounts,
    ${productProposals} AS product_proposals,
    ${claimThreads} AS claim_threads,
    ${vendorSuspensions} AS vendor_suspensions,
    (SELECT count(*) FROM "claims" WHERE "created_by_vendor_id" = ${v}) AS claims,
    (SELECT count(*) FROM "attestations" WHERE "attested_by_vendor_id" = ${v}) AS attestations,
    (SELECT count(*) FROM "page_views" WHERE "vendor_id" = ${v}) AS page_views,
    ${reviewResponses} AS review_responses,
    (SELECT count(*) FROM "integration_field_challenges" WHERE "submitter_vendor_id" = ${v}) AS field_contests_submitted,
    (SELECT count(*) FROM "integration_field_challenges" WHERE "owner_vendor_id" = ${v} AND "submitter_vendor_id" <> ${v}) AS field_contests_owned;`);
}

/** Raw footprint row as D1 returns it. */
export interface RawVendorFootprintRow {
  products: number;
  integrations: number;
  evidenced_pairs: number;
  profiles: number;
  seat_invites: number;
  /** AECI-1350. Optional so a row built before it still parses. */
  billing_accounts?: number;
  /** AECI-1416. Optional so a row built before it still parses. */
  product_proposals?: number;
  /** AECI-1536. Optional so a row built before it still parses. */
  claim_threads?: number;
  /** AECI-1623. Optional so a row built before it still parses. */
  vendor_suspensions?: number;
  claims: number;
  attestations: number;
  page_views: number;
  /** AECI-1226. Optional so a row built before it still parses. */
  review_responses?: number;
  field_contests_submitted?: number;
  field_contests_owned?: number;
}

export interface VendorFootprint {
  products: number;
  integrations: number;
  evidencedPairs: number;
  profiles: number;
  seatInvites: number;
  /** Billing accounts (AECI-1350). Any row refuses. */
  billingAccounts: number;
  /** Product proposals sent to the vendor (AECI-1416). Any row refuses. */
  productProposals: number;
  /** Private row threads that name the vendor (AECI-1536). Any row refuses. */
  claimThreads: number;
  vendorSuspensions: number;
  claims: number;
  attestations: number;
  pageViews: number;
  /** Vendor replies to reviews. Deleted with the vendor (AECI-1226). */
  reviewResponses: number;
  /** Field contests the vendor filed. Deleted with the vendor (AECI-1226). */
  fieldContestsSubmitted: number;
  /** Field contests the vendor was the snapshotted owner of and did not file. They
   *  survive with `owner_vendor_id` NULLed (AECI-1226). One it filed is counted in
   *  `fieldContestsSubmitted` only, because the plan deletes it. */
  fieldContestsOwned: number;
}

export function parseVendorFootprint(row: RawVendorFootprintRow): VendorFootprint {
  return {
    products: row.products,
    integrations: row.integrations,
    evidencedPairs: row.evidenced_pairs,
    profiles: row.profiles,
    seatInvites: row.seat_invites,
    billingAccounts: row.billing_accounts ?? 0,
    productProposals: row.product_proposals ?? 0,
    claimThreads: row.claim_threads ?? 0,
    vendorSuspensions: row.vendor_suspensions ?? 0,
    claims: row.claims,
    attestations: row.attestations,
    pageViews: row.page_views,
    reviewResponses: row.review_responses ?? 0,
    fieldContestsSubmitted: row.field_contests_submitted ?? 0,
    fieldContestsOwned: row.field_contests_owned ?? 0,
  };
}

export interface VendorRetractionClassification {
  safe: boolean;
  blockers: string[];
}

/**
 * Does this vendor own anything? Eight counts refuse and there is no override for any of
 * them. `claims`, `attestations`, `page_views` and owned contests never refuse — they are
 * detached, not destroyed. Replies and filed contests never refuse either — they are the
 * vendor's own text and go with it (AECI-1226). The CLI reports each count.
 */
export function classifyVendorRetraction(
  footprint: VendorFootprint,
): VendorRetractionClassification {
  const blockers: string[] = [];
  if (footprint.products > 0) blockers.push(`owns ${footprint.products} product(s)`);
  if (footprint.integrations > 0)
    blockers.push(`built ${footprint.integrations} integration(s) (\`built_by_vendor_id\`)`);
  if (footprint.evidencedPairs > 0)
    blockers.push(
      `built ${footprint.evidencedPairs} connector-evidenced pair(s) (\`built_by_vendor_id\`)`,
    );
  if (footprint.profiles > 0)
    blockers.push(`${footprint.profiles} profile(s) attached — the vendor is claimed, or was`);
  if (footprint.seatInvites > 0)
    blockers.push(`${footprint.seatInvites} seat invite(s) — a seat is pending`);
  if (footprint.billingAccounts > 0)
    blockers.push(`${footprint.billingAccounts} billing account(s) — a commercial record exists`);
  if (footprint.productProposals > 0)
    blockers.push(
      `${footprint.productProposals} product proposal(s) — the vendor owns its record (AECI-1416)`,
    );
  if (footprint.vendorSuspensions > 0)
    blockers.push(
      `${footprint.vendorSuspensions} suspension record(s) — a legal record with its statement (AECI-1623)`,
    );
  if (footprint.claimThreads > 0)
    blockers.push(
      `${footprint.claimThreads} private row thread(s) — two companies' record, kept until the 2-year delete (AECI-1536)`,
    );
  return { safe: blockers.length === 0, blockers };
}

// ─── The audit row ───────────────────────────────────────────────────────────

export const RETRACT_VENDOR_TOOL_PATH = 'apps/api/scripts/retract-vendor.ts';
export const RETRACT_VENDOR_ISSUE = 'AECI-1024';
export const RETRACT_VENDOR_REASON =
  'vendor owns no products and no edges (owner ruling 2026-09-18)';

export interface VendorAuditInsertArgs {
  vendor: VendorRow;
  footprint: VendorFootprint;
  /** Injected so the statement is deterministic under test. */
  auditId: string;
  /** ISO-8601, injected for the same reason. */
  now: string;
  operator?: string;
  /** AECI-1226: `review_responses` exists (migration 0058). Defaults to true; the CLI
   *  passes the schema's answer ({@link retractVendorSchemaOptions}). A false flag gets
   *  a plan that never names the table. */
  reviewResponsesTable?: boolean;
  /** AECI-1192: `audit_log` has migration 0063's columns. Defaults to true; the CLI
   *  passes the schema's answer. */
  auditVendorColumns?: boolean;
  /** AECI-2039: `claim_owner_answers` exists (migration 0131). Defaults to true; the CLI
   *  passes the schema's answer. */
  claimOwnerAnswersTable?: boolean;
}

/**
 * One `audit_log` INSERT per deleted vendor, in the same batch as the delete (§26.1).
 * Column list and shape copied from `consume.mjs`'s `buildAuditInsert`: `actor_id` is
 * NULL (no operator profile row exists for a CLI run), `actor_type` is `'system'`,
 * `before_state` holds the vendor row, the counts of the rows deleted with it (`removed`)
 * and the detach counts (`detached`), and `metadata` carries the
 * tool, the issue and the ruling that authorised it.
 *
 * `actor_type` must stay inside the `audit_log_actor_type_check` CHECK
 * (`user|admin|system|workflow`); `entity_type` is deliberately unconstrained.
 */
export function buildVendorAuditInsert({
  vendor,
  footprint,
  auditId,
  now,
  operator = 'chrisw@thewbsproject.com',
  auditVendorColumns = true,
}: VendorAuditInsertArgs): string {
  const beforeState = {
    table: 'vendors',
    row: vendor,
    // AECI-1226: counts only. No reply body or contest text: `audit_log` is kept
    // indefinitely (§26.6), the same reason `retract-product.ts` gives.
    removed: {
      review_responses: footprint.reviewResponses,
      field_contests: footprint.fieldContestsSubmitted,
    },
    detached: {
      claims: footprint.claims,
      attestations: footprint.attestations,
      page_views: footprint.pageViews,
      field_contests_owner: footprint.fieldContestsOwned,
    },
  };
  const metadata = {
    source: 'operator-ruling',
    issue: RETRACT_VENDOR_ISSUE,
    reason: RETRACT_VENDOR_REASON,
    ruling_source: 'owner ruling 2026-09-18 (AECI-1024): a vendor owning nothing is retractable',
    operator,
    tool: RETRACT_VENDOR_TOOL_PATH,
    table: 'vendors',
    origin_residue: footprint.claims > 0 ? VENDOR_ORIGIN_RESIDUE_NOTE : null,
  };
  const cols = [
    'id',
    'actor_id',
    'actor_type',
    'action',
    'entity_type',
    'entity_id',
    'before_state',
    'metadata',
    ...(auditVendorColumns ? ['vendor_id', 'vendor_tier', 'vendor_entitlement_status'] : []),
    'created_at',
  ];
  // AECI-1192 / AECI-1193: the row is about the vendor it deletes. A retractable
  // vendor holds no billing account (one refuses the retraction), so it holds no
  // license and its plan is `none`, the value `licensePlanSnapshot([])` gives.
  const plan = licensePlanSnapshot([], now);
  // Every value is bound, and written in as an escaped literal by `renderSqlText`. The
  // text matches `consume.mjs`'s `buildAuditInsert`, commas without spaces.
  const vals: SQL[] = [
    sql`${auditId}`,
    sql`NULL`,
    sql`'system'`,
    sql`'vendor.deleted'`,
    sql`'vendor'`,
    sql`${vendor.id}`,
    sql`${JSON.stringify(beforeState)}`,
    sql`${JSON.stringify(metadata)}`,
    ...(auditVendorColumns ? [sql`${vendor.id}`, sql`${plan.tier}`, sql`${plan.status}`] : []),
    sql`${now}`,
  ];
  return renderSqlText(
    sql`INSERT INTO "audit_log" (${sql.join(
      cols.map((c) => sql.identifier(c)),
      sql`,`,
    )}) VALUES (${sql.join(vals, sql`,`)});`,
  );
}

// ─── The delete plan ─────────────────────────────────────────────────────────

/**
 * Ordered statements to detach and remove one vendor, child→parent. The vendor's own
 * replies and filed contests are deleted first, explicitly, never left to the cascade
 * (AECI-1226). The deletes precede the owner NULL, so a contest the vendor both filed
 * and owned is deleted, not detached. The SET NULLs come next because D1 enforces the
 * FKs and `page_views.vendor_id` has no `ON DELETE` action at all, so it would block the
 * vendor DELETE outright. `claims`, `attestations` and the contest owner would be NULLed
 * by their own `ON DELETE SET NULL`, but they are written explicitly so the plan reads
 * the same as it behaves.
 *
 * `page_views` rows are NEVER deleted — they are log-class traffic history whose value
 * does not depend on the vendor row surviving.
 *
 * The audit INSERT is the LAST statement, so it lands in the same batch as the delete and
 * rolls back with it if the delete fails. Nothing after it can leave a row claiming a
 * deletion that did not happen.
 */
export function buildVendorDeleteStatements(args: VendorAuditInsertArgs): string[] {
  const v = sql`${args.vendor.id}`;
  return [
    // AECI-1226: the vendor's own rows, explicitly, counted on the tombstone.
    ...((args.reviewResponsesTable ?? true)
      ? [sql`DELETE FROM "review_responses" WHERE "vendor_id" = ${v};`]
      : []),
    sql`DELETE FROM "integration_field_challenges" WHERE "submitter_vendor_id" = ${v};`,
    // Detach, never destroy.
    sql`UPDATE "integration_field_challenges" SET "owner_vendor_id" = NULL WHERE "owner_vendor_id" = ${v};`,
    sql`UPDATE "page_views" SET "vendor_id" = NULL WHERE "vendor_id" = ${v};`,
    sql`UPDATE "claims" SET "created_by_vendor_id" = NULL WHERE "created_by_vendor_id" = ${v};`,
    sql`UPDATE "attestations" SET "attested_by_vendor_id" = NULL WHERE "attested_by_vendor_id" = ${v};`,
    ...((args.claimOwnerAnswersTable ?? true)
      ? [sql`UPDATE "claim_owner_answers" SET "vendor_id" = NULL WHERE "vendor_id" = ${v};`]
      : []),
    // The vendor itself. Everything else that references it was a refusal.
    sql`DELETE FROM "vendors" WHERE "id" = ${v};`,
  ]
    .map(renderSqlText)
    .concat(
      // §26.1 — same batch as the mutation.
      buildVendorAuditInsert(args),
    );
}

/**
 * Cache-Tags to purge so no edge-cached page keeps rendering the deleted vendor. The
 * vendor detail page sets `vendor:<slug>` (`apps/web/src/server/cache-tags.ts`); AECI-165
 * removed the `/vendors` index page, so there is no `index:vendors` tag, and a vendor that
 * owns no products appears embedded on no product page either.
 */
export function buildCacheTagsForVendor(slug: string): string[] {
  return [`vendor:${slug}`];
}

// ─── Reporting ───────────────────────────────────────────────────────────────

export interface VendorPlanEntry {
  vendor: VendorRow;
  footprint: VendorFootprint;
  classification: VendorRetractionClassification;
  /** `undefined` when Algolia was not consulted (no creds, `--local`, `--skip-algolia`). */
  inAlgolia?: boolean;
}

/** Human-readable footprint block for one vendor in the dry-run / pre-apply report. */
export function formatVendorFootprintReport(entry: VendorPlanEntry): string {
  const { vendor, footprint, classification } = entry;
  const rows: Array<[string, number]> = [
    ['products (product_vendors)', footprint.products],
    ['integrations built', footprint.integrations],
    ['connector-evidenced pairs built', footprint.evidencedPairs],
    ['profiles attached', footprint.profiles],
    ['seat invites', footprint.seatInvites],
    ['billing accounts', footprint.billingAccounts],
    ['product proposals', footprint.productProposals],
    ['private row threads', footprint.claimThreads],
    ['suspension records', footprint.vendorSuspensions],
    ['claims → created_by NULLed', footprint.claims],
    ['attestations → attested_by NULLed', footprint.attestations],
    ['page_views → vendor_id NULLed', footprint.pageViews],
    ['review replies (deleted)', footprint.reviewResponses],
    ['field contests filed (deleted)', footprint.fieldContestsSubmitted],
    ['field contests owned → owner NULLed', footprint.fieldContestsOwned],
  ];
  const algolia = entry.inAlgolia === undefined ? 'not checked' : entry.inAlgolia ? 'yes' : 'no';
  const lines = [
    `Vendor:   ${vendor.company_name}  (slug: ${vendor.slug})`,
    `Id:       ${vendor.id}`,
    `Status:   ${vendor.promotion_status}${vendor.verified ? '  [verified]' : ''}`,
    `Algolia:  ${algolia}`,
    '',
    'Footprint (rows that will be removed / detached):',
    ...rows.map(([label, n]) => `  ${n === 0 ? ' ' : '•'} ${label.padEnd(36)} ${n}`),
  ];
  if (!classification.safe) {
    lines.push('', '  REFUSED — this vendor owns something:');
    for (const b of classification.blockers) lines.push(`     ✗ ${b}`);
  }
  return lines.join('\n');
}

/**
 * `--confirm-count` gate, same contract as `consume.mjs`: required to apply, must be an
 * integer, and must equal the resolved plan size. The point is that the plan is read from
 * the database at apply time, so a cohort that changed between the dry run and the apply
 * refuses instead of quietly deleting a different set.
 */
export function checkConfirmCount(
  raw: string | undefined,
  planLength: number,
): { ok: boolean; message?: string } {
  if (raw === undefined) {
    return {
      ok: false,
      message: `--confirm-count is required to apply. The plan is ${planLength} vendor(s).`,
    };
  }
  const n = Number(raw);
  if (!Number.isInteger(n)) {
    return {
      ok: false,
      message: `--confirm-count must be an integer. Got: ${raw}. The plan is ${planLength} vendor(s).`,
    };
  }
  if (n !== planLength) {
    return {
      ok: false,
      message:
        `--confirm-count ${n} does not match the resolved plan of ${planLength}.\n` +
        'The catalog moved between the dry run and this one. Re-read it before applying.',
    };
  }
  return { ok: true };
}
