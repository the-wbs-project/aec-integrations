/**
 * retract-product — the testable core of the Tier-0 product-retraction ops CLI
 * (`apps/api/scripts/retract-product.ts`).
 *
 * WHY THIS EXISTS. There is no product-delete path in the app: `POST /api/promote`
 * only ever UPSERTs (idempotent), and nothing deletes. So removing a promoted
 * product — the common case being a duplicate/stub that got promoted with a
 * disambiguated slug (`box` already existed → the dupe became `box-2`) — is a
 * manual operation against the deployed D1. This module holds the *pure* pieces
 * of that operation (SQL builders, footprint classification, the tombstone
 * INSERTs, cache-tag set, report formatting) so they can be unit-tested without a
 * live database or `wrangler`; the CLI shell supplies argv, the `wrangler d1
 * execute` I/O, Algolia credentials, and `console`. Split mirrors
 * `algolia-orphan-purge.ts` / `reconcile-product-counts.ts` / `retract-vendor.ts`.
 *
 * WHAT POINTS AT `products` (the latest drizzle-kit snapshot under `apps/api/migrations-pg/meta/`).
 * Every foreign key into the table has an explicit outcome in `PRODUCT_FK_HANDLING`,
 * and `retract-product-fk-coverage.spec.ts` fails when the latest snapshot carries one
 * that does not — so the next table cannot become a silent cascade (AECI-687):
 *
 *   table                      column                 on delete   this lane
 *   ─────────────────────────  ─────────────────────  ──────────  ──────────────────────────────
 *   connector_catalogs         connector_product_id   cascade     REFUSE, even with --force
 *   connector_stub_mappings    product_id             set null    REFUSE, even with --force
 *   integrations               source_product_id      cascade     --force; deleted + tombstoned
 *   integrations               target_product_id      cascade     --force; deleted + tombstoned
 *   integrations               powered_by_product_id  —           --force; NULLed + tombstoned
 *   connector_evidenced_pairs  connector_product_id   cascade     --delete-evidenced-pairs; deleted + tombstoned
 *   connector_evidenced_pairs  product_a_id           cascade     --delete-evidenced-pairs; deleted + tombstoned
 *   connector_evidenced_pairs  product_b_id           cascade     --delete-evidenced-pairs; deleted + tombstoned
 *   reviews                    product_id             cascade     --force; deleted + tombstoned
 *                                                                 (with their vendor replies)
 *   product_versions           product_id             cascade     --force; deleted + tombstoned
 *   product_vendors / _categories / _audiences / _phases / _trades / _data_objects,
 *   product_extensions (product_id AND host_product_id, every kind: extension and module)
 *                                                     cascade     facet; deleted, counted on the
 *                                                                 product's own tombstone
 *   page_views                 product_id             —           log-class; NULLed, never deleted
 *   page_views                 pair_product_a_id      —           log-class; NULLed, never deleted
 *   page_views                 pair_product_b_id      —           log-class; NULLed, never deleted
 *   licenses                   assigned_product_id    set null    --force when live; NULLed + audited
 *   search_console_daily / _url_status / _query_windows (product_id, pair_product_a_id,
 *   pair_product_b_id)                                set null    FK action; NULLed, row kept
 *   outbound_click_daily (product_id, pair_product_a_id,
 *   pair_product_b_id)                                set null    FK action; NULLed, row kept
 *
 * `licenses.assigned_product_id` (AECI-1350, migration 0073) is NULLed by the plan, never
 * left to its `ON DELETE SET NULL`. A license is domain state, and the FK action would
 * unassign a paid Managed slot with no `audit_log` row and no `updated_at` bump. The
 * license itself survives on its billing account, which is the commercial record.
 *   - A LIVE license on the product is a `--force` blocker: retracting the product frees
 *     a slot the vendor is paying for, so the operator tells the vendor or reassigns it
 *     first. With `--force` the plan writes the same change `unassignLicenseStatements`
 *     in `lib/license.ts` does (`assigned_product_id`, `assigned_at`,
 *     `release_at_renewal`, `updated_at`) and one `license.unassigned` row per license,
 *     in that module's shape: filed under the billing account, `metadata.license_id`,
 *     `vendor_id` and the vendor's plan snapshot before the write.
 *   - An ENDED license keeps its product as history (decision 14), but the FK would NULL
 *     that pointer anyway. So it is counted and never blocks, and the plan NULLs only
 *     `assigned_product_id` (plus `updated_at`) with its own `license.unassigned` row,
 *     whose `before_state.ended_at` tells it apart from a live one.
 * Neither changes whether a license is live, so `vendors.verified` cannot move and no
 * mirror reconcile is needed. Every license statement is guarded on the product
 * DELETE's own refusal guard, so a refused retraction never frees a slot. The table is
 * named only where it exists (`licensesTable`, from {@link retractSchemaOptions}),
 * because a tier without 0073 would fail the whole batch.
 *
 * The rows this lane deletes have children of their own, and those are covered the
 * same way by `CASCADE_CHILD_HANDLING` (claims → attestations, field contests, the
 * two attestation version refs, and since AECI-1175 the vendor replies on reviews).
 * One child is not deleted: a private row thread on a deleted claim (AECI-1534). It
 * must outlive its claim (`STAGE_2_ATTESTATIONS_SPEC.md` §15.5), so the plan detaches it
 * explicitly in the same batch (AECI-1536, §15.10): every thread on a claim the plan
 * deletes has `claim_id` NULLed and `anchor_snapshot` written (the claim's anchor id and
 * data object, so the admin read can still name the row). An open one also closes
 * `claim_removed`, with one `thread.closed` audit row each, written before the UPDATE,
 * and one `portal-thread-closed` notice per company (AECI-1548). A thread already closed keeps its reason. The table is named only where it exists
 * (`claimThreadsTable`, from {@link retractSchemaOptions}): migration 0100 reached each
 * tier at its next deploy.
 *
 * A THIRD REFUSAL, also under --force: a vendor-held integration (AECI-1005 / ADR 0035).
 * An endpoint integration its owner has CLAIMED (`claimed_at` set) or a vendor CREATED
 * (`origin = 'vendor'`) belongs to the vendor, and retracting one of its endpoint
 * products would cascade it away with its claims, attestations and contests. That is
 * the same rule the retraction consumer enforces, and like there it is not something
 * `--force` can waive: the vendor has to retire the row (AECI-1010) or AECi has to rule
 * on it first. The count degrades to 0 on a database without migration 0044's
 * columns, where no row can be vendor-held (`buildFootprintSql`'s option).
 *
 * The same refusal covers a vendor-held CONNECTOR-EVIDENCED PAIR (AECI-1088). Migration
 * 0049 gave `connector_evidenced_pairs` the same two columns, and the owner carve-out
 * lets an owner hold a pair. `--delete-evidenced-pairs` authorises deleting AECi-seeded
 * pairs only: a vendor-held pair is refused with that flag, with `--force`, and with
 * both. Its count degrades to 0 on a database without 0049's columns.
 *
 * WITHDRAWING A CONNECTOR (AECI-2047). The vendor-held pair refusal above leaves no
 * supported way to withdraw a connector product whose own vendor has claimed the pairs
 * it delivers, which is the normal state of a Sync Service. `--withdraw-connector`
 * is that way, and it is narrow:
 *   - It lifts the refusal for one class of pair only: a vendor-held pair whose
 *     CONNECTOR is this product and whose `built_by_vendor_id` is one of this product's
 *     own vendors. The connector's vendor is withdrawing its own delivered pairs.
 *   - Every other vendor-held row still refuses: a pair held by another builder, a pair
 *     where this product is an endpoint, and any vendor-held integration.
 *   - It implies `--delete-evidenced-pairs`, and it does not imply `--force`.
 *   - The catalogue refusal stands. A connector catalogue is retired upstream through
 *     the connector-catalogue sync (`deleted`, `REVIEW_APP_PROMOTE_API.md` §3a) first.
 *   - The dry run lists every pair the run would delete, one line each, with its hold
 *     ({@link buildConnectorPairListingSql}). The write-time sentinel excludes only the
 *     same class, so a pair another vendor claims after the dry run still aborts it.
 *   - Each deleted pair's tombstone carries its hold (`claimed_at`, `origin`,
 *     `built_by_vendor_id`, `retired_at`) and `metadata.withdraw_connector: true`.
 *
 * Why the two refusals hold even under --force. A connector catalogue and its stub
 * mappings are a mirror the connector-catalogue sync owns (`POST
 * /api/promote/connector-catalog`, `docs/REVIEW_APP_PROMOTE_API.md` §3a). Deleting the
 * connector product would cascade the whole catalogue — surfaces, stubs, mappings,
 * pairs — and NULLing a mapping's product would silently change the reach line on
 * every endpoint it served. Neither is a product-level decision. Unmap or retire the
 * catalogue upstream and let the sync carry it, then retract.
 *
 * Why evidenced pairs have a flag of their own (AECI-904). A connector-evidenced pair is
 * a delivered edge between two OTHER products when the retracted product is the
 * connector, so retracting one connector silently removes every pair it powers, with
 * their claims and attestations two cascade levels down (ADR 0018). Agave ERP Sync,
 * Aquifer and Trimble AppXchange each carry 16 to 22. `--force` is the flag an
 * operator reaches for to clear a duplicate stub's integrations, and it must not also
 * be the flag that takes a connector's whole delivered tier. So pairs refuse unless
 * `--delete-evidenced-pairs` is passed, `--force` or not, and the footprint reports
 * them per role (connector / endpoint A / endpoint B). Without the flag the product
 * DELETE is also guarded on no pair existing, so a pair that appears between the
 * check and the apply blocks the delete instead of cascading away uncounted.
 *
 * SEARCH AND COUNTS (AECI-2193, AECI-2249). Deleting an edge moves counts on products
 * other than the retracted one, and leaves its search record behind. The plan stamps
 * `vendors.updated_at` on every vendor whose reach moves ({@link vendorReachStampSql}).
 * With `recount`, it also recomputes `integration_count` on every other product on a
 * deleted or detached edge, and stamps their `updated_at`, so the 08:00 sync rewrites
 * those records. {@link buildEdgeScopeSql} reads that product set, and the edge ids the
 * CLI de-indexes from `<env>_integrations`, before the delete runs.
 *
 * D1 ENFORCES FOREIGN KEYS, and `PRAGMA foreign_keys` cannot be turned off there
 * (see `retract-vendor.ts`). `buildDeleteStatements` therefore deletes children
 * before parents and writes every SET NULL explicitly rather than leaning on the FK
 * action, so the list reads the same as it behaves.
 *
 * HOW THE SQL IS BUILT (AECI-2612, ADR 0065 §2.4). Every statement is a Drizzle `sql`
 * template with every value bound, rendered to SQLite text by `renderSqlText` for
 * `wrangler d1 execute`, which takes no parameters. Every SQLite-only construct (JSON,
 * `group_concat`, dates, the per-row uuid) comes from `db/dialect.ts`. The CLI takes the
 * table and column flags from the Drizzle schema ({@link retractSchemaOptions}), not
 * from `sqlite_master`. It first runs {@link buildSchemaPreflightStatements}, so a tier
 * behind the schema refuses before any write instead of getting a narrower plan.
 *
 * AUDIT (§26.1, AECI-687). Every row this lane removes that §26.1 calls domain state
 * gets a tombstone, in the SAME `wrangler d1 execute` batch as the delete:
 *   - `product.deleted`, one row, whose `before_state` carries the product row plus
 *     the counts of every facet row and page view that went with it;
 *   - `integration.deleted`, one per endpoint integration AND one per connector-
 *     evidenced pair, told apart by `metadata.table` — the shape
 *     `scripts/ops/2026-09-retraction-consumer/consume.mjs` already writes, with the
 *     claim / attestation / contest counts in `before_state.cascade`;
 *   - `integration.updated`, one per integration whose `powered_by` is NULLed;
 *   - `review.deleted` and `product_version.deleted`, one per row;
 *   - `license.unassigned`, one per license whose `assigned_product_id` is NULLed, in
 *     `lib/license.ts`'s shape (see above).
 * Claims, attestations and facet rows are counted on their parent's tombstone rather
 * than tombstoned themselves, the same granularity `consume.mjs` chose. The per-row
 * tombstones are `INSERT … SELECT`s that run BEFORE their delete, because the rows
 * must still exist to be read. `actor_type` is `'system'`, matching
 * `retract-vendor.ts`; the operator is named in `metadata.operator`.
 */

import { TAXONOMY_COUNT_RECOMPUTE_SQL } from '@aeci/shared/taxonomy-counts';
import { sql, type SQL } from 'drizzle-orm';

import { abortExpr, isAbortError } from '../db/batch';
import {
  groupConcat,
  isoTimestampNow,
  isoTimestampShift,
  jsonExtract,
  jsonObject,
  jsonSet,
  jsonValue,
  randomUuidV4,
  renderSqlText,
  scalarMax,
  tableDdlQuery,
  tableExistsQuery,
  timestampInstant,
} from '../db/dialect';
import { schemaHasColumns, schemaHasTable } from '../db/schema-introspection';
import { pairCacheTag } from '../routes/promote-pair';
import type { PortalNotificationId } from './notifications/registry';

/** SQL string-literal escape: double any single quote. The plan builders below no
 *  longer call it: every value is a bound Drizzle parameter, written in as an escaped
 *  literal by `renderSqlText` (AECI-2612). Kept for the callers that still build text by
 *  hand (`algolia-watermark-reset.ts`, `rename-slug.ts`). */
export function escapeSqlLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

/** Text already written as SQL (an expression, a column, a literal), as a Drizzle chunk. */
const raw = (text: string): SQL => sql.raw(text);

// ─── FK handling (the table in the header, as data) ─────────────────────────

