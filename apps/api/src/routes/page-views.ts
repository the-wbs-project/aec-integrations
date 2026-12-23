import {
  BrowserEvidencePostSchema,
  PAGE_VIEW_CF_HEADERS,
  PAGE_VIEW_DEDUPE_WINDOW_MS,
  PAGE_VIEW_RAW_HEADERS,
  PAGE_VIEW_WRITERS,
  PageViewPayloadSchema,
  TurnstileVerdictPostSchema,
  buildRawEnvelope,
  emptyRawPageViewDerived,
  hasPrivacySignal,
  isHeldRegionCountry,
  type PageViewPayload,
  type RawPageViewDerived,
  type RawPageViewEnvelope,
  type RawPageViewOutcome,
  type TurnstileVerdict,
  type TurnstileVerdictPost,
  type BrowserEvidence,
  type BrowserEvidencePost,
} from '@aeci/shared';
import type { Context } from 'hono';

import { getDb } from '../db/client';
import { logToPosthog, submitCount } from '../posthog';
import { botPurposeOf, classifyTraffic } from '../lib/bot-classification';
import { monthlyIpHash, sha256Hex } from '../lib/hash';
import { writeRawEnvelope, type IpHashState } from '../lib/page-view-raw';

export {
  BROWSER_EVIDENCE_RETRY_MS,
  BROWSER_EVIDENCE_WINDOW_MS,
  TURNSTILE_VERDICT_RETRY_MS,
  TURNSTILE_VERDICT_WINDOW_MS,
} from '../lib/page-view-ingest';
import { classifyClientSignals } from '../lib/client-signals';
import { classifyReferrer } from '../lib/referrer-classification';
import type { Env } from '../env';
import { ApiError } from '../errors';
import { noContent } from '../http';
import type { DbFactory } from '../lib/handler-utils';
import {
  resolveVisitorUserId,
  visitorSessionForUser,
  type OperatorSessionOptions,
} from '../lib/operator-session';
import {
  BROWSER_EVIDENCE_METRIC,
  ingestInline,
  PAGE_VIEW_QUEUE_METRIC,
  TURNSTILE_METRIC,
  type PageViewQueueMessage,
  type PageViewViewMessage,
  type PreparedPageViewRow,
} from '../lib/page-view-ingest';
import { verifyTurnstile } from '../lib/turnstile';

/**
 * `POST /api/page-views` (AECI-177) — Drizzle/D1 (ADR 0016 / AECI-253).
 *
 * Fire-and-forget page-view capture: validate the body, return 204 immediately, and
 * in `ctx.waitUntil()` prepare one message for the page-view queue (AECI-2260). The
 * request-side enrichment (cf_*, hashed user agent, classifications) happens here. The
 * entity resolve and the insert run in the consumer, `lib/page-view-ingest.ts`.
 * No audit row — `page_views` is a read-analytics log, not a domain state change.
 *
 * AECI-585 (`ADMIN_PANEL_SPEC.md` §7.3) widened what a row records at write time,
 * which is the only time any of it is recoverable: the taxonomy term behind a facet
 * browse page, the concrete path beside the route pattern, whether the visit was an
 * arrival or an in-app hop, and the AS holder name beside the ASN. Rows written
 * before it carry null in all four and cannot be backfilled — nothing in the stored
 * row implies them.
 *
 * §13 D13 added a fifth, `is_operator`: whether the request carried a verified
 * admin session (`lib/operator-session.ts`). Same recoverable-only-at-write-time
 * property, same not-backfillable consequence for older rows.
 *
 * AECI-929 (§13 D25) added the two endpoint products of an integration pair page,
 * `pair_product_a_id` / `pair_product_b_id`. Unlike the columns above they ARE
 * recoverable later, from `concrete_path`, which is why they are derived here from
 * the path rather than sent by the writer, and why a one-time backfill exists
 * (`scripts/ops/2026-10-pair-page-view-backfill/`).
 *
 * AECI-1386 added `privacy_signal`. A request with `Sec-GPC: 1` or `DNT: 1` becomes
 * an anonymous counter row: see `PRIVACY_NULLED` below for what it never stores,
 * and `capturePageView` for why it writes no raw envelope.
 *
 * AECI-1457 added `turnstile_verdict`, Cloudflare Turnstile's per-view answer, as
 * classifier evidence. An in-app (`browser-spa`) beacon carries the token and is
 * verified before its insert (`verifySpaTurnstile`). A landing view's row is
 * written by the SSR gateway, which has no token, so the browser posts it later to
 * `POST /api/page-views/turnstile` (`createTurnstileVerdictHandler`).
 *
 * AECI-1713 (epic AECI-1711) added `browser_evidence`: `ran` or `interacted`, the
 * browser's own report about the page load. A `browser-spa` row is written with
 * `ran`, because that insert is itself proof the script ran. Every other report
 * arrives later on `POST /api/page-views/browser-evidence`
 * (`createBrowserEvidenceHandler`), matched on `cf_ray`, upgrade only. Neither
 * writer ever sets it on a privacy-signal row or a held-region row (EEA, UK,
 * Switzerland, or an unknown country; `isHeldRegionCountry`). The Privacy Policy
 * promises both. Neither writer runs at all while `BROWSER_EVIDENCE_ENABLED` is not
 * `"true"`. Production turned it on once Privacy Policy 1.2 was in force (AECI-1715).
 */

