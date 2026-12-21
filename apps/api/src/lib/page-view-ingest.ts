/**
 * Page-view ingest (AECI-2260): the D1 half of a page view, run off the request path.
 *
 * Until AECI-2260 every render ran five D1 statements in its own `waitUntil` (entity
 * resolve, visitor session, dedupe probe, pair resolve, insert), and a failed insert was
 * dropped. The 2026-11-27 overload lost 444 rows that way (AECI-2253). Now the request
 * path does no D1 I/O. It computes everything that needs the raw request and puts one
 * message on `PAGE_VIEW_QUEUE`. This module is the consumer:
 *
 *   1. one dedupe probe for the whole batch, plus dedupe within the batch;
 *   2. the entity, pair, session and owner reads, memoised per batch;
 *   3. every insert in ONE `db.batch`, so a failure commits nothing;
 *   4. then the raw envelope (ADR 0041) and the write metrics, per row;
 *   5. then the two later UPDATEs (Turnstile verdict, browser evidence), which ride the
 *      same queue so they land after the row they match.
 *
 * A failed batch is retried with backoff (`retryAll`) and never dropped. Only the final
 * attempt counts `aeci.pageviews.write{outcome:failed}` and goes to the dead-letter
 * queue. A retried-then-saved row counts once, as `ok`.
 *
 * With no queue bound (local unit tests, and a send that failed) the handler runs the
 * same code inline on a one-message batch, which is the ADR 0013 fallback. Inline there
 * is nowhere to retry, so a failure is `failed` at once, as it was before.
 *
 * Privacy (AECI-1386): a privacy-signal message is minimised BEFORE it is queued. Its
 * row arrives with `PRIVACY_NULLED` already applied, it carries no envelope, no
 * `ref_token`, no user id (only the two role flags) and an hour-rounded capture time,
 * so the queue never holds what the Privacy Policy says a signalled visit does not.
 */
