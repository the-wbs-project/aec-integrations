/**
 * The connector-catalogue page ingest (AECI-714 / `STAGE_1_5_SPEC.md` §13).
 *
 * A PLANNER, in the same shape as `./promote-claims.ts`: it reads, decides, and
 * returns statements — it executes nothing. The caller splices the plan into the one
 * `db.batch` the ADR 0021 commit step owns, so every row this page writes and its
 * single `audit_log` row commit or roll back together (§26.1).
 *
 * ── WHY EVERY STATEMENT IS AN UPSERT ────────────────────────────────────────
 * A catalogue is 3,573 stubs today and ~15k once Zapier lands, so it arrives PAGED
 * and the pages are not atomic with each other — one `promote_jobs` ledger row
 * protects one commit, not N. Whole-page idempotence is therefore the only
 * correctness property available across pages, and it is bought by keying every
 * table on the review app's own record id: each statement is
 * `onConflictDoUpdate({ target: <table>.id })`, so re-sending a page is harmless.
 *
 * The id is not the review app's whole identity, though. A mapping is also unique on
 * `(stub, product)` and a surface on `(catalogue, role)`, and the review app re-keys a
 * row when it deletes and re-creates it. An incoming row that takes such a key from a
 * stored row of another id in the same catalogue replaces it, in this batch, and is
 * reported in `replaced[]` (AECI-2439; see the note above the surfaces loop).
 *
 * ── WHY UNCHANGED ROWS EMIT NO STATEMENT ────────────────────────────────────
 * The pre-read below is not only for foreign-key resolution; it computes
 * created/updated/unchanged, which lets an unchanged row be dropped from the batch
 * entirely. That is what makes a full-mirror re-sync of a 15k-row catalogue free
 * rather than 15k writes, and it is what lets the audit row obey
 * `./retention-prune.ts`'s rule 4 — **a run that changes nothing writes no audit
 * row.** `audit_log` rows are kept four years (§26.6, AECI-1638), so a scheduled re-sync
 * would otherwise deposit thousands of "nothing happened" rows a week that stay for four
 * years.
 *
 * ── REACH-TIER CLAIMS, AND WHY THEY DO NOT REPLACE WHOLESALE (AECI-891) ─────
 * Operator ruling 2026-09-13: a claim may anchor to a REACHED pair, so `claims` gained
 * `connector_pair_id` and this page gained a `claims[]` array.
 *
 * The product arm (`./promote-claims.ts`) replaces an integration's claims by origin:
 * a claim the payload dropped is deleted or converted, because one promote carries an
 * integration's claims WHOLE. **This arm does not, and must not.** A page is a slice of
 * a catalogue, not a complete statement about any pair — a claim missing from this page
 * is a claim on a different page, exactly like every other row here. Replace-by-absence
 * would make page 2 of a sync silently delete what page 1 committed, and nothing in the
 * protocol orders the pages or even requires them to arrive.
 *
 * So claims join the rest of this endpoint's discipline instead: **upsert keyed on the
 * review record id, with removal stated explicitly in `deleted.claims[]`.** Within one
 * claim the `aeci` attestation slot IS replaced, because a claim always travels whole —
 * that scope is a single record, never a page. Vendor slots are never touched, and a
 * `origin = 'vendor'` claim is never deleted by promote, both matching §3's rules 2 and 3.
 *
 * ── WHAT THIS MODULE DELIBERATELY DOES NOT DO ───────────────────────────────
 * No count is recomputed, no index is touched, no cache tag is emitted. §13.5 is
 * categorical: *"Reachable never counts — not in the heading, not in
 * `integration_count`, not in a facet, not in the home stats."* The only surface that
 * renders this data is the admin reader AECI-722 shipped (`/admin/connectors`), which is
 * uncacheable; the public surfaces AECI-715 / 716 are still unbuilt and still own the
 * cache-tag decision. Real rows have been here since the AECI-764 production sync of
 * 2026-09-10, so a change to this planner now moves live data. `connector_evidenced_pairs` — the delivered
 * tier — is never written here at all: it is AECI-721's, and the review app has no
 * such table to project.
 */

import type {
  AuditLogEntry,
  PromoteConnectorClaim,
  PromoteConnectorMapping,
  PromoteConnectorPagePayload,
  PromoteConnectorPageResponse,
  PromoteConnectorPair,
  PromoteConnectorReplaced,
  PromoteConnectorStub,
  PromoteConnectorSurface,
  PromoteConnectorTableCounts,
  PromoteSkipped,
} from '@aeci/shared';
import { ApiErrorCode, CONNECTOR_DECISION_STATUSES } from '@aeci/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import { ApiError } from '../errors';
import {
  attestations,
  claims,
  connectorCatalogs,
  connectorCatalogSurfaces,
  connectorPairs,
  connectorStubMappings,
  connectorStubs,
  products,
} from '../db/schema';
import { claimProvenance } from './attestation-authority';
import type { BatchStmt, BatchTuple } from './audit';
import {
  loadThreadsOnClaims,
  planClaimRemovedThreadCloses,
  threadsOnClaimsQuery,
  type ClaimThreadRow,
  type PlannedThreadDetach,
} from './claim-thread-lifecycle';
import { loadDataObjectResolver, type DataObjectResolver } from './data-object-vocabulary';
import { liveAttestationsWhere } from './drizzle-helpers';
import { chunked } from './promote-claims';
import { abortExpr, ONE_ROW, runBatch } from '../db/batch';

/**
 * The one `attestations.source` promote may write, on either arm. Vendor slots belong to
 * the portal (`STAGE_2_ATTESTATIONS_SPEC.md` §2.1) and a promote that filled one would
 * collide with the live vendor row on `attestations_slot_key`.
 */
const AECI_SOURCE = 'aeci';

/** Reasons that reach `skipped[]`. Constants so the specs assert the same strings. */
export const SKIP_CONNECTOR_UNPROMOTED =
  'the connector platform for this catalogue is not promoted yet';
export const SKIP_MAPPING_PRODUCT_UNPROMOTED =
  'the mapped product is not promoted yet (send the mapping again once it is)';
/** AECI-2439. Re-sendable: once the other record lands on its own key or leaves this
 *  one, the next send writes this row. */
export const SKIP_MAPPING_KEY_HELD =
  'takes a (stub, product) or stub-level decision that another mapping on this page still holds (send it again once that mapping moves or is deleted)';
export const SKIP_MISSING_STUB =
  'references a stub that is neither on this page nor already stored (send the stub page first)';

// ── Reach-tier claim skips (AECI-891) ──────────────────────────────────────────
// All of these are re-sendable in the §3a sense EXCEPT the two marked otherwise, which
// describe a review-side data conflict the caller has to resolve before re-sending.
/** The pair is on a page not yet sent, or it rode this page and was itself skipped. */
export const SKIP_CLAIM_MISSING_PAIR =
  'references a connector pair that is neither written by this page nor already stored (send the pair first)';
/** Not re-sendable as-is: the pair belongs to another catalogue, so this page has no
 *  authority over it — see the scoping note in the claims section. */
export const SKIP_CLAIM_FOREIGN_PAIR =
  'references a connector pair that belongs to a different catalogue; a page may only claim on its own';
/** Not re-sendable as-is: the term has to be added to the closed vocabulary by AECi, or
 *  the review app has to send one that exists. */
export const SKIP_CLAIM_DATA_OBJECT =
  'did not resolve to the seeded data_object vocabulary (find-only; promote may not mint a term)';
/** Not re-sendable as-is: two review records assert one `(pair, dataObject, direction)`,
 *  which `claims_identity_key` permits exactly one of. Since AECI-2440 a stored twin of a
 *  different id is replaced instead, so this now means one of: two claims on this page
 *  assert the identity, the twin is vendor-origin, the twin has an open private thread,
 *  or this page re-asserts the twin. */
export const SKIP_CLAIM_IDENTITY_TAKEN =
  'asserts a (pair, dataObject, direction) another claim already holds; claim identity is unique';
/** Rule 2 of `STAGE_2_ATTESTATIONS_SPEC.md` §3, applied to the delete path. */
export const SKIP_CLAIM_VENDOR_ORIGIN =
  'is vendor-origin; promote curates alongside a vendor but never deletes or overwrites its claims';
/** Promote writes the `aeci` slot only — same rule and same wording as the product arm. */
export const SKIP_CLAIM_VENDOR_ATTESTATION =
  "attestation source is vendor-owned; promote writes only 'aeci'";