/** Structural view of a directly-present `request.cf` (local dev / direct test). */
interface CfLike {
  country?: string | null;
  colo?: string | null;
  asn?: number | null;
  asOrganization?: string | null;
  botManagement?: { score?: number | null } | null;
  /** AECI-658 — available on Pro, unlike the bot score. */
  tlsVersion?: string | null;
  httpProtocol?: string | null;
}

type CfContext = {
  country: string | null;
  colo: string | null;
  asn: number | null;
  asOrganization: string | null;
  botScore: number | null;
  tlsVersion: string | null;
  httpProtocol: string | null;
  ray: string | null;
  verifiedBotCategory: string | null;
};

const DEFAULT_LOCALE = 'en-US';

function intOrNull(value: string | null): number | null {
  if (value === null || value.trim() === '') return null;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : null;
}

/** A Cloudflare Ray ID: 16 hex digits, optionally `-COLO` (AECI-1301). */
const CF_RAY_RE = /^[0-9a-f]{16}(-[A-Z]{3,4})?$/i;
const VERIFIED_BOT_CATEGORY_MAX = 64;

function rayOrNull(value: string | null): string | null {
  const trimmed = value?.trim() ?? '';
  return CF_RAY_RE.test(trimmed) ? trimmed : null;
}

function verifiedBotCategoryOrNull(value: string | null): string | null {
  const trimmed = value?.trim() ?? '';
  if (trimmed === '' || trimmed.length > VERIFIED_BOT_CATEGORY_MAX) return null;
  return trimmed;
}

function readCfContext(req: Request): CfContext {
  const h = req.headers;
  const cf = (req as { cf?: CfLike }).cf;
  const country = h.get(PAGE_VIEW_CF_HEADERS.country) ?? cf?.country ?? null;
  const colo = h.get(PAGE_VIEW_CF_HEADERS.colo) ?? cf?.colo ?? null;
  const asn = intOrNull(h.get(PAGE_VIEW_CF_HEADERS.asn)) ?? cf?.asn ?? null;
  // The AS holder NAME beside the number (AECI-585 / §13 D10). Read-side signal
  // only — it never feeds `classifyTraffic` below, because `DATACENTER_ASNS` writes
  // a permanent `is_bot` verdict and its membership doctrine is deliberately strict.
  const asOrganization = h.get(PAGE_VIEW_CF_HEADERS.asOrganization) ?? cf?.asOrganization ?? null;
  const botScore =
    intOrNull(h.get(PAGE_VIEW_CF_HEADERS.botScore)) ?? cf?.botManagement?.score ?? null;
  // AECI-658. Corroboration for `client_verdict`, never a fingerprint on their own.
  const tlsVersion = h.get(PAGE_VIEW_CF_HEADERS.tlsVersion) ?? cf?.tlsVersion ?? null;
  const httpProtocol = h.get(PAGE_VIEW_CF_HEADERS.httpProtocol) ?? cf?.httpProtocol ?? null;
  // AECI-1301. Header ONLY, unlike every field above. Their `request.cf` fallback
  // exists for local runs, where the API is hit directly. Here a fallback would be
  // wrong in production: this Worker's own `cf-ray` and `request.cf` describe the
  // service-binding hop from the SSR Worker, not the visitor. Reading the hop
  // instead of the visitor is one suspected cause of AECI-1298 (the constant
  // stored bot score), so these fields must not copy that pattern.
  const ray = rayOrNull(h.get(PAGE_VIEW_CF_HEADERS.ray));
  const verifiedBotCategory = verifiedBotCategoryOrNull(
    h.get(PAGE_VIEW_CF_HEADERS.verifiedBotCategory),
  );
  return {
    country: country || null,
    colo: colo || null,
    asn,
    asOrganization: asOrganization || null,
    botScore,
    tlsVersion: tlsVersion || null,
    httpProtocol: httpProtocol || null,
    ray,
    verifiedBotCategory,
  };
}

