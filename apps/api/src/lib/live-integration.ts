/**
 * The "live integration" predicate, Drizzle form (AECI-1010 /
 * `STAGE_1_5_SPEC.md` §13.5).
 *
 * An `integrations` row is live when `retired_at IS NULL`. The owner retires and
 * restores it through `routes/vendor-integration-retire.ts`. A retired row keeps its
 * claims and attestations (restore is lossless) but it counts nowhere, it is in no
 * Algolia id set, and it renders on no public surface. The owner and the other
 * endpoint vendor still see it in the portal, marked retired.
 *
 * The raw-SQL twin is `@aeci/shared/live-integration`. The rules in its header apply
 * here too, and the one that bites Drizzle users is rule 1: `eq(col, null)` compiles
 * to `= ?` with a bound NULL, which is never true. Only `isNull` is correct.
 *
 * Column-based ({@link liveIntegrationOn}) so it works over an `alias()` and inside a
 * nested relation `where`, where Drizzle re-aliases base-table columns. A raw `sql`
 * template with a literal alias is NOT re-aliased; those sites use
 * `sql.raw(liveIntegrationSql('bi'))` from the shared module.
 *
 * **Both arms (AECI-1091, rule 2).** `connector_evidenced_pairs` carries `retired_at`
 * too (migration `0049`), and the owner and AECi retire pairs through the same routes.
 * Every count, id set and public read over that table filters it with
 * {@link liveEvidencedPairWhere} / {@link liveEvidencedPairOn}. Same SQL, separate
 * name, so `count-lockstep.spec.ts` can prove a site filters both arms and not one.
 */

import { ApiErrorCode } from '@aeci/shared';
import { liveEvidencedPairSql, liveIntegrationSql } from '@aeci/shared/live-integration';
import { visibleProductSql } from '@aeci/shared/listing-visibility';
import {
  and,
  count,
  eq,
  inArray,
  isNotNull,
  isNull,
  not,
  or,
  sql,
  type Column,
  type SQL,
  type SQLWrapper,
} from 'drizzle-orm';

import type { Db } from '../db/client';
import { connectorEvidencedPairs, integrations, products } from '../db/schema';
import { ApiError } from '../errors';
import { noHiddenEndpointOn } from './listing-visibility';

/**
 * **Liveness includes endpoint visibility (AECI-1238, ADR 0052).** A row touching a
 * hidden product (source, target or connector) is not live, so every count, id set
 * and public read that filters retired rows filters it too. The clause is a
 * `NOT EXISTS` over `products` under its own raw alias, so it stays correct over an
 * `alias()` and inside a relation `where`, where Drizzle re-aliases every Column
 * (`listing-visibility.ts`). A write guard that asks only "has this been retired?"
 * uses {@link notRetiredIntegrationOn}: the portal keeps working while a listing is
 * hidden.
 */

/** The integration's endpoint columns, over any table object or `alias()` of it. */
interface IntegrationEndpointColumns {
  readonly retiredAt: Column;
  /** AECI-2042: an endpoint vendor's veto. */
  readonly vetoedAt: Column;
  readonly sourceProductId: Column;
  readonly targetProductId: Column;
  readonly poweredByProductId: Column;
}

/** The pair's endpoint columns, over the table or an `alias()` of it. */
interface EvidencedPairEndpointColumns {
  readonly retiredAt: Column;
  readonly vetoedAt: Column;
  readonly productAId: Column;
  readonly productBId: Column;
  readonly connectorProductId: Column;
}

/**
 * The half of the live rule that the row itself answers, for either arm: not retired and
 * not vetoed. The other half is "no hidden endpoint", which costs a probe of `products`
 * per row. D1 bills each probe, so a read over many edges can take this half in SQL, read
 * {@link hiddenProductIds} once in the same batch, and drop the rows that touch one
 * (`lib/my-stack-matches.ts`, AECI-2659). Never use it alone as "live".
 */
export function notEndedOn(t: { readonly retiredAt: Column; readonly vetoedAt: Column }): SQL {
  return sql`${isNull(t.retiredAt)} AND ${isNull(t.vetoedAt)}`;
}

/** Live over any table object carrying the columns, including an `alias()`: not
 *  retired, not vetoed by an endpoint vendor (AECI-2042), and no endpoint or connector
 *  hidden. */
export function liveIntegrationOn(t: IntegrationEndpointColumns): SQL {
  return sql`(${notEndedOn(t)} AND ${noHiddenEndpointOn([
    t.sourceProductId,
    t.targetProductId,
    t.poweredByProductId,
  ])})`;
}

/** Not live: the exact complement of {@link liveIntegrationOn}. */
export function notLiveIntegrationOn(t: IntegrationEndpointColumns): SQL {
  return not(liveIntegrationOn(t));
}

/** The retire test alone: the owner (or AECi) has not retired the row. For write
 *  guards, never for a public read. */
export function notRetiredIntegrationOn(t: { readonly retiredAt: Column }): SQL {
  return isNull(t.retiredAt);
}