/**
 * What this lane does with one foreign key.
 *  - `refuse`          counted; the retraction is refused, `--force` or not.
 *  - `force-tombstone` counted; refused without `--force`; with it, every row is
 *                      deleted and gets its own tombstone.
 *  - `flag-tombstone`  counted; refused without `--delete-evidenced-pairs` (`--force`
 *                      does not cover it); with it, deleted and tombstoned (AECI-904).
 *  - `force-detach`    counted; refused without `--force`; with it, the column is
 *                      NULLed and every row gets an audit row (`integration.updated`
 *                      for `powered_by`, `license.unassigned` for a license). An ended
 *                      license is counted and detached but does not refuse.
 *  - `facet`           counted; always deleted; recorded on the product's tombstone.
 *  - `detach`          log-class; the column is NULLed, the row is never deleted.
 *  - `cascade-child`   a child of a row this lane deletes; deleted explicitly and
 *                      counted on that parent's tombstone.
 *  - `fk-action`       handled by the FK's own action and never named in the plan
 *                      (AECI-2042): CASCADE or SET NULL. Not counted on a tombstone.
 */
export type FkOutcome =
  | 'refuse'
  | 'force-tombstone'
  | 'flag-tombstone'
  | 'force-detach'
  | 'facet'
  | 'detach'
  | 'cascade-child'
  | 'fk-action';

/** Every FK into `products`, keyed `table.column`. Pinned to the latest migration
 *  snapshot by `retract-product-fk-coverage.spec.ts`. */
export const PRODUCT_FK_HANDLING: Readonly<Record<string, FkOutcome>> = {
  'connector_catalogs.connector_product_id': 'refuse',
  'connector_stub_mappings.product_id': 'refuse',
  'integrations.source_product_id': 'force-tombstone',
  'integrations.target_product_id': 'force-tombstone',
  'integrations.powered_by_product_id': 'force-detach',
  'connector_evidenced_pairs.connector_product_id': 'flag-tombstone',
  'connector_evidenced_pairs.product_a_id': 'flag-tombstone',
  'connector_evidenced_pairs.product_b_id': 'flag-tombstone',
  'reviews.product_id': 'force-tombstone',
  'product_versions.product_id': 'force-tombstone',
  'product_vendors.product_id': 'facet',
  'product_categories.product_id': 'facet',
  'product_audiences.product_id': 'facet',
  'product_phases.product_id': 'facet',
  'product_trades.product_id': 'facet',
  // AECI-2343 (0147): a module's or platform's data list (`STAGE_1_5_SPEC.md` §14.4).
  'product_data_objects.product_id': 'facet',
  'product_extensions.product_id': 'facet',
  'product_extensions.host_product_id': 'facet',
  'page_views.product_id': 'detach',
  // AECI-929 (0067): the two endpoints of a pair-page view. Detached like
  // `product_id`, one side at a time, so the row survives and the OTHER endpoint
  // keeps its credit for the view (§13 D25).
  'page_views.pair_product_a_id': 'detach',
  'page_views.pair_product_b_id': 'detach',
  // AECI-1350 (0073): a license assigned to the product. NULLed explicitly with a
  // `license.unassigned` row, never left to the FK's SET NULL; a live one needs
  // `--force`. The license stays on its billing account. See the header.
  'licenses.assigned_product_id': 'force-detach',
  // AECI-2042 (0132): a veto's pair key. A veto on a deleted product ends with it.
  'sync_service_pair_vetoes.connector_product_id': 'fk-action',
  'sync_service_pair_vetoes.product_a_id': 'fk-action',
  'sync_service_pair_vetoes.product_b_id': 'fk-action',
  // AECI-2262 (0148): the derived per-product daily view counts. The raw rows are
  // detached above, so the views leave the product. The CASCADE does the same to the
  // rollup, which is rebuildable and holds nothing to tombstone.
  'page_view_product_daily.product_id': 'fk-action',
  // AECI-2216 (0152): a reader's saved product (My stack). "A product deleted outright
  // cascades its item rows away" (`MY_STACK_SPEC.md` §3). Never named in the plan: no ops
  // script may read list rows, even to count them (§4.2). Item rows carry no audit
  // contents, so there is nothing to tombstone.
  'stack_items.product_id': 'fk-action',
  // AECI-936 (0161): search-console per-URL rows. ON DELETE SET NULL detaches the
  // product and keeps the row and its URL: the tables are the only copy of what the
  // engines reported, and the engines do not give history back. Never deleted, never
  // tombstoned (derived, ADR 0022).
  'search_console_daily.product_id': 'fk-action',
  'search_console_daily.pair_product_a_id': 'fk-action',
  'search_console_daily.pair_product_b_id': 'fk-action',
  'search_console_url_status.product_id': 'fk-action',
  'search_console_url_status.pair_product_a_id': 'fk-action',
  'search_console_url_status.pair_product_b_id': 'fk-action',
  'search_console_query_windows.product_id': 'fk-action',
  'search_console_query_windows.pair_product_a_id': 'fk-action',
  'search_console_query_windows.pair_product_b_id': 'fk-action',
  // AECI-940 (0163): outbound click totals per source page. SET NULL detaches the
  // product and keeps the row and its raw source key, the only copy of the totals.
  'outbound_click_daily.product_id': 'fk-action',
  'outbound_click_daily.pair_product_a_id': 'fk-action',
  'outbound_click_daily.pair_product_b_id': 'fk-action',
};

/** Every FK into a table this lane DELETEs from (other than `products` itself),
 *  keyed `table.column`. The spec derives that table set from
 *  `buildDeleteStatements`, so a new delete target is covered automatically. */
export const CASCADE_CHILD_HANDLING: Readonly<Record<string, FkOutcome>> = {
  'claims.integration_id': 'cascade-child',
  'claims.connector_evidenced_pair_id': 'cascade-child',
  'attestations.claim_id': 'cascade-child',
  // AECI-2039 (0131): the owner's answers on a Sync Service pair's flows. Deleted
  // explicitly with the attestations, before the claims.
  'claim_owner_answers.claim_id': 'cascade-child',
  // AECI-2139 (0138): AECi's flow corrections. Deleted explicitly on both FKs, before
  // the claims. The corrected claim and its replacement sit on the same row.
  'claim_aeci_corrections.claim_id': 'cascade-child',
  'claim_aeci_corrections.replacement_claim_id': 'cascade-child',
  // AECI-2042 (0132): Sync Service pair reports cascade with their edge or claim, and
  // a veto's anchor is SET NULL, so the veto keeps blocking a re-create of the pair.
  // Neither is counted on a tombstone. A follow-up may count the reports.
  'sync_service_pair_contests.integration_id': 'fk-action',
  'sync_service_pair_contests.evidenced_pair_id': 'fk-action',
  'sync_service_pair_contests.claim_id': 'fk-action',
  'sync_service_pair_vetoes.integration_id': 'fk-action',
  'sync_service_pair_vetoes.evidenced_pair_id': 'fk-action',
  'integration_field_challenges.integration_id': 'cascade-child',
  // AECI-1092 (0050): a contest can sit on an evidenced pair. Deleted explicitly
  // before the pairs, and counted on the pair's tombstone, like the integrations arm.
  'integration_field_challenges.evidenced_pair_id': 'cascade-child',
  // AECI-1007. Deleted explicitly, and counted on the integration's tombstone, only
  // where the table exists (`vendorLinksTable`): migration 0045 reaches each tier at
  // its next deploy, and naming a missing table would fail the whole batch.
  'integration_vendor_links.integration_id': 'cascade-child',
  // AECI-1175 (0058): vendor replies to the reviews this lane deletes. Deleted
  // explicitly before the reviews and counted on each review's tombstone, only where
  // the table exists (`reviewResponsesTable`), for the same deploy-skew reason.
  'review_responses.review_id': 'cascade-child',
  // AECI-1613 (0108): reviewer updates to the reviews this lane deletes. Deleted
  // explicitly before the reviews and counted on each review's tombstone, only where
  // the table exists (`reviewUpdatesTable`), for the same deploy-skew reason.
  'review_updates.review_id': 'cascade-child',
  // AECI-1534 (0100): a private row thread on a claim this lane deletes. The thread
  // must survive its claim (§15.5). AECI-1536: NULLed explicitly with its anchor
  // snapshot, and an open one closed `claim_removed` with a `thread.closed` row, in the
  // same batch, behind a table flag (`claimThreadsTable`). See the header.
  'claim_threads.claim_id': 'detach',
  'attestations.introduced_version_id': 'detach',
  'attestations.deprecated_version_id': 'detach',
};

/** How the operator named the product to retract: by slug (usual) or raw id. */
export type RetractTarget = { slug: string } | { id: string };

/** Column of `products` a target resolves against, the value bound. */
function targetPredicate(target: RetractTarget): SQL {
  return 'slug' in target ? sql`"slug" = ${target.slug}` : sql`"id" = ${target.id}`;
}

/** The identity row read first — resolves the target to a concrete id + slug and
 *  surfaces the name/status for the confirmation report. */
export interface ProductRow {
  id: string;
  slug: string;
  name: string;
  promotion_status: string;
}

export function buildProductLookupSql(target: RetractTarget): string {
  return renderSqlText(
    sql`SELECT "id", "slug", "name", "promotion_status" FROM "products" WHERE ${targetPredicate(
      target,
    )} LIMIT 1;`,
  );
}

/** Subqueries shared by the footprint read and the delete plan, so the two can never
 *  disagree about which rows "belong to" the product. `includePairs: false` is the
 *  delete plan without `--delete-evidenced-pairs`: the claims on a pair are then out of
 *  scope, so a pair that appeared after the check keeps its curation data. */
function scopes(p: SQL, opts: { includePairs: boolean } = { includePairs: true }) {
  const integrations = sql`SELECT "id" FROM "integrations" WHERE "source_product_id" = ${p} OR "target_product_id" = ${p}`;
  const pairs = sql`SELECT "id" FROM "connector_evidenced_pairs" WHERE "connector_product_id" = ${p} OR "product_a_id" = ${p} OR "product_b_id" = ${p}`;
  const claims = opts.includePairs
    ? sql`SELECT "id" FROM "claims" WHERE "integration_id" IN (${integrations}) OR "connector_evidenced_pair_id" IN (${pairs})`
    : sql`SELECT "id" FROM "claims" WHERE "integration_id" IN (${integrations})`;
  const versions = sql`SELECT "id" FROM "product_versions" WHERE "product_id" = ${p}`;
  // A `powered_by` row that is ALSO an endpoint integration is deleted, not detached,
  // so it gets the `integration.deleted` tombstone and not a second one.
  const poweredOnly = sql`"powered_by_product_id" = ${p} AND "source_product_id" <> ${p} AND "target_product_id" <> ${p}`;
  return { integrations, pairs, claims, versions, poweredOnly };
}

/** The product id as a bound value: written in as an escaped literal when rendered. */
function productParam(id: string): SQL {
  return sql`${id}`;
}

// ─── Schema facts (AECI-2612) ───────────────────────────────────────────────

/**
 * A table, or a table with columns, that one plan option depends on. A migration that
 * added it reached each tier at that tier's next deploy, so the plan names it only
 * where it exists.
 */
export interface SchemaRequirement {
  table: string;
  /** Absent: the table alone. Present: the table with every one of these columns. */
  columns?: readonly string[];
}

/**
 * Every optional table or column the retraction plan names, keyed by the plan option it
 * sets. Until AECI-2612 the CLI read each one off the live tier, from `sqlite_master` and
 * the table's `CREATE TABLE` text. Now the Drizzle schema answers
 * ({@link retractSchemaOptions}), and {@link buildSchemaPreflightStatements} proves the
 * tier carries the same before any write.
 */
export const RETRACT_PRODUCT_SCHEMA = {
  /** AECI-1005: migration 0044's vendor-held columns on `integrations`. */
  vendorHeldColumns: { table: 'integrations', columns: ['claimed_at', 'origin'] },
  /** AECI-1088: migration 0049's vendor-held columns on `connector_evidenced_pairs`. */
  vendorHeldPairColumns: {
    table: 'connector_evidenced_pairs',
    columns: ['claimed_at', 'origin'],
  },
  /** AECI-1007: migration 0045's per-side links. */
  vendorLinksTable: { table: 'integration_vendor_links' },
  /** AECI-1175: migration 0058's vendor replies. */
  reviewResponsesTable: { table: 'review_responses' },
  /** AECI-1613: migration 0108's reviewer updates. */
  reviewUpdatesTable: { table: 'review_updates' },
  /** AECI-2343: migration 0147's data-object list. */
  productDataObjectsTable: { table: 'product_data_objects' },
  /** AECI-929: migration 0067's pair columns on `page_views`. */
  pageViewPairColumns: { table: 'page_views', columns: ['pair_product_a_id', 'pair_product_b_id'] },
  /** AECI-1192: migration 0063's columns on `audit_log`. */
  auditVendorColumns: {
    table: 'audit_log',
    columns: ['vendor_id', 'product_id', 'vendor_tier', 'vendor_entitlement_status'],
  },
  /** AECI-1092: migration 0050's evidenced-pair anchor on contests. */
  evidencedContestAnchor: { table: 'integration_field_challenges', columns: ['evidenced_pair_id'] },
  /** AECI-1350: migration 0073's `licenses`. */
  licensesTable: { table: 'licenses' },
  /** AECI-1536: migration 0100's private row threads. */
  claimThreadsTable: { table: 'claim_threads' },
  /** AECI-2039: migration 0131's owner answers. */
  claimOwnerAnswersTable: { table: 'claim_owner_answers' },
  /** AECI-2139: migration 0138's AECi flow corrections. */
  claimAeciCorrectionsTable: { table: 'claim_aeci_corrections' },
  /** AECI-2257: migration 0143's stored taxonomy counts. */
  taxonomyStoredCounts: { table: 'taxonomy_categories', columns: ['product_count'] },
} as const satisfies Record<string, SchemaRequirement>;

/** Does the Drizzle schema carry this requirement? */
export function schemaMeets(req: SchemaRequirement): boolean {
  return req.columns ? schemaHasColumns(req.table, req.columns) : schemaHasTable(req.table);
}

/** Every plan option the schema sets, one boolean per {@link RETRACT_PRODUCT_SCHEMA} key. */
export type RetractSchemaOptions = Record<keyof typeof RETRACT_PRODUCT_SCHEMA, boolean>;

/**
 * Flags the schema must set. Without them the vendor-held refusal (ADR 0035) would
 * switch off silently, so a schema that lacks them is an error, never a narrower plan.
 */