function localeFromRoute(_route: string): string {
  return DEFAULT_LOCALE;
}

/** The site's own hostnames — a `Referer` from any of these is same-origin in-app
 *  navigation, not an external traffic source. Derived from `PUBLIC_SITE_URL` plus the
 *  known apex + workers.dev preview suffix. */
function selfHosts(env: Env): string[] {
  const hosts = ['aecintegrations.com', 'thewbsproject.workers.dev'];
  try {
    if (env.PUBLIC_SITE_URL) hosts.push(new URL(env.PUBLIC_SITE_URL).hostname.toLowerCase());
  } catch {
    // Malformed PUBLIC_SITE_URL — fall back to the hardcoded self-hosts.
  }
  return hosts;
}

function botScoreSampledOut(env: Env, botScore: number | null): boolean {
  const floor = intOrNull(env.PAGE_VIEWS_MIN_BOT_SCORE ?? null);
  if (floor === null || botScore === null) return false;
  return botScore < floor;
}

/**
 * The de-duplication keys for one view: the current time bucket and the one before
 * it (AECI-743).
 *
 * The key is `sha256(concrete_path | user_agent_hash | cf_asn | bucket)`, where
 * `bucket` is `now / PAGE_VIEW_DEDUPE_WINDOW_MS` floored. Hashed rather than stored
 * as a readable tuple for the same privacy reason the raw UA never lands in this
 * table: the column is a constraint handle, not a lookup key, and nothing reads it
 * back to identify anyone.
 *
 * Returns `null` when the row must not participate in de-duplication at all:
 *
 * - **Bot-classified rows.** Crawler volume is a raw count that the digest's
 *   "Google crawls" row (AECI-2364) and the bot backfill audits both read literally;
 *   silently collapsing a crawler's repeat fetches would rewrite that series to
 *   mean something else. A null key indexes as DISTINCT, so those rows are simply
 *   never constrained.
 * - **Rows with no `user_agent_hash`.** Without it the key degenerates to
 *   path + ASN, which two genuinely different visitors behind one network share.
 *   An unidentifiable row is not evidence of a duplicate — the same NULL-safety
 *   reasoning `NOT_INTERNAL`'s `not exists` clause is built on.
 *
 * The PREVIOUS bucket is returned alongside the current one so a pair straddling a
 * bucket boundary still collapses on the read probe; only the current bucket's key
 * is ever WRITTEN, since a row can occupy one bucket.
 */
async function dedupeKeys(input: {
  concretePath: string;
  userAgentHash: string | null;
  cfAsn: number | null;
  isBot: boolean;
  now: number;
}): Promise<{ current: string; previous: string } | null> {
  if (input.isBot || !input.userAgentHash) return null;
  const bucket = Math.floor(input.now / PAGE_VIEW_DEDUPE_WINDOW_MS);
  const build = (b: number): Promise<string> =>
    sha256Hex([input.concretePath, input.userAgentHash, input.cfAsn ?? '', b].join('|'));
  const [current, previous] = await Promise.all([build(bucket), build(bucket - 1)]);
  return { current, previous };
}

const HOUR_MS = 3_600_000;

/**
 * The `created_at` of a privacy-signal row: now, cut down to the start of the UTC
 * hour (AECI-1386). Same ISO-8601 text shape `createdAt()` in the schema writes, so
 * every `created_at` range read treats the row the same way. Minute-level time is
 * one of the facts that would let a counter row be matched to a person.
 */
export function privacyCreatedAt(now: number): string {
  return new Date(Math.floor(now / HOUR_MS) * HOUR_MS).toISOString();
}

/**
 * The columns a privacy-signal row always stores as NULL (AECI-1386). The verdicts
 * computed from them still run in memory, so the row keeps `is_bot`,
 * `referrer_source`, `client_verdict` and the rest. What goes is every raw input
 * that could tie the row to a browser, a network or a link: the UA hash (never
 * computed), ASN and holder name, colo, Ray ID, referrer host, link token, the
 * request-shape facts and the dedupe key. Spread last into the insert so no field
 * above it can win.
 */
