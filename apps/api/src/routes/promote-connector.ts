/**
 * The connector-catalogue page ingest and its post-commit tail (AECI-714 / ADR 0021 /
 * `STAGE_1_5_SPEC.md` §13).
 *
 * The second arm of the promote family. It reuses ADR 0021 wholesale — one non-retried
 * `step.do`, one `db.batch` with the `promote_jobs` ledger row first, the same job-id
 * idempotency, the same KV spill and result mirror, the same poll endpoint — and
 * differs from the product arm in exactly two respects, both deliberate:
 *
 *   1. **There is no ID map.** These tables are keyed on the review app's own record
 *      ids, so the caller already knows every id it sent. The AECI-561 stranded-response
 *      failure mode does not exist on this path.
 *   2. **Almost no post-commit hooks.** §13.5: *"Reachable never counts — not in the
 *      heading, not in `integration_count`, not in a facet, not in the home stats."*
 *      See {@link dispatchConnectorHooks}.
 *
 * ── PAGES ARE ATOMIC; SEQUENCES OF PAGES ARE NOT ────────────────────────────
 * One `promote_jobs` row protects one commit. A catalogue is many pages, so the
 * cross-page property is idempotence rather than atomicity — every statement the
 * planner emits is an upsert on the review record id. A half-finished catalogue sync
 * is therefore always safe to simply re-run from the start.
 */

import type {
  AuditLogEntry,
  PromoteConnectorPagePayload,
  PromoteConnectorPageResponse,
} from '@aeci/shared';
import { ApiErrorCode, CACHE_PURGE_QUEUE_MAX_TAGS } from '@aeci/shared';
import { eq, inArray } from 'drizzle-orm';

import { getDb } from '../db/client';
import type { DbContext } from '../db/client';
import { products, promoteJobs } from '../db/schema';
import { ApiError } from '../errors';
import { auditInsert, type BatchStmt, type BatchTuple } from '../lib/audit';
import { anyThreadDetachRaced } from '../lib/claim-thread-lifecycle';
import { logBatchToPosthog } from '../posthog';
import {
  anyReplacedRowRemains,
  catalogVendorManagedError,
  isCatalogVendorManaged,
  isSentinelAbort,
  planConnectorCatalogPage,
} from '../lib/promote-connector-catalog';
import {
  AUDIT_META,
  auditLogEvent,
  dispatchHook,
  isPromoteJobDuplicate,
  logPromoteSkips,
  logPurgeEnqueueFailure,
  type PromoteIngestDeps,
  type PromoteRunCtx,
} from './promote';
import { cacheTagsForConnectorPage } from './promote-cache-tags';
import { runBatch } from '../db/batch';

/**
 * Merge the shared `source` facet into an entry's own metadata rather than replacing it.
 *
 * The product arm can assign `AUDIT_META` outright because its rows carry no metadata of
 * their own. Here the planner's counts and page cursor ARE the row's content — a summary
 * row that lost them would satisfy §26.1's letter and none of its purpose, and
 * `STAGE_1_SPEC.md` §26.1 promises them by name.
 *
 * `AuditLogEntry.metadata` is `unknown`, so the object check is required rather than
 * decorative: a non-object metadata would spread to nothing and silently drop `source`.
 */
function withAuditMeta(entry: AuditLogEntry): AuditLogEntry {
  const own = entry.metadata;
  const merged =
    own && typeof own === 'object' && !Array.isArray(own)
      ? { ...AUDIT_META, ...(own as Record<string, unknown>) }
      : AUDIT_META;
  return { ...entry, metadata: merged };
}

/** What the committed page hands back to the Workflow. */
export type ConnectorIngestResult = {
  response: PromoteConnectorPageResponse;
  /** False for a page that changed nothing — the audit row is suppressed with it. */
  wrote: boolean;
  bookmark: string | null;
  auditEntries: AuditLogEntry[];
  /**
   * Products whose §13.7 reach line this page may have moved (AECI-892).
   *
   * A cache-key set and nothing else. It is NOT `affectedProducts` — see
   * {@link ConnectorJobLedger} for why that name stays absent — and it reaches
   * `cacheTagsForConnectorPage` and no counter.
   */
  purgeProductIds: string[];
};