const REQUIRED_SCHEMA_OPTIONS = ['vendorHeldColumns', 'vendorHeldPairColumns'] as const;

/** The plan options, read off the Drizzle schema. The CLI passes them to every builder.
 *  Throws when the schema lacks a {@link REQUIRED_SCHEMA_OPTIONS} requirement. */
export function retractSchemaOptions(): RetractSchemaOptions {
  const options = Object.fromEntries(
    Object.entries(RETRACT_PRODUCT_SCHEMA).map(([k, req]) => [k, schemaMeets(req)]),
  ) as RetractSchemaOptions;
  for (const key of REQUIRED_SCHEMA_OPTIONS) {
    if (!options[key]) {
      throw new Error(
        `the Drizzle schema lacks ${RETRACT_PRODUCT_SCHEMA[key].table}'s vendor-held columns, ` +
          'so the vendor-held refusal cannot be checked. Refusing to continue.',
      );
    }
  }
  return options;
}

/**
 * The reads that prove a tier carries what the schema says, one per requirement the
 * schema meets: `SELECT 1 FROM "t" WHERE 1 = 0;` for a table, the named columns for a
 * column requirement. Each returns no row. A missing table or column fails the read, so
 * the CLI refuses before the footprint and before any write. Portable SQL: the same
 * text runs on Postgres. This replaces the per-tier `sqlite_master` probes, which let a
 * plan degrade quietly on a tier behind the schema. It now refuses instead.
 */
export function buildSchemaPreflightStatements(
  requirements: Readonly<Record<string, SchemaRequirement>>,
): string[] {
  return Object.values(requirements)
    .filter(schemaMeets)
    .map((req) => {
      const cols = req.columns?.length
        ? sql.join(
            req.columns.map((c) => sql.identifier(c)),
            sql`, `,
          )
        : sql`1`;
      return renderSqlText(sql`SELECT ${cols} FROM ${sql.identifier(req.table)} WHERE 1 = 0;`);
    });
}

/** What the CLIs print when a preflight read fails, above the database's own error. */
export const SCHEMA_PREFLIGHT_MESSAGE =
  '✗ Refused before any read or write: the schema preflight failed. Nothing was written.\n' +
  '  This tier lacks a table or column the plan names, because the checkout is ahead of\n' +
  '  the tier. Deploy the tier first, or run the CLI from the commit it runs. The error\n' +
  '  below names the missing table or column.';

// ─── The probes the CLI ran before AECI-2612 (oracles for the specs) ─────────

/**
 * Does this `CREATE TABLE` text declare both vendor-held columns? The TypeScript twin of
 * `ddlHasColumn` in `scripts/ops/2026-09-retraction-consumer/vendor-held.mjs`, which this
 * package cannot import. A declared type must follow the name, so a CHECK expression does
 * not count.
 *
 * Since AECI-2612 the CLI takes this fact from the schema ({@link retractSchemaOptions}).
 * This parse, and the probe constants below, stay as the oracle that
 * `retract-schema-facts.spec.ts` checks the schema against.
 */
export function ddlHasVendorHeldColumns(ddl: string | null | undefined): boolean {
  // Used for both anchor tables: `integrations` (migration 0044) and
  // `connector_evidenced_pairs` (migration 0049, AECI-1088).
  return ddlHasColumn(ddl, 'claimed_at') && ddlHasColumn(ddl, 'origin');
}

/**
 * Does a table-definition read name `column` as a column? Two shapes reach here. A
 * SQLite `CREATE TABLE` text names a column followed by its declared type, so a CHECK
 * expression does not count. The Postgres read ({@link tableDdlQuery}) is the column
 * names alone, each double-quoted, so a whole quoted token counts.
 */
function ddlHasColumn(ddl: string | null | undefined, column: string): boolean {
  if (typeof ddl !== 'string') return false;
  if (/^\s*("[a-z0-9_]+"\s*)+$/.test(ddl)) return ddl.split(/\s+/).includes(`"${column}"`);
  return new RegExp(
    `[(,]\\s*[\`"\\[]?${column}[\`"\\]]?\\s+(text|integer|int|real|blob|numeric)\\b`,
    'i',
  ).test(ddl);
}

/**
 * The `CREATE TABLE` text out of an {@link INTEGRATIONS_DDL_SQL} or
 * {@link EVIDENCED_PAIRS_DDL_SQL} read, or a THROW (AECI-1088 review).
 *
 * An empty read is "could not check", never "no columns": treating it as a table
 * without the vendor-held columns would count 0 vendor-held rows and switch the
 * refusal off silently. The ops scripts' `tableDdlOrThrow` draws the same line.
 */
export function tableDdlOrThrow(sql: string | null | undefined, table: string): string {
  if (typeof sql !== 'string' || sql.trim() === '') {
    throw new Error(
      `could not read the table definition of "${table}" from the database, so the ` +
        'vendor-held refusal cannot be checked. Refusing to continue.',
    );
  }
  return sql;
}

/** The `integrations` DDL read. An oracle for the specs (see {@link ddlHasVendorHeldColumns}). */
export const INTEGRATIONS_DDL_SQL = tableDdlQuery('integrations');

/** AECI-1088: the same read for `connector_evidenced_pairs`. */
export const EVIDENCED_PAIRS_DDL_SQL = tableDdlQuery('connector_evidenced_pairs');

/** AECI-1007: one row when `integration_vendor_links` exists. An oracle for the specs. */
export const VENDOR_LINKS_TABLE_SQL = tableExistsQuery('integration_vendor_links');

/** AECI-1175: one row when `review_responses` exists. An oracle for the specs. */
export const REVIEW_RESPONSES_TABLE_SQL = tableExistsQuery('review_responses');

/** AECI-2343: one row when `product_data_objects` exists. An oracle for the specs. */
export const PRODUCT_DATA_OBJECTS_TABLE_SQL = tableExistsQuery('product_data_objects');

/** AECI-1350: one row when `licenses` exists. An oracle for the specs. */
export const LICENSES_TABLE_SQL = tableExistsQuery('licenses');

/** AECI-1192: the `audit_log` DDL read. SQLite appends an `ADD COLUMN` to the stored
 *  `CREATE TABLE` text, so the DDL shows migration 0063's columns. An oracle. */
export const AUDIT_LOG_DDL_SQL = tableDdlQuery('audit_log');

/** AECI-929: the `page_views` DDL read, for migration 0067's pair columns. An oracle. */
export const PAGE_VIEWS_DDL_SQL = tableDdlQuery('page_views');

/** Does this `page_views` DDL carry 0067's pair columns? The last one added is the
 *  test. An oracle for the specs. */
export function ddlHasPageViewPairColumns(ddl: string | null | undefined): boolean {
  return ddlHasColumn(ddl, 'pair_product_b_id');
}

/** Does this `audit_log` DDL carry 0063's columns? The last one added is the test. An
 *  oracle for the specs. */
export function ddlHasAuditVendorColumns(ddl: string | null | undefined): boolean {
  return ddlHasColumn(ddl, 'vendor_entitlement_status');
}

/**
 * AECI-2047: a vendor-held pair this product delivers as its connector, held by one of
 * this product's own vendors. The one class `--withdraw-connector` may delete. A bare
 * predicate over `connector_evidenced_pairs`, unaliased, for a `WHERE`.
 */
function ownConnectorHeldPairSql(p: SQL): SQL {
  return sql`"connector_product_id" = ${p} AND ("claimed_at" IS NOT NULL OR "origin" = 'vendor') AND "built_by_vendor_id" IN (SELECT "vendor_id" FROM "product_vendors" WHERE "product_id" = ${p})`;
}

/**
 * AECI-2047: one row per pair this product touches, for the `--withdraw-connector` dry
 * run, so the operator sees exactly what would go: its id, its two endpoints and its
 * connector by slug, its role for this product, its builder, its hold and its claim
 * count. Ordered by id, so two runs print the same list.
 */
export function buildConnectorPairListingSql(id: string): string {
  const p = productParam(id);
  return renderSqlText(
    sql.join(
      [
        sql`SELECT e."id" AS id, pa."slug" AS a_slug, pb."slug" AS b_slug, pc."slug" AS connector_slug, `,
        sql`CASE WHEN e."connector_product_id" = ${p} THEN 'connector' WHEN e."product_a_id" = ${p} THEN 'endpoint A' ELSE 'endpoint B' END AS role, `,
        sql`e."built_by_vendor_id" AS built_by_vendor_id, e."claimed_at" AS claimed_at, e."origin" AS origin, e."retired_at" AS retired_at, `,
        sql`(SELECT count(*) FROM "claims" c WHERE c."connector_evidenced_pair_id" = e."id") AS claims `,
        sql`FROM "connector_evidenced_pairs" e `,
        sql`JOIN "products" pa ON pa."id" = e."product_a_id" `,
        sql`JOIN "products" pb ON pb."id" = e."product_b_id" `,
        sql`JOIN "products" pc ON pc."id" = e."connector_product_id" `,
        sql`WHERE e."connector_product_id" = ${p} OR e."product_a_id" = ${p} OR e."product_b_id" = ${p} `,
        sql`ORDER BY e."id";`,
      ],
      sql``,
    ),
  );
}

/** One row of {@link buildConnectorPairListingSql}. */
export interface ConnectorPairListingRow {
  id: string;
  a_slug: string;
  b_slug: string;
  connector_slug: string;
  role: 'connector' | 'endpoint A' | 'endpoint B';
  built_by_vendor_id: string | null;
  claimed_at: string | null;
  origin: string;
  retired_at: string | null;
  claims: number;
}

/** The dry-run block that lists every pair a `--withdraw-connector` run would delete. */
export function formatConnectorPairListing(rows: readonly ConnectorPairListingRow[]): string {
  if (rows.length === 0) return 'Pairs this run would delete: none.';
  const hold = (r: ConnectorPairListingRow) =>
    r.origin === 'vendor'
      ? 'vendor-created'
      : r.claimed_at
        ? `claimed ${r.claimed_at}`
        : 'unclaimed';
  return [
    `Pairs this run would delete (${rows.length}):`,
    ...rows.map(
      (r) =>
        `  • ${r.id}  ${r.a_slug} ↔ ${r.b_slug} via ${r.connector_slug}  [${r.role}; ${hold(r)}` +
        `${r.retired_at ? `; retired ${r.retired_at}` : ''}; builder ${r.built_by_vendor_id ?? 'none'}; ${r.claims} claim(s)]`,
    ),
  ].join('\n');
}

/**
 * One-row footprint: every table that references the product, plus the taxonomy
 * slugs needed to build the cache-tag purge set. All scalar subqueries in a single
 * SELECT (not a compound UNION — D1 caps compound-SELECT terms low). The product id is
 * a bound value, written into every subquery as an escaped literal by `renderSqlText`.
 */