/** The plan, mirroring `ClaimIngestPlan` so both ingests read and splice alike. */
export interface ConnectorPagePlan {
  /** FK-safe by construction — see {@link planConnectorCatalogPage}'s ordering note. */
  statements: BatchStmt[];
  /** The summary row, when the page wrote, then one `thread.closed` row per open private
   *  thread a claim delete closed (AECI-1536). An array so the caller's `audit()` wrapper
   *  and batch splice are identical to the claims path. */
  audits: AuditLogEntry[];
  /** AECI-1536: what a failed batch re-reads to name a thread race. */
  plannedThreadDetaches: PlannedThreadDetach[];
  skipped: PromoteSkipped[];
  counts: PromoteConnectorPageResponse['counts'];
  /** False when nothing changed. Gates the audit row and the caller's `wrote`. */
  wrote: boolean;
  /**
   * Products whose §13.7 reach line this page may have moved — a CACHE-KEY set,
   * and nothing else (AECI-892).
   *
   * Deliberately NOT called `affectedProducts`. That name is absent from the
   * connector ledger on purpose, because carrying it would let a replay call
   * `recomputeProductCounts` and violate §13.5's "reachable never counts". These
   * ids reach `cacheTagsForConnectorPage` and no counter.
   *
   * Ids rather than slugs: the planner's product read is scoped to the page's own
   * references, and a pair can move the reach of a product no row on this page
   * mentions. Slugs are resolved post-commit, where an extra read costs nothing
   * and cannot touch the batch.
   */
  purgeProductIds: string[];
  /** AECI-2439: stored rows this page deletes because an incoming row of a different
   *  id took their natural key. Empty when none. Surfaced on the job result and the
   *  audit row, so a replacement is never a silent overwrite. */
  replaced: PromoteConnectorReplaced[];
}

// ── the vendor-managed freeze, at plan time and at commit time ──────────────────

/** The one refusal for a vendor-managed catalogue, from either half of the check. */
export function catalogVendorManagedError(catalogId: string): ApiError {
  return new ApiError(
    409,
    ApiErrorCode.CATALOG_VENDOR_MANAGED,
    `Connector catalogue "${catalogId}" is vendor-managed on AECi; the review lane is ` +
      `frozen for it and this page was not written. Re-sending will not help. If the ` +
      `catalogue should return to review authorship, an AECi operator flips it back ` +
      `via PATCH /api/admin/connector-catalogs/:id.`,
  );
}

/**
 * The commit-time half of the AECI-720 freeze (AECI-1084). A batch statement that
 * ABORTS the whole page when the catalogue is `vendor`-managed by the time the batch
 * runs, so a page planned before an operator's flip writes nothing after it.
 *
 * The mirror of `catalogStillVendorManagedSentinel` in `./connector-mapping-edit.ts`,
 * with the predicate inverted: the edit needs `vendor`, the sync needs anything else. A
 * catalogue this page is creating has no row yet and passes, which is right, because a
 * new catalogue starts `review` by column default. Same `json()` abort as every other
 * sentinel here: SQLite has no `RAISE()` outside triggers. Selected FROM `ONE_ROW`, so it
 * evaluates exactly once.
 */
export function catalogNotVendorManagedSentinel(db: Db, catalogId: string) {
  return db
    .select({
      guard: sql`CASE WHEN EXISTS (SELECT 1 FROM ${connectorCatalogs}
        WHERE ${connectorCatalogs.id} = ${catalogId} AND ${connectorCatalogs.managedBy} = 'vendor')
        THEN ${abortExpr('catalog-vendor-managed-during-promote', { inline: true })} END`,
    })
    .from(ONE_ROW);
}

/**
 * True when a failed connector batch is a `json()` sentinel abort. SQLite does not echo
 * the argument, so the message alone cannot say WHICH sentinel fired. The caller
 * therefore re-reads the flag ({@link isCatalogVendorManaged}) before it picks
 * `CATALOG_VENDOR_MANAGED`, the way `anyVendorOwnedTwin` picks between the product
 * arm's two sentinels. Walks the `cause` chain because D1 wraps the SQLite error.
 */
