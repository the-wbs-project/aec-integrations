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
 * WHAT POINTS AT `products` (the latest migration snapshot, `apps/api/migrations/meta/0073_snapshot.json` today).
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
 * named only where it exists (`licensesTable`, probed by {@link LICENSES_TABLE_SQL}),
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
 * (`claimThreadsTable`, probed by {@link CLAIM_THREADS_TABLE_SQL}): migration 0100
 * reaches each tier at its next deploy.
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

import { abortExprText } from '../db/batch';
import { pairCacheTag } from '../routes/promote-pair';
import type { PortalNotificationId } from './notifications/registry';

/** SQLite string-literal escape: double any single quote. Ids/slugs are the only
 *  interpolated values and are matched against `products` rows, but escape anyway
 *  so a slug with an apostrophe can't break (or inject) the statement. */
export function escapeSqlLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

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
  // same batch, behind a table probe (`claimThreadsTable`). See the header.
  'claim_threads.claim_id': 'detach',
  'attestations.introduced_version_id': 'detach',
  'attestations.deprecated_version_id': 'detach',
};

/** How the operator named the product to retract: by slug (usual) or raw id. */
export type RetractTarget = { slug: string } | { id: string };

/** Column of `products` a target resolves against, quoted-escaped literal value. */
function targetPredicate(target: RetractTarget): string {
  return 'slug' in target
    ? `"slug" = '${escapeSqlLiteral(target.slug)}'`
    : `"id" = '${escapeSqlLiteral(target.id)}'`;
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
  return `SELECT "id", "slug", "name", "promotion_status" FROM "products" WHERE ${targetPredicate(
    target,
  )} LIMIT 1;`;
}

/** Subqueries shared by the footprint read and the delete plan, so the two can never
 *  disagree about which rows "belong to" the product. `includePairs: false` is the
 *  delete plan without `--delete-evidenced-pairs`: the claims on a pair are then out of
 *  scope, so a pair that appeared after the check keeps its curation data. */
function scopes(p: string, opts: { includePairs: boolean } = { includePairs: true }) {
  const integrations = `SELECT "id" FROM "integrations" WHERE "source_product_id" = ${p} OR "target_product_id" = ${p}`;
  const pairs = `SELECT "id" FROM "connector_evidenced_pairs" WHERE "connector_product_id" = ${p} OR "product_a_id" = ${p} OR "product_b_id" = ${p}`;
  const claims = opts.includePairs
    ? `SELECT "id" FROM "claims" WHERE "integration_id" IN (${integrations}) OR "connector_evidenced_pair_id" IN (${pairs})`
    : `SELECT "id" FROM "claims" WHERE "integration_id" IN (${integrations})`;
  const versions = `SELECT "id" FROM "product_versions" WHERE "product_id" = ${p}`;
  // A `powered_by` row that is ALSO an endpoint integration is deleted, not detached,
  // so it gets the `integration.deleted` tombstone and not a second one.
  const poweredOnly = `"powered_by_product_id" = ${p} AND "source_product_id" <> ${p} AND "target_product_id" <> ${p}`;
  return { integrations, pairs, claims, versions, poweredOnly };
}

/**
 * One-row footprint: every table that references the product, plus the taxonomy
 * slugs needed to build the cache-tag purge set. All scalar subqueries in a single
 * SELECT (not a compound UNION — D1 caps compound-SELECT terms low). The escaped
 * product id is interpolated as a quoted literal into every subquery.
 */
/**
 * Does this `CREATE TABLE` text (from `sqlite_master.sql`) declare both vendor-held
 * columns? The TypeScript twin of `ddlHasColumn` in
 * `scripts/ops/2026-09-retraction-consumer/vendor-held.mjs`, which this package cannot
 * import. A declared type must follow the name, so a CHECK expression does not count.
 */
export function ddlHasVendorHeldColumns(ddl: string | null | undefined): boolean {
  // Used for both anchor tables: `integrations` (migration 0044) and
  // `connector_evidenced_pairs` (migration 0049, AECI-1088).
  if (typeof ddl !== 'string') return false;
  const has = (column: string) =>
    new RegExp(
      `[(,]\\s*[\`"\\[]?${column}[\`"\\]]?\\s+(text|integer|int|real|blob|numeric)\\b`,
      'i',
    ).test(ddl);
  return has('claimed_at') && has('origin');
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
      `could not read the table definition of "${table}" from sqlite_master, so the ` +
        'vendor-held refusal cannot be checked. Refusing to continue.',
    );
  }
  return sql;
}

/** The DDL probe the CLI runs before {@link buildFootprintSql}. */
export const INTEGRATIONS_DDL_SQL = `SELECT "sql" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'integrations';`;

/** AECI-1088: the same probe for `connector_evidenced_pairs`, whose vendor-held columns
 *  arrive with migration 0049. */
export const EVIDENCED_PAIRS_DDL_SQL = `SELECT "sql" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'connector_evidenced_pairs';`;

/** AECI-1007: does the per-side links table exist on this tier yet? One row when it
 *  does, none when migration 0045 has not reached it. */
export const VENDOR_LINKS_TABLE_SQL = `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'integration_vendor_links';`;

/** AECI-1175: does the vendor-reply table exist on this tier yet? One row when it
 *  does, none when migration 0058 has not reached it. */
export const REVIEW_RESPONSES_TABLE_SQL = `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'review_responses';`;

/** AECI-1613: does the reviewer-update table exist on this tier yet? One row when it
 *  does, none when migration 0108 has not reached it. */
export const REVIEW_UPDATES_TABLE_SQL = `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'review_updates';`;

/** AECI-2343: does the data-object list table exist on this tier yet? One row when it
 *  does, none when migration 0147 has not reached it. */
export const PRODUCT_DATA_OBJECTS_TABLE_SQL = `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'product_data_objects';`;

/** AECI-1536: does the private-thread table exist on this tier yet? One row when it
 *  does, none when migration 0100 has not reached it. */
export const CLAIM_THREADS_TABLE_SQL = `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'claim_threads';`;

/** AECI-2039: does `claim_owner_answers` exist on the target tier (migration 0131)? */
export const CLAIM_OWNER_ANSWERS_TABLE_SQL = `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'claim_owner_answers';`;

/** AECI-2139: does `claim_aeci_corrections` exist on the target tier (migration 0138)? */
export const CLAIM_AECI_CORRECTIONS_TABLE_SQL = `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'claim_aeci_corrections';`;

/** AECI-2257: do the taxonomy tables carry migration 0143's stored counts yet? One row
 *  when they do, none before 0143 reaches the tier. */