export function buildFootprintSql(
  id: string,
  opts: {
    vendorHeldColumns?: boolean;
    /** AECI-1088: `connector_evidenced_pairs` has migration 0049's columns. */
    vendorHeldPairColumns?: boolean;
    vendorLinksTable?: boolean;
    /** AECI-1175: `review_responses` exists (migration 0058). */
    reviewResponsesTable?: boolean;
    /** AECI-929: `page_views` has migration 0067's pair columns. */
    pageViewPairColumns?: boolean;
    /** AECI-1350: `licenses` exists (migration 0073). */
    licensesTable?: boolean;
    /** AECI-2343: `product_data_objects` exists (migration 0147). */
    productDataObjectsTable?: boolean;
  } = {},
): string {
  const p = productParam(id);
  // AECI-2343: a module's or platform's data list. Deleted with the product, every row.
  const productDataObjects =
    (opts.productDataObjectsTable ?? true)
      ? sql`(SELECT count(*) FROM "product_data_objects" WHERE "product_id" = ${p})`
      : sql`0`;
  const s = scopes(p);
  // AECI-1007: per-side links the delete removes. Those on an endpoint integration
  // (the cascade), plus any link that names this product on a row it no longer sits
  // on (an endpoint re-point leaves the old product's link stored, and `product_id`
  // has no FK to clear it). The schema at HEAD has the table, so the default is
  // true; the CLI passes the schema's answer.
  const vendorLinks =
    (opts.vendorLinksTable ?? true)
      ? sql`(SELECT count(*) FROM "integration_vendor_links" WHERE "integration_id" IN (${s.integrations}) OR "product_id" = ${p})`
      : sql`0`;
  // AECI-1175: vendor replies on the reviews the delete removes.
  const reviewResponses =
    (opts.reviewResponsesTable ?? true)
      ? sql`(SELECT count(*) FROM "review_responses" WHERE "review_id" IN (SELECT "id" FROM "reviews" WHERE "product_id" = ${p}))`
      : sql`0`;
  // AECI-929: pair-page views that name the product on either side. One row is
  // counted once even if it could match both sides; it cannot, since `a ≠ b`.
  const pageViewPairs =
    (opts.pageViewPairColumns ?? true)
      ? sql`(SELECT count(*) FROM "page_views" WHERE "pair_product_a_id" = ${p} OR "pair_product_b_id" = ${p})`
      : sql`0`;
  // AECI-1350: licenses assigned to the product, live and ended. Live ones refuse
  // without --force; both are NULLed and audited.
  const licensesTable = opts.licensesTable ?? true;
  const licensesLive = licensesTable
    ? sql`(SELECT count(*) FROM "licenses" WHERE "assigned_product_id" = ${p} AND "ended_at" IS NULL)`
    : sql`0`;
  const licensesEnded = licensesTable
    ? sql`(SELECT count(*) FROM "licenses" WHERE "assigned_product_id" = ${p} AND "ended_at" IS NOT NULL)`
    : sql`0`;
  // AECI-1005: endpoint integrations the delete would cascade that are vendor-held,
  // plus `powered_by` rows it would detach. NULL-safe 0 when the columns are absent.
  const vendorHeld = opts.vendorHeldColumns
    ? sql`(SELECT count(*) FROM "integrations" WHERE ("id" IN (${s.integrations}) OR ${s.poweredOnly}) AND ("claimed_at" IS NOT NULL OR "origin" = 'vendor'))`
    : sql`0`;
  // AECI-1088: pairs the product touches, in any of the three roles, that are
  // vendor-held. Counted whatever `--delete-evidenced-pairs` says, because that flag
  // never authorises deleting one.
  const vendorHeldPairs = opts.vendorHeldPairColumns
    ? sql`(SELECT count(*) FROM "connector_evidenced_pairs" WHERE "id" IN (${s.pairs}) AND ("claimed_at" IS NOT NULL OR "origin" = 'vendor'))`
    : sql`0`;
  // AECI-2047: the subset `--withdraw-connector` may delete. Held by the connector's own
  // vendor, on a pair this product delivers.
  const ownConnectorHeldPairs = opts.vendorHeldPairColumns
    ? sql`(SELECT count(*) FROM "connector_evidenced_pairs" WHERE ${ownConnectorHeldPairSql(p)})`
    : sql`0`;
  const slugs = (
    expr: string,
    from: SQL,
    opts: { distinct: true } | { separator?: string } = {},
  ): SQL => sql`(SELECT ${groupConcat(raw(expr), opts)} ${from})`;
  return renderSqlText(sql`SELECT
    ${vendorHeld} AS vendor_held_integrations,
    ${vendorHeldPairs} AS vendor_held_evidenced_pairs,
    ${ownConnectorHeldPairs} AS vendor_held_own_connector_pairs,
    (SELECT count(*) FROM "connector_catalogs" WHERE "connector_product_id" = ${p}) AS connector_catalogs,
    (SELECT count(*) FROM "connector_stub_mappings" WHERE "product_id" = ${p}) AS stub_mappings,
    (SELECT count(*) FROM (${s.integrations})) AS integrations,
    (SELECT count(*) FROM "integrations" WHERE ${s.poweredOnly}) AS powered_by,
    (SELECT count(*) FROM (${s.pairs})) AS evidenced_pairs,
    (SELECT count(*) FROM "connector_evidenced_pairs" WHERE "connector_product_id" = ${p}) AS evidenced_pairs_as_connector,
    (SELECT count(*) FROM "connector_evidenced_pairs" WHERE "product_a_id" = ${p}) AS evidenced_pairs_as_a,
    (SELECT count(*) FROM "connector_evidenced_pairs" WHERE "product_b_id" = ${p}) AS evidenced_pairs_as_b,
    (SELECT count(*) FROM (${s.claims})) AS claims,
    (SELECT count(*) FROM "attestations" WHERE "claim_id" IN (${s.claims})) AS attestations,
    (SELECT count(*) FROM "integration_field_challenges" WHERE "integration_id" IN (${s.integrations})) AS field_challenges,
    ${vendorLinks} AS vendor_links,
    (SELECT count(*) FROM "reviews" WHERE "product_id" = ${p}) AS reviews,
    ${reviewResponses} AS review_responses,
    (SELECT count(*) FROM "product_versions" WHERE "product_id" = ${p}) AS product_versions,
    (SELECT count(*) FROM "page_views" WHERE "product_id" = ${p}) AS page_views,
    ${pageViewPairs} AS page_view_pairs,
    ${licensesLive} AS licenses_live,
    ${licensesEnded} AS licenses_ended,
    (SELECT count(*) FROM "product_vendors" WHERE "product_id" = ${p}) AS product_vendors,
    (SELECT count(*) FROM "product_categories" WHERE "product_id" = ${p}) AS product_categories,
    (SELECT count(*) FROM "product_audiences" WHERE "product_id" = ${p}) AS product_audiences,
    (SELECT count(*) FROM "product_phases" WHERE "product_id" = ${p}) AS product_phases,
    (SELECT count(*) FROM "product_trades" WHERE "product_id" = ${p}) AS product_trades,
    ${productDataObjects} AS product_data_objects,
    (SELECT count(*) FROM "product_extensions" WHERE "product_id" = ${p} OR "host_product_id" = ${p}) AS product_extensions,
    ${slugs('tc."slug"', sql`FROM "product_categories" pc JOIN "taxonomy_categories" tc ON tc."id" = pc."category_id" WHERE pc."product_id" = ${p}`)} AS category_slugs,
    ${slugs('ta."slug"', sql`FROM "product_audiences" pa JOIN "taxonomy_audiences" ta ON ta."id" = pa."audience_id" WHERE pa."product_id" = ${p}`)} AS audience_slugs,
    ${slugs('tp."slug"', sql`FROM "product_phases" pp JOIN "taxonomy_phases" tp ON tp."id" = pp."phase_id" WHERE pp."product_id" = ${p}`)} AS phase_slugs,
    ${slugs('tt."slug"', sql`FROM "product_trades" pt JOIN "taxonomy_trades" tt ON tt."id" = pt."trade_id" WHERE pt."product_id" = ${p}`)} AS trade_slugs,
    ${slugs('po."slug"', sql`FROM "integrations" i JOIN "products" po ON po."id" = CASE WHEN i."source_product_id" = ${p} THEN i."target_product_id" ELSE i."source_product_id" END WHERE i."id" IN (${s.integrations})`, { distinct: true })} AS integration_partner_slugs,
    ${slugs(`pa."slug" || ' ' || pb."slug" || ' ' || pc."slug"`, sql`FROM "connector_evidenced_pairs" e JOIN "products" pa ON pa."id" = e."product_a_id" JOIN "products" pb ON pb."id" = e."product_b_id" JOIN "products" pc ON pc."id" = e."connector_product_id" WHERE e."id" IN (${s.pairs})`)} AS evidenced_pair_slugs,
    ${slugs('v."slug"', sql`FROM "vendors" v WHERE v."id" IN (${vendorReachScopeSql(p, { includePairs: true })})`)} AS vendor_slugs;`);
}

/** Raw footprint row as D1 returns it (`group_concat` → comma string or null). */
export interface RawFootprintRow {
  /** AECI-1005. Optional so a row built before it still parses. */
  vendor_held_integrations?: number;
  /** AECI-1088. Optional so a row built before it still parses. */
  vendor_held_evidenced_pairs?: number;
  /** AECI-2047. Optional so a row built before it still parses. */
  vendor_held_own_connector_pairs?: number;
  connector_catalogs: number;
  stub_mappings: number;
  integrations: number;
  powered_by: number;
  evidenced_pairs: number;
  evidenced_pairs_as_connector: number;
  evidenced_pairs_as_a: number;
  evidenced_pairs_as_b: number;
  claims: number;
  attestations: number;
  field_challenges: number;
  /** AECI-1007. Optional so a row built before it still parses. */
  vendor_links?: number;
  reviews: number;
  /** AECI-1175. Optional so a row built before it still parses. */
  review_responses?: number;
  product_versions: number;
  page_views: number;
  /** AECI-929. Optional so a row built before it still parses. */
  page_view_pairs?: number;
  /** AECI-1350. Optional so a row built before it still parses. */
  licenses_live?: number;
  licenses_ended?: number;
  product_vendors: number;
  product_categories: number;
  product_audiences: number;
  product_phases: number;
  product_trades: number;
  /** AECI-2343. Optional so a row built before it still parses. */
  product_data_objects?: number;
  product_extensions: number;
  category_slugs: string | null;
  audience_slugs: string | null;
  phase_slugs: string | null;
  trade_slugs: string | null;
  /** One `"<a-slug> <b-slug> <connector-slug>"` triple per pair, comma-joined. */
  evidenced_pair_slugs: string | null;
  /** AECI-2343: the other endpoint of every `integrations` row the delete removes,
   *  comma-joined. Optional so a row built before it still parses, as none. */
  integration_partner_slugs?: string | null;
  /**
   * AECI-2221: slugs of the vendors in the reach-stamp scope, comma-joined. Optional so
   * a hand-built row without it still parses, as no vendors.
   */
  vendor_slugs?: string | null;
}

export interface RetractFootprint {
  /** Claimed or vendor-created integrations the retraction would delete or detach. */
  vendorHeldIntegrations: number;
  /** Claimed or vendor-created connector-evidenced pairs the product is part of
   *  (AECI-1088). A refusal whatever the flags say. */
  vendorHeldEvidencedPairs: number;
  /** The subset of `vendorHeldEvidencedPairs` this product delivers as connector and
   *  one of its own vendors holds (AECI-2047). `--withdraw-connector` may delete these. */
  vendorHeldOwnConnectorPairs: number;
  connectorCatalogs: number;
  stubMappings: number;
  integrations: number;
  poweredBy: number;
  evidencedPairs: number;
  /** The same pairs split by the role the product plays in each. A pair's connector
   *  must differ from both endpoints (CHECK), so the three sum to `evidencedPairs`. */
  evidencedPairsAsConnector: number;
  evidencedPairsAsA: number;
  evidencedPairsAsB: number;
  claims: number;
  attestations: number;
  fieldChallenges: number;
  vendorLinks: number;
  reviews: number;
  /** Vendor replies on those reviews (AECI-1175). */
  reviewResponses: number;
  productVersions: number;
  pageViews: number;
  /** Pair-page views naming the product on either side (AECI-929). Detached like
   *  `pageViews`: that side is NULLed and the row is kept. */
  pageViewPairs: number;
  /** Live licenses assigned to the product (AECI-1350). A `--force` blocker: the plan
   *  unassigns each one, and the license stays live on its billing account. */
  licensesLive: number;
  /** Ended licenses whose history pointer names the product. Counted, never a blocker;
   *  the plan NULLs the pointer, as the FK would. */
  licensesEnded: number;
  productVendors: number;
  productCategories: number;
  productAudiences: number;
  productPhases: number;
  productTrades: number;
  /** A module's or platform's data list (AECI-2343). */
  productDataObjects: number;
  productExtensions: number;
  categorySlugs: string[];
  audienceSlugs: string[];
  phaseSlugs: string[];
  tradeSlugs: string[];
  /** Endpoint + connector slugs of every pair, for the `pair:` / `product:` purge. */
  evidencedPairSlugs: Array<{ a: string; b: string; connector: string }>;
  /** AECI-2343 (`STAGE_1_5_SPEC.md` §14.12(b)): the other endpoint of every deleted
   *  `integrations` row, for its `product:` and `pair:` purge. */
  integrationPartnerSlugs: string[];
  /**
   * AECI-2221: vendors whose reach the retract moves, for the `vendor:` purge. Their
   * pages render the integration count and the product list.
   */
  vendorSlugs: string[];
}

function splitConcat(value: string | null): string[] {
  return value ? value.split(',').filter((s) => s.length > 0) : [];
}

export function parseFootprint(row: RawFootprintRow): RetractFootprint {
  return {
    vendorHeldIntegrations: row.vendor_held_integrations ?? 0,
    vendorHeldEvidencedPairs: row.vendor_held_evidenced_pairs ?? 0,
    vendorHeldOwnConnectorPairs: row.vendor_held_own_connector_pairs ?? 0,
    connectorCatalogs: row.connector_catalogs,
    stubMappings: row.stub_mappings,
    integrations: row.integrations,
    poweredBy: row.powered_by,
    evidencedPairs: row.evidenced_pairs,
    evidencedPairsAsConnector: row.evidenced_pairs_as_connector,
    evidencedPairsAsA: row.evidenced_pairs_as_a,
    evidencedPairsAsB: row.evidenced_pairs_as_b,
    claims: row.claims,
    attestations: row.attestations,
    fieldChallenges: row.field_challenges,
    vendorLinks: row.vendor_links ?? 0,
    reviews: row.reviews,
    reviewResponses: row.review_responses ?? 0,
    productVersions: row.product_versions,
    pageViews: row.page_views,
    pageViewPairs: row.page_view_pairs ?? 0,
    licensesLive: row.licenses_live ?? 0,
    licensesEnded: row.licenses_ended ?? 0,
    productVendors: row.product_vendors,
    productCategories: row.product_categories,
    productAudiences: row.product_audiences,
    productPhases: row.product_phases,
    productTrades: row.product_trades,
    productDataObjects: row.product_data_objects ?? 0,
    productExtensions: row.product_extensions,
    categorySlugs: splitConcat(row.category_slugs),
    audienceSlugs: splitConcat(row.audience_slugs),
    phaseSlugs: splitConcat(row.phase_slugs),
    tradeSlugs: splitConcat(row.trade_slugs),
    evidencedPairSlugs: splitConcat(row.evidenced_pair_slugs).map((triple) => {
      const [a = '', b = '', connector = ''] = triple.split(' ');
      return { a, b, connector };
    }),
    vendorSlugs: splitConcat(row.vendor_slugs ?? null),
    integrationPartnerSlugs: splitConcat(row.integration_partner_slugs ?? null),
  };
}

/**
 * Is this a clean "empty stub" (safe to hard-delete), does it carry content a
 * delete would destroy (`blockers` — overridable with `--force`), or is it
 * something this lane must never delete (`refusals` — not overridable)?
 *
 * Blockers are editorial or user content that should normally be re-pointed to the
 * canonical product (the future merge-then-retract tool), not destroyed, plus a live
 * Managed license, whose paid slot the retraction would free (AECI-1350). Refusals
 * are the connector-catalogue mirror, which the sync owns (see the header).
 * Facet links and page_views (both `product_id` and the pair sides) are cosmetic and
 * always cleaned up.
 */
export interface RetractionClassification {
  safe: boolean;
  blockers: string[];
  refusals: string[];
  /** Evidenced pairs the product carries. A refusal unless the operator passed
   *  `--delete-evidenced-pairs`; `--force` does not clear it (AECI-904). */
  evidencedPairRefusal: string | null;
}

export interface ClassifyOptions {
  /** `--delete-evidenced-pairs` was passed. */
  deleteEvidencedPairs?: boolean;
  /** `--withdraw-connector` was passed (AECI-2047). Implies `deleteEvidencedPairs`. */
  withdrawConnector?: boolean;
}

/** The flag that authorises deleting connector-evidenced pairs. */
export const DELETE_EVIDENCED_PAIRS_FLAG = '--delete-evidenced-pairs';

/** The flag that withdraws a connector with the pairs its own vendor holds (AECI-2047). */
export const WITHDRAW_CONNECTOR_FLAG = '--withdraw-connector';