/** {@link liveIntegrationOn} for the unaliased table. */
export const liveIntegrationWhere: SQL = liveIntegrationOn(integrations);

/** {@link notLiveIntegrationOn} for the unaliased table. */
export const notLiveIntegrationWhere: SQL = notLiveIntegrationOn(integrations);

/** `integrations.retired_at IS NULL`: {@link notRetiredIntegrationOn}, unaliased. */
export const notRetiredIntegrationWhere: SQL = notRetiredIntegrationOn(integrations);

/** The evidenced arm (AECI-1091): live over `connector_evidenced_pairs`, or an
 *  `alias()` of it. The same rule as {@link liveIntegrationOn}, named apart. */
export function liveEvidencedPairOn(t: EvidencedPairEndpointColumns): SQL {
  return sql`(${notEndedOn(t)} AND ${noHiddenEndpointOn([
    t.productAId,
    t.productBId,
    t.connectorProductId,
  ])})`;
}

/** {@link liveEvidencedPairOn} for the unaliased table. */
export const liveEvidencedPairWhere: SQL = liveEvidencedPairOn(connectorEvidencedPairs);

/** Not live: the exact complement of {@link liveEvidencedPairWhere}. */
export const notLiveEvidencedPairWhere: SQL = not(liveEvidencedPairWhere);

/**
 * The live row count of `integrations`, read in about one row per row (AECI-2393).
 *
 * `count(*) WHERE liveIntegrationWhere` probes `products` three times for every row,
 * once per endpoint, so it read about six rows per integration (10,600 a run on
 * production, 2026-12). Since AECI-2395 the probe reads `products_hidden_idx`, which
 * brought it to about four, still four times this form. This is the same number as one
 * statement:
 *
 *   (not retired, not vetoed) − (not retired, not vetoed, with a hidden endpoint)
 *
 * The first part is one pass over the table. The second reads only the edges that
 * touch a hidden product, through the endpoint indexes off `products_hidden_idx`.
 * A NULL connector matches no hidden id in either form, as in the `NOT EXISTS`.
 * `live-integration-count.spec.ts` proves the two forms agree and pins the plan.
 */
export async function countLiveIntegrations(db: Db): Promise<number> {
  const notRetiredOrVetoed = notEndedOn(integrations);
  return subtractCounts(
    db,
    db.select({ value: count() }).from(integrations).where(notRetiredOrVetoed),
    db
      .select({ value: count() })
      .from(integrations)
      .where(
        and(
          notRetiredOrVetoed,
          or(
            inArray(integrations.sourceProductId, hiddenProductIds(db)),
            inArray(integrations.targetProductId, hiddenProductIds(db)),
            inArray(integrations.poweredByProductId, hiddenProductIds(db)),
          ),
        ),
      ),
  );
}

/** {@link countLiveIntegrations} for `connector_evidenced_pairs`: the same count as
 *  `count(*) WHERE liveEvidencedPairWhere`, at about one row per pair. */
export async function countLiveEvidencedPairs(db: Db): Promise<number> {
  const notRetiredOrVetoed = notEndedOn(connectorEvidencedPairs);
  return subtractCounts(
    db,
    db.select({ value: count() }).from(connectorEvidencedPairs).where(notRetiredOrVetoed),
    db
      .select({ value: count() })
      .from(connectorEvidencedPairs)
      .where(
        and(
          notRetiredOrVetoed,
          or(
            inArray(connectorEvidencedPairs.productAId, hiddenProductIds(db)),
            inArray(connectorEvidencedPairs.productBId, hiddenProductIds(db)),
            inArray(connectorEvidencedPairs.connectorProductId, hiddenProductIds(db)),
          ),
        ),
      ),
  );
}

/** The hidden products' ids, read off the partial `products_hidden_idx`. */
export function hiddenProductIds(db: Db) {
  return db.select({ id: products.id }).from(products).where(isNotNull(products.hiddenAt));
}

/** `all − touchingHidden` in ONE statement, so a write between two reads cannot
 *  skew the difference. */
async function subtractCounts(db: Db, all: SQLWrapper, touchingHidden: SQLWrapper) {
  const [row] = await db.all<{ value: number }>(
    sql`SELECT (${all}) - (${touchingHidden}) AS "value"`,
  );
  return Number(row?.value ?? 0);
}