const PRIVACY_NULLED = {
  userAgentHash: null,
  cfAsn: null,
  cfAsOrganization: null,
  cfColo: null,
  cfRay: null,
  referrer: null,
  refToken: null,
  secFetchDest: null,
  hasAcceptLanguage: null,
  hasSecChUa: null,
  tlsVersion: null,
  httpProtocol: null,
  dedupeKey: null,
  // AECI-1457. The browser loads no Turnstile script for a privacy request, so
  // there is no token. Listed anyway so no path can ever store a verdict here.
  turnstileVerdict: null,
  // AECI-1713. The browser sends no report for a privacy request, and a privacy row
  // is "not collected", never "ran". Listed so the `browser-spa` insert below cannot
  // stamp `ran` on one.
  browserEvidence: null,
  browserEvidenceAt: null,
} as const;

/**
 * The visitor's IP for siteverify's optional `remoteip`. On the proxy path the SSR
 * Worker copies it onto `PAGE_VIEW_RAW_HEADERS.clientIp`; `cf-connecting-ip` also
 * crosses the service binding and is the fallback.
 */
function visitorIp(req: Request): string | null {
  return (
    req.headers.get(PAGE_VIEW_RAW_HEADERS.clientIp)?.trim() ||
    req.headers.get('cf-connecting-ip')?.trim() ||
    null
  );
}

/**
 * Siteverify for an in-app beacon (AECI-1457), run before the insert. Returns the
 * verdict to store, or null when no check applies:
 *
 * - not a `browser-spa` write: a token on an `ssr-arrival` write is ignored, since
 *   that writer never carries one and a landing view's verdict arrives by UPDATE;
 * - a privacy-signal request;
 * - no secret on this tier (`verifyTurnstile` makes no fetch).
 *
 * Emits `aeci.pageviews.turnstile{writer:spa}` only when the secret is set, which
 * is every deployed tier (CI-pushed, deploy-required). `verdict:absent` is a
 * `browser-spa` write with no token: an old client, the widget timing out, a client
 * that never ran the widget, a visitor in a region the gateway excludes (AECI-1581),
 * or a tier with no `TURNSTILE_SITE_KEY`, where every in-app beacon counts as `absent`. Never throws (`verifyTurnstile` maps
 * every failure to `unknown`), so a verify failure can never cost the row.
 */
async function verifySpaTurnstile(
  c: Context<{ Bindings: Env }>,
  payload: PageViewPayload,
  writer: string | null,
  privacy: boolean,
): Promise<TurnstileVerdict | null> {
  if (writer !== PAGE_VIEW_WRITERS.browserSpa || privacy || !c.env.TURNSTILE_SECRET_KEY) {
    return null;
  }
  const req = c.req.raw;
  const verdict = payload.turnstile_token
    ? await verifyTurnstile(c.env, payload.turnstile_token, { remoteIp: visitorIp(req) })
    : null;
  submitCount(c.executionCtx, c.env, req, TURNSTILE_METRIC, 1, [
    `verdict:${verdict ?? 'absent'}`,
    'writer:spa',
  ]);
  return verdict;
}

/**
 * The request half of a capture (AECI-2260). Everything that needs the raw request is
 * computed here: the classifications, the UA hash, the dedupe keys, the Turnstile
 * siteverify, the session's user id and the raw envelope. No D1 I/O. Returns the queue
 * message, or null when the capture stops here (sampled out).
 *
 * A privacy-signal message is minimised here, before it is queued (AECI-1386): the row
 * carries `PRIVACY_NULLED` and the hour-rounded `created_at`, and there is no envelope.
 */