export function describeEvidencedPairs(footprint: RetractFootprint): string {
  return (
    `${footprint.evidencedPairs} connector-evidenced pair(s): ` +
    `${footprint.evidencedPairsAsConnector} as connector, ` +
    `${footprint.evidencedPairsAsA} as endpoint A, ${footprint.evidencedPairsAsB} as endpoint B`
  );
}

export function classifyRetraction(
  footprint: RetractFootprint,
  opts: ClassifyOptions = {},
): RetractionClassification {
  const refusals: string[] = [];
  const withdraw = opts.withdrawConnector ?? false;
  const deletePairs = (opts.deleteEvidencedPairs ?? false) || withdraw;
  // AECI-2047: under `--withdraw-connector` the connector's own held pairs are deleted,
  // not refused. Every other vendor-held pair still refuses.
  const heldPairsRefused =
    footprint.vendorHeldEvidencedPairs - (withdraw ? footprint.vendorHeldOwnConnectorPairs : 0);
  if (footprint.vendorHeldIntegrations > 0)
    refusals.push(
      `${footprint.vendorHeldIntegrations} vendor-held integration(s) — claimed by the owner or created by a vendor (ADR 0035); the vendor retires them, this tool does not delete them`,
    );
  if (heldPairsRefused > 0) {
    const own = withdraw ? 0 : footprint.vendorHeldOwnConnectorPairs;
    refusals.push(
      `${heldPairsRefused} vendor-held connector-evidenced pair(s) — claimed by the owner or created by a vendor (ADR 0035); ${DELETE_EVIDENCED_PAIRS_FLAG} does not cover them, and neither does --force` +
        (own > 0
          ? `. ${own} of them this product delivers and its own vendor holds: ${WITHDRAW_CONNECTOR_FLAG} withdraws the connector with those`
          : ''),
    );
  }
  if (footprint.connectorCatalogs > 0)
    refusals.push(
      `${footprint.connectorCatalogs} connector catalogue(s) — deleting the product would cascade the whole catalogue`,
    );
  if (footprint.stubMappings > 0)
    refusals.push(
      `${footprint.stubMappings} connector stub mapping(s) — unmap upstream and let the connector sync carry it`,
    );
  const blockers: string[] = [];
  if (footprint.integrations > 0)
    blockers.push(`${footprint.integrations} integration(s) (as source/target)`);
  if (footprint.poweredBy > 0)
    blockers.push(`${footprint.poweredBy} integration(s) list it as \`powered_by\``);
  if (footprint.reviews > 0) blockers.push(`${footprint.reviews} review(s)`);
  if (footprint.productVersions > 0)
    blockers.push(`${footprint.productVersions} product version(s)`);
  if (footprint.licensesLive > 0)
    blockers.push(
      `${footprint.licensesLive} live Managed license(s) assigned to it — retracting frees the paid slot; tell the vendor or reassign it first`,
    );
  const evidencedPairRefusal =
    footprint.evidencedPairs > 0 && !deletePairs ? describeEvidencedPairs(footprint) : null;
  return {
    safe: refusals.length === 0 && blockers.length === 0 && evidencedPairRefusal === null,
    blockers,
    refusals,
    evidencedPairRefusal,
  };
}

// ─── Tombstones ──────────────────────────────────────────────────────────────

/** The fixed provenance every tombstone this lane writes carries. */
export const RETRACT_PRODUCT_TOOL_PATH = 'apps/api/scripts/retract-product.ts';
export const RETRACT_PRODUCT_ISSUE = 'AECI-687';

export interface ProductDeleteArgs {
  product: ProductRow;
  footprint: RetractFootprint;
  /** Id of the `product.deleted` row. The per-row tombstones mint their own in SQL. */
  auditId: string;
  /** ISO-8601 UTC, stamped on every tombstone. `audit_log.created_at` is NOT NULL and
   *  its default only runs in application code, so raw SQL must supply it. */
  now: string;
  operator?: string;
  force?: boolean;
  /** `--delete-evidenced-pairs`. Without it the plan carries no pair delete, and the
   *  product DELETE is guarded on no pair existing (AECI-904). */
  deleteEvidencedPairs?: boolean;
  /** `--withdraw-connector` (AECI-2047). Implies `deleteEvidencedPairs`, and lets the
   *  plan delete the pairs this product delivers that its own vendor holds. */
  withdrawConnector?: boolean;
  /*
   * The table and column flags below say whether a later migration's table or columns
   * exist. Each defaults to true, the schema at HEAD. The CLI passes
   * {@link retractSchemaOptions}, read off the Drizzle schema, after
   * {@link buildSchemaPreflightStatements} proved the tier carries them (AECI-2612).
   * A false flag gets a plan that never names the table or column.
   */
  /** AECI-1007: `integration_vendor_links` exists (migration 0045). */
  vendorLinksTable?: boolean;
  /** AECI-1175: `review_responses` exists (migration 0058). */
  reviewResponsesTable?: boolean;
  /** AECI-1613: `review_updates` exists (migration 0108). */
  reviewUpdatesTable?: boolean;
  /** AECI-2343: `product_data_objects` exists (migration 0147). */
  productDataObjectsTable?: boolean;
  /** AECI-929: `page_views` has migration 0067's pair columns. */
  pageViewPairColumns?: boolean;
  /** AECI-1088 review: `integrations` has migration 0044's vendor-held columns. */
  vendorHeldColumns?: boolean;
  /** AECI-1088 review: the same for `connector_evidenced_pairs` and migration 0049. */
  vendorHeldPairColumns?: boolean;
  /** AECI-1192: `audit_log` has migration 0063's columns. Without them the tombstones
   *  never name them. */
  auditVendorColumns?: boolean;
  /** AECI-1092: `integration_field_challenges.evidenced_pair_id` exists (migration 0050). */
  evidencedContestAnchor?: boolean;
  /** AECI-1350: `licenses` exists (migration 0073). */
  licensesTable?: boolean;
  /** AECI-1536: `claim_threads` exists (migration 0100). */
  claimThreadsTable?: boolean;
  /** AECI-2039: `claim_owner_answers` exists (migration 0131). */
  claimOwnerAnswersTable?: boolean;
  /** AECI-2139: `claim_aeci_corrections` exists (migration 0138). */
  claimAeciCorrectionsTable?: boolean;
  /** AECI-2249: the endpoint products to recount and stamp after the product DELETE
   *  ({@link buildEdgeScopeSql}), and the reconciler's `recomputeSql(columns)` with its
   *  `__IDS__` placeholder. Absent or empty adds no statement. */
  recount?: { productIds: readonly string[]; recomputeSql: string };
}

/** The token the plan's first statement raises, through `aeci_abort`, when a vendor-held
 *  row appeared in scope after the footprint check. */
export const RETRACT_VENDOR_HELD_TOKEN = 'retract-product-vendor-held-row-in-scope';

/**
 * Did an `--apply` run fail because the plan's vendor-held sentinel fired?
 *
 * The sentinel calls `aeci_abort` with {@link RETRACT_VENDOR_HELD_TOKEN}, which raises
 * SQLSTATE `AE001` with the token as its message. Only the token counts: another abort,
 * or a connection or credentials failure, is not this one. `error` is what the run threw,
 * or text it printed.
 */
export function isVendorHeldAbort(error: unknown): boolean {
  if (!isAbortError(error, RETRACT_VENDOR_HELD_TOKEN)) return false;
  const text = typeof error === 'string' ? error : errorText(error);
  return text.includes(RETRACT_VENDOR_HELD_TOKEN);
}

/** Every message on an error and its `cause` chain, joined. */
function errorText(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    parts.push(String((current as { message?: unknown }).message ?? ''));
    current = (current as { cause?: unknown }).cause;
  }
  return parts.join('\n');
}

/** What the CLI prints when {@link isVendorHeldAbort} is true, instead of the generic
 *  connection-failure hint. */
export const VENDOR_HELD_ABORT_MESSAGE =
  '✗ Aborted before any write: a vendor-held integration or connector-evidenced pair\n' +
  "  (claimed by its owner, or created by a vendor) entered this product's scope after the\n" +
  '  dry run. Nothing was written to the database, and Algolia and the cache were not\n' +
  '  touched. Re-run without --apply to see it. The owner retires the row, or AECi rules\n' +
  '  on it first (ADR 0035).';

const AUDIT_COLS = `"id","actor_id","actor_type","action","entity_type","entity_id","before_state","metadata","created_at"`;

/**
 * AECI-1192: every tombstone of a retraction is history of the retracted product, so
 * each carries its id in `audit_log.product_id`. No `vendor_id`: the plan deletes the
 * `product_vendors` rows before the product's own tombstone, and an owned product is
 * retracted only with `--force`. Omitted on a tier without migration 0063.
 */
function auditCols(args: ProductDeleteArgs): SQL {
  return raw((args.auditVendorColumns ?? true) ? `${AUDIT_COLS},"product_id"` : AUDIT_COLS);
}
function auditProductVal(args: ProductDeleteArgs): SQL {
  return (args.auditVendorColumns ?? true) ? sql`, ${args.product.id}` : sql``;
}

function metadataJson(args: ProductDeleteArgs, table: string, reason: string): string {
  return JSON.stringify({
    source: 'ops-cli',
    issue: RETRACT_PRODUCT_ISSUE,
    tool: RETRACT_PRODUCT_TOOL_PATH,
    operator: args.operator ?? 'chrisw@thewbsproject.com',
    table,
    reason,
    retracted_product_id: args.product.id,
    retracted_product_slug: args.product.slug,
    force: args.force ?? false,
    delete_evidenced_pairs:
      (args.deleteEvidencedPairs ?? false) || (args.withdrawConnector ?? false),
    // AECI-2047: present only on a withdrawal, never as `false`.
    ...(args.withdrawConnector ? { withdraw_connector: true } : {}),
  });
}

/** One `INSERT … SELECT` that writes a tombstone per row the `FROM`/`WHERE` selects.
 *  Each row mints its own id in SQL ({@link randomUuidV4}). */
function tombstoneSelect(o: {
  args: ProductDeleteArgs;
  action: string;
  entityType: string;
  table: string;
  reason: string;
  beforeState: SQL;
  from: SQL;
}): SQL {
  return sql`INSERT INTO "audit_log" (${auditCols(o.args)}) SELECT ${randomUuidV4()}, NULL, 'system', ${o.action}, ${o.entityType}, "id", ${o.beforeState}, ${metadataJson(o.args, o.table, o.reason)}, ${o.args.now}${auditProductVal(o.args)} ${o.from};`;
}

/** `json_object('col', "col", …)` over the named columns of the selected row. */
function rowJson(cols: readonly string[]): SQL {
  return jsonObject(Object.fromEntries(cols.map((c) => [c, raw(`"${c}"`)])));
}

function productTombstone(args: ProductDeleteArgs, guard: SQL): SQL {
  const f = args.footprint;
  const beforeState = {
    table: 'products',
    row: args.product,
    removed: {
      product_vendors: f.productVendors,
      product_categories: f.productCategories,
      product_audiences: f.productAudiences,
      product_phases: f.productPhases,
      product_trades: f.productTrades,
      product_data_objects: f.productDataObjects,
      product_extensions: f.productExtensions,
      integrations: f.integrations,
      evidenced_pairs: f.evidencedPairs,
      evidenced_pairs_by_role: {
        connector: f.evidencedPairsAsConnector,
        product_a: f.evidencedPairsAsA,
        product_b: f.evidencedPairsAsB,
      },
      reviews: f.reviews,
      // AECI-1175: vendor replies on those reviews.
      review_responses: f.reviewResponses,
      product_versions: f.productVersions,
      // AECI-1007: every per-side link the plan deletes, on endpoint rows and on
      // rows the product no longer sits on.
      vendor_links: f.vendorLinks,
    },
    detached: {
      page_views: f.pageViews,
      // AECI-929: pair-page views whose matching side was NULLed. Kept, not deleted.
      page_view_pairs: f.pageViewPairs,
      powered_by: f.poweredBy,
      // AECI-1350: licenses taken off the product, each with its own audit row.
      licenses_live: f.licensesLive,
      licenses_ended: f.licensesEnded,
    },
  };
  // Gated on the same predicate as the product DELETE, so a row that was not deleted
  // is never tombstoned.
  return sql`INSERT INTO "audit_log" (${auditCols(args)}) SELECT ${args.auditId}, NULL, 'system', 'product.deleted', 'product', ${args.product.id}, ${JSON.stringify(beforeState)}, ${metadataJson(args, 'products', 'retracted')}, ${args.now}${auditProductVal(args)} WHERE ${guard};`;
}

// ─── Licenses (AECI-1350) ────────────────────────────────────────────────────

/** `lib/license.ts`'s `LICENSE_ENTITY_TYPE` and `LICENSE_ACTION.unassigned`. Not
 *  imported: that module pulls in the app's routes and services, and this one only
 *  builds SQL. The spec pins the two against it. */
export const LICENSE_AUDIT_ENTITY_TYPE = 'billing_account';
export const LICENSE_UNASSIGNED_ACTION = 'license.unassigned';

/** The JSON constants `true` and `false`, as nested JSON rather than text. */
const JSON_TRUE = jsonValue(raw(`'true'`));
const JSON_FALSE = jsonValue(raw(`'false'`));

/** A SQLite integer flag as a JSON boolean, the way `JSON.stringify` writes it. */
function jsonBool(col: string): SQL {
  return sql`CASE WHEN ${raw(col)} THEN ${JSON_TRUE} ELSE ${JSON_FALSE} END`;
}

/**
 * `licenseState` in `lib/license.ts`, as SQL over the row aliased `l`. `overrides`
 * replaces a key's value expression, for the after-state.
 */
