/**
 * The pieces every `/api/vendor/*` handler needs, extracted so more than one
 * route module can share them (AECI-607; `routes/vendor.ts` was the sole home
 * until the version CRUD landed, and §5/AECI-301 adds four more endpoints).
 *
 * `routes/vendor.ts` keeps the full narrative of the surface's invariants in its
 * header — read that first. The short version, because everything here exists to
 * serve it: there is **no RLS on app tables** (ADR 0016), so `requireVendor()`
 * plus a `vendor_id` filter in every query IS the authorization. `vendorId` comes
 * from `c.get('auth')` and never from the request; the one client-supplied id on
 * the surface is a product id, whose ownership is proven **before** anything else
 * is read or written; and a miss is a **404, not a 403**.
 */

import type { CachePurgeSource } from '@aeci/shared';
import { type AuditLogEntry } from '@aeci/shared/audit-log';
import { licensePlanSnapshot, type VendorPlanSnapshot } from '@aeci/shared/entitlements';
import { and, eq, inArray, or, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { Context } from 'hono';
import type { ZodType } from 'zod';

import type { Db } from '../db/client';
import { productVendors, products, profiles, vendorRequests, vendors } from '../db/schema';
import { logBatchToPosthog, logToPosthog, submitCount, type PosthogLogEvent } from '../posthog';
import type { Env } from '../env';
import { ApiError, notFoundError } from '../errors';
import { NOTIFICATION_SENT_ACTION } from '../lib/attestation-notify';
import type { BatchStmt } from '../lib/audit';
import { productTier, type AuthzVariables } from '../lib/authz';
import { VENDOR_ADMIN_ROLE } from '../lib/claimed-vendors';
import type { GscRecrawlEntry } from '../lib/gsc-recrawl-priority';
import { enqueueGscRecrawlUrls } from '../lib/gsc-recrawl-queue';
import { enqueueIndexNowUrls, indexNowEntriesByTier } from '../lib/indexnow-queue';
import { PRODUCT_HIDDEN_ACTION } from '../lib/listing-hide';
import {
  enqueueRecrawlCauses,
  type RecrawlCause,
  type RecrawlCauseChannel,
} from '../lib/recrawl-causes';
import { hasActiveEntitlement } from '../lib/integration-entitlement';
import { auditVendorLogFields } from '../lib/moderation-forward';
import { dispatchMirrorSync } from '../lib/ownership-sync';
import { publicSiteBase } from '../lib/public-urls';
import { markSitemapDirty, splitSitemapTag } from '../lib/sitemap-store';

export type VendorContext = Context<{ Bindings: Env; Variables: AuthzVariables }>;

export type VendorRow = typeof vendors.$inferSelect;
export type ProductRow = typeof products.$inferSelect;

/** `metadata.source` on every audit row the vendor portal writes. Distinguishes a
 *  vendor's self-service edit from the AECi-side `product.updated` /
 *  `vendor.updated` that `POST /api/promote` and the admin surfaces emit — the
 *  actor_type is `'user'` for both a reviewer and a vendor admin, so this tag is
 *  what makes the audit trail legible. */
export const AUDIT_SOURCE = 'vendor-portal';

/** The session's vendor id. `requireVendor()` guarantees it is non-null, so a
 *  miss here means the guard was not mounted — fail loudly rather than fall
 *  back to something that would read another vendor's rows. */
export function sessionVendorId(c: VendorContext): string {
  const vendorId = c.get('auth').vendorId;
  if (!vendorId) {
    throw new ApiError(403, 'FORBIDDEN', 'Vendor account is not linked to a vendor');
  }
  return vendorId;
}

/**
 * The session vendor's plan, snapshotted for an audit row (AECI-1193). Since
 * AECI-1355 it is `licensePlanSnapshot` over the licenses `requireVendor()` already
 * read onto the session, so a vendor write costs no extra D1 read, and a vendor row
 * and an admin row about the same vendor (`vendorAuditStamp`) use one rule.
 *
 * The session holds every live license and the latest ended one, which is all the
 * snapshot reads. A live license whose `ends_at` has passed records `expired` even
 * though the session still treats it as live (ruling 2026-10-05, a record rule).
 * `now` is the write time and defaults to the wall clock. The session's
 * authorization is untouched. A session with no `licenses` (a non-vendor or
 * hand-built one) records `none`.
 */
export function sessionVendorPlan(
  c: VendorContext,
  now: Date | string = new Date(),
): VendorPlanSnapshot {
  const licenses = c.get('auth').licenses ?? [];
  return licensePlanSnapshot(
    licenses.map((license) => ({
      endsAt: license.ends_at,
      endedAt: license.ended_at,
      endReason: license.end_reason,
    })),
    now,
  );
}

/**
 * The plan of ONE product at write time, for a vendor-actor audit row's
 * `product_tier` / `product_entitlement_status` (AECI-1376, `DATABASE_SCHEMA.md`
 * §8.4). Same record rule as {@link sessionVendorPlan}, over the session licenses
 * assigned to that product.
 *
 * Keyed on `productTier`, the field the resubmission gate reads
 * (`bufferVendorRecrawl`), so a row records Managed only when its write could be
 * resubmitted. A live license past its `ends_at` still passes the gate but records
 * `expired`, the same clock rule as the vendor plan. A product the session does not list as licensed records only its
 * ended licenses: `expired`, `revoked`, or `none` when it was never on Managed.
 */
export function sessionProductPlan(
  c: VendorContext,
  productId: string,
  now: Date | string = new Date(),
): VendorPlanSnapshot {
  const auth = c.get('auth');
  const tier = productTier(auth, productId);
  const licensed = tier !== 'unclaimed';
  const own = (auth.licenses ?? []).filter(
    (license) => license.product_id === productId && (licensed || license.ended_at !== null),
  );
  // A session whose `licenses` list is narrower than its ids still records what the
  // gate saw, as `productPlan` in `lib/authz.ts` does.
  if (licensed && !own.some((license) => license.ended_at === null)) {
    return { tier, status: 'active' };
  }
  return licensePlanSnapshot(
    own.map((license) => ({
      endsAt: license.ends_at,
      endedAt: license.ended_at,
      endReason: license.end_reason,
    })),
    now,
  );
}

/**
 * True when the row's builder already named the vendor the row is ABOUT, which need
 * not be the acting vendor. Neither session stamp touches such a row:
 *
 * - `notification.sent` names its recipient.
 * - `product.hidden` on a portal create (`prepareHiddenProductInsert`) names the hidden
 *   company the product went in under. On a proposal accept that can be another linked
 *   company (AECI-2548).
 *
 * The forward in {@link afterVendorWrite} runs entries through the same stamp, so
 * leaving these alone keeps the PostHog copy equal to the D1 row.
 */
function isSubjectStamped(entry: Pick<AuditLogEntry, 'action'>): boolean {
  return entry.action === NOTIFICATION_SENT_ACTION || entry.action === PRODUCT_HIDDEN_ACTION;
}

/**
 * Stamp a listing write's audit entries with its cause product's plan (AECI-1376).
 *
 * The cause product is the one whose license decides search-engine resubmission
 * (`STAGE_2_PAID_TIERS_SPEC.md` §3.3(d)): the value the same handler passes to
 * {@link withRecrawlProduct}. Pass that one value to both, so the history page's
 * "No expedited search submission" note and the gate cannot disagree. Call it
 * BEFORE the entries reach `auditInsert`, which reads the plan when it builds the
 * statement. A `null` cause (a company profile edit, an integration whose owner
 * holds neither endpoint) stamps nothing, and the page falls back to the vendor
 * plan. A row about another party ({@link isSubjectStamped}) is left alone.
 */
export function stampCauseProductPlan(
  c: VendorContext,
  entries: AuditLogEntry | readonly AuditLogEntry[],
  causeProductId: string | null,
): void {
  if (causeProductId === null) return;
  const plan = sessionProductPlan(c, causeProductId);
  for (const entry of Array.isArray(entries) ? entries : [entries as AuditLogEntry]) {
    if (isSubjectStamped(entry)) continue;
    entry.productPlan = plan;
  }
}

/**
 * Stamp a vendor-actor audit entry with the acting vendor and its plan
 * (AECI-1192 / AECI-1193, `DATABASE_SCHEMA.md` §8.4).
 *
 * **Every `auditInsert` a `/api/vendor/*` route writes goes through this.**
 * `audit-vendor-id-writers.spec.ts` fails the build on one that does not. The
 * vendor id comes from the session, never from the request, exactly as every
 * other vendor-surface scope does. `productId` stays the caller's: only it knows
 * whether the row is about one product. When it is set, the row also records that
 * product's plan (AECI-1376).
 */
export function vendorAuditEntry(c: VendorContext, entry: AuditLogEntry): AuditLogEntry {
  // A `notification.sent` row is ABOUT its recipient, and a portal create's
  // `product.hidden` row is about the hidden company. Each builder already set
  // `vendorId` to that party. Stamping the acting vendor over it would file the row
  // under the wrong vendor (AECI-2548 for the hide row's forward).
  if (isSubjectStamped(entry)) return entry;
  // Stamp the caller's own entry object rather than a copy. `auditInsert` mints
  // the row id onto the object it is handed (AECI-1184), and the post-commit
  // recrawl cause linkage reads that id off the entry the handler still holds.
  // A copy would leave the handler's entry without an id.
  entry.vendorId = sessionVendorId(c);
  entry.vendorPlan = sessionVendorPlan(c);
  // AECI-1376: a row about ONE product (an edit, a version, the maintenance marker)
  // has that product as its cause product, so it records the product's plan here.
  // A row about an integration carries no `productId`; its handler stamps the cause
  // product with `stampCauseProductPlan`, and that stamp is kept.
  if (entry.productPlan === undefined && entry.productId) {
    entry.productPlan = sessionProductPlan(c, entry.productId);
  }
  return entry;
}

/**
 * The §26.5 log envelope for one vendor-portal `audit_log` row. A pure mapper
 * rather than the old `AuditLogForwarder` closure so a write's whole entry set
 * can be posted in ONE request per vendor — see {@link afterVendorWrite}.
 */
export function vendorAuditLogEvent(
  entry: Omit<AuditLogEntry, 'metadata'>,
  source: string = AUDIT_SOURCE,
): PosthogLogEvent {
  return {
    level: 'info',
    message: `audit ${entry.action} ${entry.entityId ?? ''}`.trim(),
    action: entry.action,
    entity_type: entry.entityType ?? undefined,
    entity_id: entry.entityId ?? undefined,
    source,
    // AECI-1192 / AECI-1193: the same vendor and plan the row's columns carry, so a
    // PostHog log search can slice by vendor without joining back to D1.
    ...auditVendorLogFields(entry),
  };
}

export async function parseJsonBody<T>(c: VendorContext, schema: ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ApiError(400, 'MALFORMED_REQUEST', 'Request body is not valid JSON');
  }
  return schema.parse(raw);
}