/**
 * The public vendor `integration_count`: the vendor's REACH (AECI-1897, ruled
 * 2026-11-23, `STAGE_1_5_SPEC.md` §13.5). It counts the distinct live delivered edges
 * that touch any of the vendor's visible products. A reader comes to learn what
 * connects to a vendor's tools, not how many edges the vendor built.
 *
 *   - **Both arms.** `integrations` by source or target, and
 *     `connector_evidenced_pairs` by either endpoint or the connector. The connector
 *     disjunct is the product rule's §12.5 option B, so a connector vendor's count is
 *     its reach.
 *   - **Distinct by construction.** Each arm counts edge rows. An edge between two of
 *     the vendor's own products satisfies the OR once, so it counts once. Summing the
 *     stored `products.integration_count` would count it twice.
 *   - **The index plan (AECI-1483).** The OR sits at the top level of each WHERE, one
 *     `IN (owned set)` per endpoint column, so SQLite drives each leg off that column's
 *     index (`integrations_source_idx`, `connector_evidenced_pairs_product_a_idx` and
 *     the rest). Do not fold it into one correlated `EXISTS`.
 *   - **Visible products only.** The owned set uses the `productCount` extra's test.
 *     The live predicates already drop an edge with a hidden endpoint, so this is
 *     the same answer stated where a reader of the set looks for it.
 *
 * `vendorIdSql` is the outer correlated column, qualified (`"vendors"."id"` in the
 * relational builder): a bare `"id"` is shadowed by the subqueries' own tables.
 *
 * Ownership is a different question. `vendor-owned-integrations.ts` (lockstep 14b)
 * keeps the `built_by_vendor_id` rule for the admin owner test. The datatool reindex
 * (`buildVendorRecords`, lockstep 6b) carries the same text as raw SQL.
 */
export function vendorReachCountSql(vendorIdSql: string): SQL<number> {
  const owned = `SELECT pv.product_id FROM product_vendors pv JOIN products vp ON vp.id = pv.product_id WHERE pv.vendor_id = ${vendorIdSql} AND ${visibleProductSql('vp')}`;
  return sql<number>`((SELECT count(*) FROM integrations ri WHERE (
      ri.source_product_id IN (${sql.raw(owned)}) OR ri.target_product_id IN (${sql.raw(owned)})
    ) AND ${sql.raw(liveIntegrationSql('ri'))})
    + (SELECT count(*) FROM connector_evidenced_pairs rep WHERE (
      rep.product_a_id IN (${sql.raw(owned)}) OR rep.product_b_id IN (${sql.raw(owned)})
        OR rep.connector_product_id IN (${sql.raw(owned)})
    ) AND ${sql.raw(liveEvidencedPairSql('rep'))}))`;
}

/** The in-memory RETIRE test, for rows already loaded. It does not know about
 *  hidden endpoints: it backs the retire and restore refusals, which ask only
 *  whether the row is retired. */
export function isLiveIntegration(row: { readonly retiredAt: string | null | undefined }): boolean {
  return row.retiredAt === null || row.retiredAt === undefined;
}

/**
 * Refuse a vendor write on a retired row: `409 INTEGRATION_RETIRED`. The owner's
 * restore is the only write a retired row accepts. Called after the ownership and
 * connector-powered checks, so a caller that could not write the row anyway gets
 * that answer first.
 *
 * Withdrawing an existing attestation (`DELETE …/attestation`) is deliberately not
 * gated, for the reason AECI-705 gave for not gating it on connector-powered rows:
 * withdrawing a position is always allowed.
 */
export function assertIntegrationLive(row: { readonly retiredAt?: string | null }): void {
  if (isLiveIntegration({ retiredAt: row.retiredAt })) return;
  throw integrationRetiredError();
}

/**
 * The `409 INTEGRATION_VETOED` a restore of a vetoed row answers (AECI-2042). A veto
 * is not a retire: neither the owner's restore nor the admin restore brings the row
 * back. Only the vetoing vendor's withdraw or an AECi lift ends the veto.
 */
export function integrationVetoedError(): ApiError {
  return new ApiError(
    409,
    ApiErrorCode.INTEGRATION_VETOED,
    'A vendor of one of the two products removed this integration from its product. It stays off the site while that removal stands.',
  );
}

/** The `409 INTEGRATION_RETIRED` a write on a retired row answers. */
export function integrationRetiredError(): ApiError {
  return new ApiError(
    409,
    ApiErrorCode.INTEGRATION_RETIRED,
    'This integration has been retired by its owner. It can be changed again once the owner restores it.',
  );
}

/**
 * A batch statement that ABORTS the batch when the integration is retired at commit
 * time. For writes whose pre-check read the row live but which can commit after a
 * retire landed (a contest submit). Same `json()` abort as the claim and contest
 * sentinels: D1 has no interactive transactions, so a batch cannot branch.
 * {@link isIntegrationRetiredRaceError} recognises it.
 */
export function integrationLiveSentinel(db: Db, integrationId: string) {
  return db
    .select({
      guard: sql`CASE WHEN ${integrations.retiredAt} IS NOT NULL THEN json('integration-retired') END`,
    })
    .from(integrations)
    .where(eq(integrations.id, integrationId));
}

/** True for the error {@link integrationLiveSentinel} raises, in D1 or SQLite. Use it
 *  only in a batch whose other statements call `json()` nowhere else. */
export function isIntegrationRetiredRaceError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    const text = String((current as { message?: unknown }).message ?? current);
    if (/malformed JSON/i.test(text) || text.includes('integration-retired')) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