async function preparePageView(
  c: Context<{ Bindings: Env }>,
  payload: PageViewPayload,
  dbFor: DbFactory,
  deps: PageViewsDeps,
  privacy: boolean,
  capturedAt: Date,
): Promise<PageViewViewMessage | null> {
  const req = c.req.raw;
  const cf = readCfContext(req);
  const derived = emptyRawPageViewDerived();
  derived.locale = localeFromRoute(payload.route);
  // Counted only by the raw store's `outcome` today; the D1 write metric has
  // never carried a sampled-out tag, and its ratio alert depends on that.
  if (botScoreSampledOut(c.env, cf.botScore)) {
    if (!privacy) await writeEnvelopeNow(c, payload, capturedAt, derived, 'sampled_out');
    else
      submitCount(c.executionCtx, c.env, req, 'aeci.pageviews.raw', 1, ['outcome:privacy_signal']);
    return null;
  }

  const ua = req.headers.get('user-agent');
  // A privacy-signal row never computes the hash (AECI-1386). With no hash,
  // `dedupeKeys` below returns null, so the row also takes no dedupe key.
  const userAgentHash = ua && !privacy ? await sha256Hex(ua) : null;
  // Classify human vs. bot NOW, while the raw UA is still available (only its hash
  // is persisted). ASN unmasks headless scrapers that spoof a browser UA. AECI-526.
  const { isBot, botName } = classifyTraffic(ua, cf.asn);
  // AECI-762. The label's purpose, stored beside it while the label is fresh.
  const botPurpose = botPurposeOf(botName);
  derived.user_agent_hash = userAgentHash;
  derived.is_bot = isBot;
  derived.bot_name = botName;
  derived.bot_purpose = botPurpose;
  // Traffic source from the forwarded eyeball `Referer` (the SSR gateway's
  // `firePageView`). Store the host only (privacy) + a coarse source label the
  // digest groups on. AECI-526.
  const { source: referrerSource, host: referrerHost } = classifyReferrer(
    req.headers.get('referer'),
    selfHosts(c.env),
  );
  // How browser-shaped this request was (AECI-658). ANNOTATION ONLY — never passed to
  // `classifyTraffic`. Writer-aware, and the writer comes from the SSR Worker's trusted
  // provenance header (AECI-871), not from `payload.navigation`.
  const clientSignals = classifyClientSignals(req.headers, ua, payload.navigation ?? null, cf);
  derived.referrer_source = referrerSource;
  derived.referrer_host = referrerHost;
  derived.client_signals = { ...clientSignals };

  // AECI-743 — the one-arrival-one-row key. Needs the UA hash and the bot verdict,
  // both of which exist only here.
  const concretePath = payload.path ?? payload.route;
  const keys = await dedupeKeys({
    concretePath,
    userAgentHash,
    cfAsn: cf.asn,
    isBot,
    now: capturedAt.getTime(),
  });
  derived.dedupe_keys = keys;

  // The Turnstile check (AECI-1457) and the session's signature check. Neither touches
  // D1. Since AECI-2260 siteverify runs before the dedupe probe, which moved to the
  // consumer, so a duplicate in-app beacon also spends one siteverify call.
  const [turnstileVerdict, userId] = await Promise.all([
    verifySpaTurnstile(c, payload, clientSignals.writerProvenance, privacy),
    resolveVisitorUserId(c, deps),
  ]);
  derived.turnstile_verdict = turnstileVerdict;

  // AECI-1713. A `browser-spa` write comes from our tracker's own POST, so the row is
  // proof the page script ran. Never on a privacy-signal row, a held-region row, or
  // while `BROWSER_EVIDENCE_ENABLED` is not "true" (see the history in git: ruling 21,
  // counsel Q37 and Q43). An unknown country is held: `isHeldRegionCountry` fails closed.
  const ranInApp =
    browserEvidenceEnabled(c.env) &&
    clientSignals.writerProvenance === PAGE_VIEW_WRITERS.browserSpa &&
    !privacy &&
    !isHeldRegionCountry(cf.country);

  const row: PreparedPageViewRow = {
    path: payload.route,
    // The concrete URL path, falling back to `route` (AECI-585 / §7.3).
    concretePath,
    // Never inferred — an omitted flag stays null.
    navigation: payload.navigation ?? null,
    cfCountry: cf.country,
    cfColo: cf.colo,
    cfAsn: cf.asn,
    cfAsOrganization: cf.asOrganization,
    cfBotScore: cf.botScore,
    cfRay: cf.ray,
    // `cf_verified_bot` is retired (AECI-1348); the column stays NULL.
    cfVerifiedBotCategory: cf.verifiedBotCategory,
    userAgentHash,
    locale: localeFromRoute(payload.route),
    isBot,
    botName,
    botPurpose,
    referrer: referrerHost,
    referrerSource,
    // Request-shape annotation (AECI-658). Never read by the bot classifier.
    secFetchDest: clientSignals.secFetchDest,
    hasAcceptLanguage: clientSignals.hasAcceptLanguage,
    hasSecChUa: clientSignals.hasSecChUa,
    tlsVersion: clientSignals.tlsVersion,
    httpProtocol: clientSignals.httpProtocol,
    clientVerdict: clientSignals.verdict,
    // From the TRUSTED `PAGE_VIEW_WRITER_HEADER`, never from `payload.navigation`.
    writerProvenance: clientSignals.writerProvenance,
    // AECI-1457. A landing row gets its verdict later, by UPDATE.
    turnstileVerdict,
    // AECI-1713. `ran` on a `browser-spa` row outside the held regions, NULL otherwise.
    browserEvidence: ranInApp ? ('ran' satisfies BrowserEvidence) : null,
    browserEvidenceAt: ranInApp ? capturedAt.toISOString() : null,
    // Campaign attribution (AECI-243 / §11.2).
    refSource: payload.ref_source ?? null,
    refToken: payload.ref_token ?? null,
    // AECI-743. Null for bots and for rows with no UA hash.
    dedupeKey: keys?.current ?? null,
    // AECI-1386. Always true or false on a new row; NULL only on history.
    privacySignal: privacy,
    // AECI-2260: the capture time, set here. The insert now runs later, on the queue,
    // and the verdict windows match on this column.
    createdAt: capturedAt.toISOString(),
    ...(privacy ? { ...PRIVACY_NULLED, createdAt: privacyCreatedAt(capturedAt.getTime()) } : {}),
  };

  // AECI-2260 review: a privacy-signal message is minimised BEFORE it is queued, as the
  // row is. The Privacy Policy says a signalled visit "holds no account identifier and
  // no link token", and the queue (and its dead-letter queue, for 4 days) is a store.
  // So it carries no `ref_token`, an hour-rounded capture time, and no user id: for the
  // rare signed-in privacy request the role is read here and only the two flags travel.
  const { turnstile_token: _token, ...body } = payload;
  const queuedPayload = privacy ? { ...body, ref_token: undefined } : body;
  let session: PageViewViewMessage['session'] = null;
  if (privacy && userId !== null) {
    session = await visitorSessionForUser(dbFor(c.env).db, userId);
  }
  return {
    kind: 'view',
    v: 1,
    capturedAt: privacy ? Date.parse(privacyCreatedAt(capturedAt.getTime())) : capturedAt.getTime(),
    payload: JSON.parse(JSON.stringify(queuedPayload)) as PageViewPayload,
    concretePath,
    privacy,
    userId: privacy ? null : userId,
    session,
    dedupeKeys: keys,
    row,
    raw: privacy ? null : await rawEnvelopeFor(c, payload, capturedAt, derived),
  };
}