/**
 * What a committed connector page leaves in `promote_jobs.result`.
 *
 * `kind: 'connector'` is the discriminant, and it is what keeps the two envelopes from
 * being confused: the product parser rejects anything carrying a `kind`, and this one
 * requires it. A mis-parse would be worse than a failure — it would hand a connector
 * result back typed as a product ID map.
 *
 * Deliberately absent versus the product ledger: `removedTradeSlugs`,
 * `staleSupabaseIds` and `affectedProducts`. None has a connector analogue, and the
 * last one matters — carrying it would let a replay call `recomputeProductCounts` and
 * quietly violate §13.5. The shape enforces the rule so no call site has to remember it.
 *
 * `purgeProductIds` (AECI-892) is NOT that field wearing a different name, and the
 * distinction is worth stating because the two hold similar-looking id sets. This one
 * is consumed by `cacheTagsForConnectorPage` and by nothing else; it reaches no
 * counter, no Algolia record and no `recompute-counts` call. It is stored because a
 * replay must still be able to drive the post-commit hooks — they dispatch from `run()`
 * AFTER the step, so on a replay the ledger is the only thing that knows which pages
 * went stale.
 */
export type ConnectorJobLedger = {
  v: 1;
  kind: 'connector';
  response: PromoteConnectorPageResponse;
  wrote: boolean;
  /** Stored WITH the planner's counts; only the shared `source` facet is re-applied on
   *  replay, so a replayed page forwards the same summary the original committed. */
  auditEntries: AuditLogEntry[];
  /** Cache keys only — never a count input. See the note above. */
  purgeProductIds?: string[];
};

function parseConnectorLedger(stored: unknown): ConnectorJobLedger | null {
  if (!stored || typeof stored !== 'object') return null;
  const c = stored as Partial<ConnectorJobLedger>;
  if (c.v !== 1 || c.kind !== 'connector' || !c.response) return null;
  return {
    v: 1,
    kind: 'connector',
    response: c.response,
    wrote: c.wrote ?? false,
    auditEntries: c.auditEntries ?? [],
    // Optional on the way in: ledgers written before AECI-892 carry none, and a
    // replay of one of those simply purges nothing. Stale-until-TTL on a page
    // nobody is currently looking at beats refusing to replay.
    purgeProductIds: c.purgeProductIds ?? [],
  };
}

function replayConnectorJob(
  dbCtx: DbContext,
  jobId: string,
  stored: unknown,
): ConnectorIngestResult {
  const ledger = parseConnectorLedger(stored);
  if (!ledger) {
    // The commit HAPPENED; we simply cannot describe it. Re-planning would be safe here
    // in a way it is not for the product arm (every statement is an upsert), but
    // returning a wrong-shaped result would not — so fail loudly and let the operator
    // simply re-send the page under a fresh job id.
    throw new ApiError(
      500,
      'INTERNAL_ERROR',
      `Connector page job "${jobId}" has already committed, but its stored result is ` +
        `unreadable. The rows ARE live. Re-sending the page under a NEW job id is safe — ` +
        `every statement is an idempotent upsert.`,
    );
  }
  return {
    response: ledger.response,
    wrote: ledger.wrote,
    bookmark: dbCtx.getBookmark(),
    auditEntries: ledger.auditEntries.map(withAuditMeta),
    purgeProductIds: ledger.purgeProductIds ?? [],
  };
}

/**
 * Commit one page of one catalogue.
 *
 * Mirrors `runPromoteIngest`'s structure exactly, minus everything a connector page has
 * no analogue for: plan (no writes) → ledger row FIRST → audit rows LAST → one
 * `db.batch`. The ledger insert leads for the AECI-571 reason, unchanged: a replayed
 * step trips the primary key, the whole batch rolls back, and the recorded result is
 * returned instead of committing twice.
 */