export const TAXONOMY_STORED_COUNTS_SQL = `SELECT "name" FROM pragma_table_info('taxonomy_categories') WHERE "name" = 'product_count';`;

/** AECI-1350: does the `licenses` table exist on this tier yet? One row when it does,
 *  none when migration 0073 has not reached it. */
export const LICENSES_TABLE_SQL = `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'licenses';`;

/** AECI-1092: the contest table's DDL. It carries `evidenced_pair_id` on a tier
 *  migration 0050 has reached, and not before. */
export const CONTESTS_DDL_SQL = `SELECT "sql" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'integration_field_challenges';`;

/** AECI-1192: the `audit_log` DDL. It carries `vendor_id`, `product_id`, `vendor_tier`
 *  and `vendor_entitlement_status` on a tier migration 0063 has reached, and not before.
 *  SQLite appends an `ADD COLUMN` to the stored `CREATE TABLE` text, so the DDL shows it. */
export const AUDIT_LOG_DDL_SQL = `SELECT "sql" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'audit_log';`;

/** AECI-929: the `page_views` DDL. It carries `pair_product_a_id` / `_b_id` on a tier
 *  migration 0067 has reached, and not before. Same `ADD COLUMN` reasoning as
 *  {@link AUDIT_LOG_DDL_SQL}. */
export const PAGE_VIEWS_DDL_SQL = `SELECT "sql" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'page_views';`;

/** Does this `page_views` DDL carry 0067's pair columns? The last one added is the
 *  test. A tier without them has no row that can name the product on a pair side,
 *  so leaving them out of the plan loses nothing. */