export function isSentinelAbort(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    if (/malformed JSON/i.test(String((current as { message?: unknown }).message ?? current)))
      return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** The post-failure re-read for {@link catalogNotVendorManagedSentinel}. */
export async function isCatalogVendorManaged(db: Db, catalogId: string): Promise<boolean> {
  const [row] = await db
    .select({ managedBy: connectorCatalogs.managedBy })
    .from(connectorCatalogs)
    .where(eq(connectorCatalogs.id, catalogId))
    .limit(1);
  return row?.managedBy === 'vendor';
}

/**
 * The commit-time half of a natural-key replacement (AECI-2439). Placed straight after
 * the guarded DELETE, it aborts the whole page when the replaced row still exists. The
 * DELETE is guarded on the key the plan read, so a row another promote moved to a new
 * key between the plan and the commit survives it. Without this sentinel the incoming
 * row would still land on the freed key, and `replaced[]` and the audit row would
 * report a deletion that never happened. Same `json()` abort as every sentinel here.
 */
function replacedRowGoneSentinel(
  db: Db,
  table: typeof connectorStubMappings | typeof connectorCatalogSurfaces | typeof claims,
  id: string,
) {
  return db
    .select({
      guard: sql`CASE WHEN EXISTS (SELECT 1 FROM ${table} WHERE ${table.id} = ${id})
        THEN ${abortExpr('connector-replaced-row-changed-during-promote', { inline: true })} END`,
    })
    .from(ONE_ROW);
}

/** The post-failure re-read for {@link replacedRowGoneSentinel}: true when a row the
 *  plan meant to replace is still stored, so the abort was this race. */
export async function anyReplacedRowRemains(
  db: Db,
  replaced: readonly PromoteConnectorReplaced[],
): Promise<boolean> {
  const ids = (entity: PromoteConnectorReplaced['entity']) =>
    replaced.filter((r) => r.entity === entity).map((r) => r.id);
  const reads: BatchStmt[] = [
    ...chunked(ids('mapping')).map((c) =>
      db
        .select({ id: connectorStubMappings.id })
        .from(connectorStubMappings)
        .where(inArray(connectorStubMappings.id, c)),
    ),
    ...chunked(ids('surface')).map((c) =>
      db
        .select({ id: connectorCatalogSurfaces.id })
        .from(connectorCatalogSurfaces)
        .where(inArray(connectorCatalogSurfaces.id, c)),
    ),
    ...chunked(ids('claim')).map((c) =>
      db.select({ id: claims.id }).from(claims).where(inArray(claims.id, c)),
    ),
  ];
  if (!reads.length) return false;
  const rows = (await runBatch(db, reads as BatchTuple)) as unknown[][];
  return rows.some((r) => r.length > 0);
}

function emptyCounts(): PromoteConnectorTableCounts {
  return { created: 0, updated: 0, unchanged: 0, deleted: 0, skipped: 0 };
}

/** Normalise `undefined` (absent on the wire) and `null` (stored) to one value, so
 *  change detection does not report a difference that does not exist. */
function norm(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  // JSON columns come back parsed; compare them structurally. The review app emits a
  // stable serialisation, so key order is not a source of false positives.
  if (typeof value === 'object') return JSON.stringify(value);
  return value;
}

/**
 * This page's claims, tolerating their ABSENCE (AECI-891).
 *
 * `PromoteConnectorPagePayloadSchema` defaults the array, so a parsed page always has
 * one — but the inline-params path through `runPromoteWorkflow` **casts rather than
 * re-parses**, and Workflows are at-least-once. An instance created before AECI-891
 * shipped carries params with no `claims` key at all, and it can replay days later
 * against this code. Iterating it directly would throw `page.claims is not iterable` and
 * turn an in-flight connector page into a dead job.
 *
 * Same forward-compatibility rule as `PromoteWorkflowParams.kind`, which is absent for
 * the product arm precisely so pre-AECI-714 instances still replay. `deleted.claims` is
 * covered by the `deleted?.` optional chain that was already there.
 */
function pageClaims(page: PromoteConnectorPagePayload): readonly PromoteConnectorClaim[] {
  return page.claims ?? [];
}

/**
 * A mapping's natural key, the identity the review app actually holds (AECI-2439).
 * Mirrors the two unique indexes: `connector_stub_mappings_pair_idx` on
 * `(stub_id, product_id)` for a product-bearing row, and the partial
 * `connector_stub_mappings_decision_idx` on `stub_id` for a stub-level decision. A
 * product-bearing row whose product went NULL under ON DELETE SET NULL has no key,
 * because SQLite treats NULLs as distinct and no index can clash on it.
 */
function mappingNaturalKey(stubId: string, productId: string | null, status: string) {
  if ((CONNECTOR_DECISION_STATUSES as readonly string[]).includes(status))
    return `${stubId}|decision`;
  return productId ? `${stubId}|${productId}` : null;
}

/** True when every projected column already holds the incoming value. */
function unchanged(existing: Record<string, unknown>, incoming: Record<string, unknown>): boolean {
  return Object.keys(incoming).every((k) => norm(existing[k]) === norm(incoming[k]));
}

/**
 * Everything the plan needs, in ONE batched read.
 *
 * Six questions, each preventing a specific failure:
 *   1. Which of this page's rows already exist, and with what values? — the basis of
 *      created/updated/unchanged, and of dropping unchanged rows entirely.
 *   2. Which referenced products are promoted? — an unpromoted product is a skip;
 *      without this read the foreign key fails and takes the whole page down.
 *   3. Which referenced stubs exist? — pages are not atomic with each other, so a
 *      pair or mapping can legitimately name a stub a later page carries.
 *   4. Which referenced PAIRS exist, and whose catalogue are they? — same dangling-
 *      reference rule for claims, plus the scoping check that stops one catalogue's
 *      page claiming on another's pairs.
 *   5. Which claims already exist? Asked TWICE and both are needed: **by id**, because
 *      the id is this arm's upsert key (and covers `deleted.claims` too), and **by
 *      anchor**, because `claims_identity_key` is unique on `(anchor, dataObject,
 *      direction)` and a second record id asserting a held identity would otherwise fail
 *      the whole batch at commit rather than land in `skipped[]`. A claim re-anchored to
 *      a different pair review-side is exactly the row the by-id read catches and the
 *      by-anchor read cannot.
 *   6. Which live attestations hang off this page's claims? — the `aeci` slot is updated
 *      in place rather than churned, so its id has to be known before the batch is built.
 *      Only the page's own claim ids are needed: deleted claims cascade, and anchor-found
 *      claims are read for collision detection only.
 *
 * Every `IN (…)` is chunked at `ID_CHUNK`: D1 caps bound parameters per statement
 * well below what SQLite allows locally, and better-sqlite3 will not reproduce the
 * failure. Batched rather than sequential for the `GET /api/vendor/updates` reason
 * (AECI-627) — one D1 round trip instead of twenty-six.
 */
async function preread(db: Db, page: PromoteConnectorPagePayload) {
  const stubIds = new Set<string>(page.stubs.map((s) => s.id));
  for (const m of page.mappings) stubIds.add(m.stubId);
  for (const p of page.pairs) {
    stubIds.add(p.stubAId);
    stubIds.add(p.stubBId);
  }
  const productIds = new Set<string>();
  if (page.catalog.connectorProductId) productIds.add(page.catalog.connectorProductId);
  for (const m of page.mappings) if (m.productId) productIds.add(m.productId);

  // Pair ids the page WRITES plus pair ids its claims merely REFERENCE. Unioned into one
  // read rather than two: a claim-referenced pair that also rides this page must resolve
  // to the same row either way, and `existingPairs` is keyed by id so the extra entries
  // are inert for the pair tally.
  const pairIds = new Set<string>(page.pairs.map((p) => p.id));
  for (const c of pageClaims(page)) pairIds.add(c.connectorPairId);

  const pageClaimIds = pageClaims(page).map((c) => c.id);
  const claimIds = new Set<string>([...pageClaimIds, ...(page.deleted?.claims ?? [])]);

  const groups = {
    products: chunked([...productIds]),
    stubs: chunked([...stubIds]),
    surfaces: chunked(page.surfaces.map((s) => s.id)),
    // The ids this page ASSERTS plus the ids it DELETES. The deleted half is only
    // for AECI-892's purge set — a deleted row is the one place the pre-read holds
    // the only surviving copy of which product just lost reach — and it is inert
    // for change detection, which only ever looks up `page.mappings` ids.
    mappings: chunked([...page.mappings.map((m) => m.id), ...(page.deleted?.mappings ?? [])]),
    pairs: chunked([...pairIds]),
    claimsById: chunked([...claimIds]),
    claimsByAnchor: chunked([...pairIds]),
    attestations: chunked(pageClaimIds),
    // AECI-1536: the threads on the claims this page DELETES, which the delete detaches.
    threadedClaims: chunked([...new Set(page.deleted?.claims ?? [])]),
  };

  const reads: BatchStmt[] = [
    db.select().from(connectorCatalogs).where(eq(connectorCatalogs.id, page.catalog.id)),
    ...groups.products.map((c) =>
      db.select({ id: products.id }).from(products).where(inArray(products.id, c)),
    ),
    ...groups.stubs.map((c) =>
      db.select().from(connectorStubs).where(inArray(connectorStubs.id, c)),
    ),
    ...groups.surfaces.map((c) =>
      db.select().from(connectorCatalogSurfaces).where(inArray(connectorCatalogSurfaces.id, c)),
    ),
    ...groups.mappings.map((c) =>
      db.select().from(connectorStubMappings).where(inArray(connectorStubMappings.id, c)),
    ),
    ...groups.pairs.map((c) =>
      db.select().from(connectorPairs).where(inArray(connectorPairs.id, c)),
    ),
    ...groups.claimsById.map((c) => db.select().from(claims).where(inArray(claims.id, c))),
    // `anchor_id` is the generated `coalesce(...)` column the identity index is built on,
    // so this read and the uniqueness it guards cannot drift apart.
    ...groups.claimsByAnchor.map((c) =>
      db.select().from(claims).where(inArray(claims.anchorId, c)),
    ),
    ...groups.attestations.map((c) =>
      db
        .select()
        .from(attestations)
        // `liveAttestationsWhere`, not a bare `retracted_at IS NULL`, so retraction
        // semantics stay defined in one place — and `deprecated_at` must never gate it,
        // being a version stamp rather than a withdrawal.
        .where(and(inArray(attestations.claimId, c), liveAttestationsWhere)),
    ),
    // Appended after the reads above, never inserted among them. Every read is unpacked
    // by POSITION via `take()`, so inserting a statement anywhere in the middle silently
    // re-points every map below it — `existingPairs` ends up keyed on `undefined` and change
    // detection reports every pair as new. Appending is the one edit that cannot
    // do that.
    //
    // Every product currently mapped to a stub this page touches (AECI-892). A
    // pair row can appear or vanish without any mapping changing — that is exactly
    // what AECI-890's derived-pair materialisation did, 669 rows and not one
    // mapping — and the reach of both its endpoints moves anyway. Keyed on
    // `stub_id` rather than on the mapping id, so it answers "who is on this stub"
    // rather than "what did the page send".
    ...groups.stubs.map((c) =>
      db
        .select({
          // `id`, `status` and `catalogId` serve AECI-2439's natural-key lookup, which
          // asks the same "who is on this stub" question of the same rows.
          id: connectorStubMappings.id,
          stubId: connectorStubMappings.stubId,
          productId: connectorStubMappings.productId,
          status: connectorStubMappings.status,
          catalogId: connectorStubMappings.catalogId,
        })
        .from(connectorStubMappings)
        .where(inArray(connectorStubMappings.stubId, c)),
    ),
    // AECI-1536, appended after the mappings read for the reason above: every thread on
    // a claim this page deletes (§15.5).
    ...groups.threadedClaims.map((c) => threadsOnClaimsQuery(db, c)),
    // AECI-2439, appended last for the same reason: this catalogue's surfaces, keyed on
    // role, so a surface re-created under a new id can replace the stale one. A
    // catalogue has a handful of surfaces, so one unchunked read with one parameter.
    db
      .select({
        id: connectorCatalogSurfaces.id,
        surfaceRole: connectorCatalogSurfaces.surfaceRole,
      })
      .from(connectorCatalogSurfaces)
      .where(eq(connectorCatalogSurfaces.catalogId, page.catalog.id)),
  ];

  const rows = (await runBatch(db, reads as BatchTuple)) as Record<string, unknown>[][];

  let at = 0;
  const take = (count: number) => rows.slice(at, (at += count)).flat();
  const existingCatalog = take(1)[0];
  const promotedProducts = new Set(take(groups.products.length).map((r) => r.id as string));
  const existingStubs = new Map(take(groups.stubs.length).map((r) => [r.id as string, r]));
  const existingSurfaces = new Map(take(groups.surfaces.length).map((r) => [r.id as string, r]));
  const existingMappings = new Map(take(groups.mappings.length).map((r) => [r.id as string, r]));
  const existingPairs = new Map(take(groups.pairs.length).map((r) => [r.id as string, r]));

  // The two claim reads overlap by construction (a claim on one of this page's pairs is
  // found by both), so they are folded into ONE id-keyed map. `existingClaimsByAnchor`
  // then indexes that same map, which is what keeps the two views from disagreeing.
  const existingClaims = new Map<string, Record<string, unknown>>();
  for (const row of [...take(groups.claimsById.length), ...take(groups.claimsByAnchor.length)]) {
    existingClaims.set(row.id as string, row);
  }

  const liveAttestations = new Map<string, Record<string, unknown>[]>();
  for (const row of take(groups.attestations.length)) {
    const claimId = row.claimId as string;
    const list = liveAttestations.get(claimId);
    if (list) list.push(row);
    else liveAttestations.set(claimId, [row]);
  }

  // Matching the mappings read. See the note on that statement.
  const mappedProductsByStub = new Map<string, Set<string>>();
  const mappingByNaturalKey = new Map<string, Record<string, unknown>>();
  for (const row of take(groups.stubs.length)) {
    const key = mappingNaturalKey(
      row.stubId as string,
      row.productId as string | null,
      row.status as string,
    );
    if (key) mappingByNaturalKey.set(key, row);
    const productId = row.productId as string | null;
    if (!productId) continue;
    const stubId = row.stubId as string;
    const set = mappedProductsByStub.get(stubId);
    if (set) set.add(productId);
    else mappedProductsByStub.set(stubId, new Set([productId]));
  }

  // AECI-1536: after the mappings take, matching the read order.
  const threadsOnDeletedClaims: ClaimThreadRow[] = [];
  for (const row of take(groups.threadedClaims.length)) {
    if (row.claimId) {
      threadsOnDeletedClaims.push({
        id: row.id as string,
        claimId: row.claimId as string,
        closedAt: (row.closedAt as string | null) ?? null,
      });
    }
  }

  // AECI-2439: after the thread take, matching the read order.
  const surfaceByRole = new Map(take(1).map((r) => [r.surfaceRole as string, r]));

  return {
    existingCatalog,
    promotedProducts,
    existingStubs,
    existingSurfaces,
    existingMappings,
    existingPairs,
    existingClaims,
    liveAttestations,
    mappedProductsByStub,
    mappingByNaturalKey,
    surfaceByRole,
    threadsOnDeletedClaims,
  };
}

/**
 * Plan one page of one catalogue.
 *
 * Statement ordering is structural rather than something each branch has to
 * remember — the arrays are built separately and concatenated at the end:
 *
 *   [sentinel]        the AECI-1084 `managed_by` guard, only when the page writes. It
 *                     reads and writes nothing; it aborts the batch on a vendor-managed
 *                     catalogue. The caller's ledger insert still precedes it.
 *   deletes           DELETES FIRST, and that is load-bearing rather than tidiness.
 *                     A surface re-roled `apps` → `all` upserted before the old `all`
 *                     row is deleted trips `connector_catalog_surfaces_role_idx`, and
 *                     a stub-level decision moved from one row to another trips
 *                     `connector_stub_mappings_decision_idx`. A delete only ever
 *                     targets an id the page does not re-assert, so deletes never
 *                     contend with the upserts.
 *                     AECI-2439's natural-key replacements join them here, so a
 *                     re-keyed row's stale twin is gone before the new id lands.
 *   catalog           the FK parent of everything below, in the SAME batch — which is
 *                     what makes a page self-sufficient and order-independent.
 *   surfaces          FK → catalogs
 *   stubs             FK → catalogs
 *   mappings          FK → stubs, catalogs, products
 *   pairs             FK → catalogs, stubs
 *   [audit]           appended last by the caller, only when `wrote`
 */
export async function planConnectorCatalogPage(
  db: Db,
  page: PromoteConnectorPagePayload,
  now: string = new Date().toISOString(),
): Promise<ConnectorPagePlan> {
  const counts = {
    catalogs: emptyCounts(),
    surfaces: emptyCounts(),
    stubs: emptyCounts(),
    mappings: emptyCounts(),
    pairs: emptyCounts(),
    claims: emptyCounts(),
  };
  const skipped: PromoteSkipped[] = [];
  const catalogId = page.catalog.id;

  const {
    existingCatalog,
    promotedProducts,
    existingStubs,
    existingSurfaces,
    existingMappings,
    existingPairs,
    existingClaims,
    liveAttestations,
    mappedProductsByStub,
    mappingByNaturalKey,
    surfaceByRole,
    threadsOnDeletedClaims,
  } = await preread(db, page);

  // ── the AECI-720 cutoff ────────────────────────────────────────────────────
  // A vendor-managed catalogue is frozen to the review lane: refuse the whole page.
  //
  // ORDERING IS LOAD-BEARING — this runs BEFORE the unpromoted-connector skip below,
  // not after. A vendor-managed catalogue whose platform happens to be unpromoted
  // (Make, n8n and Boomi today; Zapier and Workato until AECI-1064 promoted them on
  // 2026-09-23, reversing AECI-700) would
  // otherwise come back as a re-sendable `skipped[]` entry, telling the caller "try
  // again later" when the answer is permanently no. A policy refusal must not depend on
  // unrelated resolution state.
  //
  // It is a THROW and not a skip for the same reason: `REVIEW_APP_PROMOTE_API.md` §3a
  // binds all four connector skip kinds to *"this could not be resolved yet"* and
  // *"all four are re-sendable"*, and this is neither. Throwing here — before a single
  // statement is built — is also what makes the refusal write nothing: no rows, no
  // `promote_jobs` ledger row, and no `audit_log` row, because nothing changed.
  //
  // Refusing the PAGE is complete cover. Every child row below binds the page-level
  // `catalogId` rather than a caller-supplied one (and `mappings[].catalogId` is
  // deliberately not on the wire), so one page can only ever write one catalogue's rows.
  //
  // This is the PLAN-time half. The commit-time half is
  // {@link catalogNotVendorManagedSentinel}, which the return below puts at the head of
  // the statements so a flip between this read and the batch still writes nothing
  // (AECI-1084).
  if (existingCatalog?.['managedBy'] === 'vendor') throw catalogVendorManagedError(catalogId);

  // A catalogue whose connector platform is not promoted cannot be stored at all —
  // `connector_product_id` is NOT NULL. This is a live case, not a hypothetical:
  // Zapier's catalogue skipped whole until AECI-1064 promoted Zapier on 2026-09-23
  // (reversing the AECI-700 park), and Make, n8n and Boomi are still unpromoted. The whole page is
  // reported and dropped: not an error, and nothing is half-written.
  const connectorProductId = page.catalog.connectorProductId;
  if (!connectorProductId || !promotedProducts.has(connectorProductId)) {
    skipped.push({ ref: catalogId, kind: 'connector-catalog', reason: SKIP_CONNECTOR_UNPROMOTED });
    counts.catalogs.skipped = 1;
    counts.surfaces.skipped = page.surfaces.length;
    counts.stubs.skipped = page.stubs.length;
    counts.mappings.skipped = page.mappings.length;
    counts.pairs.skipped = page.pairs.length;
    counts.claims.skipped = pageClaims(page).length;
    return {
      statements: [],
      audits: [],
      skipped,
      counts,
      wrote: false,
      purgeProductIds: [],
      plannedThreadDetaches: [],
      replaced: [],
    };
  }

  // The claim vocabulary read is deliberately BELOW both early exits: a refused or
  // skipped page must cost exactly one batched read, not two. It is also gated on the
  // page actually carrying claims, because the overwhelming majority of pages are stubs
  // and mappings and would otherwise pay for a table they never touch.
  const resolveDataObject: DataObjectResolver | null = pageClaims(page).length
    ? await loadDataObjectResolver(db)
    : null;

  const deletes: BatchStmt[] = [];
  const upserts: BatchStmt[] = [];

  // ── the AECI-892 purge set ─────────────────────────────────────────────────
  // Collected as the plan is built rather than derived from the response, because
  // the response carries counts and no ids. Added to at exactly the points a
  // statement is emitted, so a page that writes nothing collects nothing and
  // purges nothing — §13.10's "a re-sent page writes nothing at all, including no
  // `audit_log` row" extends to the cache.
  const purgeProductIds = new Set<string>();
  const purgeStubEndpoints = (...stubIds: string[]) => {
    for (const stubId of stubIds) {
      for (const productId of mappedProductsByStub.get(stubId) ?? [])
        purgeProductIds.add(productId);
    }
  };

  for (const ids of chunked(page.deleted?.mappings ?? [])) {
    deletes.push(db.delete(connectorStubMappings).where(inArray(connectorStubMappings.id, ids)));
    counts.mappings.deleted += ids.length;
    // The product loses reach through this stub, so its page moves. Read off the
    // PRE-READ, which is the only surviving copy once the row is gone.
    //
    // BOUNDED GAP, stated rather than left to be found: this purges the product
    // that lost the mapping, not the partners that lost IT. Closing that needs a
    // pairs-by-stub read plus a mappings read for every partner stub, three round
    // trips to repaint pages whose only change is one line's integer. The same
    // shape as `CACHE_STRATEGY.md` §3 rule 4's re-pointed-connector gap, and the
    // same disposition: those pages go stale until TTL.
    for (const id of ids) {
      const productId = existingMappings.get(id)?.productId as string | null | undefined;
      if (productId) purgeProductIds.add(productId);
    }
  }
  for (const ids of chunked(page.deleted?.surfaces ?? [])) {
    deletes.push(
      db.delete(connectorCatalogSurfaces).where(inArray(connectorCatalogSurfaces.id, ids)),
    );
    counts.surfaces.deleted += ids.length;
  }

  // ── deleted claims (AECI-891) ──────────────────────────────────────────────
  // Filtered against the pre-read rather than issued blind, unlike the two deletes
  // above, and for two reasons that both matter:
  //
  //   1. **Rule 2 of `STAGE_2_ATTESTATIONS_SPEC.md` §3** — promote never deletes a
  //      vendor-origin claim. Unreachable today (only this arm writes reach claims, and
  //      it writes `origin='aeci'`), which is precisely the argument AECI-604 disproved
  //      the hard way on the product arm. Reported, so a review app that starts sending
  //      these finds out.
  //   2. **Rule 7** — an id that no longer exists must emit no statement. A blind DELETE
  //      would make `deleted.claims` re-write an `audit_log` row on every re-send of a
  //      page that changes nothing, which is the exact churn this planner exists to avoid.
  //
  // Deleting a claim cascades its attestations (`attestations.claim_id` ON DELETE
  // CASCADE), so there is no second statement to emit.
  const deletedClaimIds: string[] = [];
  const threadDetaches: BatchStmt[] = [];
  const threadCloseAudits: AuditLogEntry[] = [];
  const plannedThreadDetaches: PlannedThreadDetach[] = [];
  for (const id of page.deleted?.claims ?? []) {
    const row = existingClaims.get(id);
    if (!row) continue;
    if (row.origin === 'vendor') {
      skipped.push({ ref: id, kind: 'claim', reason: SKIP_CLAIM_VENDOR_ORIGIN });
      counts.claims.skipped += 1;
      continue;
    }
    deletedClaimIds.push(id);
    // AECI-1536 (§15.5): a thread on the claim is detached and closed `claim_removed`
    // before the delete, as the product arm does. Unreachable today (a reach claim sits
    // on a connector pair, and §15.2 gives a connector-powered edge no thread), and kept
    // so the two arms cannot disagree. Only a claim that HAS a thread gets the guard:
    // the product arm guards every deleted claim against a thread opened mid-batch, but
    // no thread can open on a reach claim, and a guard per row would double the
    // statements a 500-row page of deletes costs.
    if (!threadsOnDeletedClaims.some((t) => t.claimId === id)) continue;
    const detach = planClaimRemovedThreadCloses(db, {
      claim: {
        id,
        anchorId: row.anchorId as string,
        dataObjectId: row.dataObjectId as string,
      },
      threads: threadsOnDeletedClaims,
      now,
      actor: { actorId: null, actorType: 'system' },
      metadata: { catalogId: page.catalog.id, connectorPairId: row.connectorPairId ?? null },
    });
    threadDetaches.push(...detach.stmts);
    threadCloseAudits.push(...detach.audits);
    plannedThreadDetaches.push(detach.planned);
  }
  // Before the claim DELETEs, so each detach still finds its claim id.
  deletes.push(...threadDetaches);
  for (const ids of chunked(deletedClaimIds)) {
    deletes.push(db.delete(claims).where(inArray(claims.id, ids)));
    counts.claims.deleted += ids.length;
  }

  // ── catalogue ──────────────────────────────────────────────────────────────
  // Always upserted, even when unchanged: it is the FK parent every other statement
  // on this page depends on, and one redundant single-row write is cheaper than
  // reasoning about whether the page still commits without it. It is counted as
  // `unchanged` when nothing moved, so it never on its own makes a page look dirty.
  const tally = (
    bucket: PromoteConnectorTableCounts,
    existing: Record<string, unknown> | undefined,
    values: Record<string, unknown>,
  ): 'created' | 'updated' | 'unchanged' => {
    if (!existing) {
      bucket.created += 1;
      return 'created';
    }
    if (unchanged(existing, values)) {
      bucket.unchanged += 1;
      return 'unchanged';
    }
    bucket.updated += 1;
    return 'updated';
  };

  // ── catalogue ──────────────────────────────────────────────────────────────
  // Treated exactly like every other table, including the skip-when-unchanged rule.
  // Its foreign-key children are safe either way: an unchanged catalogue is by
  // definition already stored, and a new or changed one is upserted here, ahead of
  // them, in the same batch.
  //
  // `managedBy` is NOT here (AECI-720). Promote does not own the flag, so it must not
  // write it — on create the column default supplies `review`, and the admin flip is the
  // only other writer. Its absence from `catalogValues` also keeps it out of the
  // `unchanged()` comparison, which is right: a value promote does not own must never
  // make a page look dirty.
  const catalogValues = {
    connectorProductId,
    connectorAuthorship: page.catalog.connectorAuthorship ?? null,
    notes: page.catalog.notes ?? null,
  };
  if (tally(counts.catalogs, existingCatalog, catalogValues) !== 'unchanged') {
    upserts.push(
      db
        .insert(connectorCatalogs)
        .values({ id: catalogId, ...catalogValues, createdAt: now, updatedAt: now })
        // `updatedAt` is set EXPLICITLY here and in every upsert below. Drizzle's
        // `$onUpdate` fires on `db.update()` and NOT on a conflict set-clause, so
        // omitting it leaves the mirror silently claiming it was never refreshed.
        .onConflictDoUpdate({
          target: connectorCatalogs.id,
          set: { ...catalogValues, updatedAt: now },
        }),
    );
  }

  // ── natural-key replacement (AECI-2439) ────────────────────────────────────
  // The review app's identity for a mapping is `(stub, product)` and for a surface is
  // `(catalogue, role)`. Its record id changes when it deletes a row and re-creates
  // it, and its deletes are paged AFTER every insert, so the re-created row can arrive
  // pages before the delete of the stale one. Upserting by id alone then trips the
  // unique index on the stale row, rolls this page back, and blocks the catalogue for
  // good, because the page carrying the delete never runs.
  //
  // So an incoming row that takes a key held by a stored row of a DIFFERENT id in this
  // SAME catalogue replaces it: the stale row is deleted in `deletes`, which precede
  // every upsert in this batch, so the page stays atomic. The review app's row is the
  // truth for its own catalogue. The stale row is named in `replaced[]` on the job
  // result and the audit row, and the incoming row counts as `updated`.
  //
  // A stored row is NOT replaced when this page already deletes it, or when this page
  // asserts it at all. If the page moves it to a new key, its own upsert frees this one
  // (existing-id upserts are ordered ahead of creates for exactly that). If the page
  // skips it or keeps it on this key, the incoming row is skipped instead
  // (`SKIP_MAPPING_KEY_HELD`), because the review app still asserts the stored row.
  //
  // Each replacement DELETE is followed by `replacedRowGoneSentinel`, which aborts the
  // page if the row survived, so `replaced[]` only ever names a row this batch removed
  // from its key. Stubs and pairs are never replaced: the
  // review app only tombstones them, and deleting one cascades mappings, pairs and
  // reach claims. A clash on theirs still fails the page, loudly.
  const replaced: PromoteConnectorReplaced[] = [];
  const replacedIds = new Set<string>();

  // ── surfaces ───────────────────────────────────────────────────────────────
  const deletedSurfaceIds = new Set(page.deleted?.surfaces ?? []);
  const pageSurfaceIds = new Set(page.surfaces.map((s) => s.id));
  const surfaceUpdates: BatchStmt[] = [];
  const surfaceCreates: BatchStmt[] = [];
  for (const s of page.surfaces as PromoteConnectorSurface[]) {
    const values = {
      catalogId,
      surfaceRole: s.surfaceRole,
      indexKind: s.indexKind ?? null,
      indexUrl: s.indexUrl ?? null,
      lastIngestedAt: s.lastIngestedAt ?? null,
      notes: s.notes ?? null,
    };
    const existing = existingSurfaces.get(s.id);
    // `surfaceByRole` is read scoped to this catalogue, so a holder is always ours.
    const holder = surfaceByRole.get(s.surfaceRole);
    const holderId = holder?.id as string | undefined;
    if (
      holderId &&
      holderId !== s.id &&
      !deletedSurfaceIds.has(holderId) &&
      !pageSurfaceIds.has(holderId) &&
      !replacedIds.has(holderId)
    ) {
      deletes.push(
        db
          .delete(connectorCatalogSurfaces)
          .where(
            and(
              eq(connectorCatalogSurfaces.id, holderId),
              eq(connectorCatalogSurfaces.catalogId, catalogId),
              eq(connectorCatalogSurfaces.surfaceRole, s.surfaceRole),
            ),
          ),
        replacedRowGoneSentinel(db, connectorCatalogSurfaces, holderId),
      );
      replacedIds.add(holderId);
      replaced.push({
        entity: 'surface',
        id: holderId,
        replacedBy: s.id,
        key: { surfaceRole: s.surfaceRole },
      });
      counts.surfaces.updated += 1;
    } else if (tally(counts.surfaces, existing, values) === 'unchanged') continue;
    (existing ? surfaceUpdates : surfaceCreates).push(
      db
        .insert(connectorCatalogSurfaces)
        .values({ id: s.id, ...values, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: connectorCatalogSurfaces.id,
          set: { ...values, updatedAt: now },
        }),
    );
  }
  upserts.push(...surfaceUpdates, ...surfaceCreates);

  // ── stubs ──────────────────────────────────────────────────────────────────
  for (const s of page.stubs as PromoteConnectorStub[]) {
    const values = {
      catalogId,
      slug: s.slug,
      label: s.label ?? null,
      url: s.url ?? null,
      directionRole: s.directionRole ?? null,
      actionCount: s.actionCount ?? null,
      actions: s.actions ?? null,
      actionsHash: s.actionsHash ?? null,
      actionsFetchedAt: s.actionsFetchedAt ?? null,
      previousLabels: s.previousLabels ?? null,
      meta: s.meta ?? null,
      firstSeenAt: s.firstSeenAt,
      lastSeenAt: s.lastSeenAt,
      removedAt: s.removedAt ?? null,
    };
    if (tally(counts.stubs, existingStubs.get(s.id), values) === 'unchanged') continue;
    upserts.push(
      db
        .insert(connectorStubs)
        .values({ id: s.id, ...values, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({ target: connectorStubs.id, set: { ...values, updatedAt: now } }),
    );
  }

  // A stub is resolvable if it is already stored OR arrives on this page — the
  // second half is what lets one page carry a stub and its mappings together.
  const stubOnPage = new Set(page.stubs.map((s) => s.id));
  const stubExists = (id: string) => stubOnPage.has(id) || existingStubs.has(id);
  const decisionStatuses = CONNECTOR_DECISION_STATUSES as readonly string[];

  // ── mappings ───────────────────────────────────────────────────────────────
  // Two passes: the skip checks first, so the replacement pass knows which page rows
  // will really be written. A page row that is skipped does not move off its key.
  const acceptedMappings: { m: PromoteConnectorMapping; productBearing: boolean }[] = [];
  for (const m of page.mappings as PromoteConnectorMapping[]) {
    if (!stubExists(m.stubId)) {
      skipped.push({ ref: m.id, kind: 'connector-stub', reason: SKIP_MISSING_STUB });
      counts.mappings.skipped += 1;
      continue;
    }
    // A product-bearing status with no promoted product is the review app telling us
    // it holds no `supabase_product_id` yet — the same shape as the §3.4 integration
    // rule, and reported the same way rather than failing the page.
    const productBearing = !decisionStatuses.includes(m.status);
    if (productBearing && (!m.productId || !promotedProducts.has(m.productId))) {
      skipped.push({
        ref: m.id,
        kind: 'connector-mapping',
        reason: SKIP_MAPPING_PRODUCT_UNPROMOTED,
      });
      counts.mappings.skipped += 1;
      continue;
    }
    acceptedMappings.push({ m, productBearing });
  }

  const deletedMappingIds = new Set(page.deleted?.mappings ?? []);
  // Every mapping id this page ASSERTS, skipped or not, with the key it will hold after
  // the commit. A skipped row is not written, so it keeps its STORED key, and the review
  // app still asserts it, so it must never be replaced. An accepted row holds its
  // incoming key. A stored holder that this page asserts is therefore only "moved off
  // the key" when it is accepted onto a different one.
  const pageMappingIds = new Set(page.mappings.map((m) => m.id));
  const keyAfterPage = new Map<string, string | null>();
  for (const { m, productBearing } of acceptedMappings) {
    keyAfterPage.set(
      m.id,
      mappingNaturalKey(m.stubId, productBearing ? (m.productId ?? null) : null, m.status),
    );
  }
  // The stub must be this catalogue's too, not just the stored mapping: a page naming
  // another catalogue's stub must never reach into that catalogue's rows.
  const stubInCatalog = (stubId: string) =>
    stubOnPage.has(stubId) || existingStubs.get(stubId)?.catalogId === catalogId;
  const mappingUpdates: BatchStmt[] = [];
  const mappingCreates: BatchStmt[] = [];

  for (const { m, productBearing } of acceptedMappings) {
    const values = {
      stubId: m.stubId,
      // Derived from the page, never accepted on the wire: it is a denormalised copy
      // of the stub's catalogue and the triage index depends on it being exactly that.
      catalogId,
      productId: productBearing ? (m.productId ?? null) : null,
      status: m.status,
      confidence: m.confidence ?? null,
      evidenceUrl: m.evidenceUrl ?? null,
      decidedBy: m.decidedBy ?? null,
      decidedAt: m.decidedAt ?? null,
      checkedAt: m.checkedAt ?? null,
      notes: m.notes ?? null,
    };
    const existing = existingMappings.get(m.id);
    const key = mappingNaturalKey(m.stubId, values.productId, m.status);
    const holder = key ? mappingByNaturalKey.get(key) : undefined;
    const holderId = holder?.id as string | undefined;
    // The holder stays on this key after the commit: the page asserts it and either
    // skips it or writes it back onto the same key. Replacing it would delete a row the
    // review app still asserts; writing this row would trip the unique index and roll
    // the whole page back. Report this one instead, as a re-sendable skip.
    const holderStays =
      holderId !== undefined &&
      holderId !== m.id &&
      pageMappingIds.has(holderId) &&
      (!keyAfterPage.has(holderId) || keyAfterPage.get(holderId) === key);
    if (holderStays) {
      skipped.push({ ref: m.id, kind: 'connector-mapping', reason: SKIP_MAPPING_KEY_HELD });
      counts.mappings.skipped += 1;
      continue;
    }
    if (
      holder &&
      holderId &&
      holderId !== m.id &&
      holder.catalogId === catalogId &&
      stubInCatalog(m.stubId) &&
      !deletedMappingIds.has(holderId) &&
      !pageMappingIds.has(holderId) &&
      !replacedIds.has(holderId)
    ) {
      // Guarded on the key as well as the id, so a row that moved between this plan's
      // read and the commit is left alone (the insert then fails the page as before).
      const holderProductId = holder.productId as string | null;
      deletes.push(
        db
          .delete(connectorStubMappings)
          .where(
            and(
              eq(connectorStubMappings.id, holderId),
              eq(connectorStubMappings.stubId, m.stubId),
              eq(connectorStubMappings.catalogId, catalogId),
              holderProductId
                ? eq(connectorStubMappings.productId, holderProductId)
                : inArray(connectorStubMappings.status, [...CONNECTOR_DECISION_STATUSES]),
            ),
          ),
        replacedRowGoneSentinel(db, connectorStubMappings, holderId),
      );
      replacedIds.add(holderId);
      replaced.push({
        entity: 'mapping',
        id: holderId,
        replacedBy: m.id,
        key: holderProductId
          ? { stubId: m.stubId, productId: holderProductId }
          : { stubId: m.stubId, status: holder.status as string },
      });
      counts.mappings.updated += 1;
      if (holderProductId) purgeProductIds.add(holderProductId);
    } else if (tally(counts.mappings, existing, values) === 'unchanged') continue;
    // Both sides of a re-point: the product losing the mapping and the one
    // gaining it. Purging only the new one leaves the old page asserting reach it
    // no longer has, which is the same shape as Addendum B's re-pointed-connector
    // gap (`CACHE_STRATEGY.md` §3 rule 4).
    const priorProductId = existingMappings.get(m.id)?.productId as string | null | undefined;
    if (priorProductId) purgeProductIds.add(priorProductId);
    if (values.productId) purgeProductIds.add(values.productId);
    // Existing ids before creates, so a stored row this page moves off a key frees it
    // before a new id takes it.
    (existing ? mappingUpdates : mappingCreates).push(
      db
        .insert(connectorStubMappings)
        .values({ id: m.id, ...values, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: connectorStubMappings.id,
          set: { ...values, updatedAt: now },
        }),
    );
  }
  upserts.push(...mappingUpdates, ...mappingCreates);

  // ── pairs ──────────────────────────────────────────────────────────────────
  // Pairs a claim may legally anchor to: the ones this page WRITES. A pair that rode this
  // page but was skipped for a missing stub is NOT in here — its row never lands, so a
  // claim naming it would fail the foreign key and take the whole page down.
  const pairsWrittenThisPage = new Set<string>();
  for (const p of page.pairs as PromoteConnectorPair[]) {
    if (!stubExists(p.stubAId) || !stubExists(p.stubBId)) {
      skipped.push({ ref: p.id, kind: 'connector-pair', reason: SKIP_MISSING_STUB });
      counts.pairs.skipped += 1;
      continue;
    }
    pairsWrittenThisPage.add(p.id);
    const values = {
      catalogId,
      stubAId: p.stubAId,
      stubBId: p.stubBId,
      urlAToB: p.urlAToB ?? null,
      urlBToA: p.urlBToA ?? null,
      surface: p.surface,
      classifiedAt: p.classifiedAt ?? null,
      firstSeenAt: p.firstSeenAt,
      lastSeenAt: p.lastSeenAt,
      removedAt: p.removedAt ?? null,
    };
    if (tally(counts.pairs, existingPairs.get(p.id), values) === 'unchanged') continue;
    // A pair row IS the reach, so both its endpoints' pages move — including on a
    // `removed_at` tombstone, which is how a pair is retired (there is no
    // `deleted.pairs` on the wire).
    purgeStubEndpoints(p.stubAId, p.stubBId);
    upserts.push(
      db
        .insert(connectorPairs)
        .values({ id: p.id, ...values, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({ target: connectorPairs.id, set: { ...values, updatedAt: now } }),
    );
  }

  // ── claims (AECI-891) ──────────────────────────────────────────────────────
  // Runs AFTER the pairs loop, because the FK a claim needs is only known once each
  // pair on this page has been accepted or skipped.
  //
  // Statement order within the claim work is FK-safe by construction: claim upserts sit
  // with the other upserts (after `pairs`), and the two attestation arrays are appended
  // last. Attestation deletes precede attestation writes so re-filling the `aeci` slot
  // cannot trip `attestations_slot_key`.
  const attestationDeletes: BatchStmt[] = [];
  const attestationWrites: BatchStmt[] = [];

  // Identities already spoken for — by a stored claim, or by an earlier claim on this
  // page. `claims_identity_key` admits exactly one per `(anchor, dataObject, direction)`,
  // and a second one would roll the WHOLE page back instead of reporting itself.
  //
  // A claim THIS PAGE deletes does not hold its identity: the DELETE is in `deletes`,
  // which is spliced ahead of every upsert, so by commit time the slot is free. Seeding
  // it here anyway would reject the re-key shape — hard-delete record X, send record Y on
  // the same `(pair, dataObject, direction)` — with `SKIP_CLAIM_IDENTITY_TAKEN`, a reason
  // documented as terminal. The caller would be told to fix upstream data that is already
  // right, and only a second send of the identical page would land Y.
  const identityKey = (pairId: string, dataObjectId: string, direction: string) =>
    `${pairId}|${dataObjectId}|${direction}`;
  const deletedClaimIdSet = new Set(deletedClaimIds);
  const identityHolder = new Map<string, string>();
  for (const row of existingClaims.values()) {
    if (deletedClaimIdSet.has(row.id as string)) continue;
    const anchor = row.anchorId as string | null;
    if (anchor)
      identityHolder.set(
        identityKey(anchor, row.dataObjectId as string, row.direction as string),
        row.id as string,
      );
  }

  // ── reach-claim natural-key replacement (AECI-2440, ruled 2026-12-16) ─────
  // The AECI-2439 rule, extended to claims. The review app re-keys a claim when it
  // deletes it and re-creates the same `(pair, dataObject, direction)`, and its deletes
  // ride later pages. Skipping the new claim as `SKIP_CLAIM_IDENTITY_TAKEN` left the pair
  // with neither claim once the later page deleted the old one.
  //
  // So a STORED twin of a different id is deleted in this batch and the new claim takes
  // its identity, reported in `replaced[]`. Two guards keep today's skip:
  //   - a vendor-origin twin, because promote never deletes a vendor's claim (rule 2);
  //   - a twin with an OPEN private thread, because a live conversation is not closed by
  //     a re-key. A twin whose threads are all closed is detached as a delete would be.
  // A twin this page re-asserts, or an earlier claim on this page, also keeps the skip:
  // the review app still asserts it.
  //
  // The thread read is the one extra round trip, and it runs only when a page carries a
  // candidate twin, which a steady-state sync never does.
  const pageClaimIdSet = new Set(pageClaims(page).map((c) => c.id));
  const twinCandidates = new Set<string>();
  for (const c of pageClaims(page)) {
    const term = resolveDataObject?.(c.dataObject);
    if (!term) continue;
    const holder = identityHolder.get(identityKey(c.connectorPairId, term.id, c.direction));
    if (holder !== undefined && holder !== c.id && !pageClaimIdSet.has(holder))
      twinCandidates.add(holder);
  }
  const threadsOnTwins = twinCandidates.size
    ? await loadThreadsOnClaims(db, [...twinCandidates])
    : [];
  const twinHasOpenThread = (id: string) =>
    threadsOnTwins.some((t) => t.claimId === id && t.closedAt === null);

  for (const c of pageClaims(page)) {
    const storedPair = existingPairs.get(c.connectorPairId);
    if (!pairsWrittenThisPage.has(c.connectorPairId) && !storedPair) {
      skipped.push({ ref: c.id, kind: 'claim', reason: SKIP_CLAIM_MISSING_PAIR });
      counts.claims.skipped += 1;
      continue;
    }
    // Catalogue scoping, and it is a real control rather than belt-and-braces. Every
    // other child row on this page binds the page-level `catalogId`, which is what makes
    // "one page writes one catalogue's rows" true — and it is what AECI-720's vendor-
    // managed freeze rests on. A claim has no `catalog_id` column of its own; its only
    // scope is the pair it names. Without this check, a page for a review-managed
    // catalogue could write claims onto a FROZEN catalogue's pairs, walking straight
    // around the freeze. Page-carried pairs are in scope by construction.
    if (!pairsWrittenThisPage.has(c.connectorPairId) && storedPair?.catalogId !== catalogId) {
      skipped.push({ ref: c.id, kind: 'claim', reason: SKIP_CLAIM_FOREIGN_PAIR });
      counts.claims.skipped += 1;
      continue;
    }

    // Find-only against the frozen vocabulary (`docs/DATA_OBJECT_VOCABULARY.md`), through
    // the same resolver the product arm and the vendor authoring API use. Minting a term
    // is an AECi curation act; promote may not do it, so a miss is reported and dropped.
    const term = resolveDataObject?.(c.dataObject);
    if (!term) {
      skipped.push({
        ref: c.id,
        kind: 'claim',
        reason: `dataObject "${c.dataObject}" ${SKIP_CLAIM_DATA_OBJECT}`,
      });
      counts.claims.skipped += 1;
      continue;
    }

    const key = identityKey(c.connectorPairId, term.id, c.direction);
    const holder = identityHolder.get(key);
    const twin =
      holder !== undefined && holder !== c.id && twinCandidates.has(holder)
        ? existingClaims.get(holder)
        : undefined;
    const replaceable =
      twin !== undefined && twin.origin !== 'vendor' && !twinHasOpenThread(holder as string);
    if (holder !== undefined && holder !== c.id && !replaceable) {
      skipped.push({ ref: c.id, kind: 'claim', reason: SKIP_CLAIM_IDENTITY_TAKEN });
      counts.claims.skipped += 1;
      continue;
    }

    const existing = existingClaims.get(c.id);
    if (existing?.origin === 'vendor') {
      // Rule 2 again, on the write path: AECi curating alongside a vendor never seizes
      // the vendor's row. Promote leaves it exactly as it found it.
      skipped.push({ ref: c.id, kind: 'claim', reason: SKIP_CLAIM_VENDOR_ORIGIN });
      counts.claims.skipped += 1;
      continue;
    }

    let replacedTwin = false;
    if (replaceable && twin) {
      const twinId = holder as string;
      // A closed thread on the twin is detached as a `deleted.claims` delete detaches it,
      // and the detach's guard aborts the page if a thread opened on the twin after this
      // read. Both land in `deletes`, ahead of every upsert, so the identity is free by
      // the time the new claim is written.
      const detach = planClaimRemovedThreadCloses(db, {
        claim: {
          id: twinId,
          anchorId: twin.anchorId as string,
          dataObjectId: twin.dataObjectId as string,
        },
        threads: threadsOnTwins,
        now,
        actor: { actorId: null, actorType: 'system' },
        metadata: { catalogId, connectorPairId: c.connectorPairId, replacedBy: c.id },
      });
      threadCloseAudits.push(...detach.audits);
      plannedThreadDetaches.push(detach.planned);
      deletes.push(
        ...detach.stmts,
        // Guarded on everything the plan read, so a twin another write moved, re-termed
        // or handed to a vendor survives, and the sentinel then aborts the page.
        db
          .delete(claims)
          .where(
            and(
              eq(claims.id, twinId),
              eq(claims.anchorId, c.connectorPairId),
              eq(claims.dataObjectId, term.id),
              eq(claims.direction, c.direction),
              eq(claims.origin, 'aeci'),
            ),
          ),
        replacedRowGoneSentinel(db, claims, twinId),
      );
      replaced.push({
        entity: 'claim',
        id: twinId,
        replacedBy: c.id,
        key: { connectorPairId: c.connectorPairId, dataObjectId: term.id, direction: c.direction },
      });
      replacedTwin = true;
    }
    // Claim this identity before the write, so a second page entry asserting it is
    // reported rather than colliding at commit.
    identityHolder.set(key, c.id);

    const values = {
      // All three anchor columns are written EXPLICITLY, not just the one that is set.
      // `claims_anchor_check` requires exactly one non-null, and this is an UPSERT: a row
      // that somehow arrived carrying a second anchor would otherwise keep it through the
      // conflict set-clause and fail the CHECK for the whole page.
      integrationId: null,
      connectorEvidencedPairId: null,
      connectorPairId: c.connectorPairId,
      dataObjectId: term.id,
      direction: c.direction,
      // Never assemble the provenance pair by hand — the helper makes `origin='vendor'`
      // without a vendor id unrepresentable (`STAGE_2_ATTESTATIONS_SPEC.md` §2.2).
      ...claimProvenance(null),
    };
    // A replacement counts the incoming claim as `updated`, as AECI-2439 counts a
    // replaced mapping or surface: the identity existed and now holds the new record.
    const outcome = replacedTwin ? 'updated' : tally(counts.claims, existing, values);
    if (replacedTwin) counts.claims.updated += 1;
    if (outcome !== 'unchanged') {
      upserts.push(
        db
          .insert(claims)
          .values({ id: c.id, ...values, createdAt: now, updatedAt: now })
          .onConflictDoUpdate({ target: claims.id, set: { ...values, updatedAt: now } }),
      );
    }

    // ── the claim's `aeci` attestation slot ──────────────────────────────────
    // Replaced within the claim, which is a DIFFERENT scope from replacing a page: a
    // claim always travels whole, so absence here really does mean "AECi no longer
    // asserts this", the same meaning the product arm gives it. Updated in place rather
    // than the product arm's delete-then-insert, so an unchanged attestation emits
    // nothing and the row's id stays put.
    const live = liveAttestations.get(c.id) ?? [];
    const liveAeci = live.find((a) => a.source === AECI_SOURCE);
    let incoming: PromoteConnectorClaim['attestations'][number] | undefined;
    for (const att of c.attestations) {
      if (att.source !== AECI_SOURCE) {
        // Inserting a vendor slot would collide with a live vendor row on
        // `attestations_slot_key` and 500 the whole page, so it is reported the same way
        // an unresolved `dataObject` is rather than rejected at the schema boundary.
        skipped.push({
          ref: c.id,
          kind: 'claim',
          reason: `${SKIP_CLAIM_VENDOR_ATTESTATION} (source "${att.source}")`,
        });
        continue;
      }
      // First occurrence wins, matching the product arm: a payload repeating a source on
      // one claim would otherwise fail the batch rather than duplicate a vote.
      incoming ??= att;
    }

    const attestationValues = incoming && {
      claimId: c.id,
      source: AECI_SOURCE,
      asserted: incoming.asserted,
      introducedAt: incoming.introducedAt ?? null,
      deprecatedAt: incoming.deprecatedAt ?? null,
      note: incoming.note ?? null,
    };

    // The attestation IS the claim's content, so a claim whose row did not move but whose
    // attestation did must not report `unchanged` — that number is what proves a page was
    // idempotent, and it has to stay honest.
    const reclassify = () => {
      if (outcome !== 'unchanged') return;
      counts.claims.updated += 1;
      counts.claims.unchanged -= 1;
    };

    if (!attestationValues) {
      if (liveAeci) {
        attestationDeletes.push(
          db.delete(attestations).where(eq(attestations.id, liveAeci.id as string)),
        );
        reclassify();
      }
      continue;
    }
    if (liveAeci) {
      if (unchanged(liveAeci, attestationValues)) continue;
      attestationWrites.push(
        db
          .update(attestations)
          .set({ ...attestationValues, updatedAt: now })
          .where(eq(attestations.id, liveAeci.id as string)),
      );
    } else {
      attestationWrites.push(
        db.insert(attestations).values({
          id: crypto.randomUUID(),
          ...attestationValues,
          createdAt: now,
          updatedAt: now,
        }),
      );
    }
    reclassify();
  }

  // Rule 4: a page that changed nothing emits no statement and writes no audit row.
  const changed =
    deletes.length > 0 ||
    upserts.length > 0 ||
    attestationDeletes.length > 0 ||
    attestationWrites.length > 0;

  const audits: AuditLogEntry[] = changed
    ? [
        {
          actorType: 'system',
          action: 'connector_catalog.synced',
          entityType: 'connector_catalog',
          entityId: catalogId,
          metadata: {
            page: page.page,
            counts,
            skipped: skipped.length,
            // Named, not just counted. A claim delete is destructive and the summary row
            // is the only record of it — `deleted: 3` would leave an operator unable to
            // say WHICH three. Bounded by the page ceiling, so this cannot grow unbounded.
            ...(deletedClaimIds.length ? { deletedClaimIds } : {}),
            // AECI-2439: named for the same reason. A replacement deletes a stored row.
            ...(replaced.length ? { replaced } : {}),
          },
        },
        // AECI-1536: one `thread.closed` per open thread a claim delete closed.
        ...threadCloseAudits,
      ]
    : [];

  // The catalogue's own connector product rides along whenever the page wrote
  // anything, and unconditionally rather than by derivation.
  // `CACHE_STRATEGY.md` §3 rule 5 names the tag set as
  // `product:{connectorSlug}` PLUS the moved endpoints, and the connector is the
  // one product no other rule reaches: it is not an endpoint of any pair here,
  // and it is only in `purgeProductIds` by accident if it happens to be mapped as
  // a stub somewhere. AECI-715's coverage surface will render on that page.
  if (changed) purgeProductIds.add(connectorProductId);

  return {
    // The AECI-1084 sentinel leads, and only on a page that writes. The caller unshifts
    // the `promote_jobs` ledger insert ahead of it, so the ledger stays statement 0
    // (ADR 0021) and the sentinel is statement 1. A page that changes nothing emits no
    // statement at all, sentinel included, so a no-op re-sync stays free.
    statements: changed
      ? [
          catalogNotVendorManagedSentinel(db, catalogId),
          ...deletes,
          ...upserts,
          ...attestationDeletes,
          ...attestationWrites,
        ]
      : [],
    audits,
    skipped,
    counts,
    wrote: changed,
    // Empty when nothing changed, by construction: every `add` above sits after
    // an `unchanged` guard, and the connector id is gated on `changed`.
    purgeProductIds: changed ? [...purgeProductIds] : [],
    plannedThreadDetaches: changed ? plannedThreadDetaches : [],
    // A replacement always emits a DELETE, so `changed` holds whenever this is non-empty.
    replaced,
  };
}