function licenseStateJson(overrides: Readonly<Record<string, SQL>> = {}): SQL {
  const cols: Array<[string, SQL]> = [
    ['source', raw('l."source"')],
    ['starts_at', raw('l."starts_at"')],
    ['ends_at', raw('l."ends_at"')],
    ['ended_at', raw('l."ended_at"')],
    ['end_reason', raw('l."end_reason"')],
    ['reference', raw('l."reference"')],
    ['stripe_subscription_id', raw('l."stripe_subscription_id"')],
    ['assigned_product_id', raw('l."assigned_product_id"')],
    ['release_at_renewal', jsonBool('l."release_at_renewal"')],
    ['cancel_at_term_end', jsonBool('l."cancel_at_term_end"')],
    ['cancel_reason', raw('l."cancel_reason"')],
  ];
  return jsonObject(Object.fromEntries(cols.map(([k, v]) => [k, overrides[k] ?? v])));
}

/**
 * `licensePlanSnapshot` from `@aeci/shared/entitlements`, as SQL over every license on
 * every billing account of the vendor `vendorExpr`, read BEFORE the plan's license
 * UPDATEs (the plan before the write, as `lib/license.ts` records it). The tier is
 * always `verified`: the vendor holds at least the license being audited, and every
 * license snapshot records that one paid rung. Dates compare as parsed instants
 * ({@link timestampInstant}); an unparseable `ends_at` keeps a license live, as in the
 * TypeScript. A latest ended license ended `revoked` or `banned` reads `revoked`, the
 * snapshot's split (`retract-product.spec.ts` pins the two).
 */
function licensePlanStatusSql(vendorExpr: SQL, now: string): SQL {
  const ofVendor = sql`FROM "licenses" x JOIN "billing_accounts" xb ON xb."id" = x."billing_account_id" WHERE xb."vendor_id" = ${vendorExpr}`;
  const endsAt = timestampInstant(raw('x."ends_at"'));
  const endedAt = timestampInstant(raw('x."ended_at"'));
  const notPastTerm = sql`(x."ends_at" IS NULL OR ${endsAt} IS NULL OR ${endsAt} > ${timestampInstant(now)})`;
  return sql`CASE WHEN EXISTS (SELECT 1 ${ofVendor} AND x."ended_at" IS NULL) THEN CASE WHEN EXISTS (SELECT 1 ${ofVendor} AND x."ended_at" IS NULL AND ${notPastTerm}) THEN 'active' ELSE 'expired' END WHEN (SELECT x."end_reason" ${ofVendor} ORDER BY ${endedAt} IS NULL, ${endedAt} DESC LIMIT 1) IN ('revoked', 'banned') THEN 'revoked' ELSE 'expired' END`;
}

/**
 * One `license.unassigned` row per license the plan takes off the product, in
 * `lib/license.ts`'s shape: filed under the billing account, `metadata.license_id`,
 * `vendor_id`, `product_id`, the plan snapshot, and `before_state` / `after_state` as
 * `licenseState`. `live` picks the live or the ended arm (see the header). Gated on
 * `guard`, the product DELETE's own, so a refused retraction writes none.
 */
function licenseUnassignAudit(args: ProductDeleteArgs, guard: SQL, live: boolean): SQL {
  const p = args.product.id;
  const now = args.now;
  const after = live
    ? licenseStateJson({ assigned_product_id: raw('NULL'), release_at_renewal: JSON_FALSE })
    : licenseStateJson({ assigned_product_id: raw('NULL') });
  const reason = live
    ? 'assigned product retracted; live license unassigned and kept on its billing account'
    : "assigned product retracted; ended license's history pointer set to NULL";
  const metadata = jsonSet(
    JSON.stringify({
      ...JSON.parse(metadataJson(args, 'licenses', reason)),
      // Unassigning never changes whether a license is live, so the mirror cannot move.
      verified_flipped: false,
    }),
    [['$.license_id', raw('l."id"')]],
  );
  const vendorCols = args.auditVendorColumns ?? true;
  const cols = raw(
    `"id","actor_id","actor_type","action","entity_type","entity_id","before_state","after_state","metadata","created_at"` +
      (vendorCols ? `,"vendor_id","product_id","vendor_tier","vendor_entitlement_status"` : ''),
  );
  const vendorVals = vendorCols
    ? sql`, ba."vendor_id", ${p}, 'verified', ${licensePlanStatusSql(raw('ba."vendor_id"'), now)}`
    : sql``;
  const endedIs = raw(live ? 'IS NULL' : 'IS NOT NULL');
  return sql`INSERT INTO "audit_log" (${cols}) SELECT ${randomUuidV4()}, NULL, 'system', ${LICENSE_UNASSIGNED_ACTION}, ${LICENSE_AUDIT_ENTITY_TYPE}, l."billing_account_id", ${licenseStateJson()}, ${after}, ${metadata}, ${now}${vendorVals} FROM "licenses" l JOIN "billing_accounts" ba ON ba."id" = l."billing_account_id" WHERE l."assigned_product_id" = ${p} AND l."ended_at" ${endedIs} AND ${guard};`;
}

/** The license UPDATEs the audit rows above describe. Live: what
 *  `unassignLicenseStatements` writes. Ended: only the pointer, as the FK would. */
function licenseUnassignUpdates(args: ProductDeleteArgs, guard: SQL): SQL[] {
  const p = args.product.id;
  const now = args.now;
  return [
    sql`UPDATE "licenses" SET "assigned_product_id" = NULL, "assigned_at" = NULL, "release_at_renewal" = false, "updated_at" = ${now} WHERE "assigned_product_id" = ${p} AND "ended_at" IS NULL AND ${guard};`,
    sql`UPDATE "licenses" SET "assigned_product_id" = NULL, "updated_at" = ${now} WHERE "assigned_product_id" = ${p} AND "ended_at" IS NOT NULL AND ${guard};`,
  ];
}

// ─── Private row threads (AECI-1536) ─────────────────────────────────────────

/** `lib/claim-thread-lifecycle.ts`'s `THREAD_CLOSED_ACTION` and `THREAD_ENTITY_TYPE`.
 *  Not imported, for the reason {@link LICENSE_AUDIT_ENTITY_TYPE} gives. The spec pins
 *  the two against it. */
export const THREAD_CLOSED_ACTION = 'thread.closed';
export const THREAD_AUDIT_ENTITY_TYPE = 'claim_thread';

/**
 * One `thread.closed` row per OPEN thread on a claim the plan deletes, read before the
 * detach below closes it (§15.7: after-state `{ closedAt, closedReason }`, no message
 * text). `metadata.claimId` names the claim that went and `metadata.closedReason` the
 * reason, the keys every other close writes (`threadCloseStatements`, AECI-1544).
 */
function threadCloseAudit(args: ProductDeleteArgs, claimScope: SQL): SQL {
  const now = args.now;
  const metadata = jsonSet(
    metadataJson(args, 'claim_threads', 'claim deleted with its retracted product'),
    [
      ['$.claimId', raw('t."claim_id"')],
      ['$.closedReason', raw(`'claim_removed'::text`)],
    ],
  );
  const cols = raw(
    `"id","actor_id","actor_type","action","entity_type","entity_id","after_state","metadata","created_at"${
      (args.auditVendorColumns ?? true) ? ',"product_id"' : ''
    }`,
  );
  const after = jsonObject({ closedAt: now, closedReason: raw(`'claim_removed'`) });
  return sql`INSERT INTO "audit_log" (${cols}) SELECT ${randomUuidV4()}, NULL, 'system', ${THREAD_CLOSED_ACTION}, ${THREAD_AUDIT_ENTITY_TYPE}, t."id", ${after}, ${metadata}, ${now}${auditProductVal(args)} FROM "claim_threads" t WHERE t."claim_id" IN (${claimScope}) AND t."closed_at" IS NULL;`;
}

/** `lib/claim-thread-lifecycle.ts`'s close-notice kind and registry id (AECI-1548).
 *  Not imported, for the same reason. The spec pins them. */
export const THREAD_CLOSED_NOTIFICATION_KIND = 'thread_closed';
export const THREAD_CLOSED_NOTIFICATION_ID = 'portal-thread-closed' satisfies PortalNotificationId;
export const NOTIFICATION_SENT_ACTION = 'notification.sent';

/**
 * AECI-1548 (§15.8): the `portal-thread-closed` notice, one `notification.sent` row per
 * company per open thread on a claim the plan deletes, the raw-SQL twin of
 * `threadClosedNoticeStatements`. Read before the detach, while the claim still names
 * the data object. `vendor_id` is the recipient, omitted with the other AECI-1192
 * columns on a tier without them, where the feed reads `metadata.vendorId` instead.
 * No message text.
 */
function threadCloseNotices(
  args: ProductDeleteArgs,
  claimScope: SQL,
  notification: Extract<PortalNotificationId, 'portal-thread-closed'>,
): SQL[] {
  const row = { action: NOTIFICATION_SENT_ACTION, notificationId: notification };
  const now = args.now;
  const withVendor = args.auditVendorColumns ?? true;
  const cols = raw(
    `"id","actor_id","actor_type","action","entity_type","entity_id","metadata","created_at"${
      withVendor ? ',"vendor_id"' : ''
    }`,
  );
  return [
    ['vendor_a_id', 'vendor_b_id'],
    ['vendor_b_id', 'vendor_a_id'],
  ].map(([recipient, other]) => {
    const metadata = jsonObject({
      kind: THREAD_CLOSED_NOTIFICATION_KIND,
      notificationId: row.notificationId,
      vendorId: raw(`t."${recipient}"`),
      otherVendorId: raw(`t."${other}"`),
      otherVendorName: raw(
        `(SELECT v."company_name" FROM "vendors" v WHERE v."id" = t."${other}")`,
      ),
      threadId: raw('t."id"'),
      claimId: raw('t."claim_id"'),
      closedReason: raw(`'claim_removed'`),
      // jsonValue keeps the nested object: SQLite drops the JSON subtype at a subquery
      // boundary, so without it `dataObject` lands as an escaped string.
      dataObject: jsonValue(
        sql`(SELECT ${jsonObject({ slug: raw('d."slug"'), name: raw('d."name"') })} FROM "claims" c JOIN "taxonomy_data_objects" d ON d."id" = c."data_object_id" WHERE c."id" = t."claim_id")`,
      ),
    });
    const recipientVal = withVendor ? sql`, ${raw(`t."${recipient}"`)}` : sql``;
    return sql`INSERT INTO "audit_log" (${cols}) SELECT ${randomUuidV4()}, NULL, 'system', ${row.action}, ${THREAD_AUDIT_ENTITY_TYPE}, t."id", ${metadata}, ${now}${recipientVal} FROM "claim_threads" t WHERE t."claim_id" IN (${claimScope}) AND t."closed_at" IS NULL;`;
  });
}

/**
 * The detach itself, before the claims DELETE: `claim_id` NULLed, `anchor_snapshot`
 * written from the claim while it still exists, and an open thread closed
 * `claim_removed`. SQLite evaluates every SET expression against the row as it was, so
 * the snapshot subquery still sees the claim id. A closed thread keeps its reason and
 * close time (both `coalesce`, so the CHECK that pairs them always holds), and an
 * existing snapshot is kept.
 */
function threadDetachUpdate(args: ProductDeleteArgs, claimScope: SQL): SQL {
  const snapshot = jsonObject({
    anchorId: raw('c."anchor_id"'),
    dataObjectId: raw('c."data_object_id"'),
  });
  return sql`UPDATE "claim_threads" SET "claim_id" = NULL, "anchor_snapshot" = coalesce("anchor_snapshot", (SELECT ${snapshot} FROM "claims" c WHERE c."id" = "claim_threads"."claim_id")), "closed_at" = coalesce("closed_at", ${args.now}), "closed_reason" = coalesce("closed_reason", 'claim_removed') WHERE "claim_id" IN (${claimScope});`;
}

/**
 * The `vendors.updated_at` value the retract lanes write (AECI-2193). Two rules keep the
 * 08:00 watermark sync from missing it:
 *   - **The database clock, at the write.** A timestamp taken in the CLI before the
 *     batch commits can fall at or before a sync's cutoff while the row is still
 *     invisible to that sync's read. The sync then advances past it and never reads it.
 *     {@link isoTimestampNow} is the commit's own time, so a row the sync could not see
 *     is newer than its cutoff and lands in the next window.
 *   - **Never at or behind the stored `vendors` watermark.** One millisecond past it
 *     when it is ahead of the clock, because the window is `updated_at > watermark`.
 * Same ISO-8601 millisecond `Z` form as `toISOString()`, so text order is time order.
 * The retraction consumer (`scripts/ops/2026-09-retraction-consumer/consume.mjs`) cannot
 * import this module and carries the same text; `retract-product.spec.ts` pins the copy.
 */
export const VENDOR_FRESHNESS_STAMP_SQL = renderSqlText(freshnessStamp('vendors'));

/**
 * The `products.updated_at` twin of {@link VENDOR_FRESHNESS_STAMP_SQL} (AECI-2249). The
 * same two rules, against the `$.products` field of the same watermark row. The retract
 * writes it on every product whose `integration_count` it recomputes.
 */
export const PRODUCT_FRESHNESS_STAMP_SQL = renderSqlText(freshnessStamp('products'));

/** The watermark-safe freshness stamp for one sync entity. Both exported constants are
 *  built here, so the two rules cannot drift apart. */
function freshnessStamp(entity: 'vendors' | 'products'): SQL {
  const pastWatermark = isoTimestampShift(
    jsonExtract(raw('sc."value"'), `$.${entity}`),
    '+0.001 seconds',
  );
  return scalarMax(
    isoTimestampNow(),
    sql`coalesce((SELECT ${pastWatermark} FROM "stats_cache" sc WHERE sc."key" = 'algolia_sync_watermark'), '')`,
  );
}

/**
 * One `${col} IN (…)` predicate per endpoint column of an edge the plan deletes or
 * detaches: both endpoints of each endpoint integration and of each surviving
 * `powered_by` row, and, when pairs are deleted, both endpoints and the connector of
 * each pair. The vendor reach stamp and the edge-scope read share it, so the vendors
 * stamped and the products recounted are the same set.
 */