export async function runConnectorCatalogIngest(
  rc: PromoteRunCtx,
  page: PromoteConnectorPagePayload,
  deps: PromoteIngestDeps = {},
  opts: { jobId?: string } = {},
): Promise<ConnectorIngestResult> {
  const dbFor = deps.dbFor ?? getDb;
  // `'first-primary'`, for the same reason the product ingest anchors there: the plan's
  // change detection reads before it writes, and a lagging replica would report a
  // changed row as unchanged — silently dropping the write.
  const dbCtx = dbFor(rc.env, { bookmark: null, constraint: 'first-primary' });
  const { db } = dbCtx;

  if (opts.jobId) {
    const prior = await db.query.promoteJobs.findFirst({
      where: eq(promoteJobs.jobId, opts.jobId),
    });
    if (prior) return replayConnectorJob(dbCtx, opts.jobId, prior.result);
  }

  const plan = await planConnectorCatalogPage(db, page);
  const auditEntries = plan.audits.map(withAuditMeta);

  const response: PromoteConnectorPageResponse = {
    kind: 'connector',
    catalogId: page.catalog.id,
    page: page.page,
    counts: plan.counts,
    skipped: plan.skipped,
    // AECI-2439. Only when non-empty, so a job that replaced nothing keeps the shape it
    // always had. The ledger stores this response, so a replay reports it too.
    ...(plan.replaced.length ? { replaced: plan.replaced } : {}),
  };

  const stmts: BatchStmt[] = [...plan.statements];
  // §26.1: the audit row rides the SAME batch as the mutation it describes.
  for (const entry of auditEntries) stmts.push(auditInsert(db, entry));

  if (opts.jobId) {
    const ledger: ConnectorJobLedger = {
      v: 1,
      kind: 'connector',
      response,
      wrote: plan.wrote,
      auditEntries: plan.audits,
      purgeProductIds: plan.purgeProductIds,
    };
    // FIRST in the batch, and never with `ON CONFLICT DO NOTHING` — the primary-key
    // violation IS the replay guard (AECI-571). `promote_jobs` has no foreign keys, so
    // leading with it does not disturb the ordering the rest of the batch depends on.
    stmts.unshift(db.insert(promoteJobs).values({ jobId: opts.jobId, result: ledger }));
  }

  if (stmts.length) {
    try {
      await runBatch(db, stmts as BatchTuple);
    } catch (err) {
      if (opts.jobId && isPromoteJobDuplicate(err)) {
        const prior = await db.query.promoteJobs.findFirst({
          where: eq(promoteJobs.jobId, opts.jobId),
        });
        // An unreadable-but-present ledger means the page already committed; falling
        // through to a re-plan would be safe but would report the wrong counts.
        if (!prior) throw err;
        return replayConnectorJob(dbCtx, opts.jobId, prior.result);
      }
      // AECI-1084: the planner's in-batch sentinel fired, so an operator flipped the
      // catalogue to `vendor` after the plan read. The whole batch rolled back: no rows,
      // no ledger row, no audit row. Re-read the flag before naming the code, so the job
      // poll reports the same `CATALOG_VENDOR_MANAGED` a plan-time refusal does and any
      // other abort keeps its own error.
      if (isSentinelAbort(err) && (await isCatalogVendorManaged(db, page.catalog.id))) {
        throw catalogVendorManagedError(page.catalog.id);
      }
      // AECI-1536: the thread-detach guard on a deleted claim raises the same error.
      if (isSentinelAbort(err) && (await anyThreadDetachRaced(db, plan.plannedThreadDetaches))) {
        throw new ApiError(
          409,
          ApiErrorCode.THREAD_CHANGED_DURING_PROMOTE,
          'A private thread on a claim this page deletes changed while the promote was running. Nothing was written; re-send the page.',
        );
      }
      // AECI-2439 / AECI-2440: a row this page replaces on its natural key was moved by another write
      // after the plan read, so its guarded DELETE missed and the sentinel aborted.
      if (isSentinelAbort(err) && (await anyReplacedRowRemains(db, plan.replaced))) {
        throw new ApiError(
          409,
          ApiErrorCode.CONNECTOR_ROW_CHANGED_DURING_PROMOTE,
          'A connector row this page replaces changed while the promote was running. Nothing was written; re-send the page.',
        );
      }
      throw err;
    }
  }

  return {
    response,
    wrote: plan.wrote,
    bookmark: dbCtx.getBookmark(),
    auditEntries,
    purgeProductIds: plan.purgeProductIds,
  };
}

/**
 * The post-commit tail. **Two hooks, against the product arm's seven** — and the
 * absences are the point, so each is argued rather than simply omitted:
 *
 *   - **No Algolia sync.** `syncPromoteTargets` iterates vendors/product/integrations,
 *     of which a connector page has none. The only signal it could move is
 *     `integration_count`, which §13.5 schedules into AECI-721 so the numbers move once.
 *   - **No IndexNow ping.** No public URL's content changes — AECI-715
 *     and AECI-716 are unbuilt. Pinging a search engine about 3,573 stubs' worth of
 *     no-change is crawl-budget vandalism.
 *   - **No home-stats refresh.** Refuted by spec rather than by inference (§13.5), and
 *     it would repaint an unchanged home page on every page of a 30-page sync.
 *   - ~~**No cache purge, today.**~~ **Shipped by AECI-892, and it is the third hook.**
 *     The absence was conditional from the start — *"no cacheable route's output
 *     depends on these rows YET"* — and §13.7's reach line is the first public reader,
 *     so `CACHE_STRATEGY.md` §3 rule 5's stated transfer has happened. The tag set is
 *     exactly what that rule named: `product:{connectorSlug}` plus `product:{slug}` for
 *     each endpoint whose reachable count moved. Never `pair:*`, which §13.7 forbids
 *     enumerating, and never `sitemap`, since reachable pairs create no URLs. See
 *     {@link purgeAfterConnectorPage}.
 *
 * What does apply: the §26.5 audit forward, and the skip report — which on a
 * full-mirror sync is the only thing that distinguishes "synced cleanly" from "synced
 * with 200 mappings dropped", since both return `status: 'complete'`.
 */