import {
  HELD_REGION_COUNTRIES,
  PAGE_VIEW_WRITERS,
  canonicalPairIds,
  parseLandingPath,
  parsePairPagePath,
  type BrowserEvidence,
  type LandingEntity,
  type PageViewPayload,
  type PairPageSlugs,
  type RawPageViewEnvelope,
  type RawPageViewOutcome,
  type TurnstileVerdict,
} from '@aeci/shared';
import { mapWithConcurrency, WORKER_CONNECTION_LIMIT } from '@aeci/shared/concurrency';
import { and, eq, gte, inArray, isNotNull, isNull, notInArray, or, sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import {
  pageViews,
  products,
  taxonomyAudiences,
  taxonomyCategories,
  taxonomyPhases,
  taxonomyTrades,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { logToPosthog, submitCount } from '../posthog';
import type { DbFactory } from './handler-utils';
import { visitorSessionForUser, type VisitorSession } from './operator-session';
import { resolveOwnerVisit } from './owner-visit';
import { writeRawEnvelope, type IpHashState } from './page-view-raw';
import { runBatch } from '../db/batch';

// ─── Constants the request path and the consumer share ───────────────────────

/** How far back a verdict may reach for its arrival row (AECI-1457). */
export const TURNSTILE_VERDICT_WINDOW_MS = 10 * 60_000;
/** Inline only: one wait before the single retry of an unmatched verdict. */
export const TURNSTILE_VERDICT_RETRY_MS = 2_000;
export const BROWSER_EVIDENCE_WINDOW_MS = TURNSTILE_VERDICT_WINDOW_MS;
export const BROWSER_EVIDENCE_RETRY_MS = TURNSTILE_VERDICT_RETRY_MS;

const HELD_REGION_LIST: string[] = [...HELD_REGION_COUNTRIES, ''];

export const TURNSTILE_METRIC = 'aeci.pageviews.turnstile';
export const BROWSER_EVIDENCE_METRIC = 'aeci.pageviews.browser_evidence';
/** AECI-2260: what the queue did with a message that did not settle on its first try. */
export const PAGE_VIEW_QUEUE_METRIC = 'aeci.pageviews.queue';

/** Queue names start with this, so the shared `queue()` handler can route by name. */
export const PAGE_VIEW_QUEUE_PREFIX = 'aeci-page-view-ingest-';

export function isPageViewQueue(queueName: string): boolean {
  return queueName.startsWith(PAGE_VIEW_QUEUE_PREFIX) && !queueName.includes('-dlq-');
}

/**
 * `max_retries` on every `aeci-page-view-ingest-*` consumer, pinned by
 * `wrangler-page-view-queue.spec.ts`. The attempt after the last retry is the one that
 * counts `failed` and goes to the dead-letter queue.
 */
export const PAGE_VIEW_MAX_RETRIES = 20;

/** Backoff for a failed view batch: 10 s doubling, capped at 5 minutes. */
export function viewRetryDelaySeconds(attempts: number): number {
  return Math.min(300, 10 * 2 ** Math.max(0, attempts - 1));
}

/** The attempt from which a view batch inserts one message at a time. */
export const ISOLATE_FROM_ATTEMPT = 3;

/** How long an unmatched verdict waits before it looks for its row again. */
export const UPDATE_RETRY_DELAY_SECONDS = 30;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Bound parameters per dedupe probe: inside D1's 100-parameter cap. */
const DEDUPE_PROBE_CHUNK = 90;

// ─── Messages ────────────────────────────────────────────────────────────────

/** The insert columns the consumer fills from D1. Everything else arrives in the row. */
type ResolvedColumns =
  | 'productId'
  | 'vendorId'
  | 'pairProductAId'
  | 'pairProductBId'
  | 'taxonomyKind'
  | 'taxonomyId'
  | 'isOperator'
  | 'isOwnerVisit';

/** The row as the request path built it: every value that needs the raw request. */
export type PreparedPageViewRow = Omit<typeof pageViews.$inferInsert, ResolvedColumns | 'id'> & {
  createdAt: string;
};

export interface PageViewViewMessage {
  kind: 'view';
  v: 1;
  /** Epoch ms of the request. The row's `created_at` comes from it, not the insert. */
  capturedAt: number;
  /** The body, with `turnstile_token` removed. */
  payload: PageViewPayload;
  concretePath: string;
  privacy: boolean;
  /** The verified session user (`resolveVisitorUserId`), for the role read. Always
   *  null on a privacy message, which carries `session` instead. */
  userId: string | null;
  /** The role flags, read on the request path for a signed-in privacy request so its
   *  message carries no account identifier (AECI-2260 review). Null otherwise. */
  session: VisitorSession | null;
  dedupeKeys: { current: string; previous: string } | null;
  row: PreparedPageViewRow;
  /** The raw envelope with the request-side fields filled, or null on a privacy row. */
  raw: { envelope: RawPageViewEnvelope; ipHashState: IpHashState } | null;
}

export interface TurnstileVerdictMessage {
  kind: 'turnstile_verdict';
  v: 1;
  cfRay: string;
  verdict: TurnstileVerdict;
  /** Epoch ms the verdict was posted. The match window is measured from it. */
  postedAt: number;
}

export interface BrowserEvidenceMessage {
  kind: 'browser_evidence';
  v: 1;
  cfRay: string;
  evidence: BrowserEvidence;
  postedAt: number;
}

export type PageViewQueueMessage =
  | PageViewViewMessage
  | TurnstileVerdictMessage
  | BrowserEvidenceMessage;

/** The slice of a Queue `Message` the consumer uses, so the inline path can fake it. */
export interface IngestMessage {
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

/** Where metrics and logs attach. The real request inline, a synthetic one on the queue. */
export interface IngestCtx {
  env: Env;
  ctx: { waitUntil(promise: Promise<unknown>): void };
  req: Request;
  dbFor: DbFactory;
  /** True on the queue: failures retry. False inline: failures are final. */
  queued: boolean;
  /** Inline only: the wait before an unmatched update's one retry. */
  wait: (ms: number) => Promise<void>;
  now?: () => number;
}

/** The request the queue consumer's metrics and logs carry. */
export function queueMetricRequest(): Request {
  return new Request('https://api.internal/queue/page-views', { method: 'POST' });
}

// ─── The D1 reads (moved from routes/page-views.ts, unchanged) ───────────────

/**
 * The four taxonomy facets, mapped to the table that owns their terms. Same shape
 * as `lib/admin-catalog.ts`'s `facetUsage` map, and the same closed set the SSR
 * taxonomy resolver sends as `entity_type` — `trade` included, which is the fourth
 * facet (`TRADES_VOCABULARY.md` / §5.5a) and the one most easily forgotten.
 */
const TAXONOMY_TABLES = {
  category: taxonomyCategories,
  audience: taxonomyAudiences,
  phase: taxonomyPhases,
  trade: taxonomyTrades,
} as const;

type TaxonomyKind = keyof typeof TAXONOMY_TABLES;

function isTaxonomyKind(value: string): value is TaxonomyKind {
  return value in TAXONOMY_TABLES;
}

interface ResolvedEntity {
  productId: string | null;
  vendorId: string | null;
  taxonomyKind: string | null;
  taxonomyId: string | null;
}

const NO_ENTITY: ResolvedEntity = {
  productId: null,
  vendorId: null,
  taxonomyKind: null,
  taxonomyId: null,
};

/**
 * The row's entity columns. An explicit `entity_type` in the body wins; an arrival
 * without one is resolved from its concrete path (AECI-1297, `resolveEntityBySlug`),
 * and so is an in-app (SPA) view of a product or vendor page (AECI-940).
 *
 * `resolveEntityById` maps `(entity_type, entity_id)` onto the row's entity columns, confirming the
 * referenced row exists (cheap PK lookup) so a stale/spoofed id is stored as null.
 *
 * Products and vendors land in their FK columns. The four taxonomy facets land in
 * `taxonomy_kind` + `taxonomy_id` (AECI-585 / §7.3) — the SSR resolvers have always
 * sent them and this function used to drop them on the floor, which is why ~600
 * taxonomy rows can say a facet page was viewed but not which term. Those two
 * columns carry no FK (SQLite cannot point one column at four tables), so the
 * existence check below IS the integrity guarantee, exactly as it is for the
 * product and vendor branches.
 */
async function resolveEntity(
  db: Db,
  payload: PageViewPayload,
  concretePath: string,
): Promise<ResolvedEntity> {
  if (payload.entity_type) return resolveEntityById(db, payload);
  // AECI-1297 — the gateway writes every arrival, on an edge-cache HIT too, where
  // no resolver ran to name the entity. It sends `{ route, path }` only, so the
  // entity comes from the concrete path.
  if (payload.navigation === 'arrival' && payload.path) {
    return resolveEntityBySlug(db, parseLandingPath(payload.path).entity);
  }
  // AECI-940 (Chris, 2026-12-16): an in-app navigation counts toward product and
  // profile views. The browser tracker sends `{ route, navigation: 'spa' }` with
  // `route` already the concrete path, so the same slug lookup names the product
  // or vendor. Products and vendors only: a taxonomy page reached in-app keeps no
  // term, as before, because the ruling covers product and profile views.
  if (payload.navigation === 'spa') {
    const entity = parseLandingPath(concretePath).entity;
    if (entity?.type === 'product' || entity?.type === 'vendor') {
      return resolveEntityBySlug(db, entity);
    }
  }
  return NO_ENTITY;
}

async function resolveEntityById(db: Db, payload: PageViewPayload): Promise<ResolvedEntity> {
  const { entity_type: entityType, entity_id: entityId } = payload;
  if (!entityType || !entityId || !UUID_RE.test(entityId)) {
    return NO_ENTITY;
  }
  if (entityType === 'product') {
    const row = await db.query.products.findFirst({
      columns: { id: true },
      where: eq(products.id, entityId),
    });
    return { ...NO_ENTITY, productId: row ? row.id : null };
  }
  if (entityType === 'vendor') {
    const row = await db.query.vendors.findFirst({
      columns: { id: true },
      where: eq(vendors.id, entityId),
    });
    return { ...NO_ENTITY, vendorId: row ? row.id : null };
  }
  if (isTaxonomyKind(entityType)) {
    const table = TAXONOMY_TABLES[entityType];
    const [row] = await db.select({ id: table.id }).from(table).where(eq(table.id, entityId));
    // `taxonomy_kind` is stored only alongside a CONFIRMED id. A kind with a dangling
    // id would read as "some category was viewed" and quietly inflate every per-facet
    // count with rows that can never be attributed to a term.
    return row ? { ...NO_ENTITY, taxonomyKind: entityType, taxonomyId: row.id } : NO_ENTITY;
  }
  return NO_ENTITY;
}

/**
 * The entity a landing path names, by one slug lookup (AECI-1297). Same storage rule
 * as `resolveEntityById`: an unknown slug stores null ids and the row is still
 * written. No `slug_redirects` lookup, for the reason `resolvePairProducts` gives:
 * a retired slug 301s before the page renders, and the gateway never writes a 301.
 * A pair page resolves through `resolvePairProducts`, not here.
 */
async function resolveEntityBySlug(db: Db, entity: LandingEntity | null): Promise<ResolvedEntity> {
  if (!entity || entity.type === 'pair') return NO_ENTITY;
  const { type, slug } = entity;
  if (type === 'product') {
    const row = await db.query.products.findFirst({
      columns: { id: true },
      where: eq(products.slug, slug),
    });
    return { ...NO_ENTITY, productId: row ? row.id : null };
  }
  if (type === 'vendor') {
    const row = await db.query.vendors.findFirst({
      columns: { id: true },
      where: eq(vendors.slug, slug),
    });
    return { ...NO_ENTITY, vendorId: row ? row.id : null };
  }
  const table = TAXONOMY_TABLES[type];
  const [row] = await db.select({ id: table.id }).from(table).where(eq(table.slug, slug)).limit(1);
  return row ? { ...NO_ENTITY, taxonomyKind: type, taxonomyId: row.id } : NO_ENTITY;
}

const NO_PAIR: [string | null, string | null] = [null, null];

/**
 * The two endpoint product ids of a pair-page view, in canonical order (AECI-929 /
 * §13 D25), or `[null, null]` when the path is not a pair page.
 *
 * Derived from the concrete path rather than from the payload, so the SSR arrival,
 * the browser tracker's SPA hop (which sends only `{ route, navigation }`) and a
 * crawler's fetch all attribute the same way without any writer changing. One
 * `slug IN (a, b)` read, the same existence-check rule `resolveEntity` applies: an
 * unknown slug stores NULL on that side, never a guess, and the row is still
 * written.
 *
 * Looked up by `products.slug` only, not `slug_redirects`: a retired slug 301s to
 * the current URL before the page renders, so the view that counts is recorded
 * under the slug that resolves.
 */
async function resolvePairProducts(
  db: Db,
  pair: PairPageSlugs | null,
): Promise<[string | null, string | null]> {
  if (!pair) return NO_PAIR;
  const rows = await db
    .select({ id: products.id, slug: products.slug })
    .from(products)
    .where(inArray(products.slug, [pair.a, pair.b]));
  const idFor = (slug: string): string | null => rows.find((r) => r.slug === slug)?.id ?? null;
  return canonicalPairIds(idFor(pair.a), idFor(pair.b));
}

// ─── The two later UPDATEs (moved from routes/page-views.ts, unchanged) ──────

/**
 * Store a landing view's verdict on its arrival row. One UPDATE, matched on the
 * page load's `cf_ray`, and narrowed so it can only ever touch the row it means:
 *
 * - `writer_provenance = 'ssr-arrival'`: an in-app row got its own verdict at insert;
 * - `turnstile_verdict IS NULL`: first verdict wins, a replayed post changes nothing;
 * - `privacy_signal = 0`: a privacy row is never written to. It also stores no
 *   `cf_ray`, so this is belt and braces;
 * - `created_at` inside the last 10 minutes, which bounds the scan on
 *   `page_views_created_at_idx`. `cf_ray` has no index of its own, by design.
 *
 * Returns the number of rows changed, counted through `RETURNING` (D1 gives no
 * usable `meta.changes` here, AECI-581).
 */
export async function updateArrivalVerdict(
  db: Db,
  cfRay: string,
  verdict: TurnstileVerdict,
  now: number,
): Promise<number> {
  const rows = await db
    .update(pageViews)
    .set({ turnstileVerdict: verdict })
    .where(
      and(
        eq(pageViews.cfRay, cfRay),
        eq(pageViews.writerProvenance, PAGE_VIEW_WRITERS.ssrArrival),
        isNull(pageViews.turnstileVerdict),
        eq(pageViews.privacySignal, false),
        gte(pageViews.createdAt, new Date(now - TURNSTILE_VERDICT_WINDOW_MS).toISOString()),
      ),
    )
    .returning({ id: pageViews.id });
  return rows.length;
}

/**
 * Store one browser report on the row its page load wrote. One UPDATE, matched on
 * `cf_ray`, narrowed so it can only touch that row and only move it forward:
 *
 * - `writer_provenance IN ('ssr-arrival', 'browser-spa')`: the row this ray wrote.
 *   A landing view's ray is the document request's, stored on its `ssr-arrival`
 *   row. An in-app view's ray is its own `POST /api/page-views`, stored on its
 *   `browser-spa` row. One ray names one request, so it names at most one of the
 *   two. A row with any other provenance, or none, is never touched;
 * - upgrade only. `ran` needs `browser_evidence IS NULL`. `interacted` needs NULL or
 *   `ran`. A downgrade or a replay matches nothing and changes nothing;
 * - `privacy_signal = 0`: a privacy row is "not collected" and is never written to.
 *   It also stores no `cf_ray`, so this is belt and braces;
 * - `cf_country` present and outside `HELD_REGION_COUNTRIES`: a held-region row is
 *   "not collected" too (ruling 21). The browser's own gate (AECI-1714) is the
 *   primary hold. This is the server's belt, so a forged or stale post can never
 *   mark one. A NULL country is held, as `isHeldRegionCountry` fails closed. The
 *   list binds about 41 parameters, inside D1's per-statement limit;
 * - `created_at` inside the last 10 minutes, which bounds the scan on
 *   `page_views_created_at_idx`. `cf_ray` has no index of its own, by design.
 *
 * Returns the rows changed, counted through `RETURNING` (D1 gives no usable
 * `meta.changes` here, AECI-581).
 */
export async function updateBrowserEvidence(
  db: Db,
  cfRay: string,
  evidence: BrowserEvidence,
  now: number,
): Promise<number> {
  const upgradeable =
    evidence === 'ran'
      ? isNull(pageViews.browserEvidence)
      : or(isNull(pageViews.browserEvidence), eq(pageViews.browserEvidence, 'ran'));
  const rows = await db
    .update(pageViews)
    .set({ browserEvidence: evidence, browserEvidenceAt: new Date(now).toISOString() })
    .where(
      and(
        eq(pageViews.cfRay, cfRay),
        inArray(pageViews.writerProvenance, [
          PAGE_VIEW_WRITERS.ssrArrival,
          PAGE_VIEW_WRITERS.browserSpa,
        ]),
        upgradeable,
        eq(pageViews.privacySignal, false),
        isNotNull(pageViews.cfCountry),
        notInArray(sql`upper(trim(${pageViews.cfCountry}))`, HELD_REGION_LIST),
        gte(pageViews.createdAt, new Date(now - BROWSER_EVIDENCE_WINDOW_MS).toISOString()),
      ),
    )
    .returning({ id: pageViews.id });
  return rows.length;
}

// ─── The consumer ────────────────────────────────────────────────────────────

/** Read the dedupe keys already stored, for every view in the batch, in few seeks. */
async function storedDedupeKeys(
  db: Db,
  views: readonly PageViewViewMessage[],
): Promise<Set<string>> {
  const keys = [
    ...new Set(
      views.flatMap((v) => (v.dedupeKeys ? [v.dedupeKeys.current, v.dedupeKeys.previous] : [])),
    ),
  ];
  const found = new Set<string>();
  for (let i = 0; i < keys.length; i += DEDUPE_PROBE_CHUNK) {
    const rows = await db
      .select({ key: pageViews.dedupeKey })
      .from(pageViews)
      .where(inArray(pageViews.dedupeKey, keys.slice(i, i + DEDUPE_PROBE_CHUNK)));
    for (const r of rows) if (r.key) found.add(r.key);
  }
  return found;
}

/** One promise per distinct key: the same path or session seen twice in a batch reads once. */
function memo<K, V>(fn: (key: K) => Promise<V>, keyOf: (key: K) => string) {
  const cache = new Map<string, Promise<V>>();
  return (key: K) => {
    const k = keyOf(key);
    let hit = cache.get(k);
    if (!hit) {
      hit = fn(key);
      cache.set(k, hit);
    }
    return hit;
  };
}

interface ResolvedView {
  entity: ResolvedEntity;
  session: VisitorSession;
  pair: [string | null, string | null];
  isOwnerVisit: boolean;
}

const ANONYMOUS_SESSION: VisitorSession = { isOperator: false, ownerVendorId: null };

/** The D1 reads for every view, memoised. A read that throws fails the whole batch. */
async function resolveViews(
  db: Db,
  views: readonly PageViewViewMessage[],
): Promise<ResolvedView[]> {
  // Keyed on everything `resolveEntity` reads. An SPA row with no `entity_type` names its
  // page by `concretePath` (its `route`), so two in-app views of one page share one read
  // and two different pages never share a key. Every other row keeps the key it had.
  const entityOf = memo(
    (v: PageViewViewMessage) => resolveEntity(db, v.payload, v.concretePath),
    (v) =>
      JSON.stringify([
        v.payload.entity_type,
        v.payload.entity_id,
        v.payload.navigation,
        v.payload.path,
        !v.payload.entity_type && v.payload.navigation === 'spa' ? v.concretePath : null,
      ]),
  );
  const pairOf = memo(
    (path: string) => resolvePairProducts(db, parsePairPagePath(path)),
    (path) => path,
  );
  const sessionOf = memo(
    // `throwOnError`: a D1 error here retries the batch rather than storing an
    // operator's or owner's visit as a visitor's for good.
    (userId: string) => visitorSessionForUser(db, userId, { throwOnError: true }),
    (userId) => userId,
  );
  const settled = await mapWithConcurrency(views, WORKER_CONNECTION_LIMIT, async (v) => {
    const [entity, session, pair] = await Promise.all([
      entityOf(v),
      v.session ?? (v.userId === null ? Promise.resolve(ANONYMOUS_SESSION) : sessionOf(v.userId)),
      pairOf(v.concretePath),
    ]);
    // A vendor viewing its own listing (AECI-934 / §13 D26). No I/O unless the session
    // is a verified vendor_admin's. Throws on a D1 error, so the batch retries.
    const isOwnerVisit = await resolveOwnerVisit(
      db,
      session.ownerVendorId,
      {
        productId: entity.productId,
        vendorId: entity.vendorId,
        pairProductAId: pair[0],
        pairProductBId: pair[1],
        concretePath: v.concretePath,
      },
      { throwOnError: true },
    );
    return { entity, session, pair, isOwnerVisit };
  });
  return settled.map((r) => {
    if (r.status === 'rejected') throw r.reason;
    return r.value;
  });
}

function isViewMessage(body: unknown): body is PageViewViewMessage {
  return typeof body === 'object' && body !== null && (body as { kind?: unknown }).kind === 'view';
}

async function finishEnvelope(
  ic: IngestCtx,
  view: PageViewViewMessage,
  outcome: RawPageViewOutcome,
  pageViewId: number | null,
  outcomeDetail: string | null,
  resolved: ResolvedView | null,
): Promise<void> {
  if (view.privacy || !view.raw) {
    // AECI-1386: a privacy request writes no envelope on any outcome, and is counted.
    submitCount(ic.ctx, ic.env, ic.req, 'aeci.pageviews.raw', 1, ['outcome:privacy_signal']);
    return;
  }
  const envelope = view.raw.envelope;
  envelope.outcome = outcome;
  envelope.page_view_id = pageViewId;
  envelope.outcome_detail = outcomeDetail === null ? null : outcomeDetail.slice(0, 500);
  if (resolved) {
    Object.assign(envelope.derived, {
      product_id: resolved.entity.productId,
      vendor_id: resolved.entity.vendorId,
      taxonomy_kind: resolved.entity.taxonomyKind,
      taxonomy_id: resolved.entity.taxonomyId,
      is_operator: resolved.session.isOperator,
      owner_vendor_id: resolved.session.ownerVendorId,
      pair_product_a_id: resolved.pair[0],
      pair_product_b_id: resolved.pair[1],
      is_owner_visit: resolved.isOwnerVisit,
    });
  }
  try {
    await writeRawEnvelope(ic.ctx, ic.env, ic.req, envelope, view.raw.ipHashState);
  } catch (error) {
    submitCount(ic.ctx, ic.env, ic.req, 'aeci.pageviews.raw', 1, ['outcome:failed']);
    logToPosthog(ic.ctx, ic.env, ic.req, {
      level: 'warn',
      message: 'aeci.api.page_view.raw_failed',
      source: 'page-views',
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The insert values: the prepared row plus what D1 resolved. */
function insertValues(view: PageViewViewMessage, r: ResolvedView): typeof pageViews.$inferInsert {
  return {
    ...view.row,
    productId: r.entity.productId,
    vendorId: r.entity.vendorId,
    // AECI-929: both endpoints of a pair page, lower id first.
    pairProductAId: r.pair[0],
    pairProductBId: r.pair[1],
    taxonomyKind: r.entity.taxonomyKind,
    taxonomyId: r.entity.taxonomyId,
    // Recorded, never dropped (§13 D13, D26); the read side excludes them.
    isOperator: r.session.isOperator,
    isOwnerVisit: r.isOwnerVisit,
  };
}

/** A view batch failed before anything committed. Retry it, or settle the last attempt. */
async function failViews(
  ic: IngestCtx,
  items: ReadonlyArray<{ msg: IngestMessage; view: PageViewViewMessage }>,
  error: unknown,
): Promise<void> {
  const reason = error instanceof Error ? error.message : String(error);
  logToPosthog(ic.ctx, ic.env, ic.req, {
    level: 'warn',
    message: 'aeci.api.page_view.capture_failed',
    source: 'page-views',
    reason,
    queued: ic.queued,
    batch: items.length,
  });
  for (const { msg, view } of items) {
    const lastTry = !ic.queued || msg.attempts > PAGE_VIEW_MAX_RETRIES;
    if (!lastTry) {
      submitCount(ic.ctx, ic.env, ic.req, PAGE_VIEW_QUEUE_METRIC, 1, [
        'outcome:retried',
        'kind:view',
      ]);
      msg.retry({ delaySeconds: viewRetryDelaySeconds(msg.attempts) });
      continue;
    }
    // The final attempt: counted once as failed, and its envelope says so. On the queue
    // the retry below hands it to the dead-letter queue, where it can be replayed.
    submitCount(ic.ctx, ic.env, ic.req, 'aeci.pageviews.write', 1, ['outcome:failed']);
    await finishEnvelope(ic, view, 'failed', null, reason, null);
    if (ic.queued) {
      submitCount(ic.ctx, ic.env, ic.req, PAGE_VIEW_QUEUE_METRIC, 1, [
        'outcome:dead_letter',
        'kind:view',
      ]);
      msg.retry();
    } else {
      msg.ack();
    }
  }
}

async function ingestViews(
  ic: IngestCtx,
  items: ReadonlyArray<{ msg: IngestMessage; view: PageViewViewMessage }>,
): Promise<void> {
  if (items.length === 0) return;
  const views = items.map((i) => i.view);
  let resolved: ResolvedView[];
  let stored: Set<string>;
  let committed: {
    plan: Array<'deduped' | number>;
    results: Array<Array<{ id: number }>>;
    resolved: ResolvedView[];
  };
  try {
    const { db } = ic.dbFor(ic.env);
    [stored, resolved] = await Promise.all([storedDedupeKeys(db, views), resolveViews(db, views)]);

    // Dedupe against D1 AND within the batch. A key written earlier in this batch is
    // not in D1 yet. The UNIQUE index stays the race-proof last word.
    const written = new Set<string>();
    const plan: Array<'deduped' | number> = [];
    const stmts = [];
    for (let i = 0; i < views.length; i += 1) {
      const view = views[i]!;
      const keys = view.dedupeKeys;
      const duplicate =
        keys !== null && [keys.current, keys.previous].some((k) => stored.has(k) || written.has(k));
      if (duplicate) {
        plan.push('deduped');
        continue;
      }
      if (keys) written.add(keys.current);
      plan.push(stmts.length);
      stmts.push(
        db
          .insert(pageViews)
          .values(insertValues(view, resolved[i]!))
          // AECI-2261: untargeted, so it backs onto the full or the partial unique
          // index on `dedupe_key`. The only other unique key is the autoincrement id.
          // Drizzle cannot name a partial index here: it renders the WHERE after
          // DO NOTHING, which SQLite rejects.
          .onConflictDoNothing()
          .returning({ id: pageViews.id }),
      );
    }
    const results = (
      stmts.length > 0 ? await runBatch(db, stmts as unknown as Parameters<Db['batch']>[0]) : []
    ) as Array<Array<{ id: number }>>;
    committed = { plan, results, resolved };
  } catch (error) {
    await failViews(ic, items, error);
    return;
  }

  // Committed. Ack every message first (AECI-2260 review): nothing after this point may
  // send a committed view back into a retry, because a bot or privacy row has no dedupe
  // key and would be inserted twice. The envelopes and metrics below never throw.
  for (const { msg } of items) msg.ack();
  for (let i = 0; i < items.length; i += 1) {
    const { view } = items[i]!;
    const step = committed.plan[i]!;
    const r = committed.resolved[i]!;
    if (step === 'deduped') {
      // Suppression is COUNTED, never silent (AECI-743).
      submitCount(ic.ctx, ic.env, ic.req, 'aeci.pageviews.write', 1, ['outcome:deduped']);
      await finishEnvelope(ic, view, 'deduped', null, null, r);
    } else {
      const id = committed.results[step]?.[0]?.id ?? null;
      submitCount(ic.ctx, ic.env, ic.req, 'aeci.pageviews.write', 1, [
        'outcome:ok',
        `bot:${view.row.isBot ?? false}`,
        `privacy:${view.privacy}`,
      ]);
      // An empty RETURNING is the UNIQUE conflict: DO NOTHING fired (AECI-1384).
      await finishEnvelope(ic, view, id === null ? 'conflict' : 'inserted', id, null, r);
    }
  }
}

type UpdateMessage = TurnstileVerdictMessage | BrowserEvidenceMessage;

async function runUpdate(db: Db, m: UpdateMessage): Promise<number> {
  // The match window is measured from when the post arrived, not from this attempt, so
  // a retried update reaches exactly the rows the inline UPDATE would have.
  return m.kind === 'turnstile_verdict'
    ? updateArrivalVerdict(db, m.cfRay, m.verdict, m.postedAt)
    : updateBrowserEvidence(db, m.cfRay, m.evidence, m.postedAt);
}

function countUpdate(ic: IngestCtx, m: UpdateMessage, result: 'updated' | 'unmatched' | 'failed') {
  if (m.kind === 'turnstile_verdict') {
    const outcome = result === 'unmatched' ? 'no_row' : result;
    submitCount(ic.ctx, ic.env, ic.req, TURNSTILE_METRIC, 1, [
      `verdict:${m.verdict}`,
      'writer:arrival',
      `outcome:${outcome}`,
    ]);
  } else {
    const r = result === 'unmatched' ? 'no_match' : result === 'failed' ? 'error' : 'updated';
    submitCount(ic.ctx, ic.env, ic.req, BROWSER_EVIDENCE_METRIC, 1, [
      `evidence:${m.evidence}`,
      `result:${r}`,
    ]);
  }
}

async function ingestUpdate(ic: IngestCtx, msg: IngestMessage, m: UpdateMessage): Promise<void> {
  const now = ic.now ?? Date.now;
  const window =
    m.kind === 'turnstile_verdict' ? TURNSTILE_VERDICT_WINDOW_MS : BROWSER_EVIDENCE_WINDOW_MS;
  try {
    const { db } = ic.dbFor(ic.env);
    let changed = await runUpdate(db, m);
    if (changed === 0 && !ic.queued) {
      // Inline: the arrival's insert may still be in flight in its own `waitUntil`.
      await ic.wait(
        m.kind === 'turnstile_verdict' ? TURNSTILE_VERDICT_RETRY_MS : BROWSER_EVIDENCE_RETRY_MS,
      );
      changed = await runUpdate(db, m);
    }
    if (changed > 0) {
      countUpdate(ic, m, 'updated');
      msg.ack();
      return;
    }
    // Queued: the row may still be waiting in the queue, or retrying through an
    // overload. Look again until the window the UPDATE matches on has closed.
    if (ic.queued && now() < m.postedAt + window && msg.attempts <= PAGE_VIEW_MAX_RETRIES) {
      msg.retry({ delaySeconds: UPDATE_RETRY_DELAY_SECONDS });
      return;
    }
    countUpdate(ic, m, 'unmatched');
    msg.ack();
  } catch (error) {
    if (ic.queued && msg.attempts <= PAGE_VIEW_MAX_RETRIES) {
      submitCount(ic.ctx, ic.env, ic.req, PAGE_VIEW_QUEUE_METRIC, 1, [
        'outcome:retried',
        `kind:${m.kind}`,
      ]);
      msg.retry({ delaySeconds: UPDATE_RETRY_DELAY_SECONDS });
      return;
    }
    logToPosthog(ic.ctx, ic.env, ic.req, {
      level: 'warn',
      message:
        m.kind === 'turnstile_verdict'
          ? 'aeci.api.page_view.turnstile_update_failed'
          : 'aeci.api.page_view.browser_evidence_update_failed',
      source: 'page-views',
      reason: error instanceof Error ? error.message : String(error),
    });
    countUpdate(ic, m, 'failed');
    msg.ack();
  }
}

/**
 * Ingest one batch. Views first, in one `db.batch`, then the updates, so an update in
 * the same batch as its row finds it. Never throws: every message is acked or retried.
 */
export async function ingestPageViewBatch(
  ic: IngestCtx,
  messages: readonly IngestMessage[],
): Promise<void> {
  const views: Array<{ msg: IngestMessage; view: PageViewViewMessage }> = [];
  const updates: Array<{ msg: IngestMessage; m: UpdateMessage }> = [];
  for (const msg of messages) {
    const body = msg.body as { kind?: unknown; v?: unknown } | null;
    if (isViewMessage(body) && body.v === 1) views.push({ msg, view: body });
    else if (
      body &&
      body.v === 1 &&
      (body.kind === 'turnstile_verdict' || body.kind === 'browser_evidence')
    ) {
      updates.push({ msg, m: body as UpdateMessage });
    } else {
      // A shape this build does not know: drop it loudly rather than retry forever.
      logToPosthog(ic.ctx, ic.env, ic.req, {
        level: 'warn',
        message: 'aeci.api.page_view.queue_unknown_message',
        source: 'page-views',
      });
      msg.ack();
    }
  }
  // From the third attempt a batch inserts one message at a time (AECI-2260 review), so
  // one message that always fails cannot take its good neighbours to the dead-letter
  // queue with it.
  if (views.some((v) => v.msg.attempts >= ISOLATE_FROM_ATTEMPT)) {
    for (const v of views) await ingestViews(ic, [v]);
  } else {
    await ingestViews(ic, views);
  }
  for (const { msg, m } of updates) await ingestUpdate(ic, msg, m);
}

/** Run one message inline (no queue bound, or a send that failed). */
export async function ingestInline(
  ic: Omit<IngestCtx, 'queued'>,
  body: PageViewQueueMessage,
): Promise<void> {
  const msg: IngestMessage = { body, attempts: 1, ack: () => {}, retry: () => {} };
  await ingestPageViewBatch({ ...ic, queued: false }, [msg]);
}

/** The queue consumer: routed here by queue name from `scheduled.ts`. */
export async function consumePageViewBatch(
  env: Env,
  ctx: { waitUntil(promise: Promise<unknown>): void },
  batch: { messages: readonly IngestMessage[] },
  dbFor: DbFactory,
): Promise<void> {
  await ingestPageViewBatch(
    {
      env,
      ctx,
      req: queueMetricRequest(),
      dbFor,
      queued: true,
      wait: async () => {},
    },
    batch.messages,
  );
}
