/**
 * The weekly outbound dead-link check (AECI-1060, `STAGE_2_5_SPEC.md` §4).
 *
 * Report only. Three parts:
 *
 *   1. The Tuesday cron (`runLinkCheckEnqueue`) reads every public outbound URL, dedupes
 *      it, and puts chunks of {@link LINK_CHECK_CHUNK} URLs on `LINK_CHECK_QUEUE`.
 *   2. The consumer (`consumeLinkCheckBatch`) checks one chunk per message and upserts
 *      the result per URL into `outbound_link_checks` in one `db.batch`.
 *   3. Two data-quality checks (`checkOutboundLinksDead`, `checkOutboundLinksUnverifiable`)
 *      list the rows whose URL is still on a public page, after two bad runs in a row.
 *
 * **The outcomes (AECI-2515, ruled 2026-12-11).**
 *
 *   - `dead`: a 404, a 410, or a request that fails to connect (DNS failure, connection
 *     refused, a TLS failure, a Cloudflare 530). The page or the site is gone.
 *   - `unverifiable`: a 5xx, a timeout, or any other status. The site is up but broken,
 *     often for an hour. The stored value keeps its old name; reports call it failing.
 *   - `blocked`: a 401, 403, 405 or 429. A login wall or bot protection refused us. The
 *     server answered, so the site is up. Never reported. A dead deep page behind bot
 *     protection is missed: catching it needs a real browser, which was ruled out.
 *   - `ok`: 2xx or 3xx.
 *
 * **The two-run rule.** `dead` and `unverifiable` are reported only after two consecutive
 * weekly runs found the link in that same state (`dead_streak`, see {@link nextLinkState}).
 * Login-walled hosts (Instagram, LinkedIn) are never checked at all (AECI-2513).
 *
 * **X (Twitter) profiles (AECI-2687).** x.com answers 200 to a script even for an account
 * that does not exist, so its own status proves nothing. A profile link is looked up on
 * the fxtwitter API instead (see {@link checkXProfile}), and x.com is never fetched. An X
 * link that is not a profile (a post, a search, an intent) is never checked.
 *
 * **Connection budget (AECI-666).** `HEAD` first, then one `GET` when `HEAD` did not
 * return 2xx/3xx. Every response body is released with `discardResponseBody`, including
 * the `HEAD` that is followed by a `GET`. A chunk runs through `mapWithConcurrency` at
 * `WORKER_CONNECTION_LIMIT`. Worst case per message: 20 URLs × 2 requests × 8 s / 6 ≈
 * 54 s and 40 subrequests, inside one consumer invocation.
 *
 * **Storage.** `outbound_link_checks` is log-class and exempt from the §26.1 audit
 * invariant (ADR 0022, 2026-12-07 amendment). Nothing deletes from it.
 *
 * **Production only (ruled 2026-12-07).** The cron fires on every tier, but the enqueue
 * returns `skipped` unless `LINK_CHECK_ENABLED` is `"true"`, which only production sets.
 */
import { WORKER_CONNECTION_LIMIT, mapWithConcurrency } from '@aeci/shared/concurrency';
import { discardResponseBody } from '@aeci/shared/response-drain';
import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';