export function dispatchConnectorHooks(
  rc: PromoteRunCtx,
  result: ConnectorIngestResult,
  deps: PromoteIngestDeps = {},
): void {
  // One batched request for N entries, per the AECI-666 connection-budget rule.
  logBatchToPosthog(rc, rc.env, rc.request, result.auditEntries.map(auditLogEvent));
  logPromoteSkips(rc, result.response.skipped);
  // Behind the same 20s watchdog the product arm's hooks use: a wedged queue
  // producer holds one of the invocation's ~6 connections, and a `fetch` the
  // runtime cancels to break that deadlock returns a promise that never settles
  // (AECI-666).
  if (result.purgeProductIds.length) {
    dispatchHook(rc, 'cache-purge', purgeAfterConnectorPage(rc, result.purgeProductIds, deps));
  }
}

/**
 * Enqueue the reach-line purge for one committed connector page (AECI-892).
 *
 * Resolves ids to slugs HERE rather than in the planner, and that placement is the
 * point: this runs post-commit, off-request, inside `waitUntil`, so the extra read
 * cannot lengthen the batch, cannot fail the page, and cannot make a purge concern
 * into a correctness one. The planner therefore hands over ids and stops.
 *
 * A page that wrote nothing arrives with an empty set and never gets here, which is
 * the cache half of §13.10's *"a re-sent page writes nothing at all"*.
 *
 * One `sendBatch()` rather than a `send()` per batch, per the AECI-666 rule that a
 * Queue producer call spends the same per-invocation connection budget as a `fetch`.
 * A failed enqueue warns and is swallowed: the rows are committed either way, and the
 * cost of losing this is one stale count until TTL.
 */
async function purgeAfterConnectorPage(
  rc: PromoteRunCtx,
  purgeProductIds: readonly string[],
  deps: PromoteIngestDeps = {},
): Promise<void> {
  const queue = rc.env.CACHE_PURGE_QUEUE;
  if (!queue) return;

  // Resumes the write's session via `rc.bookmark()`, the same anchor the product
  // arm's post-commit reads take (AECI-250). Without it this resolves to
  // `first-unconstrained` — the one anchor that can read a lagging replica — and a
  // product a recent promote created would simply be missing from the SELECT,
  // dropping its `product:{slug}` tag with nothing logged either way.
  const { db } = (deps.dbFor ?? getDb)(rc.env, { bookmark: rc.bookmark() });
  const slugs: string[] = [];
  for (const chunk of chunkedIds(purgeProductIds)) {
    const rows = await db
      .select({ slug: products.slug })
      .from(products)
      .where(inArray(products.id, chunk));
    for (const row of rows) slugs.push(row.slug);
  }

  const tags = cacheTagsForConnectorPage(slugs);
  if (tags.length === 0) return;

  const batches: string[][] = [];
  for (let i = 0; i < tags.length; i += CACHE_PURGE_QUEUE_MAX_TAGS) {
    batches.push(tags.slice(i, i + CACHE_PURGE_QUEUE_MAX_TAGS));
  }

  try {
    await queue.sendBatch(batches.map((batch) => ({ body: { tags: batch, source: 'promote' } })));
  } catch (error) {
    // `sendBatch` is all-or-nothing, so report the whole tag set — every one of
    // these pages is now unpurged.
    logPurgeEnqueueFailure(rc, tags, error instanceof Error ? error.message : String(error));
  }
}

/** `SQLITE_MAX_VARIABLE_NUMBER` cover for the id lookup, same ceiling the planner uses. */
function chunkedIds(ids: readonly string[], size = 90): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push([...ids.slice(i, i + size)]);
  return out;
}