/** The raw envelope as the request leaves it. The consumer fills the D1 half. */
async function rawEnvelopeFor(
  c: Context<{ Bindings: Env }>,
  payload: PageViewPayload,
  capturedAt: Date,
  derived: RawPageViewDerived,
): Promise<{ envelope: RawPageViewEnvelope; ipHashState: IpHashState }> {
  const req = c.req.raw;
  const secret = c.env.PAGE_VIEW_IP_HASH_SECRET;
  const ip = req.headers.get(PAGE_VIEW_RAW_HEADERS.clientIp)?.trim() || null;
  const ipHash = await monthlyIpHash(secret, ip, capturedAt);
  const ipHashState: IpHashState = !secret ? 'no_secret' : ip ? 'present' : 'no_ip';
  const envelope = buildRawEnvelope({
    capturedAt,
    env: c.env.ENV ?? null,
    pageViewId: null,
    outcome: 'inserted',
    outcomeDetail: null,
    body: payload,
    headers: req.headers,
    ipHash,
    derived,
  });
  return { envelope, ipHashState };
}

/** A capture that ends on the request path (sampled out, or prepare threw). */
async function writeEnvelopeNow(
  c: Context<{ Bindings: Env }>,
  payload: PageViewPayload,
  capturedAt: Date,
  derived: RawPageViewDerived,
  outcome: RawPageViewOutcome,
  outcomeDetail: string | null = null,
): Promise<void> {
  const req = c.req.raw;
  try {
    const raw = await rawEnvelopeFor(c, payload, capturedAt, derived);
    raw.envelope.outcome = outcome;
    raw.envelope.outcome_detail = outcomeDetail;
    await writeRawEnvelope(c.executionCtx, c.env, req, raw.envelope, raw.ipHashState);
  } catch (error) {
    submitCount(c.executionCtx, c.env, req, 'aeci.pageviews.raw', 1, ['outcome:failed']);
    logToPosthog(c.executionCtx, c.env, req, {
      level: 'warn',
      message: 'aeci.api.page_view.raw_failed',
      source: 'page-views',
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Put one message on `PAGE_VIEW_QUEUE`, or run it inline when no queue is bound (ADR
 * 0013's fallback) or the send failed. Never throws.
 */
async function enqueueOrIngest(
  c: Context<{ Bindings: Env }>,
  message: PageViewQueueMessage,
  dbFor: DbFactory,
  wait: (ms: number) => Promise<void>,
): Promise<void> {
  const queue = c.env.PAGE_VIEW_QUEUE;
  if (queue) {
    try {
      await queue.send(message);
      return;
    } catch (error) {
      submitCount(c.executionCtx, c.env, c.req.raw, PAGE_VIEW_QUEUE_METRIC, 1, [
        'outcome:send_failed',
        `kind:${message.kind}`,
      ]);
      logToPosthog(c.executionCtx, c.env, c.req.raw, {
        level: 'warn',
        message: 'aeci.api.page_view.queue_send_failed',
        source: 'page-views',
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  await ingestInline({ env: c.env, ctx: c.executionCtx, req: c.req.raw, dbFor, wait }, message);
}

/**
 * Deferred capture. Never throws. Prepare on the request (no D1), then enqueue. A
 * prepare that throws counts `aeci.pageviews.write{outcome:failed}` and writes its
 * envelope as `failed`, as a failed capture always has.
 */
async function capturePageView(
  c: Context<{ Bindings: Env }>,
  payload: PageViewPayload,
  dbFor: DbFactory,
  deps: PageViewsDeps,
): Promise<void> {
  const req = c.req.raw;
  const capturedAt = new Date(Date.now());
  // Decided first, before anything can sample the capture out or throw, so no
  // path below can reach the envelope for a privacy request.
  const privacy = hasPrivacySignal(req.headers);
  let message: PageViewViewMessage | null;
  try {
    message = await preparePageView(c, payload, dbFor, deps, privacy, capturedAt);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    submitCount(c.executionCtx, c.env, req, 'aeci.pageviews.write', 1, ['outcome:failed']);
    logToPosthog(c.executionCtx, c.env, req, {
      level: 'warn',
      message: 'aeci.api.page_view.capture_failed',
      source: 'page-views',
      reason,
    });
    if (privacy) {
      submitCount(c.executionCtx, c.env, req, 'aeci.pageviews.raw', 1, ['outcome:privacy_signal']);
    } else {
      await writeEnvelopeNow(c, payload, capturedAt, emptyRawPageViewDerived(), 'failed', reason);
    }
    return;
  }
  if (message) await enqueueOrIngest(c, message, dbFor, deps.wait ?? sleep);
}

/** Injectable seams. `getKey` is the offline-JWKS hook `resolveVisitorSession` needs
 *  so specs can mint a verifiable admin session without a network round trip. */
export type PageViewsDeps = OperatorSessionOptions & {
  /** Inline only: the wait before an unmatched update's one retry (AECI-2260). */
  wait?: (ms: number) => Promise<void>;
};

export function createPageViewsHandler(
  dbFor: DbFactory = getDb,
  deps: PageViewsDeps = {},
): (c: Context<{ Bindings: Env }>) => Promise<Response> {
  return async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw new ApiError(400, 'MALFORMED_REQUEST', 'Request body is not valid JSON');
    }

    // Validate synchronously (malformed → 400); a well-formed payload schedules
    // the deferred, non-blocking insert.
    const payload = PageViewPayloadSchema.parse(raw);
    c.executionCtx.waitUntil(capturePageView(c, payload, dbFor, deps));

    return noContent();
  };
}

/** Injectable seams for the landing verdict handler. `wait` lets specs skip the 2 s. */
export type TurnstileVerdictDeps = { wait?: (ms: number) => Promise<void> };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Siteverify on the request (the token is a single-use credential and is never
 * queued), then the UPDATE through the page-view queue (AECI-2260), so it lands after
 * the arrival row it matches even when that row is still queued or retrying.
 */
async function applyTurnstileVerdict(
  c: Context<{ Bindings: Env }>,
  body: TurnstileVerdictPost,
  dbFor: DbFactory,
  wait: (ms: number) => Promise<void>,
): Promise<void> {
  const req = c.req.raw;
  const verdict = await verifyTurnstile(c.env, body.token, {
    remoteIp: req.headers.get('cf-connecting-ip')?.trim() || null,
    expectedCData: body.cf_ray,
  });
  if (verdict === null) return;
  await enqueueOrIngest(
    c,
    { kind: 'turnstile_verdict', v: 1, cfRay: body.cf_ray, verdict, postedAt: Date.now() },
    dbFor,
    wait,
  );
}

/**
 * `POST /api/page-views/turnstile` (AECI-1457 / AECI-1330): the verdict for a
 * landing view. Body `{ cf_ray, token }` (`TurnstileVerdictPostSchema`). A bad body
 * is a 400; anything well-formed is a 204, with the siteverify call and the UPDATE
 * deferred to `waitUntil`. The response never says whether a row matched.
 *
 * `index.ts` registers it behind the `token` rate-limit bucket keyed by IP, because
 * each accepted post spends one siteverify subrequest.
 */
export function createTurnstileVerdictHandler(
  dbFor: DbFactory = getDb,
  deps: TurnstileVerdictDeps = {},
): (c: Context<{ Bindings: Env }>) => Promise<Response> {
  const wait = deps.wait ?? sleep;
  return async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw new ApiError(400, 'MALFORMED_REQUEST', 'Request body is not valid JSON');
    }
    const body = TurnstileVerdictPostSchema.parse(raw);
    c.executionCtx.waitUntil(applyTurnstileVerdict(c, body, dbFor, wait));
    return noContent();
  };
}

/**
 * Whether this tier records the browser report at all. Only `"true"` counts. Both
 * writers read it: the `ran` on a `browser-spa` insert and the report endpoint's
 * UPDATE. Production turned it on once Privacy Policy 1.2 was in force (AECI-1715).
 * `browserEvidenceCaptureEnabled` in `lib/data-quality.ts` reads the same var.
 */
function browserEvidenceEnabled(env: Pick<Env, 'BROWSER_EVIDENCE_ENABLED'>): boolean {
  return env.BROWSER_EVIDENCE_ENABLED === 'true';
}

/** Injectable seams for the browser evidence handler. `wait` lets specs skip the 2 s. */
export type BrowserEvidenceDeps = { wait?: (ms: number) => Promise<void> };

/** The browser-evidence UPDATE, through the page-view queue (AECI-2260). */
async function applyBrowserEvidence(
  c: Context<{ Bindings: Env }>,
  body: BrowserEvidencePost,
  dbFor: DbFactory,
  wait: (ms: number) => Promise<void>,
): Promise<void> {
  await enqueueOrIngest(
    c,
    {
      kind: 'browser_evidence',
      v: 1,
      cfRay: body.cf_ray,
      evidence: body.evidence,
      postedAt: Date.now(),
    },
    dbFor,
    wait,
  );
}

/**
 * `POST /api/page-views/browser-evidence` (AECI-1713, epic AECI-1711): the
 * browser's report about one page load. Body `{ cf_ray, evidence }`
 * (`BrowserEvidencePostSchema`). A bad body is a 400. Anything well-formed is a 204,
 * with the UPDATE deferred to `waitUntil`. While `BROWSER_EVIDENCE_ENABLED` is not
 * `"true"` the 204 writes nothing and counts `result:disabled`. The response never
 * says whether a row matched, so a caller cannot probe which rays exist.
 *
 * `index.ts` registers it behind the `token` rate-limit bucket keyed by IP, on the
 * `page-views` sub-budget it shares with the Turnstile verdict: both are one small
 * anonymous post per page load, and neither may spend the counter a seat-invite
 * accept or an unsubscribe needs (`waf-rate-limits.md` §6.2).
 */
export function createBrowserEvidenceHandler(
  dbFor: DbFactory = getDb,
  deps: BrowserEvidenceDeps = {},
): (c: Context<{ Bindings: Env }>) => Promise<Response> {
  const wait = deps.wait ?? sleep;
  return async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw new ApiError(400, 'MALFORMED_REQUEST', 'Request body is not valid JSON');
    }
    const body = BrowserEvidencePostSchema.parse(raw);
    // Off on this tier: the same 204, so the response still says nothing, and no
    // UPDATE. The count says why the post wrote nothing.
    if (!browserEvidenceEnabled(c.env)) {
      submitCount(c.executionCtx, c.env, c.req.raw, BROWSER_EVIDENCE_METRIC, 1, [
        `evidence:${body.evidence}`,
        'result:disabled',
      ]);
      return noContent();
    }
    c.executionCtx.waitUntil(applyBrowserEvidence(c, body, dbFor, wait));
    return noContent();
  };
}