import type { Db } from '../db/client';
import {
  connectorEvidencedPairs,
  fieldHides,
  integrations,
  outboundLinkChecks,
  productVendors,
  products,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { hideMasksSql } from './field-hides';
import { isVendorHeld } from './integration-claims';
import { visibleProductWhere, visibleVendorWhere } from './listing-visibility';
import { liveEvidencedPairWhere, liveIntegrationWhere } from './live-integration';

// ─── Constants ───────────────────────────────────────────────────────────────

/** URLs per queue message. See the budget note above. */
export const LINK_CHECK_CHUNK = 20;
/** Messages per `sendBatch` call: the Queues limit is 100. */
export const LINK_CHECK_SEND_BATCH = 100;
/** Per-request timeout. A timeout is `unverifiable`, never `dead`. */
export const LINK_CHECK_TIMEOUT_MS = 8_000;
/**
 * The longest gap between two dead checks that still counts as consecutive weekly runs.
 * Runs are 7 days apart; 10 days allows for queue delay and a late cron, and a missed
 * week (14 days) does not fit.
 */
export const MAX_STREAK_GAP_MS = 10 * 24 * 60 * 60 * 1000;
/** Consecutive weekly runs a link must be dead, or failing, before the digest reports it. */
export const DEAD_STREAK_THRESHOLD = 2;
/** `max_retries` on every `aeci-link-check-*` consumer, pinned by the wrangler spec. */
export const LINK_CHECK_MAX_RETRIES = 3;
/** The run heartbeat, tagged `outcome:` and `trigger:cron`. The liveness sweep watches it. */
export const LINK_CHECK_RUN_METRIC = 'aeci.link_check.run';
/** The per-URL outcome counter, tagged `outcome:`. */
export const LINK_CHECK_RESULT_METRIC = 'aeci.link_check.result';

/** Queue names start with this, so the shared `queue()` handler can route by name. */
export const LINK_CHECK_QUEUE_PREFIX = 'aeci-link-check-';

export function isLinkCheckQueue(queueName: string): boolean {
  return queueName.startsWith(LINK_CHECK_QUEUE_PREFIX) && !queueName.includes('-dlq-');
}

/** Hosts that are ours: a link to them is internal, which the e2e link crawler covers. */
const OWN_HOST_SUFFIXES = ['aecintegrations.com'];

/**
 * Hosts that answer every logged-out request with a login wall or a 429, so a check can
 * never verify a link to them (AECI-2513). Production, 2026-12-08: 132 Instagram and 125
 * LinkedIn links came back 429. The check skips them: they are never fetched and never
 * reported. A subdomain counts (`www.`, `ca.`, `m.`).
 */
export const LOGIN_WALLED_HOST_SUFFIXES = ['instagram.com', 'linkedin.com'] as const;

/**
 * The hosts that serve X profiles. Exact names, not suffixes: `help.x.com` and
 * `developer.x.com` are ordinary sites that answer with real statuses.
 */
const X_HOSTS: ReadonlySet<string> = new Set([
  'x.com',
  'www.x.com',
  'mobile.x.com',
  'twitter.com',
  'www.twitter.com',
  'mobile.twitter.com',
  'm.twitter.com',
]);

/** One-segment X paths that are pages of X itself, not accounts. */
const X_RESERVED_PATHS: ReadonlySet<string> = new Set([
  'about',
  'compose',
  'download',
  'explore',
  'hashtag',
  'home',
  'i',
  'intent',
  'jobs',
  'login',
  'logout',
  'messages',
  'notifications',
  'privacy',
  'search',
  'settings',
  'share',
  'signup',
  'tos',
]);

/** The API that says whether an X account exists. */
export const X_PROFILE_API = 'https://api.fxtwitter.com';

/** `last_error` when the API gave no usable answer about an X account. */
export const X_LOOKUP_INCONCLUSIVE = 'x_lookup_inconclusive';

function hostMatches(host: string, suffixes: readonly string[]): boolean {
  return suffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/** Whether this tier runs the check. Only `"true"` counts. */
export function linkCheckEnabled(env: Pick<Env, 'LINK_CHECK_ENABLED'>): boolean {
  return env.LINK_CHECK_ENABLED === 'true';
}

// ─── Types ───────────────────────────────────────────────────────────────────

export type LinkOutcome = 'ok' | 'blocked' | 'dead' | 'unverifiable';

/** The outcomes the digest reports, each after {@link DEAD_STREAK_THRESHOLD} runs. */
type BadOutcome = Extract<LinkOutcome, 'dead' | 'unverifiable'>;

function isBad(outcome: LinkOutcome): outcome is BadOutcome {
  return outcome === 'dead' || outcome === 'unverifiable';
}

/** Statuses that mean a login wall or bot protection refused us, not a broken link. */
const BLOCKED_STATUSES: ReadonlySet<number> = new Set([401, 403, 405, 429]);

export type OutboundEntityType = 'vendor' | 'product' | 'integration' | 'connector_pair';

/** One public outbound link: where it is shown, and the URL. */
export interface OutboundLink {
  entityType: OutboundEntityType;
  entityId: string;
  /** What an operator reads: a slug, or `a-slug ↔ b-slug` for an edge. */
  label: string;
  field: string;
  url: string;
  /**
   * True when promote refuses the row, so a review-app fix cannot reach it. The promote
   * fence's own tests (`REVIEW_APP_PROMOTE_API.md` §4a–§4b): a vendor whose `owned_at`
   * is set (a claim end does not clear it), a product any owned vendor holds, an edge
   * that is vendor-held (`isVendorHeld`), and an integration with an owned endpoint.
   */
  vendorHeld: boolean;
}

export interface LinkCheckMessage {
  kind: 'link_check';
  v: 1;
  /** One id per weekly run. A retry of the same run does not add to a dead streak. */
  runId: string;
  urls: string[];
}

export interface LinkCheckResult {
  url: string;
  outcome: LinkOutcome;
  status: number | null;
  error: string | null;
}

export type LinkCheckRow = typeof outboundLinkChecks.$inferSelect;

// ─── Collecting the public URLs ─────────────────────────────────────────────

/**
 * What an X (Twitter) URL points at: `null` when the host is not X, else the account's
 * handle, or `handle: null` when the page is not a profile. A profile is exactly one path
 * segment that is a valid handle (1 to 15 letters, digits or underscores).
 */
export function parseXUrl(url: URL): { handle: string | null } | null {
  if (!X_HOSTS.has(url.hostname.toLowerCase())) return null;
  const handle = /^\/@?(\w{1,15})\/?$/.exec(url.pathname)?.[1];
  if (!handle || X_RESERVED_PATHS.has(handle.toLowerCase())) return { handle: null };
  return { handle };
}

/** A URL the check may test: absolute `http(s)`, not one of our own hosts, not a
 *  login-walled host ({@link LOGIN_WALLED_HOST_SUFFIXES}), and not an X page other than a
 *  profile, which answers 200 whether or not it exists (AECI-2687). */
export function normalizeOutboundUrl(raw: string | null | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  if (hostMatches(host, OWN_HOST_SUFFIXES)) return null;
  if (hostMatches(host, LOGIN_WALLED_HOST_SUFFIXES)) return null;
  if (parseXUrl(parsed)?.handle === null) return null;
  return value;
}

/** The hide key the public read masks under. Both integration tables share ids. */
function hideKey(entityType: OutboundEntityType, entityId: string, field: string): string {
  const family =
    entityType === 'integration' || entityType === 'connector_pair' ? 'edge' : entityType;
  return `${family}|${entityId}|${field}`;
}

const VENDOR_FIELDS = [
  ['website', 'website'],
  ['linkedin_url', 'linkedinUrl'],
  ['x_url', 'xUrl'],
  ['facebook_url', 'facebookUrl'],
  ['instagram_url', 'instagramUrl'],
  ['youtube_url', 'youtubeUrl'],
  ['wiki_url', 'wikiUrl'],
] as const;
const PRODUCT_FIELDS = [
  ['website', 'website'],
  ['tool_integrations_url', 'toolIntegrationsUrl'],
  ['api_docs_url', 'apiDocsUrl'],
] as const;
const INTEGRATION_FIELDS = [
  ['listing_url', 'listingUrl'],
  ['docs_url', 'docsUrl'],
  ['website', 'website'],
  ['mechanism_url', 'mechanismUrl'],
  ['pricing_url', 'pricingUrl'],
] as const;
const PAIR_FIELDS = [
  ['listing_url', 'listingUrl'],
  ['docs_url', 'docsUrl'],
  ['mechanism_url', 'mechanismUrl'],
  ['pricing_url', 'pricingUrl'],
] as const;

/**
 * Every outbound link a reader can click on a public page, one entry per (row, field).
 * The same URL may appear on several rows. Rows are public by the same predicates the
 * public reads use: a visible vendor or product, a live integration or connector pair.
 * A field an active hide still masks is left out, as the public read leaves it out.
 */
export async function collectPublicOutboundUrls(db: Db): Promise<OutboundLink[]> {
  const productA = alias(products, 'link_product_a');
  const productB = alias(products, 'link_product_b');
  const [vendorRows, productRows, ownedProductRows, integrationRows, pairRows, hideRows] =
    await Promise.all([
      db
        .select({
          id: vendors.id,
          slug: vendors.slug,
          ownedAt: vendors.ownedAt,
          website: vendors.website,
          linkedinUrl: vendors.linkedinUrl,
          xUrl: vendors.xUrl,
          facebookUrl: vendors.facebookUrl,
          instagramUrl: vendors.instagramUrl,
          youtubeUrl: vendors.youtubeUrl,
          wikiUrl: vendors.wikiUrl,
        })
        .from(vendors)
        .where(visibleVendorWhere)
        .orderBy(asc(vendors.slug), asc(vendors.id)),
      db
        .select({
          id: products.id,
          slug: products.slug,
          website: products.website,
          toolIntegrationsUrl: products.toolIntegrationsUrl,
          apiDocsUrl: products.apiDocsUrl,
        })
        .from(products)
        .where(visibleProductWhere)
        .orderBy(asc(products.slug), asc(products.id)),
      db
        .selectDistinct({ productId: productVendors.productId })
        .from(productVendors)
        .innerJoin(vendors, eq(vendors.id, productVendors.vendorId))
        // `loadOwnedProductIds`' test: any joined vendor owns its records.
        .where(isNotNull(vendors.ownedAt)),
      db
        .select({
          id: integrations.id,
          aSlug: productA.slug,
          bSlug: productB.slug,
          sourceProductId: integrations.sourceProductId,
          targetProductId: integrations.targetProductId,
          claimedAt: integrations.claimedAt,
          origin: integrations.origin,
          listingUrl: integrations.listingUrl,
          docsUrl: integrations.docsUrl,
          website: integrations.website,
          mechanismUrl: integrations.mechanismUrl,
          pricingUrl: integrations.pricingUrl,
        })
        .from(integrations)
        .innerJoin(productA, eq(productA.id, integrations.sourceProductId))
        .innerJoin(productB, eq(productB.id, integrations.targetProductId))
        .where(liveIntegrationWhere)
        .orderBy(integrations.id),
      db
        .select({
          id: connectorEvidencedPairs.id,
          aSlug: productA.slug,
          bSlug: productB.slug,
          claimedAt: connectorEvidencedPairs.claimedAt,
          origin: connectorEvidencedPairs.origin,
          listingUrl: connectorEvidencedPairs.listingUrl,
          docsUrl: connectorEvidencedPairs.docsUrl,
          mechanismUrl: connectorEvidencedPairs.mechanismUrl,
          pricingUrl: connectorEvidencedPairs.pricingUrl,
        })
        .from(connectorEvidencedPairs)
        .innerJoin(productA, eq(productA.id, connectorEvidencedPairs.productAId))
        .innerJoin(productB, eq(productB.id, connectorEvidencedPairs.productBId))
        .where(liveEvidencedPairWhere)
        .orderBy(connectorEvidencedPairs.id),
      db
        .select({
          entityType: fieldHides.entityType,
          entityId: fieldHides.entityId,
          field: fieldHides.field,
        })
        .from(fieldHides)
        .where(and(isNull(fieldHides.clearedAt), hideMasksSql())),
    ]);

  const hidden = new Set(
    hideRows.map((h) =>
      hideKey(
        h.entityType === 'vendor' || h.entityType === 'product' ? h.entityType : 'integration',
        h.entityId,
        h.field,
      ),
    ),
  );
  const ownedProducts = new Set(ownedProductRows.map((r) => r.productId));

  const links: OutboundLink[] = [];
  const push = (
    entityType: OutboundEntityType,
    entityId: string,
    label: string,
    field: string,
    raw: string | null,
    vendorHeld: boolean,
  ): void => {
    const url = normalizeOutboundUrl(raw);
    if (!url || hidden.has(hideKey(entityType, entityId, field))) return;
    links.push({ entityType, entityId, label, field, url, vendorHeld });
  };

  for (const v of vendorRows) {
    const held = v.ownedAt !== null;
    for (const [field, key] of VENDOR_FIELDS) push('vendor', v.id, v.slug, field, v[key], held);
  }
  for (const p of productRows) {
    const held = ownedProducts.has(p.id);
    for (const [field, key] of PRODUCT_FIELDS) push('product', p.id, p.slug, field, p[key], held);
  }
  for (const i of integrationRows) {
    const label = `${i.aSlug} ↔ ${i.bSlug}`;
    // The §4b claim fence, then the owned-endpoint fence (`routes/promote.ts`).
    const held =
      isVendorHeld(i) ||
      ownedProducts.has(i.sourceProductId) ||
      ownedProducts.has(i.targetProductId);
    for (const [field, key] of INTEGRATION_FIELDS)
      push('integration', i.id, label, field, i[key], held);
  }
  for (const p of pairRows) {
    const label = `${p.aSlug} ↔ ${p.bSlug}`;
    // A pair is fenced only by its own claim: the owned-endpoint fence lets a Sync
    // Service pair through (AECI-2041).
    const held = isVendorHeld(p);
    for (const [field, key] of PAIR_FIELDS)
      push('connector_pair', p.id, label, field, p[key], held);
  }
  return links;
}

/** The distinct URLs, in first-seen order. */
export function uniqueUrls(links: readonly OutboundLink[]): string[] {
  return [...new Set(links.map((l) => l.url))];
}

/** Split into chunks of `size`. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// ─── Checking one URL ────────────────────────────────────────────────────────

/** The outcome of a final HTTP status. */
export function classifyStatus(status: number): LinkOutcome {
  if (status >= 200 && status < 400) return 'ok';
  // 530 is Cloudflare's "origin DNS error" (1016) and similar origin-unreachable codes.
  if (status === 404 || status === 410 || status === 530) return 'dead';
  // AECI-2515: the server answered and refused a robot, so the site is up.
  if (BLOCKED_STATUSES.has(status)) return 'blocked';
  return 'unverifiable';
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/** The outcome of a request that threw. A timeout is unverifiable; a failure to connect
 *  (DNS, refused, TLS) is dead. */
export function classifyError(error: unknown): { outcome: LinkOutcome; error: string } {
  if (isTimeout(error)) return { outcome: 'unverifiable', error: 'timeout' };
  const message = error instanceof Error ? error.message : String(error);
  return { outcome: 'dead', error: message.slice(0, 200) };
}

const USER_AGENT = 'AECi-LinkCheck/1.0 (+https://www.aecintegrations.com)';

async function request(
  fetchImpl: typeof fetch,
  url: string,
  method: 'HEAD' | 'GET',
  timeoutMs: number,
): Promise<{ status: number } | { thrown: unknown }> {
  try {
    const res = await fetchImpl(url, {
      method,
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': USER_AGENT },
    });
    // Only the status is read. Release the body on every path (AECI-666).
    discardResponseBody(res);
    return { status: res.status };
  } catch (thrown) {
    return { thrown };
  }
}

/**
 * Check one X profile on the fxtwitter API (AECI-2687). One request, answered in JSON:
 *
 *   - `{ code: 200, user }`: the account exists, `ok`.
 *   - `{ code: 404, message: "User not found" }` or `"User is suspended"`: `dead`. A reader
 *     who follows the link finds no profile either way.
 *   - anything else (a timeout, a 429, a 5xx, a redirect, an unknown body): `blocked`, the
 *     outcome of a bot refusal. We could not ask, so the link is never reported. A bare
 *     404 is not enough: if the API moves, every X link would read as dead.
 *
 * The status stored is the API's, not x.com's.
 */
async function checkXProfile(
  url: string,
  handle: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<LinkCheckResult> {
  let status: number | null = null;
  try {
    const res = await fetchImpl(`${X_PROFILE_API}/${handle}`, {
      method: 'GET',
      // The API redirects a path it does not serve to its GitHub page.
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
    });
    status = res.status;
    if (status !== 200 && status !== 404) {
      discardResponseBody(res);
    } else {
      const body = (await res.json()) as {
        code?: unknown;
        message?: unknown;
        user?: unknown;
      } | null;
      if (status === 200 && body?.code === 200 && body.user) {
        return { url, outcome: 'ok', status, error: null };
      }
      if (
        status === 404 &&
        typeof body?.message === 'string' &&
        /^user (not found|is suspended)/i.test(body.message)
      ) {
        return { url, outcome: 'dead', status, error: body.message.slice(0, 200) };
      }
    }
  } catch {
    // A timeout, a failed connect or a body that is not JSON: no answer about the account.
  }
  return { url, outcome: 'blocked', status, error: X_LOOKUP_INCONCLUSIVE };
}

/**
 * Check one URL: `HEAD`, then one `GET` when `HEAD` did not come back 2xx/3xx. The `GET`
 * decides: a server that refuses `HEAD` (405, 501, 403) or answers it with a false 404
 * gets a second chance. A `blocked` `HEAD` still gets its `GET`, because a 403 on
 * `HEAD` can hide a 404 on `GET`. An X profile goes to {@link checkXProfile} instead.
 */
export async function checkUrl(
  url: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = LINK_CHECK_TIMEOUT_MS,
): Promise<LinkCheckResult> {
  const handle = URL.canParse(url) ? parseXUrl(new URL(url))?.handle : null;
  if (handle) return checkXProfile(url, handle, fetchImpl, timeoutMs);
  const head = await request(fetchImpl, url, 'HEAD', timeoutMs);
  if ('status' in head && classifyStatus(head.status) === 'ok') {
    return { url, outcome: 'ok', status: head.status, error: null };
  }
  const get = await request(fetchImpl, url, 'GET', timeoutMs);
  if ('status' in get) {
    return { url, outcome: classifyStatus(get.status), status: get.status, error: null };
  }
  const { outcome, error } = classifyError(get.thrown);
  return { url, outcome, status: null, error };
}

// ─── The bad streak ──────────────────────────────────────────────────────────

/**
 * The row to store after a check. `dead_streak` counts consecutive weekly runs that found
 * the link in the same bad state, `dead` or `unverifiable` (AECI-2515; the column keeps
 * its AECI-1060 name). A bad result adds one only when the previous check had the same
 * outcome and came from the previous weekly run: at most {@link MAX_STREAK_GAP_MS}
 * earlier. A missed week (a failed enqueue, a chunk that went to the dead-letter queue,
 * a URL that left the catalog for a while) starts a new streak at 1, so "two
 * consecutive runs" means two runs a week apart. A switch between `dead` and
 * `unverifiable` also starts at 1. A queue retry of the same run keeps the streak it
 * already wrote. `ok` and `blocked` end the streak.
 */
export function nextLinkState(
  prev: LinkCheckRow | undefined,
  result: LinkCheckResult,
  runId: string,
  now: string,
): LinkCheckRow {
  let deadStreak = 0;
  let firstDeadAt: string | null = null;
  if (isBad(result.outcome)) {
    const prevSame = prev?.lastOutcome === result.outcome && prev.deadStreak > 0 ? prev : undefined;
    if (prevSame && prevSame.lastRunId === runId) {
      deadStreak = prevSame.deadStreak;
      firstDeadAt = prevSame.firstDeadAt ?? now;
    } else if (
      prevSame &&
      Date.parse(now) - Date.parse(prevSame.lastCheckedAt) <= MAX_STREAK_GAP_MS
    ) {
      deadStreak = prevSame.deadStreak + 1;
      firstDeadAt = prevSame.firstDeadAt ?? now;
    } else {
      deadStreak = 1;
      firstDeadAt = now;
    }
  }
  return {
    url: result.url,
    lastOutcome: result.outcome,
    lastStatus: result.status,
    lastError: result.error,
    deadStreak,
    firstDeadAt,
    lastCheckedAt: now,
    lastRunId: runId,
  };
}

// ─── The cron: enqueue ───────────────────────────────────────────────────────

export interface LinkCheckEnqueueResult {
  links: number;
  urls: number;
  messages: number;
}

/**
 * Read the public URLs and queue them in chunks. With no queue bound (local dev, unit
 * tests) `consumeInline` runs each chunk in this invocation instead.
 */
export async function runLinkCheckEnqueue(opts: {
  db: Db;
  runId: string;
  /** The `LINK_CHECK_QUEUE` binding, narrowed to the one call made. */
  queue?: { sendBatch(messages: Iterable<MessageSendRequest<LinkCheckMessage>>): Promise<unknown> };
  consumeInline?: (message: LinkCheckMessage) => Promise<void>;
}): Promise<LinkCheckEnqueueResult> {
  const links = await collectPublicOutboundUrls(opts.db);
  const urls = uniqueUrls(links);
  const messages: LinkCheckMessage[] = chunk(urls, LINK_CHECK_CHUNK).map((part) => ({
    kind: 'link_check',
    v: 1,
    runId: opts.runId,
    urls: part,
  }));
  if (opts.queue) {
    for (const group of chunk(messages, LINK_CHECK_SEND_BATCH)) {
      await opts.queue.sendBatch(group.map((body) => ({ body })));
    }
  } else if (opts.consumeInline) {
    for (const message of messages) await opts.consumeInline(message);
  }
  return { links: links.length, urls: urls.length, messages: messages.length };
}

// ─── The consumer ────────────────────────────────────────────────────────────

export type LinkOutcomeCounts = Record<LinkOutcome, number>;

/**
 * Check one message's URLs and store every result in one `db.batch`. A URL that fails is
 * a result, not an error. A D1 failure throws, so the queue retries the message.
 */
export async function processLinkCheckMessage(opts: {
  db: Db;
  message: LinkCheckMessage;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}): Promise<LinkOutcomeCounts> {
  const { db, message } = opts;
  const urls = message.urls.slice(0, LINK_CHECK_CHUNK);
  const counts: LinkOutcomeCounts = { ok: 0, blocked: 0, dead: 0, unverifiable: 0 };
  if (urls.length === 0) return counts;

  const settled = await mapWithConcurrency(urls, WORKER_CONNECTION_LIMIT, (url) =>
    checkUrl(url, opts.fetchImpl ?? fetch),
  );
  const results: LinkCheckResult[] = settled.map((s, i) =>
    s.status === 'fulfilled'
      ? s.value
      : { url: urls[i]!, outcome: 'unverifiable', status: null, error: 'check_failed' },
  );

  const prevRows = await db
    .select()
    .from(outboundLinkChecks)
    .where(inArray(outboundLinkChecks.url, urls));
  const prevByUrl = new Map(prevRows.map((r) => [r.url, r]));
  const now = (opts.now ?? (() => new Date()))().toISOString();

  const writes = results.map((result) => {
    counts[result.outcome] += 1;
    const row = nextLinkState(prevByUrl.get(result.url), result, message.runId, now);
    const { url: _url, ...update } = row;
    return db
      .insert(outboundLinkChecks)
      .values(row)
      .onConflictDoUpdate({ target: outboundLinkChecks.url, set: update });
  });
  await db.batch(writes as [(typeof writes)[number], ...(typeof writes)[number][]]);
  return counts;
}

/** Whether a queue body is a link-check message. */
export function isLinkCheckMessage(body: unknown): body is LinkCheckMessage {
  if (!body || typeof body !== 'object') return false;
  const b = body as Partial<LinkCheckMessage>;
  return (
    b.kind === 'link_check' &&
    typeof b.runId === 'string' &&
    Array.isArray(b.urls) &&
    b.urls.every((u) => typeof u === 'string')
  );
}

// ─── The digest ──────────────────────────────────────────────────────────────

/** The `CheckFinding` shape, restated so this module does not import `data-quality`. */
export interface OutboundLinkFinding {
  lines: string[];
  links: (string | null)[];
  note?: string;
}

function findingLine(link: OutboundLink, row: LinkCheckRow, withFirstSeen: boolean): string {
  const status = row.lastStatus !== null ? String(row.lastStatus) : (row.lastError ?? 'error');
  const parts = [`${link.entityType} ${link.label}`, link.field, link.url, status];
  if (withFirstSeen && row.firstDeadAt) parts.push(`first seen ${row.firstDeadAt.slice(0, 10)}`);
  if (link.vendorHeld) parts.push('vendor-held');
  return parts.join(' · ');
}

function adminLink(link: OutboundLink): string | null {
  return link.entityType === 'vendor' ? `/admin/vendors/${link.entityId}` : null;
}

/** The stored dead or unverifiable rows, joined to the URLs still shown on a public page. */
async function reportedRows(
  db: Db,
  kind: 'dead' | 'unverifiable',
): Promise<{ link: OutboundLink; row: LinkCheckRow }[]> {
  const rows = await db
    .select()
    .from(outboundLinkChecks)
    .where(
      and(
        eq(outboundLinkChecks.lastOutcome, kind),
        sql`${outboundLinkChecks.deadStreak} >= ${DEAD_STREAK_THRESHOLD}`,
      ),
    )
    .orderBy(outboundLinkChecks.url);
  if (rows.length === 0) return [];
  const byUrl = new Map(rows.map((r) => [r.url, r]));
  const links = await collectPublicOutboundUrls(db);
  return links.filter((l) => byUrl.has(l.url)).map((link) => ({ link, row: byUrl.get(link.url)! }));
}

/** `outbound_links_dead`: dead on two consecutive weekly runs, still on a public page. */
export async function checkOutboundLinksDead(db: Db): Promise<OutboundLinkFinding> {
  const found = await reportedRows(db, 'dead');
  return {
    lines: found.map(({ link, row }) => findingLine(link, row, true)),
    links: found.map(({ link }) => adminLink(link)),
  };
}

/** `outbound_links_unverifiable`: failing (5xx or timeout) on two consecutive weekly runs,
 *  still on a public page (AECI-2515). A bot block (`blocked`) is never listed. Listed
 *  apart from the dead links, and never a reason to send the digest. */
export async function checkOutboundLinksUnverifiable(db: Db): Promise<OutboundLinkFinding> {
  const found = await reportedRows(db, 'unverifiable');
  return {
    lines: found.map(({ link, row }) => findingLine(link, row, true)),
    links: found.map(({ link }) => adminLink(link)),
  };
}