/**
 * Enqueue the Cache-Tag purge for an edited entity (WC-5 / ADR 0020 §3). The SSR
 * consumer issues the actual `ctx.cache.purge()`. Best-effort by design: no-ops
 * without the queue binding (local) and a `queue.send` rejection is
 * logged and swallowed — a cache miss must never fail a committed edit.
 *
 * AECI-1505: a `sitemap` tag is never sent. It marks `sitemap:dirty` instead, and
 * the `sitemap-rebuild` cron purges the edge after it stores a fresh build. This is
 * the one choke point for every vendor and admin writer whose set carries it.
 */
export async function purgeTags(
  c: VendorContext,
  tags: readonly string[],
  source: CachePurgeSource = 'vendor',
): Promise<void> {
  const split = splitSitemapTag(tags);
  if (split.dirty) await markSitemapDirty(c.env);
  const queue = c.env.CACHE_PURGE_QUEUE;
  if (!queue || split.tags.length === 0) return;
  try {
    await queue.send({ tags: split.tags, source });
  } catch (error) {
    logToPosthog(c.executionCtx, c.env, c.req.raw, {
      level: 'warn',
      message: `Cache purge enqueue failed for ${tags.join(',')}`,
      outcome: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Whether this environment should buffer re-crawl URLs at all.
 *
 * **Gated on `INDEXNOW_KEY` AND `PUBLIC_SITE_URL`, including for the Google
 * queue, which has nothing to do with IndexNow.** That reuse is deliberate and
 * worth stating, because it looks wrong. The API Worker has no `ALLOW_INDEXING`
 * var; that lives on the SSR Worker. `INDEXNOW_KEY` is provisioned *only* on the
 * environment where `ALLOW_INDEXING="true"` (`env.ts` §INDEXNOW_KEY), so within
 * this Worker it is the only available signal for "this environment is public
 * and indexable". Inventing a second env var to express the same fact would mean
 * five more wrangler blocks to keep in sync and a new way for them to drift.
 *
 * Exported so a handler can skip DERIVING the URLs on a gated environment — the
 * product edit resolves the trade publication floor with a D1 read, and running
 * it to feed a buffer that will not be written is pure waste on every gated
 * tier and every local request.
 */
export function recrawlEnabled(env: Pick<Env, 'INDEXNOW_KEY' | 'PUBLIC_SITE_URL'>): boolean {
  return Boolean(env.INDEXNOW_KEY) && publicSiteBase(env) !== null;
}

/** The write origin {@link afterVendorWrite} labels its tail with. */
export type VendorWriteOrigin = { auditSource: string; purgeSource: CachePurgeSource };

const VENDOR_ORIGIN: VendorWriteOrigin = { auditSource: AUDIT_SOURCE, purgeSource: 'vendor' };

/**
 * Whether a vendor-sourced write may buffer re-crawl URLs (AECI-1186): the
 * environment gate AND an active entitlement. Search-engine submission is a
 * Managed-only benefit — IndexNow by Chris's 2026-09-29 ruling (AECI-1160), the
 * Google worklist by decision 4 of AECI-1182 (2026-10-02). A Free seat's write
 * changes the page and repaints the edge exactly as before; it simply asks no
 * search engine to re-fetch it. The sitemap `<lastmod>` stays the passive path.
 *
 * Gated on an active entitlement (`lib/integration-entitlement.ts`), not a tier name
 * or a capability: any active row passes, so a renamed or added tier cannot silently
 * drop the benefit. It was the second named exception to decision 15, after
 * AECI-1040's connector carve-out, which AECI-1663 retired.
 *
 * External discovery, not a ranking input. Nothing here reaches Algolia, and
 * the §3.2 firewall (`STAGE_2_PAID_TIERS_SPEC.md`) is untouched.
 *
 * Search-engine resubmission is PER PRODUCT (ruled 2026-10-14,
 * `docs/VENDOR_SIGNUP_PROCESS.md` §2), like every other Managed right. This
 * vendor-level check is the necessary condition only: a product is Managed for
 * the vendor only when one of the vendor's own live licenses is assigned to it,
 * and any live license makes the vendor-level tier paid. A write that names its
 * product passes {@link vendorProductRecrawlEnabled} or the product gate in
 * {@link bufferVendorRecrawl}. A write that names no product (a company profile
 * edit, which `profile.edit` already limits to a vendor holding a live license)
 * stays on this vendor-level gate.
 *
 * For vendor-only call sites, so a Free write skips the URL derivation too. A
 * tail shared with an AECi admin write (`integration-retire-write.ts`) keeps
 * {@link recrawlEnabled}: the admin session carries no entitlement, and
 * {@link bufferVendorRecrawl} gates on the write's origin instead.
 */
export function vendorRecrawlEnabled(c: VendorContext): boolean {
  return recrawlEnabled(c.env) && hasActiveEntitlement(c.get('auth'));
}

/**
 * {@link vendorRecrawlEnabled} for a write on ONE known product: the environment
 * gate AND that product's own live license (`productTier`, ruled 2026-10-14). A
 * Free product of a vendor that licenses another product asks no search engine to
 * re-fetch, and its handler skips the URL derivation.
 */
export function vendorProductRecrawlEnabled(c: VendorContext, productId: string): boolean {
  return recrawlEnabled(c.env) && productTier(c.get('auth'), productId) !== 'unclaimed';
}

/**
 * What a vendor write asks the search engines to re-fetch (AECI-944 / AECI-945).
 *
 * Two lists rather than one, because the two channels have opposite economics.
 * `indexNow` is batched and has no daily quota, so it takes every page the edit
 * changed, plus a hub or facet page only when its list of entries changed
 * (AECI-1130, `vendor-recrawl.ts`). Since AECI-1136 it is ranked too, but it borrows its tiers
 * from `gsc` rather than carrying its own (`indexNowEntriesByTier`). `gsc` is quota-capped and worked by a human, so
 * it takes entity detail pages only, each carrying the reason that ranks it. See
 * `lib/gsc-recrawl-priority.ts` for why the Google list is ordered rather than
 * filtered.
 *
 * Optional on {@link afterVendorWrite}: its remaining five call sites are
 * seat-invite and membership writes that change no public page at all, and they
 * pass nothing. The test for a new writer is the tag list, not the handler's
 * name — anything that purges a `product:` / `vendor:` / `pair:` tag is changing
 * a page a crawler can see and must name that page here too.
 */
export interface VendorRecrawl {
  indexNow: readonly string[];
  gsc: readonly GscRecrawlEntry[];
  /**
   * The session vendor's own product this write touched (AECI-1184): the cause
   * product. Recorded on every queued URL's cause row, so the vendor's submission
   * history can name the product, and it decides the per-product gate (ruled
   * 2026-10-14). `null` or absent when the write touches no product of the
   * vendor's (a company profile edit) or the owned side cannot be determined. Each
   * call site states its rule beside the value, and stamps the same value onto its
   * audit rows with {@link stampCauseProductPlan} (AECI-1376).
   *
   * Always a resolved value since AECI-1376. It used to accept a deferred read run
   * post-commit, and a failed read fell back to the vendor-level gate. A handler
   * now reads the owned side before its batch, so the stamp can use it too.
   */
  productId?: string | null;
}

/**
 * Stamp the owned product onto a write's recrawl (AECI-1184). Takes the value or
 * the promise a call site already builds, and passes `undefined` through, so each
 * site wraps what it has rather than restructuring it.
 */
export function withRecrawlProduct(
  recrawl: VendorRecrawl | undefined,
  productId: string | null,
): VendorRecrawl | undefined;
export function withRecrawlProduct(
  recrawl: VendorRecrawl | Promise<VendorRecrawl> | undefined,
  productId: string | null,
): VendorRecrawl | Promise<VendorRecrawl> | undefined;
export function withRecrawlProduct(
  recrawl: VendorRecrawl | Promise<VendorRecrawl> | undefined,
  productId: string | null,
): VendorRecrawl | Promise<VendorRecrawl> | undefined {
  if (!recrawl) return undefined;
  if (recrawl instanceof Promise) return recrawl.then((r) => ({ ...r, productId }));
  return { ...recrawl, productId };
}

/**
 * The owned side of a two-endpoint write, for {@link withRecrawlProduct}: the
 * source if the vendor owns it, else the target if it owns that, else `null`. A
 * vendor owning both (a self-integration) records the source. An integration's
 * owner need not own either endpoint, which is the `null` case.
 */
export function ownedSideProductId(
  owned: readonly string[],
  sourceProductId: string,
  targetProductId: string,
): string | null {
  if (owned.includes(sourceProductId)) return sourceProductId;
  if (owned.includes(targetProductId)) return targetProductId;
  return null;
}

/**
 * Buffer a vendor write's affected URLs into the two re-crawl queues.
 *
 * Gated by {@link recrawlEnabled} — see there for why a Google queue keys off an
 * IndexNow secret — and, for a vendor-sourced write, by an active entitlement
 * (AECI-1186, see {@link vendorRecrawlEnabled}).
 *
 * Best-effort in both halves, and independently so: these are post-commit hooks
 * on an already-committed edit, and a missed buffer costs discovery latency
 * rather than correctness. The sitemap's `<lastmod>` — which a vendor edit *does*
 * move, because every vendor write stamps `products.updated_at` — remains the
 * passive discovery path underneath both (§20.5 step 5).
 *
 * No `audit_log` row: both tables' INSERTs are ADR 0022 log-class, exactly as the
 * promote path's are.
 *
 * Deliberately NOT wrapped in promote's `dispatchHook` watchdog. That helper
 * takes a `PromoteRunCtx` rather than a Hono `Context`, and its 20-second timer
 * exists to contain a wedged outbound `fetch`. These are local D1 inserts on a
 * binding, with no connection to exhaust (AECI-666).
 */
async function bufferVendorRecrawl(
  c: VendorContext,
  db: Db,
  pending: VendorRecrawl | Promise<VendorRecrawl>,
  origin: VendorWriteOrigin,
  cause: Omit<RecrawlCause, 'productId'>,
): Promise<void> {
  // Re-checked here as well as at the call site. The call-site check exists so a
  // handler never does the WORK of deriving URLs on a gated environment; this one
  // is the actual guard, so a future caller that forgets the first check still
  // cannot write rows on a `noindex` tier.
  if (!recrawlEnabled(c.env)) return;

  // AECI-1186: a vendor-sourced write buffers only on an active entitlement, both
  // legs (see `vendorRecrawlEnabled`). Keyed off the ORIGIN, not the session
  // alone: the admin retire shares this tail with a `NO_ENTITLEMENT` session
  // (`lib/authz.ts`), and AECi's own writes stay ungated, as promote's do.
  const vendorOrigin = origin.purgeSource === 'vendor';
  if (vendorOrigin && !hasActiveEntitlement(c.get('auth'))) {
    // Settle a handed-over promise so a rejected derivation is not left unhandled.
    if (pending instanceof Promise) pending.catch(() => undefined);
    return;
  }

  // Awaited HERE rather than at the call site. A caller whose URL set depends on
  // a post-commit read (the product handler's trade publication floor) hands the
  // promise straight over, so the read never delays the response — it settles
  // inside `waitUntil` alongside the inserts it feeds.
  const recrawl = await pending;
  const productId = recrawl.productId ?? null;

  // Ruled 2026-10-14: resubmission is per product. A vendor write that names the
  // vendor's own product buffers only when THAT product holds the vendor's live
  // license. A write that names none (a company profile edit, or an integration
  // the owner touches neither endpoint of) stays on the vendor-level gate above.
  if (vendorOrigin && productId !== null && productTier(c.get('auth'), productId) === 'unclaimed') {
    return;
  }
  const fullCause: RecrawlCause = { ...cause, productId };

  // AECI-1184: why each URL is queued. Written after its queue upsert, inside that
  // upsert's catch, and caught on its own so a lost cause is logged as itself. A
  // cause failure never fails the vendor write, which committed long ago.
  const recordCauses = async (channel: RecrawlCauseChannel, urls: readonly string[]) => {
    try {
      await enqueueRecrawlCauses(db, channel, urls, fullCause);
    } catch (error) {
      logToPosthog(c.executionCtx, c.env, c.req.raw, {
        level: 'warn',
        message: 'aeci.api.vendor.recrawl_causes_failed',
        outcome: error instanceof Error ? error.message : String(error),
        channel,
        urls_count: urls.length,
      });
    }
  };

  if (recrawl.indexNow.length > 0) {
    try {
      // Tiered by the same write's Google entries (AECI-1136), so a vendor edit
      // ranks in the daily send exactly as it ranks on the `/admin/reindex` list.
      const queued = await enqueueIndexNowUrls(
        db,
        indexNowEntriesByTier(recrawl.indexNow, recrawl.gsc),
        'vendor',
      );
      // Tagged `source:vendor` so the series splits by arm. Without this the
      // metric would measure the promote arm alone while the table quietly
      // filled from two writers — a rate that under-reports by an unknown factor
      // is worse than no rate at all.
      submitCount(c.executionCtx, c.env, c.req.raw, 'aeci.indexnow.queued', queued, [
        'source:vendor',
      ]);
      // The IndexNow buffer takes every URL it is handed, so the causes take the
      // same list.
      await recordCauses('indexnow', recrawl.indexNow);
    } catch (error) {
      logToPosthog(c.executionCtx, c.env, c.req.raw, {
        level: 'warn',
        message: 'aeci.api.vendor.indexnow_failed',
        outcome: error instanceof Error ? error.message : String(error),
        urls_count: recrawl.indexNow.length,
      });
    }
  }

  if (recrawl.gsc.length > 0) {
    try {
      const { touched, urls } = await enqueueGscRecrawlUrls(db, recrawl.gsc, 'vendor');
      submitCount(c.executionCtx, c.env, c.req.raw, 'aeci.gsc_recrawl.queued', touched, [
        'source:vendor',
      ]);
      // Only the URLs the worklist actually took: it drops retired slugs at
      // enqueue, and a cause for a URL it refused would describe nothing.
      if (urls.length > 0) await recordCauses('gsc', urls);
    } catch (error) {
      logToPosthog(c.executionCtx, c.env, c.req.raw, {
        level: 'warn',
        message: 'aeci.api.vendor.gsc_recrawl_failed',
        outcome: error instanceof Error ? error.message : String(error),
        urls_count: recrawl.gsc.length,
      });
    }
  }
}

/**
 * The post-commit tail every vendor write shares: purge, forward to PostHog, and
 * — since AECI-944 — buffer the affected URLs for re-crawl. All best-effort, all
 * outside the batch.
 *
 * `entries` takes an array as well as a single entry because a write may emit
 * more than one `audit_log` row — AECI-301's `POST /api/vendor/claims` writes a
 * `claim.created` plus one `attestation.created` per owned slot, and §26.5 wants
 * every row forwarded, not just the headline one.
 *
 * **`recrawl` is the AECI-944 reversal.** Until then this tail deliberately did
 * not ping a crawler: the comment on `productEditTags` said a vendor edit
 * "repaints the edge but does not ask a crawler to re-fetch; the next promote
 * touching that trade does". That was defensible while no vendor held a seat.
 * It stops being defensible the moment a vendor can change a public page that no
 * promote will touch again for weeks. Putting it HERE rather than at each call
 * site means every present and future vendor write inherits it by default, and a
 * writer that genuinely changes no public page opts out by passing nothing.
 *
 * Since AECI-1186 a vendor-origin write buffers only when the vendor holds an
 * active entitlement. The gate lives in `bufferVendorRecrawl`, so every writer
 * inherits it the same way it inherits the buffer.
 *
 * Since AECI-1413 the tail also enqueues the review-app mirror message
 * (`dispatchMirrorSync`) for every owned vendor the entries touch. `db` is reused
 * for that read when passed; otherwise the hook opens its own session.
 */
export function afterVendorWrite(
  c: VendorContext,
  tags: readonly string[],
  entries: AuditLogEntry | readonly AuditLogEntry[],
  recrawl?: VendorRecrawl | Promise<VendorRecrawl>,
  db?: Db,
  // AECI-1046: an AECi admin write that shares a vendor write's tail (the admin
  // retire) labels its forward and its purge as AECi-initiated.
  origin: VendorWriteOrigin = VENDOR_ORIGIN,
): void {
  const raw = Array.isArray(entries) ? entries : [entries as AuditLogEntry];
  // AECI-1192: a vendor-origin forward carries the same vendor and plan its row's
  // columns do. An AECi-origin write (the admin retire) already set them
  // explicitly, and so has the invite redeem, whose session holds no vendor yet.
  const sessionVendor = (c.get('auth') as AuthzVariables['auth'] | undefined)?.vendorId;
  const list =
    origin.purgeSource === 'vendor' && sessionVendor
      ? raw.map((entry) => vendorAuditEntry(c, entry))
      : raw;
  // ONE request per vendor for the whole entry set, not one per entry
  // (AECI-666). This used to be `Promise.all([purge, ...list.map(forward)])`,
  // and since the §3.1 dual-run fires both legs from the same call site, a claim
  // create — `claim.created` plus one `attestation.created` per owned slot —
  // opened 2N simultaneous connections *alongside* the queue send in the same
  // array. Past the per-invocation connection limit the runtime cancels the
  // stalled responses into `fetch` promises that never settle, so the forwards
  // are lost with no error at all. Each leg self-gates on its own key.
  logBatchToPosthog(
    c.executionCtx,
    c.env,
    c.req.raw,
    list.map((entry) => vendorAuditLogEvent(entry, origin.auditSource)),
  );
  c.executionCtx.waitUntil(purgeTags(c, tags, origin.purgeSource));
  // AECI-1413: re-send the ownership record of every owned vendor this write touched,
  // so the review app's read-only copy follows the edit. Filters the entries itself:
  // a seat, license or review write touches no mirrored entity and reads nothing.
  dispatchMirrorSync(c, list, origin.purgeSource === 'vendor' ? 'vendor' : 'admin', db);
  if (recrawl && db) {
    // AECI-1184: the cause every URL of this write is queued under. The audit id is
    // the first entry's, minted by `auditInsert` when the batch was built. An
    // admin-origin write (the admin retire) records no vendor: the session is
    // AECi's, not the vendor's.
    const isVendor = origin.purgeSource === 'vendor';
    const cause: Omit<RecrawlCause, 'productId'> = {
      source: isVendor ? 'vendor' : 'admin',
      auditLogId: list[0]?.id ?? null,
      vendorId: isVendor ? (c.get('auth').vendorId ?? null) : null,
      promoteJobId: null,
    };
    c.executionCtx.waitUntil(bufferVendorRecrawl(c, db, recrawl, origin, cause));
  }
}

// ─── Scoping predicates shared by a handler and its freshness cursor ─────────
//
// AECI-627 added `GET /api/vendor/updates`, whose whole job is to report "has
// anything in scope X moved?". That only works if each cursor query reuses the
// scoping predicate of the handler it is a cursor for — a cursor that scopes
// differently from its payload either goes permanently stale (the client never
// learns to refetch) or moves on a row the caller may not see. So the predicates
// below are defined ONCE and imported by both sides rather than retyped.
// The integration-grain equivalent lives in `lib/attestation-authority.ts`
// (`ownedEndpointJoin`), which already owned that rule.

/**
 * The caller's owned product ids, as a **subquery** rather than a fetched list.
 *
 * `createVendorMeHandler` materialises the same set, because it needs `is_primary`
 * alongside the ids and reuses them to hydrate the products payload. The cursor
 * cannot: it has to answer in ONE D1 round trip, and a pre-read to collect ids
 * would double that. Both express `product_vendors WHERE vendor_id = ?`; this is
 * the form that composes into another statement.
 */
/**
 * "The seats on this vendor" — a granted vendor-portal seat is a `profiles` row
 * with BOTH `vendor_id = <vendor>` and `role = 'vendor_admin'`. Shared by the
 * dashboard's `seat_count`, the portal roster and the admin vendor page so the
 * three can never disagree: a `reviewer` profile that happens to carry a
 * `vendor_id` is not a seat.
 *
 * **Banned seats are included** — a ban is a per-seat lock, not a removal, and
 * every one of these surfaces needs to show WHY a colleague cannot sign in.
 * `loadExistingSeats` in `admin-claims.ts` deliberately excludes them instead,
 * because its question is narrower ("does this vendor already have working
 * admins?" — a first-claim vs second-seat signal), not "who is on this account".
 */
export function seatsOf(vendorId: string): SQL | undefined {
  return and(eq(profiles.vendorId, vendorId), eq(profiles.role, VENDOR_ADMIN_ROLE));
}

/**
 * "The owner seats on this vendor": the {@link seatsOf} seats whose
 * `profiles.seat_owner` is true. `seat_owner` (AECI-664) is the owner flag of
 * decision 10 in `docs/VENDOR_SIGNUP_PROCESS.md` §2: only an owner seat buys
 * licenses, and E3 routes a claim on an already-seated company to these seats.
 *
 * Who holds the bit: a seat granted by a claim approval or the admin provision
 * route is an owner (`lib/vendor-grant.ts`). A seat that joined by redeeming an
 * invite is not (`acceptInviteStatements` in `lib/vendor-seat-invites.ts` inserts
 * `seat_owner = false`, and only preserves a bit the profile already held).
 *
 * Banned owners are included, as in {@link seatsOf}. A caller that needs working
 * owners adds `isNull(profiles.bannedAt)` itself.
 */
export function ownerSeatsOf(vendorId: string): SQL | undefined {
  return and(seatsOf(vendorId), eq(profiles.seatOwner, true));
}

/**
 * The owner-seat gate, the second of three on an owner-only route: `requireVendor()`
 * (which vendor), then this, then a `vendor_id` filter on every statement. Used by the
 * seat-management routes (`vendor-seat-invites.ts`, AECI-664) and the Billing routes
 * (`vendor-billing.ts`, AECI-1387; `vendor-billing-acceptances.ts`, AECI-1362;
 * `vendor-license-release.ts`, AECI-1373; decisions 10 and 17 of
 * `VENDOR_SIGNUP_PROCESS.md` §2).
 *
 * Re-reads `seat_owner` from D1 rather than reading anything off the session, for the
 * same reason `createAuthzMiddleware` re-reads `banned_at` every request: a demotion
 * has to take effect on the caller's NEXT call, not whenever their token expires.
 * A non-owner gets `403 FORBIDDEN` with `message`.
 *
 * Returns the owner's `display_name` because the invite email names the sender and
 * this read is already paid for.
 */
export async function requireSeatOwner(
  db: Db,
  userId: string,
  vendorId: string,
  message = 'Only a vendor account owner can manage seats',
): Promise<{ displayName: string | null }> {
  const row = await db.query.profiles.findFirst({
    columns: { displayName: true, seatOwner: true },
    where: and(
      eq(profiles.id, userId),
      eq(profiles.vendorId, vendorId),
      eq(profiles.role, VENDOR_ADMIN_ROLE),
    ),
  });
  if (!row?.seatOwner) {
    throw new ApiError(403, 'FORBIDDEN', message);
  }
  return { displayName: row.displayName };
}

export function ownedProductIds(db: Db, vendorId: string) {
  return db
    .select({ productId: productVendors.productId })
    .from(productVendors)
    .where(eq(productVendors.vendorId, vendorId));
}

/**
 * The `vendor_requests` scoping predicate: requests targeting the caller's vendor
 * itself, plus those targeting any product it owns.
 *
 * `ownedProducts` takes either form of the owned-product set — the materialised
 * array `GET /api/vendor/me` already holds, or the {@link ownedProductIds}
 * subquery the cursor composes in. An **empty array** drops the product arm
 * entirely (Drizzle emits degenerate SQL for `inArray(col, [])`); a subquery
 * never can be "empty" at build time, and an empty result set matches nothing on
 * its own, so it needs no such guard.
 */
export function vendorRequestsWhere(
  vendorId: string,
  ownedProducts: readonly string[] | SQLWrapper,
): SQL | undefined {
  const noProducts = Array.isArray(ownedProducts) && ownedProducts.length === 0;
  return or(
    and(eq(vendorRequests.targetType, 'vendor'), eq(vendorRequests.targetId, vendorId)),
    noProducts
      ? undefined
      : and(
          eq(vendorRequests.targetType, 'product'),
          inArray(vendorRequests.targetId, ownedProducts),
        ),
  );
}

/** What `requireOwnedProduct` proves: the product row, whether the caller is its
 *  primary vendor, and the caller's own vendor row (for the capability gate). */
export interface OwnedProduct {
  product: ProductRow;
  isPrimary: boolean;
  vendor: VendorRow;
}

/**
 * The AECI-981 maintenance transfer.
 *
 * A vendor-authorized catalog write puts the record on the vendor's name and
 * records the save as a review: `maintained_by = 'vendor'` plus a fresh
 * `last_reviewed_at`. Both are unconditional, extending the rule
 * `STAGE_2_ATTESTATIONS_SPEC.md` §13.4 already ships for attestations — *"even a
 * repeat assertion IS a review — that is the event the date records"* — to the
 * rest of the vendor write surface. The vendor branch of the marker renders
 * `Vendor maintained · Updated <date>`, so "Updated" is exactly what a save is.
 *
 * **Per row, never transitive.** A vendor editing its company profile does not
 * flip its products, and a product edit does not flip the vendor: each row's
 * marker answers "who is on the hook for THIS page" (§13.9).
 *
 * **One-way for now.** Nothing hands a record back to `'aeci'`; the seat-revoke
 * case is a named deferral in §13.9. `last_reviewed_at` is never cleared, on the
 * same reasoning §13.4 gives for retraction — withdrawing an assertion does not
 * un-happen the review.
 *
 * Caller keeps these OUT of the audit row's before/after diff, exactly as
 * `updated_at` is kept out, so that diff stays a record of what the vendor sent.
 * {@link maintenanceTransferAudit} is how a transfer stays greppable.
 */
export function maintenanceTransferColumns(now: string): {
  maintainedBy: 'vendor';
  lastReviewedAt: string;
} {
  return { maintainedBy: 'vendor', lastReviewedAt: now };
}

/** True when this write is the moment a record changes hands, rather than one of
 *  the many later saves by a vendor that already holds it. Only the transition is
 *  marked in the audit metadata — marking every save would make the flag useless
 *  for finding the ones that mattered. */
export function isMaintenanceTransfer(before: { maintainedBy: string }): boolean {
  return before.maintainedBy !== 'vendor';
}

/**
 * The transfer as its own statement + audit row, for a batch that has no write to
 * the parent row to fold into — the three `product_versions` handlers, whose own
 * audit rows are `product_version.*` on a different entity.
 *
 * Shaped after `vendorMaintainedFlip` in `routes/vendor-attestations.ts`, and it
 * reuses that path's `metadata.reason` so one grep finds every maintenance flip in
 * the audit log regardless of which surface caused it (§13.8).
 *
 * Unlike the attestation flip there is no no-op case to suppress: `last_reviewed_at`
 * advances on every save by definition, so the statement always changes something
 * and the audit row is never a lie.
 *
 * Sets no `updated_at` of its own. The column still moves, because `updatedAt()`
 * is `.$onUpdate(...)` and this is an UPDATE — see the note in
 * `vendor-product-versions.ts` for why that redundant Algolia resync is accepted
 * rather than suppressed.
 *
 * `labels` lets the product "Looks right" route (AECI-1216) reuse the same statement
 * under its own audit action, `product.reviewed`, and its own `reason`. That route
 * has no other write, so the transfer IS the event and earns a distinct action
 * (`STAGE_2_PAID_TIERS_SPEC.md` §13.8). The defaults keep the version handlers'
 * rows byte-identical.
 */
export function productMaintenanceTransfer(
  db: Db,
  session: { userId: string },
  actorType: AuditLogEntry['actorType'],
  before: ProductRow,
  now: string,
  context: { vendorId: string },
  labels: { action: string; reason: string } = {
    action: 'product.updated',
    reason: 'maintenance-marker',
  },
): { stmt: BatchStmt; audit: AuditLogEntry } {
  return {
    stmt: db
      .update(products)
      .set(maintenanceTransferColumns(now))
      .where(eq(products.id, before.id)),
    audit: {
      actorId: session.userId,
      actorType,
      action: labels.action,
      entityType: 'product',
      entityId: before.id,
      productId: before.id,
      beforeState: {
        maintained_by: before.maintainedBy,
        last_reviewed_at: before.lastReviewedAt,
      },
      afterState: { maintained_by: 'vendor', last_reviewed_at: now },
      metadata: {
        source: AUDIT_SOURCE,
        vendorId: context.vendorId,
        reason: labels.reason,
        // Present ONLY on the transition, never as `false`. Same encoding as the
        // two PATCH handlers in `vendor.ts`, so one key-presence query over
        // `audit_log.metadata` finds the hand-changing saves on every surface.
        ...(isMaintenanceTransfer(before) ? { maintenanceTransfer: true } : {}),
      },
    },
  };
}

/**
 * Prove the session's vendor owns `productId`, and load what a write needs.
 *
 * **Runs in its own wave, before any other read or write on the request**, and a
 * miss is a **404, not a 403** — a vendor must not be able to probe for the
 * existence of another vendor's product. Folding this into a wider `Promise.all`
 * would let a validation error (a 400 naming a bad slug, say) win the race and
 * answer a request that should have been a flat 404.
 *
 * This is the PRODUCT-grain counterpart to `lib/attestation-authority.ts`'s
 * integration-grain `resolveAttestationSlots`: same `product_vendors` source,
 * same 404-never-403 property, different question. Neither re-derives the other.
 *
 * The caller's `vendors` row rides along in the same wave so a granted seat
 * whose vendor row was deleted answers 404, as `GET /api/vendor/me` does. It is
 * NOT an authorization input: the capability gate is `requireProductCapability`,
 * which reads the session's `licensedProductIds` (AECI-1355), never the
 * `vendors.verified` mirror (AECI-623). Callers run that gate after this returns,
 * so a non-owner gets a 404 rather than learning it lacks the capability.
 */
export async function requireOwnedProduct(
  db: Db,
  vendorId: string,
  productId: string,
): Promise<OwnedProduct> {
  const [ownership, product, vendor] = await Promise.all([
    db.query.productVendors.findFirst({
      where: and(eq(productVendors.productId, productId), eq(productVendors.vendorId, vendorId)),
    }),
    db.query.products.findFirst({ where: eq(products.id, productId) }),
    db.query.vendors.findFirst({ where: eq(vendors.id, vendorId) }),
  ]);
  if (!ownership || !product) throw notFoundError('product', { id: productId });
  // A granted seat whose vendor row has since been deleted. `GET /api/vendor/me`
  // answers 404 for the same state; do the same here rather than 500.
  if (!vendor) throw notFoundError('vendor', { id: vendorId });
  return { product, isPrimary: ownership.isPrimary, vendor };
}