function edgeEndpointPredicates(col: SQL, p: SQL, opts: { includePairs: boolean }): SQL[] {
  const s = scopes(p, opts);
  const edgeScope = sql`SELECT "id" FROM "integrations" WHERE "id" IN (${s.integrations}) OR (${s.poweredOnly})`;
  return [
    sql`${col} IN (SELECT "source_product_id" FROM "integrations" WHERE "id" IN (${edgeScope}))`,
    sql`${col} IN (SELECT "target_product_id" FROM "integrations" WHERE "id" IN (${edgeScope}))`,
    ...(opts.includePairs
      ? ['product_a_id', 'product_b_id', 'connector_product_id'].map(
          (c) =>
            sql`${col} IN (SELECT ${raw(`"${c}"`)} FROM "connector_evidenced_pairs" WHERE "id" IN (${s.pairs}))`,
        )
      : []),
  ];
}

/**
 * AECI-2193: stamp `vendors.updated_at` on every vendor whose search record the
 * retract changes, so the 08:00 watermark sync re-indexes it. A vendor's
 * `integration_count` is its reach (`vendorReachCountSql`, AECI-1897): every live edge
 * that touches any of its products. Deleting an edge moves the count of the vendors
 * at BOTH ends, and of a pair's connector, not only the retracted product's vendor.
 *
 * The scope is the retracted product plus every product on an edge the plan deletes
 * or detaches: both endpoints of each integration, both endpoints of each surviving
 * `powered_by` row, and both endpoints and the connector of each pair when pairs are
 * deleted. Reach does not count `powered_by`, but liveness reads it: a row powered by
 * a hidden product is not live, and detaching it makes it live again. It runs before
 * any delete, while `product_vendors` and the edges still exist. An extra stamp costs
 * one record rewrite, so a retired edge in scope is not filtered out.
 *
 * A by-id `syncIndexTargets` push is not possible here: this plan runs through
 * `wrangler d1 execute`, with no Drizzle handle. No `audit_log` row: the stamp is a
 * freshness bump, like the retraction consumer's `products.updated_at` bump, and the
 * tombstones in this batch already record the change.
 *
 * `productId` is bound, and written in as an escaped literal (AECI-2612). Before, it
 * took a quoted literal as SQL text.
 */
export function vendorReachStampSql(productId: string, opts: { includePairs: boolean }): string {
  return renderSqlText(vendorReachStamp(productParam(productId), opts));
}

function vendorReachStamp(p: SQL, opts: { includePairs: boolean }): SQL {
  return sql`UPDATE "vendors" SET "updated_at" = ${freshnessStamp('vendors')} WHERE "id" IN (${vendorReachScopeSql(p, opts)});`;
}

/**
 * The vendor ids whose reach the retract moves: every vendor of the retracted product
 * or of a product on an edge the plan deletes or detaches. The reach stamp writes them
 * and the footprint reads their slugs for the `vendor:` purge (AECI-2221), so the
 * vendors re-indexed and the vendor pages purged are the same set.
 */
function vendorReachScopeSql(p: SQL, opts: { includePairs: boolean }): SQL {
  const col = raw('pv."product_id"');
  const touched = [sql`${col} = ${p}`, ...edgeEndpointPredicates(col, p, opts)];
  return sql`SELECT pv."vendor_id" FROM "product_vendors" pv WHERE ${sql.join(touched, sql` OR `)}`;
}

/**
 * AECI-2249: what the delete is about to remove from search and whose counts it moves.
 * One row per id, with a `kind`:
 *   - `integration`: each endpoint integration the plan deletes;
 *   - `pair`: each connector-evidenced pair it deletes, when pairs are in scope;
 *   - `product`: each OTHER product on an edge it deletes or detaches. The same set the
 *     vendor reach stamp reads ({@link edgeEndpointPredicates}), less the retracted one.
 * The CLI runs it on `--apply` only, after the safety gate and before the delete. Its
 * integration and pair ids are de-indexed from `<env>_integrations`, and its product ids
 * feed {@link ProductDeleteArgs.recount}. Three compound terms, under D1's cap of five.
 */
export function buildEdgeScopeSql(id: string, opts: { includePairs: boolean }): string {
  const p = productParam(id);
  const s = scopes(p, opts);
  const terms = [
    sql`SELECT 'integration' AS kind, "id" AS id FROM "integrations" WHERE "id" IN (${s.integrations})`,
    ...(opts.includePairs
      ? [
          sql`SELECT 'pair' AS kind, "id" AS id FROM "connector_evidenced_pairs" WHERE "id" IN (${s.pairs})`,
        ]
      : []),
    sql`SELECT 'product' AS kind, "id" AS id FROM "products" WHERE "id" <> ${p} AND (${sql.join(edgeEndpointPredicates(raw('"id"'), p, opts), sql` OR `)})`,
  ];
  return renderSqlText(sql`${sql.join(terms, sql` UNION ALL `)} ORDER BY kind, id;`);
}

/** One row of {@link buildEdgeScopeSql}. */
export interface EdgeScopeRow {
  kind: 'integration' | 'pair' | 'product';
  id: string;
}

/** The edge scope, split by kind. */
export interface EdgeScope {
  integrationIds: string[];
  pairIds: string[];
  /** Products whose `integration_count` the delete recomputes and whose `updated_at` it
   *  stamps. Never the retracted product. */
  recountProductIds: string[];
}

export function parseEdgeScope(rows: readonly EdgeScopeRow[]): EdgeScope {
  const of = (kind: EdgeScopeRow['kind']) => [
    ...new Set(rows.filter((r) => r.kind === kind).map((r) => r.id)),
  ];
  return {
    integrationIds: of('integration'),
    pairIds: of('pair'),
    recountProductIds: of('product'),
  };
}

/**
 * AECI-2249: recompute `integration_count` on the endpoint products and stamp their
 * `updated_at`, after the product DELETE, so the 08:00 watermark sync rewrites each
 * search record. `recomputeSql` is the reconciler's `--fix` statement, passed in by the
 * CLI (lockstep sites 2 and 3, `count-lockstep.spec.ts`), so this module carries no
 * count expression of its own. It recomputes the review aggregates too, which a retract
 * cannot move. A derived write (ADR 0022), so no audit row. Not guarded: the edge
 * deletes before it are not guarded either, so the counts follow what was written.
 * AECI-2299: the reconciler's `--fix` runs these same two statements on the products
 * it repairs, so a count repair refreshes search the same way.
 */
export function recountStatements(recount: ProductDeleteArgs['recount']): string[] {
  if (!recount || recount.productIds.length === 0) return [];
  const ids = sql.join(
    recount.productIds.map((id) => sql`${id}`),
    sql`, `,
  );
  const idsText = renderSqlText(ids);
  return [
    recount.recomputeSql.replace('__IDS__', () => idsText),
    renderSqlText(
      sql`UPDATE "products" SET "updated_at" = ${freshnessStamp('products')} WHERE "id" IN (${ids});`,
    ),
  ];
}

// ─── The delete plan ─────────────────────────────────────────────────────────

/**
 * Ordered statements to remove the product and everything that hangs off it, with
 * every tombstone in the same batch. Order is:
 *   0. the vendor-held sentinel, then the vendor reach stamp ({@link vendorReachStampSql});
 *   1. per-row tombstones (INSERT … SELECT — the rows must still exist);
 *   2. deletes and SET NULLs, children before parents;
 *   3. the product's own tombstone, then the product row;
 *   4. with `recount`, the endpoint recount and `products.updated_at` stamp (AECI-2249).
 * Statements against empty tables are harmless no-ops, so the clean-stub case runs
 * the same list. The product DELETE and its tombstone both carry a guard that is
 * false while a connector catalogue or stub mapping still points at the product, so a
 * refusal the CLI already checked cannot be undone by a row that appeared since. The
 * license audit rows and UPDATEs carry the same guard (AECI-1350).
 *
 * Every statement is a Drizzle `sql` template, rendered to text by `renderSqlText`
 * (AECI-2612): the product id and every other value is a bound parameter written in as
 * an escaped literal, and every SQLite-only construct comes from `db/dialect.ts`.
 */
export function buildDeleteStatements(args: ProductDeleteArgs): string[] {
  return buildDeletePlan(args).map((q) => (typeof q === 'string' ? q : renderSqlText(q)));
}