export function ddlHasPageViewPairColumns(ddl: string | null | undefined): boolean {
  return typeof ddl === 'string' && /[`"[]?pair_product_b_id[`"\]]?\s+text\b/i.test(ddl);
}

/** Does this `audit_log` DDL carry 0063's columns? The last one added is the test. */
export function ddlHasAuditVendorColumns(ddl: string | null | undefined): boolean {
  return typeof ddl === 'string' && /[`"[]?vendor_entitlement_status[`"\]]?\s+text\b/i.test(ddl);
}

/** Does this contest-table DDL carry 0050's evidenced-pair anchor? */
export function ddlHasEvidencedContestAnchor(ddl: string | null): boolean {
  return ddl !== null && ddl.includes('evidenced_pair_id');
}

/**
 * AECI-2047: a vendor-held pair this product delivers as its connector, held by one of
 * this product's own vendors. The one class `--withdraw-connector` may delete. A bare
 * predicate over `connector_evidenced_pairs`, unaliased, for a `WHERE`.
 */
function ownConnectorHeldPairSql(p: string): string {
  return (
    `"connector_product_id" = ${p} AND ("claimed_at" IS NOT NULL OR "origin" = 'vendor')` +
    ` AND "built_by_vendor_id" IN (SELECT "vendor_id" FROM "product_vendors" WHERE "product_id" = ${p})`
  );
}

/**
 * AECI-2047: one row per pair this product touches, for the `--withdraw-connector` dry
 * run, so the operator sees exactly what would go: its id, its two endpoints and its
 * connector by slug, its role for this product, its builder, its hold and its claim
 * count. Ordered by id, so two runs print the same list.
 */
export function buildConnectorPairListingSql(id: string): string {
  const p = `'${escapeSqlLiteral(id)}'`;
  return (
    `SELECT e."id" AS id, pa."slug" AS a_slug, pb."slug" AS b_slug, pc."slug" AS connector_slug, ` +
    `CASE WHEN e."connector_product_id" = ${p} THEN 'connector' WHEN e."product_a_id" = ${p} THEN 'endpoint A' ELSE 'endpoint B' END AS role, ` +
    `e."built_by_vendor_id" AS built_by_vendor_id, e."claimed_at" AS claimed_at, e."origin" AS origin, e."retired_at" AS retired_at, ` +
    `(SELECT count(*) FROM "claims" c WHERE c."connector_evidenced_pair_id" = e."id") AS claims ` +
    `FROM "connector_evidenced_pairs" e ` +
    `JOIN "products" pa ON pa."id" = e."product_a_id" ` +
    `JOIN "products" pb ON pb."id" = e."product_b_id" ` +
    `JOIN "products" pc ON pc."id" = e."connector_product_id" ` +
    `WHERE e."connector_product_id" = ${p} OR e."product_a_id" = ${p} OR e."product_b_id" = ${p} ` +
    `ORDER BY e."id";`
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
  const p = `'${escapeSqlLiteral(id)}'`;
  // AECI-2343: a module's or platform's data list. Deleted with the product, every row.
  const productDataObjects =
    (opts.productDataObjectsTable ?? true)
      ? `(SELECT count(*) FROM "product_data_objects" WHERE "product_id" = ${p})`
      : '0';
  const s = scopes(p);
  // AECI-1007: per-side links the delete removes. Those on an endpoint integration
  // (the cascade), plus any link that names this product on a row it no longer sits
  // on (an endpoint re-point leaves the old product's link stored, and `product_id`
  // has no FK to clear it). The schema at HEAD has the table, so the default is
  // true; the CLI passes its probe.
  const vendorLinks =
    (opts.vendorLinksTable ?? true)
      ? `(SELECT count(*) FROM "integration_vendor_links" WHERE "integration_id" IN (${s.integrations}) OR "product_id" = ${p})`
      : '0';
  // AECI-1175: vendor replies on the reviews the delete removes.
  const reviewResponses =
    (opts.reviewResponsesTable ?? true)
      ? `(SELECT count(*) FROM "review_responses" WHERE "review_id" IN (SELECT "id" FROM "reviews" WHERE "product_id" = ${p}))`
      : '0';
  // AECI-929: pair-page views that name the product on either side. One row is
  // counted once even if it could match both sides; it cannot, since `a ≠ b`.
  const pageViewPairs =
    (opts.pageViewPairColumns ?? true)
      ? `(SELECT count(*) FROM "page_views" WHERE "pair_product_a_id" = ${p} OR "pair_product_b_id" = ${p})`
      : '0';
  // AECI-1350: licenses assigned to the product, live and ended. Live ones refuse
  // without --force; both are NULLed and audited.
  const licensesTable = opts.licensesTable ?? true;
  const licensesLive = licensesTable
    ? `(SELECT count(*) FROM "licenses" WHERE "assigned_product_id" = ${p} AND "ended_at" IS NULL)`
    : '0';
  const licensesEnded = licensesTable
    ? `(SELECT count(*) FROM "licenses" WHERE "assigned_product_id" = ${p} AND "ended_at" IS NOT NULL)`
    : '0';
  // AECI-1005: endpoint integrations the delete would cascade that are vendor-held,
  // plus `powered_by` rows it would detach. NULL-safe 0 when the columns are absent.
  const vendorHeld = opts.vendorHeldColumns
    ? `(SELECT count(*) FROM "integrations" WHERE ("id" IN (${s.integrations}) OR ${s.poweredOnly}) AND ("claimed_at" IS NOT NULL OR "origin" = 'vendor'))`
    : '0';
  // AECI-1088: pairs the product touches, in any of the three roles, that are
  // vendor-held. Counted whatever `--delete-evidenced-pairs` says, because that flag
  // never authorises deleting one.
  const vendorHeldPairs = opts.vendorHeldPairColumns
    ? `(SELECT count(*) FROM "connector_evidenced_pairs" WHERE "id" IN (${s.pairs}) AND ("claimed_at" IS NOT NULL OR "origin" = 'vendor'))`
    : '0';
  // AECI-2047: the subset `--withdraw-connector` may delete. Held by the connector's own
  // vendor, on a pair this product delivers.
  const ownConnectorHeldPairs = opts.vendorHeldPairColumns
    ? `(SELECT count(*) FROM "connector_evidenced_pairs" WHERE ${ownConnectorHeldPairSql(p)})`
    : '0';
  return `SELECT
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
    (SELECT group_concat(tc."slug") FROM "product_categories" pc JOIN "taxonomy_categories" tc ON tc."id" = pc."category_id" WHERE pc."product_id" = ${p}) AS category_slugs,
    (SELECT group_concat(ta."slug") FROM "product_audiences" pa JOIN "taxonomy_audiences" ta ON ta."id" = pa."audience_id" WHERE pa."product_id" = ${p}) AS audience_slugs,
    (SELECT group_concat(tp."slug") FROM "product_phases" pp JOIN "taxonomy_phases" tp ON tp."id" = pp."phase_id" WHERE pp."product_id" = ${p}) AS phase_slugs,
    (SELECT group_concat(tt."slug") FROM "product_trades" pt JOIN "taxonomy_trades" tt ON tt."id" = pt."trade_id" WHERE pt."product_id" = ${p}) AS trade_slugs,
    (SELECT group_concat(DISTINCT po."slug") FROM "integrations" i JOIN "products" po ON po."id" = CASE WHEN i."source_product_id" = ${p} THEN i."target_product_id" ELSE i."source_product_id" END WHERE i."id" IN (${s.integrations})) AS integration_partner_slugs,
    (SELECT group_concat(pa."slug" || ' ' || pb."slug" || ' ' || pc."slug") FROM "connector_evidenced_pairs" e JOIN "products" pa ON pa."id" = e."product_a_id" JOIN "products" pb ON pb."id" = e."product_b_id" JOIN "products" pc ON pc."id" = e."connector_product_id" WHERE e."id" IN (${s.pairs})) AS evidenced_pair_slugs,
    (SELECT group_concat(v."slug") FROM "vendors" v WHERE v."id" IN (${vendorReachScopeSql(p, { includePairs: true })})) AS vendor_slugs;`;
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
  /** AECI-1007: whether `integration_vendor_links` exists on the target tier. Defaults
   *  to true, the schema at HEAD; the CLI passes its {@link VENDOR_LINKS_TABLE_SQL}
   *  probe so a tier without migration 0045 gets a plan that never names the table. */
  vendorLinksTable?: boolean;
  /** AECI-1175: whether `review_responses` exists on the target tier (migration
   *  0058). Defaults to true; the CLI passes its {@link REVIEW_RESPONSES_TABLE_SQL}. */
  reviewResponsesTable?: boolean;
  /** AECI-1613: whether `review_updates` exists on the target tier (migration 0108).
   *  Defaults to true; the CLI passes its {@link REVIEW_UPDATES_TABLE_SQL}. */
  reviewUpdatesTable?: boolean;
  /** AECI-2343: whether `product_data_objects` exists on the target tier (migration
   *  0147). Defaults to true; the CLI passes its {@link PRODUCT_DATA_OBJECTS_TABLE_SQL}. */
  productDataObjectsTable?: boolean;
  /** AECI-929: whether `page_views` has migration 0067's pair columns on the target
   *  tier. Defaults to true; the CLI passes its {@link PAGE_VIEWS_DDL_SQL} probe. */
  pageViewPairColumns?: boolean;
  /** AECI-1088 review: whether `integrations` has migration 0044's vendor-held columns.
   *  Defaults to true, the schema at HEAD; the CLI passes its probe. */
  vendorHeldColumns?: boolean;
  /** AECI-1088 review: the same for `connector_evidenced_pairs` and migration 0049. */
  vendorHeldPairColumns?: boolean;
  /** AECI-1192: whether `audit_log` has migration 0063's columns on the target tier.
   *  Defaults to true, the schema at HEAD; the CLI passes its {@link AUDIT_LOG_DDL_SQL}
   *  probe so a tier without them gets tombstones that never name them. */
  auditVendorColumns?: boolean;
  /** AECI-1092: whether `integration_field_challenges.evidenced_pair_id` exists on
   *  the target tier (migration 0050). Defaults to true, the schema at HEAD; the CLI
   *  passes its {@link CONTESTS_DDL_SQL} probe. */
  evidencedContestAnchor?: boolean;
  /** AECI-1350: whether `licenses` exists on the target tier (migration 0073). Defaults
   *  to true, the schema at HEAD; the CLI passes its {@link LICENSES_TABLE_SQL} probe so
   *  a tier without it gets a plan that never names the table. */
  licensesTable?: boolean;
  /** AECI-1536: whether `claim_threads` exists on the target tier (migration 0100).
   *  Defaults to true, the schema at HEAD; the CLI passes its
   *  {@link CLAIM_THREADS_TABLE_SQL} probe so a tier without it gets a plan that never
   *  names the table. */
  claimThreadsTable?: boolean;
  /** AECI-2039: whether `claim_owner_answers` exists on the target tier (migration
   *  0131). Defaults to true, the schema at HEAD. The CLI passes its
   *  {@link CLAIM_OWNER_ANSWERS_TABLE_SQL} probe, as for every table a later migration
   *  added, so a tier without it gets a plan that never names the table. */
  claimOwnerAnswersTable?: boolean;
  /** AECI-2139: whether `claim_aeci_corrections` exists on the target tier (migration
   *  0138). Defaults to true, the schema at HEAD. The CLI passes its
   *  {@link CLAIM_AECI_CORRECTIONS_TABLE_SQL} probe. */
  claimAeciCorrectionsTable?: boolean;
  /** AECI-2249: the endpoint products to recount and stamp after the product DELETE
   *  ({@link buildEdgeScopeSql}), and the reconciler's `recomputeSql(columns)` with its
   *  `__IDS__` placeholder. Absent or empty adds no statement. */
  recount?: { productIds: readonly string[]; recomputeSql: string };
}

/** The token the plan's first statement raises when a vendor-held row appeared in
 *  scope after the footprint check. `json()` on it is malformed JSON, so it errors. */
export const RETRACT_VENDOR_HELD_TOKEN = 'retract-product-vendor-held-row-in-scope';

/**
 * Did an `--apply` execute fail because the plan's vendor-held sentinel fired?
 *
 * SQLite reports only "malformed JSON" and never echoes the argument, so the token
 * cannot be matched directly. The match is still unambiguous: the sentinel is the only
 * `json()` call in the plan that can raise it. The tombstones use `json_object`, and the
 * license audit rows call `json()` only on the constants `'true'` and `'false'`.
 * `output` is whatever the failed execute printed, stderr and stdout together.
 */
export function isVendorHeldAbort(output: string): boolean {
  return /malformed JSON/i.test(output) || output.includes(RETRACT_VENDOR_HELD_TOKEN);
}

/** What the CLI prints when {@link isVendorHeldAbort} is true, instead of the generic
 *  wrangler-failure hint about credentials. */
export const VENDOR_HELD_ABORT_MESSAGE =
  '✗ Aborted before any write: a vendor-held integration or connector-evidenced pair\n' +
  "  (claimed by its owner, or created by a vendor) entered this product's scope after the\n" +
  '  dry run. Nothing was written to D1, and Algolia and the cache were not touched.\n' +
  '  Re-run without --apply to see it. The owner retires the row, or AECi rules on it first\n' +
  '  (ADR 0035).';

function sqlLiteral(v: string | number | boolean | null | undefined): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? '1' : '0';
  return `'${escapeSqlLiteral(v)}'`;
}

/** A v4-shaped UUID minted in SQLite, one per selected row. */
const SQL_UUID =
  `lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || ` +
  `substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || ` +
  `substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))`;

const AUDIT_COLS = `"id","actor_id","actor_type","action","entity_type","entity_id","before_state","metadata","created_at"`;

/**
 * AECI-1192: every tombstone of a retraction is history of the retracted product, so
 * each carries its id in `audit_log.product_id`. No `vendor_id`: the plan deletes the
 * `product_vendors` rows before the product's own tombstone, and an owned product is
 * retracted only with `--force`. Omitted on a tier without migration 0063.
 */
function auditCols(args: ProductDeleteArgs): string {
  return (args.auditVendorColumns ?? true) ? `${AUDIT_COLS},"product_id"` : AUDIT_COLS;
}
function auditProductVal(args: ProductDeleteArgs): string {
  return (args.auditVendorColumns ?? true) ? `, ${sqlLiteral(args.product.id)}` : '';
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

/** One `INSERT … SELECT` that writes a tombstone per row the `FROM`/`WHERE` selects. */
function tombstoneSelect(o: {
  args: ProductDeleteArgs;
  action: string;
  entityType: string;
  table: string;
  reason: string;
  beforeState: string;
  from: string;
}): string {
  return (
    `INSERT INTO "audit_log" (${auditCols(o.args)}) SELECT ${SQL_UUID}, NULL, 'system', ` +
    `${sqlLiteral(o.action)}, ${sqlLiteral(o.entityType)}, "id", ${o.beforeState}, ` +
    `${sqlLiteral(metadataJson(o.args, o.table, o.reason))}, ${sqlLiteral(o.args.now)}` +
    `${auditProductVal(o.args)} ${o.from};`
  );
}

/** `json_object('col', "col", …)` over the named columns of the selected row. */
function rowJson(cols: string[]): string {
  return `json_object(${cols.map((c) => `'${c}', "${c}"`).join(', ')})`;
}

function productTombstone(args: ProductDeleteArgs, guard: string): string {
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
  const vals = [
    sqlLiteral(args.auditId),
    'NULL',
    sqlLiteral('system'),
    sqlLiteral('product.deleted'),
    sqlLiteral('product'),
    sqlLiteral(args.product.id),
    sqlLiteral(JSON.stringify(beforeState)),
    sqlLiteral(metadataJson(args, 'products', 'retracted')),
    sqlLiteral(args.now),
  ];
  // Gated on the same predicate as the product DELETE, so a row that was not deleted
  // is never tombstoned.
  return `INSERT INTO "audit_log" (${auditCols(args)}) SELECT ${vals.join(', ')}${auditProductVal(args)} WHERE ${guard};`;
}

// ─── Licenses (AECI-1350) ────────────────────────────────────────────────────

/** `lib/license.ts`'s `LICENSE_ENTITY_TYPE` and `LICENSE_ACTION.unassigned`. Not
 *  imported: that module pulls in Drizzle, and this one is pure SQL text. The spec
 *  pins the two against it. */
export const LICENSE_AUDIT_ENTITY_TYPE = 'billing_account';
export const LICENSE_UNASSIGNED_ACTION = 'license.unassigned';

/** A SQLite integer flag as a JSON boolean, the way `JSON.stringify` writes it. */
function jsonBool(col: string): string {
  return `CASE WHEN ${col} THEN json('true') ELSE json('false') END`;
}

/**
 * `licenseState` in `lib/license.ts`, as SQL over the row aliased `l`. `overrides`
 * replaces a key's value expression, for the after-state.
 */
function licenseStateJson(overrides: Record<string, string> = {}): string {
  const cols: Array<[string, string]> = [
    ['source', 'l."source"'],
    ['starts_at', 'l."starts_at"'],
    ['ends_at', 'l."ends_at"'],
    ['ended_at', 'l."ended_at"'],
    ['end_reason', 'l."end_reason"'],
    ['reference', 'l."reference"'],
    ['stripe_subscription_id', 'l."stripe_subscription_id"'],
    ['assigned_product_id', 'l."assigned_product_id"'],
    ['release_at_renewal', jsonBool('l."release_at_renewal"')],
    ['cancel_at_term_end', jsonBool('l."cancel_at_term_end"')],
    ['cancel_reason', 'l."cancel_reason"'],
  ];
  return `json_object(${cols.map(([k, v]) => `'${k}', ${overrides[k] ?? v}`).join(', ')})`;
}

/**
 * `licensePlanSnapshot` from `@aeci/shared/entitlements`, as SQL over every license on
 * every billing account of the vendor `vendorExpr`, read BEFORE the plan's license
 * UPDATEs (the plan before the write, as `lib/license.ts` records it). The tier is
 * always `verified`: the vendor holds at least the license being audited, and every
 * license snapshot records that one paid rung. Dates compare as parsed instants
 * (`julianday`); an unparseable `ends_at` keeps a license live, as in the TypeScript.
 * A latest ended license ended `revoked` or `banned` reads `revoked`, the snapshot's
 * split (`retract-product.spec.ts` pins the two).
 */
function licensePlanStatusSql(vendorExpr: string, now: string): string {
  const ofVendor = `FROM "licenses" x JOIN "billing_accounts" xb ON xb."id" = x."billing_account_id" WHERE xb."vendor_id" = ${vendorExpr}`;
  const notPastTerm = `(x."ends_at" IS NULL OR julianday(x."ends_at") IS NULL OR julianday(x."ends_at") > julianday(${now}))`;
  return (
    `CASE WHEN EXISTS (SELECT 1 ${ofVendor} AND x."ended_at" IS NULL) THEN ` +
    `CASE WHEN EXISTS (SELECT 1 ${ofVendor} AND x."ended_at" IS NULL AND ${notPastTerm}) THEN 'active' ELSE 'expired' END ` +
    `WHEN (SELECT x."end_reason" ${ofVendor} ORDER BY julianday(x."ended_at") IS NULL, julianday(x."ended_at") DESC LIMIT 1) IN ('revoked', 'banned') THEN 'revoked' ` +
    `ELSE 'expired' END`
  );
}

/**
 * One `license.unassigned` row per license the plan takes off the product, in
 * `lib/license.ts`'s shape: filed under the billing account, `metadata.license_id`,
 * `vendor_id`, `product_id`, the plan snapshot, and `before_state` / `after_state` as
 * `licenseState`. `live` picks the live or the ended arm (see the header). Gated on
 * `guard`, the product DELETE's own, so a refused retraction writes none.
 */
function licenseUnassignAudit(args: ProductDeleteArgs, guard: string, live: boolean): string {
  const p = sqlLiteral(args.product.id);
  const now = sqlLiteral(args.now);
  const after = live
    ? licenseStateJson({ assigned_product_id: 'NULL', release_at_renewal: "json('false')" })
    : licenseStateJson({ assigned_product_id: 'NULL' });
  const reason = live
    ? 'assigned product retracted; live license unassigned and kept on its billing account'
    : "assigned product retracted; ended license's history pointer set to NULL";
  const metadata = `json_set(${sqlLiteral(
    JSON.stringify({
      ...JSON.parse(metadataJson(args, 'licenses', reason)),
      // Unassigning never changes whether a license is live, so the mirror cannot move.
      verified_flipped: false,
    }),
  )}, '$.license_id', l."id")`;
  const vendorCols = args.auditVendorColumns ?? true;
  const cols =
    `"id","actor_id","actor_type","action","entity_type","entity_id","before_state","after_state","metadata","created_at"` +
    (vendorCols ? `,"vendor_id","product_id","vendor_tier","vendor_entitlement_status"` : '');
  const vendorVals = vendorCols
    ? `, ba."vendor_id", ${p}, 'verified', ${licensePlanStatusSql('ba."vendor_id"', now)}`
    : '';
  return (
    `INSERT INTO "audit_log" (${cols}) SELECT ${SQL_UUID}, NULL, 'system', ` +
    `${sqlLiteral(LICENSE_UNASSIGNED_ACTION)}, ${sqlLiteral(LICENSE_AUDIT_ENTITY_TYPE)}, l."billing_account_id", ` +
    `${licenseStateJson()}, ${after}, ${metadata}, ${now}${vendorVals} ` +
    `FROM "licenses" l JOIN "billing_accounts" ba ON ba."id" = l."billing_account_id" ` +
    `WHERE l."assigned_product_id" = ${p} AND l."ended_at" IS ${live ? '' : 'NOT '}NULL AND ${guard};`
  );
}

/** The license UPDATEs the audit rows above describe. Live: what
 *  `unassignLicenseStatements` writes. Ended: only the pointer, as the FK would. */
function licenseUnassignUpdates(args: ProductDeleteArgs, guard: string): string[] {
  const p = sqlLiteral(args.product.id);
  const now = sqlLiteral(args.now);
  return [
    `UPDATE "licenses" SET "assigned_product_id" = NULL, "assigned_at" = NULL, "release_at_renewal" = 0, "updated_at" = ${now} WHERE "assigned_product_id" = ${p} AND "ended_at" IS NULL AND ${guard};`,
    `UPDATE "licenses" SET "assigned_product_id" = NULL, "updated_at" = ${now} WHERE "assigned_product_id" = ${p} AND "ended_at" IS NOT NULL AND ${guard};`,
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
function threadCloseAudit(args: ProductDeleteArgs, claimScope: string): string {
  const now = sqlLiteral(args.now);
  const metadata = `json_set(${sqlLiteral(
    metadataJson(args, 'claim_threads', 'claim deleted with its retracted product'),
  )}, '$.claimId', t."claim_id", '$.closedReason', 'claim_removed')`;
  const cols = `"id","actor_id","actor_type","action","entity_type","entity_id","after_state","metadata","created_at"${
    (args.auditVendorColumns ?? true) ? ',"product_id"' : ''
  }`;
  return (
    `INSERT INTO "audit_log" (${cols}) SELECT ${SQL_UUID}, NULL, 'system', ` +
    `${sqlLiteral(THREAD_CLOSED_ACTION)}, ${sqlLiteral(THREAD_AUDIT_ENTITY_TYPE)}, t."id", ` +
    `json_object('closedAt', ${now}, 'closedReason', 'claim_removed'), ${metadata}, ${now}` +
    `${auditProductVal(args)} FROM "claim_threads" t ` +
    `WHERE t."claim_id" IN (${claimScope}) AND t."closed_at" IS NULL;`
  );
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
  claimScope: string,
  notification: Extract<PortalNotificationId, 'portal-thread-closed'>,
): string[] {
  const row = { action: NOTIFICATION_SENT_ACTION, notificationId: notification };
  const now = sqlLiteral(args.now);
  const withVendor = args.auditVendorColumns ?? true;
  const cols = `"id","actor_id","actor_type","action","entity_type","entity_id","metadata","created_at"${
    withVendor ? ',"vendor_id"' : ''
  }`;
  return [
    ['vendor_a_id', 'vendor_b_id'],
    ['vendor_b_id', 'vendor_a_id'],
  ].map(([recipient, other]) => {
    const metadata =
      `json_object('kind', ${sqlLiteral(THREAD_CLOSED_NOTIFICATION_KIND)}, ` +
      `'notificationId', ${sqlLiteral(row.notificationId)}, ` +
      `'vendorId', t."${recipient}", 'otherVendorId', t."${other}", ` +
      `'otherVendorName', (SELECT v."company_name" FROM "vendors" v WHERE v."id" = t."${other}"), ` +
      `'threadId', t."id", 'claimId', t."claim_id", 'closedReason', 'claim_removed', ` +
      // json() keeps the nested object: SQLite drops the JSON subtype at a subquery
      // boundary, so without it `dataObject` lands as an escaped string.
      `'dataObject', json((SELECT json_object('slug', d."slug", 'name', d."name") FROM "claims" c ` +
      `JOIN "taxonomy_data_objects" d ON d."id" = c."data_object_id" WHERE c."id" = t."claim_id")))`;
    return (
      `INSERT INTO "audit_log" (${cols}) SELECT ${SQL_UUID}, NULL, 'system', ` +
      `${sqlLiteral(row.action)}, ${sqlLiteral(THREAD_AUDIT_ENTITY_TYPE)}, t."id", ` +
      `${metadata}, ${now}${withVendor ? `, t."${recipient}"` : ''} FROM "claim_threads" t ` +
      `WHERE t."claim_id" IN (${claimScope}) AND t."closed_at" IS NULL;`
    );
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
function threadDetachUpdate(args: ProductDeleteArgs, claimScope: string): string {
  const now = sqlLiteral(args.now);
  return (
    `UPDATE "claim_threads" SET "claim_id" = NULL, ` +
    `"anchor_snapshot" = coalesce("anchor_snapshot", (SELECT json_object('anchorId', c."anchor_id", 'dataObjectId', c."data_object_id") FROM "claims" c WHERE c."id" = "claim_threads"."claim_id")), ` +
    `"closed_at" = coalesce("closed_at", ${now}), ` +
    `"closed_reason" = coalesce("closed_reason", 'claim_removed') ` +
    `WHERE "claim_id" IN (${claimScope});`
  );
}

/**
 * The `vendors.updated_at` value the retract lanes write (AECI-2193). Two rules keep the
 * 08:00 watermark sync from missing it:
 *   - **The database clock, at the write.** A timestamp taken in the CLI before the
 *     batch commits can fall at or before a sync's cutoff while the row is still
 *     invisible to that sync's read. The sync then advances past it and never reads it.
 *     `strftime('now')` is the commit's own time, so a row the sync could not see is
 *     newer than its cutoff and lands in the next window.
 *   - **Never at or behind the stored `vendors` watermark.** One millisecond past it
 *     when it is ahead of the clock, because the window is `updated_at > watermark`.
 * Same ISO-8601 millisecond `Z` form as `toISOString()`, so text order is time order.
 * The retraction consumer (`scripts/ops/2026-09-retraction-consumer/consume.mjs`) cannot
 * import this module and carries the same text; `retract-product.spec.ts` pins the copy.
 */
export const VENDOR_FRESHNESS_STAMP_SQL = freshnessStampSql('vendors');

/**
 * The `products.updated_at` twin of {@link VENDOR_FRESHNESS_STAMP_SQL} (AECI-2249). The
 * same two rules, against the `$.products` field of the same watermark row. The retract
 * writes it on every product whose `integration_count` it recomputes.
 */
export const PRODUCT_FRESHNESS_STAMP_SQL = freshnessStampSql('products');

/** The watermark-safe freshness stamp for one sync entity. Both exported constants are
 *  built here, so the two rules cannot drift apart. */
function freshnessStampSql(entity: 'vendors' | 'products'): string {
  return (
    `max(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), coalesce((SELECT strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(sc."value", '$.${entity}'), '+0.001 seconds') ` +
    `FROM "stats_cache" sc WHERE sc."key" = 'algolia_sync_watermark'), ''))`
  );
}

/**
 * One `${col} IN (…)` predicate per endpoint column of an edge the plan deletes or
 * detaches: both endpoints of each endpoint integration and of each surviving
 * `powered_by` row, and, when pairs are deleted, both endpoints and the connector of
 * each pair. The vendor reach stamp and the edge-scope read share it, so the vendors
 * stamped and the products recounted are the same set.
 */
function edgeEndpointPredicates(
  col: string,
  productIdLiteral: string,
  opts: { includePairs: boolean },
): string[] {
  const s = scopes(productIdLiteral, opts);
  const edgeScope = `SELECT "id" FROM "integrations" WHERE "id" IN (${s.integrations}) OR (${s.poweredOnly})`;
  return [
    `${col} IN (SELECT "source_product_id" FROM "integrations" WHERE "id" IN (${edgeScope}))`,
    `${col} IN (SELECT "target_product_id" FROM "integrations" WHERE "id" IN (${edgeScope}))`,
    ...(opts.includePairs
      ? ['product_a_id', 'product_b_id', 'connector_product_id'].map(
          (c) =>
            `${col} IN (SELECT "${c}" FROM "connector_evidenced_pairs" WHERE "id" IN (${s.pairs}))`,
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
 */
export function vendorReachStampSql(
  productIdLiteral: string,
  opts: { includePairs: boolean },
): string {
  return (
    `UPDATE "vendors" SET "updated_at" = ${VENDOR_FRESHNESS_STAMP_SQL} WHERE "id" IN ` +
    `(${vendorReachScopeSql(productIdLiteral, opts)});`
  );
}

/**
 * The vendor ids whose reach the retract moves: every vendor of the retracted product
 * or of a product on an edge the plan deletes or detaches. The reach stamp writes them
 * and the footprint reads their slugs for the `vendor:` purge (AECI-2221), so the
 * vendors re-indexed and the vendor pages purged are the same set.
 */
function vendorReachScopeSql(productIdLiteral: string, opts: { includePairs: boolean }): string {
  const touched = [
    `pv."product_id" = ${productIdLiteral}`,
    ...edgeEndpointPredicates('pv."product_id"', productIdLiteral, opts),
  ];
  return `SELECT pv."vendor_id" FROM "product_vendors" pv WHERE ${touched.join(' OR ')}`;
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
  const p = `'${escapeSqlLiteral(id)}'`;
  const s = scopes(p, opts);
  const terms = [
    `SELECT 'integration' AS kind, "id" AS id FROM "integrations" WHERE "id" IN (${s.integrations})`,
    ...(opts.includePairs
      ? [
          `SELECT 'pair' AS kind, "id" AS id FROM "connector_evidenced_pairs" WHERE "id" IN (${s.pairs})`,
        ]
      : []),
    `SELECT 'product' AS kind, "id" AS id FROM "products" WHERE "id" <> ${p} AND (${edgeEndpointPredicates('"id"', p, opts).join(' OR ')})`,
  ];
  return `${terms.join(' UNION ALL ')} ORDER BY kind, id;`;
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
  const ids = recount.productIds.map((id) => sqlLiteral(id)).join(', ');
  return [
    recount.recomputeSql.replace('__IDS__', () => ids),
    `UPDATE "products" SET "updated_at" = ${PRODUCT_FRESHNESS_STAMP_SQL} WHERE "id" IN (${ids});`,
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
 */
export function buildDeleteStatements(args: ProductDeleteArgs): string[] {
  const p = sqlLiteral(args.product.id);
  const withdraw = args.withdrawConnector ?? false;
  const withPairs = (args.deleteEvidencedPairs ?? false) || withdraw;
  const s = scopes(p, { includePairs: withPairs });
  const claimCount = (col: string) => `(SELECT count(*) FROM "claims" c WHERE c."${col}" = t."id")`;
  const attestationCount = (col: string) =>
    `(SELECT count(*) FROM "attestations" a JOIN "claims" c ON c."id" = a."claim_id" WHERE c."${col}" = t."id")`;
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
      ? `SELECT 1 FROM "integrations" WHERE ("id" IN (${s.integrations}) OR ${s.poweredOnly}) AND ("claimed_at" IS NOT NULL OR "origin" = 'vendor')`
      : null;
  // AECI-2047: a withdrawal deletes the pairs this product delivers that its own vendor
  // holds, so those alone leave the check. Any other held pair still aborts the run.
  const heldPairs =
    (args.vendorHeldPairColumns ?? true)
      ? `SELECT 1 FROM "connector_evidenced_pairs" WHERE "id" IN (${s.pairs}) AND ("claimed_at" IS NOT NULL OR "origin" = 'vendor')` +
        (withdraw ? ` AND NOT (${ownConnectorHeldPairSql(p)})` : '')
      : null;
  const heldChecks = [heldIntegrations, heldPairs].filter((q): q is string => q !== null);
  const evidencedContests = args.evidencedContestAnchor ?? true;
  const refusalGuard =
    `NOT EXISTS (SELECT 1 FROM "connector_catalogs" WHERE "connector_product_id" = ${p})` +
    ` AND NOT EXISTS (SELECT 1 FROM "connector_stub_mappings" WHERE "product_id" = ${p})` +
    // Without the flag a pair must block the product DELETE, never cascade off it.
    (withPairs ? '' : ` AND NOT EXISTS (${s.pairs})`) +
    heldChecks.map((q) => ` AND NOT EXISTS (${q})`).join('');
  // A guard on the product DELETE alone would come too late: the edge, claim and
  // attestation DELETEs run before it. So the plan OPENS with a statement that raises
  // when a vendor-held row is in scope. It errors before any write runs, whether the
  // execute is atomic or not, and the CLI reports the failure.
  const vendorHeldSentinel = heldChecks.length
    ? [
        `SELECT CASE WHEN ${heldChecks.map((q) => `EXISTS (${q})`).join(' OR ')} THEN ${abortExprText(RETRACT_VENDOR_HELD_TOKEN)} END;`,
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
    beforeState:
      `json_object('table', 'connector_evidenced_pairs', 'row', ${rowJson(pairRowCols)}, ` +
      `'cascade', json_object('claims', ${claimCount('connector_evidenced_pair_id')}, 'attestations', ${attestationCount('connector_evidenced_pair_id')}` +
      (evidencedContests
        ? `, 'field_challenges', (SELECT count(*) FROM "integration_field_challenges" f WHERE f."evidenced_pair_id" = t."id")`
        : '') +
      `))`,
    from: `FROM "connector_evidenced_pairs" t WHERE t."id" IN (${s.pairs})`,
  });

  return [
    // 0. Abort before anything runs if a vendor-held row entered scope (AECI-1088).
    ...vendorHeldSentinel,
    // 0a. AECI-2193: stamp the vendors whose reach moves, while the edges still exist.
    vendorReachStampSql(p, { includePairs: withPairs }),
    // 1. Per-row tombstones, before anything they describe is gone.
    tombstoneSelect({
      args,
      action: 'integration.deleted',
      entityType: 'integration',
      table: 'integrations',
      reason: 'endpoint product retracted',
      beforeState:
        `json_object('table', 'integrations', 'row', ${rowJson(['id', 'name', 'source_product_id', 'target_product_id', 'mechanism_kind', 'mechanism_name', 'direction', 'powered_by_product_id', 'created_at'])}, ` +
        `'cascade', json_object('claims', ${claimCount('integration_id')}, 'attestations', ${attestationCount('integration_id')}, ` +
        `'field_challenges', (SELECT count(*) FROM "integration_field_challenges" f WHERE f."integration_id" = t."id")` +
        (vendorLinksTable
          ? `, 'vendor_links', (SELECT count(*) FROM "integration_vendor_links" l WHERE l."integration_id" = t."id")`
          : '') +
        `))`,
      from: `FROM "integrations" t WHERE t."id" IN (${s.integrations})`,
    }),
    ...(withPairs ? [pairTombstone] : []),
    tombstoneSelect({
      args,
      action: 'integration.updated',
      entityType: 'integration',
      table: 'integrations',
      reason: 'powered_by product retracted; powered_by_product_id set to NULL',
      beforeState: `json_object('powered_by_product_id', "powered_by_product_id")`,
      from: `FROM "integrations" WHERE ${s.poweredOnly}`,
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
      beforeState:
        `json_object('table', 'reviews', 'row', ${rowJson(['id', 'product_id', 'reviewer_id', 'status', 'rating_overall', 'rating_onboarding', 'created_at'])}` +
        // AECI-1613: the reviewer-update count rides beside it. No update body.
        (reviewResponsesTable || reviewUpdatesTable
          ? `, 'cascade', json_object(` +
            [
              ...(reviewResponsesTable
                ? [
                    `'review_responses', (SELECT count(*) FROM "review_responses" r WHERE r."review_id" = t."id")`,
                  ]
                : []),
              ...(reviewUpdatesTable
                ? [
                    `'review_updates', (SELECT count(*) FROM "review_updates" u WHERE u."review_id" = t."id")`,
                  ]
                : []),
            ].join(', ') +
            `)`
          : '') +
        `)`,
      from: `FROM "reviews" t WHERE t."product_id" = ${p}`,
    }),
    tombstoneSelect({
      args,
      action: 'product_version.deleted',
      entityType: 'product_version',
      table: 'product_versions',
      reason: 'product retracted',
      beforeState: `json_object('table', 'product_versions', 'row', ${rowJson(['id', 'product_id', 'label', 'released_at', 'sunset_at', 'sort_key', 'created_at'])})`,
      from: `FROM "product_versions" WHERE "product_id" = ${p}`,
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
    `DELETE FROM "attestations" WHERE "claim_id" IN (${s.claims});`,
    // AECI-2039: the owner's answers, the other child of `claims`.
    ...(claimOwnerAnswersTable
      ? [`DELETE FROM "claim_owner_answers" WHERE "claim_id" IN (${s.claims});`]
      : []),
    // AECI-2139: AECi's corrections, the third child of `claims`. Both FKs: the
    // corrected claim and the replacement are on the same row, so both are in scope.
    ...(claimAeciCorrectionsTable
      ? [
          `DELETE FROM "claim_aeci_corrections" WHERE "claim_id" IN (${s.claims}) OR "replacement_claim_id" IN (${s.claims});`,
        ]
      : []),
    // AECI-1536: the thread survives its claim, detached and closed (§15.10).
    ...(claimThreadsTable ? [threadDetachUpdate(args, s.claims)] : []),
    `DELETE FROM "claims" WHERE "id" IN (${s.claims});`,
    `DELETE FROM "integration_field_challenges" WHERE "integration_id" IN (${s.integrations});`,
    // AECI-1092: contests on the pairs about to go, explicitly and before them.
    ...(withPairs && evidencedContests
      ? [`DELETE FROM "integration_field_challenges" WHERE "evidenced_pair_id" IN (${s.pairs});`]
      : []),
    ...(vendorLinksTable
      ? [
          `DELETE FROM "integration_vendor_links" WHERE "integration_id" IN (${s.integrations});`,
          // `product_id` has no FK, so a link naming this product on a row it no
          // longer sits on (left by an endpoint re-point) would otherwise outlive
          // the product it speaks for.
          `DELETE FROM "integration_vendor_links" WHERE "product_id" = ${p};`,
        ]
      : []),
    // NULL the no-action `powered_by` ref before deleting the product it points at.
    `UPDATE "integrations" SET "powered_by_product_id" = NULL WHERE "powered_by_product_id" = ${p};`,
    `DELETE FROM "integrations" WHERE "id" IN (${s.integrations});`,
    ...(withPairs ? [`DELETE FROM "connector_evidenced_pairs" WHERE "id" IN (${s.pairs});`] : []),
    // Version refs on surviving attestations are detached, never deleted with them.
    `UPDATE "attestations" SET "introduced_version_id" = NULL WHERE "introduced_version_id" IN (${s.versions});`,
    `UPDATE "attestations" SET "deprecated_version_id" = NULL WHERE "deprecated_version_id" IN (${s.versions});`,
    `DELETE FROM "product_versions" WHERE "product_id" = ${p};`,
    // AECI-1175: vendor replies before their reviews, explicitly, never by cascade.
    ...(reviewResponsesTable
      ? [
          `DELETE FROM "review_responses" WHERE "review_id" IN (SELECT "id" FROM "reviews" WHERE "product_id" = ${p});`,
        ]
      : []),
    // AECI-1613: reviewer updates before their reviews, explicitly, never by cascade.
    ...(reviewUpdatesTable
      ? [
          `DELETE FROM "review_updates" WHERE "review_id" IN (SELECT "id" FROM "reviews" WHERE "product_id" = ${p});`,
        ]
      : []),
    `DELETE FROM "reviews" WHERE "product_id" = ${p};`,
    // page_views is log-class traffic history: detach, never delete (the no-action FK
    // would otherwise block the product DELETE).
    `UPDATE "page_views" SET "product_id" = NULL WHERE "product_id" = ${p};`,
    // AECI-929: the same for either pair side. Only the side that names this product
    // is NULLed, so the row survives and the other endpoint keeps the view (§13 D25).
    // Both FKs are no-action, so these must also run before the product DELETE.
    ...(pageViewPairColumns
      ? [
          `UPDATE "page_views" SET "pair_product_a_id" = NULL WHERE "pair_product_a_id" = ${p};`,
          `UPDATE "page_views" SET "pair_product_b_id" = NULL WHERE "pair_product_b_id" = ${p};`,
        ]
      : []),
    // Facets.
    `DELETE FROM "product_categories" WHERE "product_id" = ${p};`,
    `DELETE FROM "product_audiences" WHERE "product_id" = ${p};`,
    `DELETE FROM "product_phases" WHERE "product_id" = ${p};`,
    `DELETE FROM "product_trades" WHERE "product_id" = ${p};`,
    // AECI-2343: a module's or platform's data list goes with the product.
    ...(productDataObjectsTable
      ? [`DELETE FROM "product_data_objects" WHERE "product_id" = ${p};`]
      : []),
    `DELETE FROM "product_vendors" WHERE "product_id" = ${p};`,
    `DELETE FROM "product_extensions" WHERE "product_id" = ${p} OR "host_product_id" = ${p};`,
    // AECI-1350: take every license off the product explicitly, never by the FK's SET
    // NULL, so each change has the audit row written in step 1.
    ...(licensesTable ? licenseUnassignUpdates(args, refusalGuard) : []),

    // 3. The product's tombstone, then the product itself.
    productTombstone(
      args,
      `EXISTS (SELECT 1 FROM "products" WHERE "id" = ${p}) AND ${refusalGuard}`,
    ),
    `DELETE FROM "products" WHERE "id" = ${p} AND ${refusalGuard};`,
    // 4. AECI-2249: the endpoints' counts, now that every edge is gone.
    ...recountStatements(args.recount),
  ];
}

/**
 * AECI-2257: the stored taxonomy term counts, recomputed over the catalog as the delete
 * plan leaves it. The CLI appends these after {@link buildDeleteStatements} in the same
 * execute, when its {@link TAXONOMY_STORED_COUNTS_SQL} probe finds migration 0143. Kept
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