function buildDeletePlan(args: ProductDeleteArgs): Array<SQL | string> {
  const p = productParam(args.product.id);
  const withdraw = args.withdrawConnector ?? false;
  const withPairs = (args.deleteEvidencedPairs ?? false) || withdraw;
  const s = scopes(p, { includePairs: withPairs });
  const claimCount = (col: string) =>
    sql`(SELECT count(*) FROM "claims" c WHERE c.${raw(`"${col}"`)} = t."id")`;
  const attestationCount = (col: string) =>
    sql`(SELECT count(*) FROM "attestations" a JOIN "claims" c ON c."id" = a."claim_id" WHERE c.${raw(`"${col}"`)} = t."id")`;
  const vendorLinksTable = args.vendorLinksTable ?? true;
  const reviewResponsesTable = args.reviewResponsesTable ?? true;
  const reviewUpdatesTable = args.reviewUpdatesTable ?? true;
  const licensesTable = args.licensesTable ?? true;
  const claimThreadsTable = args.claimThreadsTable ?? true;
  const claimOwnerAnswersTable = args.claimOwnerAnswersTable ?? true;
  const claimAeciCorrectionsTable = args.claimAeciCorrectionsTable ?? true;
  const pageViewPairColumns = args.pageViewPairColumns ?? true;
  const productDataObjectsTable = args.productDataObjectsTable ?? true;
  // AECI-1088 review: the vendor-held refusal, re-checked at write time. The CLI
  // refused on the footprint, but a claim can land between that read and `--apply`.
  // Every edge the plan deletes (or detaches, for `powered_by`) is in scope, pairs
  // included, since with `--delete-evidenced-pairs` they are deleted and without it
  // they block the product DELETE anyway. Each arm needs its table's columns.
  const heldIntegrations =
    (args.vendorHeldColumns ?? true)
      ? sql`SELECT 1 FROM "integrations" WHERE ("id" IN (${s.integrations}) OR ${s.poweredOnly}) AND ("claimed_at" IS NOT NULL OR "origin" = 'vendor')`
      : null;
  // AECI-2047: a withdrawal deletes the pairs this product delivers that its own vendor
  // holds, so those alone leave the check. Any other held pair still aborts the run.
  const heldPairs =
    (args.vendorHeldPairColumns ?? true)
      ? sql`SELECT 1 FROM "connector_evidenced_pairs" WHERE "id" IN (${s.pairs}) AND ("claimed_at" IS NOT NULL OR "origin" = 'vendor')${
          withdraw ? sql` AND NOT (${ownConnectorHeldPairSql(p)})` : sql``
        }`
      : null;
  const heldChecks = [heldIntegrations, heldPairs].filter((q): q is SQL => q !== null);
  const evidencedContests = args.evidencedContestAnchor ?? true;
  const refusalGuard = sql.join(
    [
      sql`NOT EXISTS (SELECT 1 FROM "connector_catalogs" WHERE "connector_product_id" = ${p})`,
      sql`NOT EXISTS (SELECT 1 FROM "connector_stub_mappings" WHERE "product_id" = ${p})`,
      // Without the flag a pair must block the product DELETE, never cascade off it.
      ...(withPairs ? [] : [sql`NOT EXISTS (${s.pairs})`]),
      ...heldChecks.map((q) => sql`NOT EXISTS (${q})`),
    ],
    sql` AND `,
  );
  // A guard on the product DELETE alone would come too late: the edge, claim and
  // attestation DELETEs run before it. So the plan OPENS with a statement that raises
  // when a vendor-held row is in scope. It errors before any write runs, whether the
  // execute is atomic or not, and the CLI reports the failure.
  const vendorHeldSentinel = heldChecks.length
    ? [
        sql`SELECT CASE WHEN ${sql.join(
          heldChecks.map((q) => sql`EXISTS (${q})`),
          sql` OR `,
        )} THEN ${abortExpr(RETRACT_VENDOR_HELD_TOKEN, { inline: true })} END;`,
      ]
    : [];

  // AECI-2047: a withdrawal may delete a held pair, so its tombstone records the hold.
  const pairRowCols = [
    'id',
    'name',
    'connector_product_id',
    'product_a_id',
    'product_b_id',
    'mechanism_name',
    'direction',
    'created_at',
    ...(withdraw && (args.vendorHeldPairColumns ?? true)
      ? ['built_by_vendor_id', 'claimed_at', 'origin', 'retired_at']
      : []),
  ];
  const pairTombstone = tombstoneSelect({
    args,
    action: 'integration.deleted',
    entityType: 'integration',
    table: 'connector_evidenced_pairs',
    reason: withdraw ? 'connector product withdrawn' : 'connector or endpoint product retracted',
    beforeState: jsonObject({
      table: 'connector_evidenced_pairs',
      row: rowJson(pairRowCols),
      cascade: jsonObject({
        claims: claimCount('connector_evidenced_pair_id'),
        attestations: attestationCount('connector_evidenced_pair_id'),
        ...(evidencedContests
          ? {
              field_challenges: sql`(SELECT count(*) FROM "integration_field_challenges" f WHERE f."evidenced_pair_id" = t."id")`,
            }
          : {}),
      }),
    }),
    from: sql`FROM "connector_evidenced_pairs" t WHERE t."id" IN (${s.pairs})`,
  });

  return [
    // 0. Abort before anything runs if a vendor-held row entered scope (AECI-1088).
    ...vendorHeldSentinel,
    // 0a. AECI-2193: stamp the vendors whose reach moves, while the edges still exist.
    vendorReachStamp(p, { includePairs: withPairs }),
    // 1. Per-row tombstones, before anything they describe is gone.
    tombstoneSelect({
      args,
      action: 'integration.deleted',
      entityType: 'integration',
      table: 'integrations',
      reason: 'endpoint product retracted',
      beforeState: jsonObject({
        table: 'integrations',
        row: rowJson([
          'id',
          'name',
          'source_product_id',
          'target_product_id',
          'mechanism_kind',
          'mechanism_name',
          'direction',
          'powered_by_product_id',
          'created_at',
        ]),
        cascade: jsonObject({
          claims: claimCount('integration_id'),
          attestations: attestationCount('integration_id'),
          field_challenges: sql`(SELECT count(*) FROM "integration_field_challenges" f WHERE f."integration_id" = t."id")`,
          ...(vendorLinksTable
            ? {
                vendor_links: sql`(SELECT count(*) FROM "integration_vendor_links" l WHERE l."integration_id" = t."id")`,
              }
            : {}),
        }),
      }),
      from: sql`FROM "integrations" t WHERE t."id" IN (${s.integrations})`,
    }),
    ...(withPairs ? [pairTombstone] : []),
    tombstoneSelect({
      args,
      action: 'integration.updated',
      entityType: 'integration',
      table: 'integrations',
      reason: 'powered_by product retracted; powered_by_product_id set to NULL',
      beforeState: jsonObject({ powered_by_product_id: raw('"powered_by_product_id"') }),
      from: sql`FROM "integrations" WHERE ${s.poweredOnly}`,
    }),
    tombstoneSelect({
      args,
      action: 'review.deleted',
      entityType: 'review',
      table: 'reviews',
      reason: 'product retracted',
      // Deliberately not the body or the reviewer's firm: `audit_log` is kept
      // indefinitely (§26.6) and survives erasure (§26.7).
      // AECI-1175: the reply count rides on the review's tombstone, as the contests
      // do on an integration's. No reply body: the same retention reason.
      // AECI-1613: the reviewer-update count rides beside it. No update body.
      beforeState: jsonObject({
        table: 'reviews',
        row: rowJson([
          'id',
          'product_id',
          'reviewer_id',
          'status',
          'rating_overall',
          'rating_onboarding',
          'created_at',
        ]),
        ...(reviewResponsesTable || reviewUpdatesTable
          ? {
              cascade: jsonObject({
                ...(reviewResponsesTable
                  ? {
                      review_responses: sql`(SELECT count(*) FROM "review_responses" r WHERE r."review_id" = t."id")`,
                    }
                  : {}),
                ...(reviewUpdatesTable
                  ? {
                      review_updates: sql`(SELECT count(*) FROM "review_updates" u WHERE u."review_id" = t."id")`,
                    }
                  : {}),
              }),
            }
          : {}),
      }),
      from: sql`FROM "reviews" t WHERE t."product_id" = ${p}`,
    }),
    tombstoneSelect({
      args,
      action: 'product_version.deleted',
      entityType: 'product_version',
      table: 'product_versions',
      reason: 'product retracted',
      beforeState: jsonObject({
        table: 'product_versions',
        row: rowJson([
          'id',
          'product_id',
          'label',
          'released_at',
          'sunset_at',
          'sort_key',
          'created_at',
        ]),
      }),
      from: sql`FROM "product_versions" WHERE "product_id" = ${p}`,
    }),
    // AECI-1350: one `license.unassigned` per license on the product, read before the
    // UPDATEs below. Guarded on the product DELETE's predicate, which no statement in
    // between can change (the sentinel already aborted on a vendor-held row, and the
    // catalogue, mapping and unflagged pair tables are never written here).
    ...(licensesTable
      ? [
          licenseUnassignAudit(args, refusalGuard, true),
          licenseUnassignAudit(args, refusalGuard, false),
        ]
      : []),
    // AECI-1536: one `thread.closed` per open thread on a claim about to go.
    ...(claimThreadsTable ? [threadCloseAudit(args, s.claims)] : []),
    // AECI-1548: both companies hear of the close, while the claim still names the row.
    ...(claimThreadsTable ? threadCloseNotices(args, s.claims, THREAD_CLOSED_NOTIFICATION_ID) : []),

    // 2. Children before parents, explicitly: attestations → claims → edges. Never
    //    left to the FK cascade, which is two levels deep here (ADR 0018).
    sql`DELETE FROM "attestations" WHERE "claim_id" IN (${s.claims});`,
    // AECI-2039: the owner's answers, the other child of `claims`.
    ...(claimOwnerAnswersTable
      ? [sql`DELETE FROM "claim_owner_answers" WHERE "claim_id" IN (${s.claims});`]
      : []),
    // AECI-2139: AECi's corrections, the third child of `claims`. Both FKs: the
    // corrected claim and the replacement are on the same row, so both are in scope.
    ...(claimAeciCorrectionsTable
      ? [
          sql`DELETE FROM "claim_aeci_corrections" WHERE "claim_id" IN (${s.claims}) OR "replacement_claim_id" IN (${s.claims});`,
        ]
      : []),
    // AECI-1536: the thread survives its claim, detached and closed (§15.10).
    ...(claimThreadsTable ? [threadDetachUpdate(args, s.claims)] : []),
    sql`DELETE FROM "claims" WHERE "id" IN (${s.claims});`,
    sql`DELETE FROM "integration_field_challenges" WHERE "integration_id" IN (${s.integrations});`,
    // AECI-1092: contests on the pairs about to go, explicitly and before them.
    ...(withPairs && evidencedContests
      ? [sql`DELETE FROM "integration_field_challenges" WHERE "evidenced_pair_id" IN (${s.pairs});`]
      : []),
    ...(vendorLinksTable
      ? [
          sql`DELETE FROM "integration_vendor_links" WHERE "integration_id" IN (${s.integrations});`,
          // `product_id` has no FK, so a link naming this product on a row it no
          // longer sits on (left by an endpoint re-point) would otherwise outlive
          // the product it speaks for.
          sql`DELETE FROM "integration_vendor_links" WHERE "product_id" = ${p};`,
        ]
      : []),
    // NULL the no-action `powered_by` ref before deleting the product it points at.
    sql`UPDATE "integrations" SET "powered_by_product_id" = NULL WHERE "powered_by_product_id" = ${p};`,
    sql`DELETE FROM "integrations" WHERE "id" IN (${s.integrations});`,
    ...(withPairs
      ? [sql`DELETE FROM "connector_evidenced_pairs" WHERE "id" IN (${s.pairs});`]
      : []),
    // Version refs on surviving attestations are detached, never deleted with them.
    sql`UPDATE "attestations" SET "introduced_version_id" = NULL WHERE "introduced_version_id" IN (${s.versions});`,
    sql`UPDATE "attestations" SET "deprecated_version_id" = NULL WHERE "deprecated_version_id" IN (${s.versions});`,
    sql`DELETE FROM "product_versions" WHERE "product_id" = ${p};`,
    // AECI-1175: vendor replies before their reviews, explicitly, never by cascade.
    ...(reviewResponsesTable
      ? [
          sql`DELETE FROM "review_responses" WHERE "review_id" IN (SELECT "id" FROM "reviews" WHERE "product_id" = ${p});`,
        ]
      : []),
    // AECI-1613: reviewer updates before their reviews, explicitly, never by cascade.
    ...(reviewUpdatesTable
      ? [
          sql`DELETE FROM "review_updates" WHERE "review_id" IN (SELECT "id" FROM "reviews" WHERE "product_id" = ${p});`,
        ]
      : []),
    sql`DELETE FROM "reviews" WHERE "product_id" = ${p};`,
    // page_views is log-class traffic history: detach, never delete (the no-action FK
    // would otherwise block the product DELETE).
    sql`UPDATE "page_views" SET "product_id" = NULL WHERE "product_id" = ${p};`,
    // AECI-929: the same for either pair side. Only the side that names this product
    // is NULLed, so the row survives and the other endpoint keeps the view (§13 D25).
    // Both FKs are no-action, so these must also run before the product DELETE.
    ...(pageViewPairColumns
      ? [
          sql`UPDATE "page_views" SET "pair_product_a_id" = NULL WHERE "pair_product_a_id" = ${p};`,
          sql`UPDATE "page_views" SET "pair_product_b_id" = NULL WHERE "pair_product_b_id" = ${p};`,
        ]
      : []),
    // Facets.
    sql`DELETE FROM "product_categories" WHERE "product_id" = ${p};`,
    sql`DELETE FROM "product_audiences" WHERE "product_id" = ${p};`,
    sql`DELETE FROM "product_phases" WHERE "product_id" = ${p};`,
    sql`DELETE FROM "product_trades" WHERE "product_id" = ${p};`,
    // AECI-2343: a module's or platform's data list goes with the product.
    ...(productDataObjectsTable
      ? [sql`DELETE FROM "product_data_objects" WHERE "product_id" = ${p};`]
      : []),
    sql`DELETE FROM "product_vendors" WHERE "product_id" = ${p};`,
    sql`DELETE FROM "product_extensions" WHERE "product_id" = ${p} OR "host_product_id" = ${p};`,
    // AECI-1350: take every license off the product explicitly, never by the FK's SET
    // NULL, so each change has the audit row written in step 1.
    ...(licensesTable ? licenseUnassignUpdates(args, refusalGuard) : []),

    // 3. The product's tombstone, then the product itself.
    productTombstone(
      args,
      sql`EXISTS (SELECT 1 FROM "products" WHERE "id" = ${p}) AND ${refusalGuard}`,
    ),
    sql`DELETE FROM "products" WHERE "id" = ${p} AND ${refusalGuard};`,
    // 4. AECI-2249: the endpoints' counts, now that every edge is gone.
    ...recountStatements(args.recount),
  ];
}

/**
 * AECI-2257: the stored taxonomy term counts, recomputed over the catalog as the delete
 * plan leaves it. The CLI appends these after {@link buildDeleteStatements} in the same
 * execute, when the schema carries migration 0143's stored counts
 * (`taxonomyStoredCounts` in {@link retractSchemaOptions}). Kept
 * out of the plan itself so the plan still ends with the product row.
 */
export function taxonomyRecountStatements(): string[] {
  return TAXONOMY_COUNT_RECOMPUTE_SQL.map((q) => `${q};`);
}

/**
 * Cache-Tags to purge so no edge-cached page keeps rendering the deleted product.
 * Each deleted connector-evidenced pair also purges its pair page
 * (`pair:{min}__{max}`, via `pairCacheTag` so the order matches the SSR tag) and
 * `product:` for its two endpoints and its connector, whose pages list the pair
 * (AECI-904). Those are pages of OTHER products when the retracted one is the
 * connector, which is why the footprint carries their slugs.
 * Matches the tags the SSR responses actually set (`apps/web/src/server/cache-tags.ts`):
 * the product detail page (`product:<slug>`), the products index (`index:products`),
 * and each browse page the product appeared on (`category|audience|phase|trade:<slug>`,
 * plus `index:trades` when it carried any trade — `CACHE_STRATEGY.md`).
 * AECI-2343: `product:` for the other endpoint of every deleted `integrations` row, and
 * that row's pair page (`STAGE_1_5_SPEC.md` §14.12(b), both endpoint tags per writer).
 * AECI-2221: `vendor:` for every vendor in the AECI-2193 reach-stamp scope, because
 * each of their pages shows an integration count the retract moves, and the
 * retracted product's own vendor lists the product.
 */
export function buildCacheTagsForProduct(slug: string, footprint: RetractFootprint): string[] {
  const tags = [`product:${slug}`, 'index:products'];
  for (const s of footprint.categorySlugs) tags.push(`category:${s}`);
  for (const s of footprint.audienceSlugs) tags.push(`audience:${s}`);
  for (const s of footprint.phaseSlugs) tags.push(`phase:${s}`);
  for (const s of footprint.tradeSlugs) tags.push(`trade:${s}`);
  if (footprint.tradeSlugs.length > 0) tags.push('index:trades');
  for (const pair of footprint.evidencedPairSlugs) {
    tags.push(pairCacheTag(pair.a, pair.b));
    tags.push(`product:${pair.a}`, `product:${pair.b}`, `product:${pair.connector}`);
  }
  for (const s of footprint.vendorSlugs) tags.push(`vendor:${s}`);
  // AECI-2343 (`STAGE_1_5_SPEC.md` §14.12(b)): both endpoints of every deleted
  // integration, and its pair page. The other endpoint's page lists the row, and a
  // module page shows a platform's rows through the platform's family tags.
  for (const partner of footprint.integrationPartnerSlugs) {
    tags.push(`product:${partner}`, pairCacheTag(slug, partner));
  }
  return [...new Set(tags)];
}

/** Human-readable footprint block for the dry-run / pre-apply report. */
export function formatFootprintReport(product: ProductRow, footprint: RetractFootprint): string {
  const rows: Array<[string, number]> = [
    ['connector catalogues (REFUSE)', footprint.connectorCatalogs],
    ['connector stub mappings (REFUSE)', footprint.stubMappings],
    ['integrations (source/target)', footprint.integrations],
    ['integrations powered_by (NULLed)', footprint.poweredBy],
    ['connector-evidenced pairs (FLAG)', footprint.evidencedPairs],
    ['  as connector', footprint.evidencedPairsAsConnector],
    ['  as endpoint A', footprint.evidencedPairsAsA],
    ['  as endpoint B', footprint.evidencedPairsAsB],
    ['  vendor-held (REFUSE)', footprint.vendorHeldEvidencedPairs],
    ['    its own vendor holds (WITHDRAW)', footprint.vendorHeldOwnConnectorPairs],
    ['claims', footprint.claims],
    ['attestations', footprint.attestations],
    ['field contests', footprint.fieldChallenges],
    ['per-side vendor links', footprint.vendorLinks],
    ['reviews', footprint.reviews],
    ['  vendor replies on them', footprint.reviewResponses],
    ['product_versions', footprint.productVersions],
    ['page_views (NULLed, kept)', footprint.pageViews],
    ['page_views pair side (NULLed, kept)', footprint.pageViewPairs],
    ['live licenses (unassigned, kept)', footprint.licensesLive],
    ['ended licenses (unassigned, kept)', footprint.licensesEnded],
    ['product_vendors', footprint.productVendors],
    ['product_categories', footprint.productCategories],
    ['product_audiences', footprint.productAudiences],
    ['product_phases', footprint.productPhases],
    ['product_trades', footprint.productTrades],
    ['product_data_objects', footprint.productDataObjects],
    ['product_extensions', footprint.productExtensions],
  ];
  const lines = [
    `Product:  ${product.name}  (slug: ${product.slug})`,
    `Id:       ${product.id}`,
    `Status:   ${product.promotion_status}`,
    '',
    'Footprint (rows that will be removed / detached):',
    ...rows.map(([label, n]) => `  ${n === 0 ? ' ' : '•'} ${label.padEnd(34)} ${n}`),
  ];
  return lines.join('\n');
}
