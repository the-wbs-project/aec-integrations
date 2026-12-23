/**
 * The §23.1 daily data-quality suite (AECI-241 / Phase 7.6).
 *
 * Read-only integrity checks over the D1 catalog, run from the 04:00 UTC cron
 * (`scheduled.ts`) and summarised in the email digest (`data-quality-email.ts`).
 * **Report-only** — no auto-remediation; the digest + the per-check Datadog gauge
 * are how humans triage (§23.1). One exception: on the cron, `review_mirror_drift`
 * re-sends the vendors whose review copy is stale (AECI-1651, `resendDrifted`).
 *
 * Each check is a pure async fn over an injected surface (the Drizzle `Db`, plus
 * an injected `fetch` for the logo probe and an injected closure for the reused
 * AECI-140 Algolia-drift count), so every check unit-tests against the in-memory
 * D1 harness (`test/d1.ts`) with no network. The orchestrator
 * `runDataQualityChecks` runs them all best-effort: a check that throws becomes an
 * `error` result rather than aborting the run.
 *
 * `review_mirror_drift` (AECI-1455) compares each owned vendor's ownership record
 * with the review app's mirror of it, over the review app's versions read.
 *
 * All but **four** check the *catalog*. `arrival_cf_coverage` (AECI-868),
 * `landing_cf_coverage` (AECI-876), `browser_evidence_coverage` (AECI-1715, the
 * browser report path) and `ai_crawler_rows_absent` (AECI-762, AI crawlers reaching
 * the site) check the *telemetry pipeline* instead, which is a
 * deliberate widening of what this suite is for: the four-day arrival-metadata outage
 * the first one guards produced no error, no alert and no visibly wrong number, so
 * nothing but a nightly ratio could have caught it. See `arrival-coverage.ts` for the
 * full argument.
 *
 * The first two are siblings, not duplicates — Cloudflare context reaches D1 down two
 * independent paths, and each watches one. `arrival_cf_coverage` watches the SSR
 * arrival write into `page_views` (`PAGE_VIEW_CF_HEADERS`, a GET); `landing_cf_coverage`
 * watches the lead-capture write into `mailing_list` (`LANDING_CF_HEADERS`, a POST).
 * They differ in severity, window and floor for reasons recorded on each function, and
 * those differences are load-bearing rather than drift.
 *
 * **AECI-592 retired two checks and replaced them with one.** The original §23.1
 * roster carried "products stuck `promotion_status='ready'` >30d" and "integrations
 * referencing a pulled (retracted/rejected) product". Both were **structurally
 * dead**: nothing in this repo writes `'ready'`, `'retracted'` or `'rejected'` to
 * D1 — they are the review app's lifecycle stages, not ours — so both could only
 * ever return zero rows. Silently passing reads as coverage, which is worse than
 * failing. #2 `promotion_status_invariant` now asserts the invariant that made
 * them dead, so the day it stops holding is the day the suite says so.
 */

import {
  BROWSER_EVIDENCE_VALUES,
  isHeldRegionCountry,
  LEGAL_IN_FORCE_MAPS,
  legalEffectiveAtMs,
  legalPublishableUpcoming,
  legalPublishedRowMismatched,
  type LegalInForceMaps,
  OWNERSHIP_VERSIONS_MAX_IDS,
  OwnershipVersionsResponseSchema,
  ownershipVersionsUrl,
  type OwnershipVersionEntry,
  PAGE_VIEW_WRITERS,
  VENDOR_SUSPENSION_WINDOW_BUSINESS_DAYS,
} from '@aeci/shared';
import { mapWithConcurrency, WORKER_CONNECTION_LIMIT } from '@aeci/shared/concurrency';
import { discardResponseBody } from '@aeci/shared/response-drain';

import {
  checkSearchConsoleGaps,
  checkSearchConsolePullMissed,
  checkSearchConsoleStale,
} from './search-console-health';
import { SEARCH_CONSOLE_STALE_DAYS } from './search-console-pages';
import {
  checkSearchConsoleUrlsMissed,
  checkSearchConsoleUrlsStalled,
} from './search-console-urls-health';
import type { AlgoliaIndexDrift } from './algolia-drift';
import { AI_CRAWLER_LABELS } from './bot-classification';
import type { AlgoliaLogoReader, LogoEntity } from './algolia-unclaimed-logo';
import { ARRIVAL_CF_COVERAGE_MIN, readArrivalCfCoverage } from './arrival-coverage';
import { businessWindowEnd } from './business-days';
import { readRestoresDue } from './dmca-notices';
import {
  checkOutboundClicksGaps,
  checkOutboundClicksStale,
  OUTBOUND_CLICKS_STALE_DAYS,
} from './outbound-clicks';
import { fieldHideDues } from './field-hide-dues';
import { hideMasksSql } from './field-hides';
import { textAsc } from './collation';
import { HOME_STATS_WATERMARK_KEYS } from './home-stats';
import { ACCOUNT_DELETED_ACTION, VENDOR_DELETED_ACTION } from './legal-retention-prune';
import { liveLicenseCountSql } from './license';
import { liveEvidencedPairOn, liveIntegrationOn } from './live-integration';
import { mirrorSchemaVersion, OWNERSHIP_SYNC_TIMEOUT_MS } from './ownership-sync';
import { listPendingRetractions } from './pair-contest-retractions';
import { checkOutboundLinksDead, checkOutboundLinksUnverifiable } from './outbound-links';
import { checkApiCacheDrift, type ApiCacheDriftDeps } from './api-cache-drift';
import { findTaxonomyCountDrift } from './taxonomy-counts';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
  inArray,
  type SQL,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';

import type { Db } from '../db/client';
import type { Env } from '../env';
import {
  connectorEvidencedPairs,
  fieldHides,
  integrations,
  legalVersions,
  listingHides,
  mailingList,
  ownershipSyncDeliveries,
  pageViews,
  planChangeSnapshots,
  products,
  productVendors,
  reviews,
  statsCache,
  taxonomyAudiences,
  taxonomyCategories,
  taxonomyDataObjects,
  taxonomyPhases,
  taxonomyTrades,
  vendors,
  vendorSuspensions,
  vendorTerminationRefunds,
  syncServicePairVetoes,
} from '../db/schema';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** The one `promotion_status` value any AECi code path writes — see check #2. */
const PROMOTED = 'promoted';
/** A `stats_cache` row older than this signals a stalled stats pipeline. */
const STATS_STALE_HOURS = 48;
/** Default number of logo URLs probed per run (sample check, not exhaustive). */
const DEFAULT_LOGO_SAMPLE = 20;
/** Per-logo HTTP timeout so a slow/hung CDN can't stall the cron. */
const LOGO_FETCH_TIMEOUT_MS = 5_000;
/** Max sample lines surfaced per check in the digest (the full count is exact). */
export const SAMPLE_LIMIT = 10;

/**
 * The window `landing_cf_coverage` measures over (AECI-876).
 *
 * Thirty days, not the arrival check's twenty-four hours, because the two
 * populations differ by orders of magnitude. `mailing_list` is deduplicated by
 * email, so a row is a *new subscriber*; a day's worth of them is not a
 * denominator a ratio can be built on.
 */
const LANDING_CF_WINDOW_DAYS = 30;

/**
 * The minimum share of windowed signups that must carry an `asn` before
 * `landing_cf_coverage` fails (AECI-876).
 *
 * **Read this together with {@link LANDING_CF_COVERAGE_MIN_ROWS} — the two were
 * chosen as a pair and neither is meaningful alone.** For a single legitimate
 * NULL to be survivable, the denominator has to satisfy `N >= 1 / (1 - floor)`.
 * At `0.9` that is ten rows, which is the minimum below. Raising this floor to
 * the arrival check's `0.95` without also raising the minimum to twenty would
 * make one odd row a failing run.
 */
export const LANDING_CF_COVERAGE_MIN = 0.9;

/**
 * Below this many signups in the window, `landing_cf_coverage` reports "nothing
 * to measure" and passes (AECI-876).
 *
 * The same argument as the arrival check passing on an empty night, one step
 * further: an empty window is not a telemetry defect, and neither is a window too
 * small to support a ratio. Ten is the value that makes
 * {@link LANDING_CF_COVERAGE_MIN} survive one legitimate NULL — see there.
 */
export const LANDING_CF_COVERAGE_MIN_ROWS = 10;

/**
 * The minimum share of a day's Turnstile-pass arrivals that must carry a browser
 * report before `browser_evidence_coverage` fails (AECI-1715).
 *
 * **A starting value, not a ruling.** No production day has been measured yet. AECI-1715
 * records the first production reading, and the floor moves to fit it. Some loss is
 * expected: a tab closed before the report, a blocker on our own endpoint. Read it with
 * {@link BROWSER_EVIDENCE_COVERAGE_MIN_ROWS}.
 */
export const BROWSER_EVIDENCE_COVERAGE_MIN = 0.8;

/**
 * Below this many Turnstile-pass arrivals in the day, `browser_evidence_coverage`
 * reports "nothing to measure" and passes (AECI-1715).
 *
 * **A starting value, not a ruling**, recorded with the first production reading on
 * AECI-1715. Twenty lets four missing reports pass at the 0.8 floor, so one odd row
 * never fails a quiet day.
 */
export const BROWSER_EVIDENCE_COVERAGE_MIN_ROWS = 20;

/**
 * Whether this tier captures the browser report (AECI-1715). Only `"true"` counts.
 * Mirrors the SSR Worker's var of the same name, which the API cannot read.
 */
export function browserEvidenceCaptureEnabled(env: Pick<Env, 'BROWSER_EVIDENCE_ENABLED'>): boolean {
  return env.BROWSER_EVIDENCE_ENABLED === 'true';
}

export type DataQualitySeverity = 'error' | 'warn' | 'info';

/** AECI-1951: the admin vendor page a sample line is about. */
export function adminVendorPath(id: string, tab?: 'billing'): string {
  return tab ? `/admin/vendors/${id}?tab=${tab}` : `/admin/vendors/${id}`;
}

/** The raw finding a single check returns (before id/label/severity are attached). */
export interface CheckFinding {
  /** One human-readable line per offending row/group (full set; the orchestrator
   *  caps the digest sample). */
  lines: string[];
  /**
   * AECI-1951: the admin page each line is about, by index, or `null` where none exists.
   * The System page links the sample to it. Absent when the check links nothing.
   */
  links?: (string | null)[];
  /** Optional context for the digest (e.g. "sampled 20 of 120 logos"). */
  note?: string;
  /** True when the check was deliberately not run (e.g. drift with no creds). */
  skipped?: boolean;
  /** The gauge value when it is not one per line: a check that reports a row count in
   *  one summary line (AECI-1914). Defaults to `lines.length`. */
  count?: number;
}

/** A single check's outcome, ready for the digest + the `aeci.data_quality.check` gauge. */
export interface DataQualityCheckResult {
  /** Stable id — the Datadog `check:` tag and the digest anchor. */
  id: string;
  label: string;
  severity: DataQualitySeverity;
  /** Offending rows/groups found (0 = clean; 0 when `skipped`). */
  count: number;
  /** Up to {@link SAMPLE_LIMIT} sample lines. */
  sample: string[];
  /** AECI-1951: the admin page of each sample line, by index, or `null`. Absent when the
   *  check links nothing, and on a result stored before the field existed. */
  sample_links?: (string | null)[];
  note?: string;
  skipped?: boolean;
  /** Set when the check itself threw — distinct from a clean `count: 0`. */
  error?: string;
}

export interface DataQualityDeps {
  db: Db;
  now: Date;
  /** Injected for the logo-404 probe (default: global `fetch`). */
  fetchImpl?: typeof fetch;
  /** Max logo URLs to probe (default {@link DEFAULT_LOGO_SAMPLE}). */
  logoSampleSize?: number;
  /** Reuse of the AECI-140 drift count (`findAlgoliaIndexDrift`). `undefined` →
   *  `algolia_index_drift` is skipped (no Algolia creds — the local default). */
  runDrift?: () => Promise<AlgoliaIndexDrift[]>;
  /** The `algolia_unclaimed_logo` reader (AECI-1867, `createUnclaimedLogoReader`).
   *  `undefined` → that check is skipped (no Algolia creds — the local default). */
  unclaimedLogoReader?: AlgoliaLogoReader;
  /** The `review_mirror_drift` wiring (AECI-1455). `undefined` → that check is
   *  skipped. Production builds it in `review-mirror-drift-deps.ts`. */
  reviewMirror?: ReviewMirrorDriftDeps;
  /** Whether the tier captures the browser report (`browserEvidenceCaptureEnabled`,
   *  AECI-1715). Absent or false → `browser_evidence_coverage` is skipped. */
  browserEvidenceEnabled?: boolean;
  /** Whether the tier runs the Google per-page pull (`searchConsolePullEnabled`,
   *  AECI-936), and so the URL Inspection sweep (AECI-937), which has the same
   *  conditions. Absent or false → the five `search_console_*` checks are skipped. */
  searchConsolePullEnabled?: boolean;
  /** Whether the tier receives the outbound click export (`OUTBOUND_CLICKS_INGEST_TOKEN`
   *  set, AECI-940). Absent or false → the two `outbound_clicks_*` checks are skipped. */
  outboundClicksEnabled?: boolean;
  /** The `api_cache_drift` wiring (AECI-2259): reads through the API cache and fresh.
   *  `undefined` → that check is skipped. Only the nightly job builds it, from the
   *  `CachedReads` loopback (`apiCacheDriftDepsFrom`). */
  apiCacheDrift?: ApiCacheDriftDeps;
}

/**
 * What `review_mirror_drift` needs beyond the `Db`. `buildRecord` is the v2 record
 * builder (`buildOwnershipRecordV2` in `ownership-sync.ts`, AECI-1454), narrowed to the
 * one field the check reads, so the check unit-tests without building real records.
 */
export interface ReviewMirrorDriftDeps {
  env: Pick<
    Env,
    'REVIEW_APP_OWNERSHIP_URL' | 'REVIEW_APP_OWNERSHIP_TOKEN' | 'REVIEW_APP_MIRROR_SCHEMA'
  >;
  buildRecord: (db: Db, vendorId: string) => Promise<{ recordHash: string } | null>;
  /** Injected in specs; production is the global `fetch`. */
  fetchImpl?: typeof fetch;
  /**
   * The repair (AECI-1651): re-send these vendors' records through the ownership-sync
   * queue as `backfill`. Only the 04:00 cron wires it (`scheduled.ts`). The admin
   * `?recompute=1` view leaves it unset, so a dashboard refresh sends nothing (ADR
   * D8). `undefined` → the check only reports. Must not throw; a throw is swallowed.
   */
  resend?: (vendorIds: readonly string[]) => Promise<void>;
}

/** Vendor ids per ledger read in the repair. D1 caps a statement at 100 parameters. */
const RESEND_LEDGER_CHUNK = 90;

// ───────────────────────────── individual checks ─────────────────────────────
// Each returns a CheckFinding so it unit-tests in isolation; the CHECKS registry
// below attaches the id/label/severity and the orchestrator builds the result.

/** #1 — products with no row in `product_vendors`. */
export async function checkProductsWithoutVendor(db: Db): Promise<CheckFinding> {
  const withVendor = db.select({ id: productVendors.productId }).from(productVendors);
  const rows = await db
    .select({ slug: products.slug, name: products.name })
    .from(products)
    .where(notInArray(products.id, withVendor))
    .orderBy(textAsc(products.name));
  return { lines: rows.map((r) => `${r.name} (${r.slug})`) };
}

/**
 * A product whose hide state disagrees with its company's (AECI-1238,
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.6). A company hide hides every joined product
 * in its own batch, and a portal create under a hidden company inserts hidden, so
 * this should never fire. It backstops the one window no batch closes: a promote
 * that read the company as visible and committed after the hide, or a promote that
 * joined an existing product to a hidden company. Severity `error`: the public site
 * is showing a listing AECi took down. The fix is to hide the product
 * (`POST /api/admin/products/:id/hide`) or restore the company.
 *
 * The second arm is the reverse: a product still hidden by a child row whose company
 * hide was restored, or by a row that was itself restored. Nothing will ever show it,
 * because a product restore refuses a child row. The restore batch's sentinels close
 * the race that leaves one. The fix is to clear `hidden_at` and `hidden_hide_id` by
 * an ops script, after checking that no joined company is hidden.
 */
export async function checkProductLiveUnderHiddenVendor(db: Db): Promise<CheckFinding> {
  const rows = await db
    .selectDistinct({
      slug: products.slug,
      name: products.name,
      vendor: vendors.slug,
      vendorId: vendors.id,
    })
    .from(products)
    .innerJoin(productVendors, eq(productVendors.productId, products.id))
    .innerJoin(vendors, eq(vendors.id, productVendors.vendorId))
    .where(and(isNull(products.hiddenAt), isNotNull(vendors.hiddenAt)))
    .orderBy(textAsc(products.name), asc(products.slug));
  const orphanParent = alias(listingHides, 'dq_parent');
  const orphans = await db
    .select({ slug: products.slug, name: products.name })
    .from(products)
    .innerJoin(listingHides, eq(listingHides.id, products.hiddenHideId))
    .leftJoin(orphanParent, eq(orphanParent.id, listingHides.parentId))
    .where(
      and(
        isNotNull(products.hiddenAt),
        or(isNotNull(listingHides.restoredAt), isNotNull(orphanParent.restoredAt)),
      ),
    )
    .orderBy(textAsc(products.name), asc(products.slug));
  return {
    lines: [
      ...rows.map((r) => `${r.name} (${r.slug}) under hidden vendor ${r.vendor}`),
      ...orphans.map((r) => `${r.name} (${r.slug}) still hidden by a restored hide`),
    ],
    // The hidden vendor's page, where Listing visibility restores it. An orphan has none.
    links: [...rows.map((r) => adminVendorPath(r.vendorId)), ...orphans.map(() => null)],
  };
}

/**
 * An active value hide past its five-business-day decision window with no status reply
 * recorded (AECI-1238, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.7). The policy promises a
 * decision, or a status reply on a disputed value, within five business days of the
 * request. Severity `warn`: the value is still hidden, so nothing false is showing, but
 * AECi is past a promise. The fix is a restore, a correction, or a status reply
 * (`POST /api/admin/field-hides/:id/status-reply`). A status reply is the
 * `<entity>.field_hide_status_reply` audit row naming the hide.
 */
export async function checkFieldHideDecisionOverdue(db: Db, now: Date): Promise<CheckFinding> {
  const rows = await db
    .select({
      id: fieldHides.id,
      entityType: fieldHides.entityType,
      entityId: fieldHides.entityId,
      field: fieldHides.field,
      receivedAt: fieldHides.receivedAt,
      masks: sql<number>`${hideMasksSql()}`,
    })
    .from(fieldHides)
    .where(
      and(
        // Every uncleared hide, including one a new value ended (AECI-2315). A new value
        // is not a recorded decision: it stays on this list until an admin records what
        // AECi decided (Restore, which closes it as `corrected`) or a status reply.
        isNull(fieldHides.clearedAt),
        // Exact actions and the hide's own entity, so the probe rides
        // `audit_log_entity_idx` instead of scanning the log.
        sql`NOT EXISTS (SELECT 1 FROM "audit_log" al
          WHERE al."entity_type" = ${fieldHides.entityType}
            AND al."entity_id" = ${fieldHides.entityId}
            AND al."action" IN ('vendor.field_hide_status_reply',
              'product.field_hide_status_reply', 'integration.field_hide_status_reply')
            AND json_extract(al."metadata", '$.fieldHideId') = ${fieldHides.id})`,
      ),
    )
    .orderBy(asc(fieldHides.receivedAt), asc(fieldHides.id));
  const nowMs = now.getTime();
  const overdue = rows.filter((r) => nowMs >= Date.parse(fieldHideDues(r.receivedAt).decideDue));
  return {
    lines: overdue.map((r) => {
      const due = fieldHideDues(r.receivedAt).decideDue;
      const ended = r.masks ? '' : ' (the value has since changed: record the decision)';
      return `${r.entityType} ${r.entityId} field ${r.field}: decision was due ${due}${ended}`;
    }),
    // A company's hide is on its own page under Values under review. A product or
    // integration hide names no vendor here, so it gets no link.
    links: overdue.map((r) => (r.entityType === 'vendor' ? adminVendorPath(r.entityId) : null)),
  };
}

/**
 * An accepted "not offered" report whose pair still has a live listing AECi holds, past
 * its retract-by date (AECI-2270, `ADMIN_PANEL_SPEC.md` §5.12). The Listing Accuracy
 * Policy promises the pair is off the public site within five business days of the
 * accept, and promote owns an AECi-held row, so only a review-app retraction removes it.
 * It reads `listPendingRetractions`, the list `/admin/contests` shows under "To retract
 * in the review app", so the digest and the screen's "Overdue" chip agree. Severity
 * `error`: a listing reported as not offered is still public and a promise is late. Not
 * a seed obligation in practice: no seed writes a pair contest.
 */
export async function checkPairContestRetractionOverdue(db: Db, now: Date): Promise<CheckFinding> {
  const nowMs = now.getTime();
  const nyDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' });
  const name = (p: { name: string } | null): string => p?.name ?? '(missing product)';
  const lines = (await listPendingRetractions(db)).flatMap((r) => {
    const dueMs = Date.parse(r.retract_by!);
    // Strictly past, as the screen's "Overdue" chip (`retractOverdue`).
    if (nowMs <= dueMs) return [];
    const days = Math.max(1, Math.ceil((nowMs - dueMs) / DAY_MS));
    const listings = (r.key_rows ?? [])
      .filter((k) => k.held === 'aeci' && !k.retired)
      .map((k) => `${k.anchor} ${k.id}`)
      .join(', ');
    return [
      `${name(r.pair.connector)} between ${name(r.pair.product_a)} and ${name(r.pair.product_b)}: ` +
        `${listings}, retract by ${nyDate.format(new Date(dueMs - 1))}, ` +
        `${days} ${days === 1 ? 'day' : 'days'} overdue`,
    ];
  });
  // Each row is listed under "To retract in the review app" on /admin/contests.
  return { lines, links: lines.map(() => '/admin/contests') };
}

/**
 * #13 — a LIVE taxonomy term with no description (AECI-962).
 *
 * ── WHY THIS IS NOT DEAD CODE ───────────────────────────────────────────────────
 * AECI-592 retired two checks for being structurally unreachable. Since AECI-1048
 * this one is close to that line, and it is a candidate for the same retirement.
 * `resolveTaxonomy` (`routes/promote.ts`) used to resolve categories, audiences and
 * phases FIND-OR-CREATE, and its mint wrote `{ id, slug, name }` alone, with no
 * `description`. That is how production held a duplicate `Reality Capture
 * (Scan-to-BIM)` category for weeks (AECI-926). Promote is now find-only, so the
 * seed is the only writer, and the seed is guarded at build time.
 *
 * What it still catches: a term inserted by hand (`wrangler d1 execute`, the
 * datatool) and any term promote minted before AECI-1048 that is still live.
 *
 * `severity: 'error'` because the string is not decoration: it is the paragraph on
 * the browse page AND that page's meta description, so a null one puts an indexable
 * page on the site-wide default.
 *
 * The seed half is guarded separately, at build time, by
 * `src/test/taxonomy-seed-slugs.spec.ts`. Trades and data objects are included here
 * even though they resolve find-only and cannot be minted — they are cheap, and the
 * check is about the rendered page, not about who wrote the row. Note that
 * `taxonomy_trades.description` is NOT NULL, so a trade can only ever fail on the
 * blank-string arm; that arm is why the predicate is not a bare `IS NULL`.
 */
export async function checkTaxonomyMissingDescription(db: Db): Promise<CheckFinding> {
  const tables = [
    ['category', taxonomyCategories],
    ['audience', taxonomyAudiences],
    ['phase', taxonomyPhases],
    ['trade', taxonomyTrades],
    ['data_object', taxonomyDataObjects],
  ] as const;

  const lines: string[] = [];
  for (const [kind, table] of tables) {
    const rows = await db
      .select({ slug: table.slug, name: table.name })
      .from(table)
      .where(or(isNull(table.description), eq(sql`trim(${table.description})`, '')))
      .orderBy(textAsc(table.name));
    lines.push(...rows.map((r) => `${r.name} (${kind}/${r.slug})`));
  }
  return { lines };
}

/**
 * #2 — every `products` and `vendors` row must read `promotion_status='promoted'`.
 *
 * **This is an invariant guard, not a coverage report** (AECI-592). It replaced two
 * checks that were structurally unreachable: "products stuck `'ready'` >30d" and
 * "integrations referencing a pulled (retracted/rejected) product". `POST /api/promote`
 * is D1's only INSERT path into either table and hard-codes `'promoted'` on all four
 * of its branches (`routes/promote.ts`); the wire payload carries no status field, so
 * a caller cannot supply one; and retraction is a hard DELETE (`lib/retract-product.ts`),
 * not a status transition. So the other four CHECK values live in the review app, never
 * here — which is exactly why both retired checks returned zero rows on every run.
 *
 * Four shipped code paths reason from that invariant, and every one of them fails
 * **silently** if it stops holding:
 *   - `ADMIN_PANEL_SPEC.md` §13 D6 — `products.created_at` is the exact first-promote
 *     timestamp, which is what makes the catalog counts-over-time series exact;
 *   - `lib/metrics-snapshot.ts` — the `catalog.products_promoted` / `_vendors_promoted`
 *     daily keys;
 *   - `lib/metrics-backfill.ts` — the historical reconstruction of those keys;
 *   - `db/schema.ts` — the `promotedAt` set-once rationale.
 *
 * A Tier-1 retract endpoint writing `'retracted'` instead of hard-deleting is the
 * obvious way that happens, and there is no lint rule on this column. `error` severity
 * because the failure mode is wrong numbers that still render, not a broken page.
 *
 * Deliberate trade from folding the old #3 in: this names the offending **catalog row**,
 * not the integrations that point at it. Once a product is off-`promoted`, finding its
 * edges is a follow-up query, not a second daily check.
 */
export async function checkPromotionStatusInvariant(db: Db): Promise<CheckFinding> {
  const [badProducts, badVendors] = await Promise.all([
    db
      .select({ slug: products.slug, name: products.name, status: products.promotionStatus })
      .from(products)
      .where(ne(products.promotionStatus, PROMOTED))
      .orderBy(textAsc(products.name)),
    db
      .select({
        id: vendors.id,
        slug: vendors.slug,
        name: vendors.companyName,
        status: vendors.promotionStatus,
      })
      .from(vendors)
      .where(ne(vendors.promotionStatus, PROMOTED))
      .orderBy(textAsc(vendors.companyName)),
  ]);
  return {
    lines: [
      ...badProducts.map((r) => `product "${r.name}" (${r.slug}) — ${r.status}`),
      ...badVendors.map((r) => `vendor "${r.name}" (${r.slug}) — ${r.status}`),
    ],
    links: [...badProducts.map(() => null), ...badVendors.map((r) => adminVendorPath(r.id))],
  };
}

/** #4 — vendors with no row in `product_vendors`. */
export async function checkVendorsWithoutProducts(db: Db): Promise<CheckFinding> {
  const withProduct = db.select({ id: productVendors.vendorId }).from(productVendors);
  const rows = await db
    .select({ id: vendors.id, slug: vendors.slug, name: vendors.companyName })
    .from(vendors)
    .where(notInArray(vendors.id, withProduct))
    .orderBy(textAsc(vendors.companyName));
  return {
    lines: rows.map((r) => `${r.name} (${r.slug})`),
    links: rows.map((r) => adminVendorPath(r.id)),
  };
}

/** #5 — anonymized reviews (`reviewer_id IS NULL`) missing their `anonymized_at`
 *  stamp (AECI-241 added the column + GDPR write; this guards the invariant). */
export async function checkReviewsMissingAnonymizedAt(db: Db): Promise<CheckFinding> {
  const rows = await db
    .select({ id: reviews.id, productId: reviews.productId, createdAt: reviews.createdAt })
    .from(reviews)
    .where(and(isNull(reviews.reviewerId), isNull(reviews.anonymizedAt)))
    .orderBy(asc(reviews.createdAt));
  return {
    lines: rows.map((r) => `review ${r.id} (product ${r.productId}, created ${r.createdAt})`),
  };
}

/** #6 — `stats_cache` rows older than {@link STATS_STALE_HOURS} (stalled pipeline). */
export async function checkStaleStatsCache(db: Db, now: Date): Promise<CheckFinding> {
  const cutoff = new Date(now.getTime() - STATS_STALE_HOURS * HOUR_MS).toISOString();
  const rows = await db
    .select({ key: statsCache.key, computedAt: statsCache.computedAt })
    .from(statsCache)
    // The AECI-1509 debounce watermarks move only when a promote does, so a quiet
    // catalog would age them past the threshold with nothing stalled.
    .where(
      and(lt(statsCache.computedAt, cutoff), notInArray(statsCache.key, HOME_STATS_WATERMARK_KEYS)),
    )
    .orderBy(asc(statsCache.computedAt));
  return { lines: rows.map((r) => `${r.key} — last computed ${r.computedAt}`) };
}

/** #7 — duplicate vendor candidates: same `company_name` ignoring case + whitespace. */
export async function checkDuplicateVendors(db: Db): Promise<CheckFinding> {
  // Lower-case + strip spaces/tabs/newlines, so "Acme Co" == "acmeco".
  const norm = sql<string>`lower(replace(replace(replace(${vendors.companyName}, ' ', ''), char(9), ''), char(10), ''))`;
  const rows = await db
    .select({
      n: count().as('n'),
      names: sql<string>`group_concat(${vendors.companyName}, ' | ')`.as('names'),
    })
    .from(vendors)
    .groupBy(norm)
    .having(sql`count(*) > 1`);
  return { lines: rows.map((r) => `${r.names} (${r.n}×)`) };
}

/** #8 — duplicate product candidates: same `name` within one vendor. */
export async function checkDuplicateProducts(db: Db): Promise<CheckFinding> {
  const norm = sql<string>`lower(trim(${products.name}))`;
  const rows = await db
    .select({
      vendorName: vendors.companyName,
      n: count().as('n'),
      names: sql<string>`group_concat(${products.name}, ' | ')`.as('names'),
    })
    .from(products)
    .innerJoin(productVendors, eq(productVendors.productId, products.id))
    .innerJoin(vendors, eq(vendors.id, productVendors.vendorId))
    .groupBy(productVendors.vendorId, norm)
    .having(sql`count(*) > 1`);
  return { lines: rows.map((r) => `${r.vendorName}: ${r.names} (${r.n}×)`) };
}

/**
 * Indexable pages that share a `<title>` (AECI-1056, `docs/STAGE_1_PHASE_2_SPEC.md` §9.1).
 *
 * A product page's title is `{name} integrations` (`productMetaName`,
 * `apps/web/src/app/products/product-detail.resolver.ts`) and a vendor page's is
 * `{company_name} products and integrations` (`vendorMetaName`,
 * `vendors/vendor-detail.resolver.ts`). Every product and vendor row is in the
 * sitemap and neither page is `noindex`, so two rows with the same name are two
 * indexable pages with one title. The two suffixes differ, so a product cannot
 * collide with a vendor. A product-PAIR title is composed from two product names,
 * so a product collision is also a pair collision.
 *
 * Not the same question as `duplicate_products` or `duplicate_vendors`. Those ask
 * "is this the same record twice": products group per vendor, and vendors ignore
 * every space. This one groups products across vendors and keeps inner spaces, because
 * `Acme Co` and `AcmeCo` render different titles. Case is ignored: a title that
 * differs only in case reads as the same to a reader and to a search engine.
 *
 * `warn`: a duplicate title is a ranking signal, not a broken page.
 */
export async function checkDuplicatePageTitles(db: Db): Promise<CheckFinding> {
  const productKey = sql<string>`lower(trim(${products.name}))`;
  const vendorKey = sql<string>`lower(trim(${vendors.companyName}))`;
  const [productRows, vendorRows] = await Promise.all([
    db
      .select({
        name: sql<string>`min(${products.name})`.as('name'),
        n: count().as('n'),
        slugs: sql<string>`group_concat(${products.slug}, ' | ')`.as('slugs'),
      })
      .from(products)
      .groupBy(productKey)
      .having(sql`count(*) > 1`)
      .orderBy(textAsc(sql`min(${products.name})`)),
    db
      .select({
        name: sql<string>`min(${vendors.companyName})`.as('name'),
        n: count().as('n'),
        slugs: sql<string>`group_concat(${vendors.slug}, ' | ')`.as('slugs'),
      })
      .from(vendors)
      .groupBy(vendorKey)
      .having(sql`count(*) > 1`)
      .orderBy(textAsc(sql`min(${vendors.companyName})`)),
  ]);
  return {
    lines: [
      ...productRows.map(
        (r) =>
          `product title "${r.name.trim()} integrations": ${r.slugs} (${r.n}×, pair pages naming them collide too)`,
      ),
      ...vendorRows.map(
        (r) => `vendor title "${r.name.trim()} products and integrations": ${r.slugs} (${r.n}×)`,
      ),
    ],
  };
}

/**
 * Indexable pages whose meta description falls to the site-wide
 * `@@meta.defaultDescription` (AECI-1056, `docs/STAGE_1_PHASE_2_SPEC.md` §9.1).
 * That string is byte-identical on every page that reaches it.
 *
 * This mirrors the last rung of the §9.1 ladder. The two sources it mirrors are
 * `productMetaDescription` (`apps/web/src/app/products/product-detail.resolver.ts`) and
 * `vendorMetaDescription` (`vendors/vendor-detail.resolver.ts`). **A change to either
 * ladder must move this predicate too.**
 *
 *  - A product reaches it when it is not a connector with reach (rung 1), has
 *    `integration_count = 0` (rung 2), and has a blank `description` (rung 3).
 *  - A vendor reaches it when it has no `product_vendors` row (rung 2 reads
 *    `product_count`, which is that count) and a blank `description`.
 *
 * "Blank" is NULL or whitespace only, the same test `truncateAtWordBoundary` applies.
 *
 * One deliberate approximation. Rung 2 on the web also needs a partner name to
 * resolve, so a product with a stale non-zero `integration_count` and no live edge
 * falls through there but not here. That is a count-drift defect, owned by
 * `recompute-counts.ts`, not a metadata one. Rung 1's reach is read as "powers at
 * least one live edge in either table", which is what `connectedProductCount` counts.
 *
 * `warn`: the page still renders and the string is still true.
 */
export async function checkDefaultMetaDescription(db: Db): Promise<CheckFinding> {
  // SQLite's one-argument `trim` strips spaces only. The web collapses every `\s`,
  // so a newline-only blurb is blank there and must be blank here.
  const blank = (
    col: typeof products.description | typeof products.summary | typeof vendors.description,
  ) =>
    or(
      isNull(col),
      eq(sql`trim(${col}, ' ' || char(9) || char(10) || char(11) || char(12) || char(13))`, ''),
    );
  const powersLiveEdge = or(
    sql`exists (select 1 from ${integrations} where ${integrations.poweredByProductId} = ${products.id} and ${liveIntegrationOn(integrations)})`,
    sql`exists (select 1 from ${connectorEvidencedPairs} where ${connectorEvidencedPairs.connectorProductId} = ${products.id} and ${liveEvidencedPairOn(connectorEvidencedPairs)})`,
  );
  const withProduct = db.select({ id: productVendors.vendorId }).from(productVendors);
  const [productRows, vendorRows] = await Promise.all([
    db
      .select({ slug: products.slug, name: products.name })
      .from(products)
      .where(
        and(
          // AECI-2198: rung 3 is `summary ?? description`.
          blank(products.description),
          blank(products.summary),
          eq(products.integrationCount, 0),
          sql`not (${products.productRole} = 'connector' and ${powersLiveEdge})`,
        ),
      )
      .orderBy(textAsc(products.name), asc(products.id)),
    db
      .select({ id: vendors.id, slug: vendors.slug, name: vendors.companyName })
      .from(vendors)
      .where(and(blank(vendors.description), notInArray(vendors.id, withProduct)))
      .orderBy(textAsc(vendors.companyName), asc(vendors.id)),
  ]);
  return {
    lines: [
      ...productRows.map((r) => `product ${r.name} (${r.slug}): default meta description`),
      ...vendorRows.map((r) => `vendor ${r.name} (${r.slug}): default meta description`),
    ],
    links: [...productRows.map(() => null), ...vendorRows.map((r) => adminVendorPath(r.id))],
  };
}

/** #9 — sample of Brandfetch logo URLs (products + vendors) returning HTTP 404.
 *  Sampled, not exhaustive (§23.1). Network/timeout errors are NOT counted — only
 *  a definitive 404 is a "broken logo"; transient failures would be false alarms. */
export async function checkLogo404Sample(
  db: Db,
  fetchImpl: typeof fetch,
  sampleSize: number,
): Promise<CheckFinding> {
  const half = Math.max(1, Math.ceil(sampleSize / 2));
  const [productLogos, vendorLogos] = await Promise.all([
    db
      .select({ url: products.logoUrl, label: products.name })
      .from(products)
      .where(isNotNull(products.logoUrl))
      .orderBy(desc(products.updatedAt))
      .limit(half),
    db
      .select({ url: vendors.logoUrl, label: vendors.companyName })
      .from(vendors)
      .where(isNotNull(vendors.logoUrl))
      .orderBy(desc(vendors.updatedAt))
      .limit(half),
  ]);
  const candidates = [...productLogos, ...vendorLogos]
    .filter(
      (c): c is { url: string; label: string } => typeof c.url === 'string' && c.url.length > 0,
    )
    .slice(0, sampleSize);

  // Bounded, not a bare `Promise.all` (AECI-666): `sampleSize` defaults to 20,
  // more than three times what a Worker invocation may hold open at once. The
  // probes still all run — six at a time — so the sample is unchanged; only the
  // burst is. Each response is drained too: only `res.status` is inspected, and
  // an unread body holds its connection open.
  const probes = await mapWithConcurrency(candidates, WORKER_CONNECTION_LIMIT, async (c) => {
    try {
      const res = await fetchImpl(c.url, {
        method: 'HEAD',
        signal: AbortSignal.timeout(LOGO_FETCH_TIMEOUT_MS),
      });
      discardResponseBody(res);
      return res.status === 404 ? `${c.label}: ${c.url} → 404` : null;
    } catch {
      // Network error / timeout — not a definitive 404, so don't flag it.
      return null;
    }
  });

  return {
    // `mapWithConcurrency` never rejects, so a settled result is always
    // `fulfilled` here — the callback swallows its own failures.
    lines: probes
      .map((p) => (p.status === 'fulfilled' ? p.value : null))
      .filter((line): line is string => line !== null),
    note: `sampled ${candidates.length} logo URL(s)`,
  };
}

/** AECI-1060: the digest shows {@link SAMPLE_LIMIT} lines per check. Past that, the note
 *  names the ops script that prints every line of the link-check findings. */
export const LINK_CHECK_FULL_LIST_COMMAND =
  'pnpm --filter @aeci/api ops:list-dead-links -- --env production';

function withFullListNote(finding: CheckFinding): CheckFinding {
  return finding.lines.length > SAMPLE_LIMIT
    ? {
        ...finding,
        note: `showing ${SAMPLE_LIMIT} of ${finding.lines.length}; full list: ${LINK_CHECK_FULL_LIST_COMMAND}`,
      }
    : finding;
}

/** #10 — Algolia ↔ D1 index drift. Reuses the AECI-140 count
 *  (`findAlgoliaIndexDrift`), injected as `runDrift`; absent → skipped (no creds). */
export async function checkAlgoliaDrift(
  runDrift?: () => Promise<AlgoliaIndexDrift[]>,
): Promise<CheckFinding> {
  if (!runDrift) {
    return { lines: [], skipped: true, note: 'skipped — Algolia credentials not configured' };
  }
  const rows = await runDrift();
  const drifted = rows.filter((r) => r.drift !== 0);
  return {
    lines: drifted.map(
      (r) =>
        `${r.indexName}: database ${r.database} vs algolia ${r.algolia} (${r.drift > 0 ? '+' : ''}${r.drift})`,
    ),
  };
}

/** The claimed test of `isVendorClaimed` (`claimed-vendors.ts`) as SQL on alias `cv`. */
const CLAIMED_CV_SQL = sql`cv.owned_at IS NOT NULL AND cv.claim_ended_at IS NULL`;

/**
 * Unclaimed listings whose search record still carries a logo (AECI-1867). Search
 * shows a logo only while claimed (AECI-1618, DESIGN.md §5 "Unclaimed note", counsel's
 * ruling 9), and `/search` trusts the record. The builders already null the field, so
 * a finding is a record the nightly sync has not rebuilt since the rule or the claim
 * changed.
 *
 * Every unclaimed id is a candidate, not only those with a stored logo: a record can
 * hold a logo D1 no longer has. An id with no record is not a finding. A vendor is
 * claimed when `owned_at` is set and `claim_ended_at` is null; a product when any
 * linked vendor is, which is `claimedProductExtra`. Severity `error`: a public page
 * breaks a counsel ruling. The fix is the watermark reset for that entity
 * (`docs/SEARCH_RANKING.md` §1.2).
 */
export async function checkAlgoliaUnclaimedLogo(
  db: Db,
  reader?: AlgoliaLogoReader,
): Promise<CheckFinding> {
  if (!reader) {
    return { lines: [], skipped: true, note: 'skipped — Algolia credentials not configured' };
  }
  const unclaimedProducts = await db
    .select({ id: products.id, slug: products.slug })
    .from(products)
    .where(
      sql`NOT EXISTS (SELECT 1 FROM product_vendors cpv JOIN vendors cv ON cv.id = cpv.vendor_id WHERE cpv.product_id = ${products.id} AND ${CLAIMED_CV_SQL})`,
    )
    .orderBy(asc(products.slug));
  const unclaimedVendors = await db
    .select({ id: vendors.id, slug: vendors.slug })
    .from(vendors)
    .where(or(isNull(vendors.ownedAt), isNotNull(vendors.claimEndedAt)))
    .orderBy(asc(vendors.slug));

  const lines: string[] = [];
  const candidates: Array<[LogoEntity, Array<{ id: string; slug: string }>]> = [
    ['products', unclaimedProducts],
    ['vendors', unclaimedVendors],
  ];
  let checked = 0;
  for (const [entity, rows] of candidates) {
    if (rows.length === 0) continue;
    const slugOf = new Map(rows.map((r) => [r.id, r.slug]));
    const indexed = await reader.logos(
      entity,
      rows.map((r) => r.id),
    );
    checked += indexed.length;
    for (const r of indexed) {
      if (!r.logoUrl) continue;
      lines.push(
        `${reader.indexName(entity)}: ${slugOf.get(r.objectID) ?? r.objectID} carries a logo`,
      );
    }
  }
  return { lines, note: `read ${checked} unclaimed record(s)` };
}

/** "Some joined vendor owns this product" as SQL, the owned test of `loadOwnedProductIds`. */
const PRODUCT_HAS_OWNER_SQL = sql`EXISTS (SELECT 1 FROM product_vendors opv JOIN vendors ov ON ov.id = opv.vendor_id WHERE opv.product_id = ${products.id} AND ov.owned_at IS NOT NULL)`;

/**
 * Vendor-maintained records that no vendor owns (AECI-1908, `STAGE_2_ATTESTATIONS_SPEC.md`
 * §13.9). Every write that sets `maintained_by = 'vendor'` on a product or vendor needs a
 * seat, and a seat means `owned_at` is set. The return to AECi and Terminate clear
 * `owned_at` and reset the marker in the same batch (a ban of the last seat is refused
 * since AECI-1623). So a finding is a vendor save that committed just after one of those
 * (vendor writes carry no commit-time seat sentinel), or a hand edit. A product counts as
 * owned when any joined vendor owns it, which is the return's own co-owner rule.
 *
 * A claim end is not a finding. A last-seat revoke or an erasure sets `claim_ended_at`
 * and keeps `owned_at` and the marker on purpose (ADR 0042 decision 3, ADR 0051
 * decision 1), and the promote fence keys on the marker. Those rows are counted in the
 * note only. The public record line already reads the AECi form on an unclaimed
 * listing (AECI-1666). Severity `warn`. The fix is an ops script that sets
 * `maintained_by = 'aeci'` on the row, with its audit row.
 */
export async function checkMaintainedByWithoutOwner(db: Db): Promise<CheckFinding> {
  const unownedVendors = await db
    .select({ id: vendors.id, slug: vendors.slug, name: vendors.companyName })
    .from(vendors)
    .where(and(eq(vendors.maintainedBy, 'vendor'), isNull(vendors.ownedAt)))
    .orderBy(textAsc(vendors.companyName), asc(vendors.slug));
  const unownedProducts = await db
    .select({ slug: products.slug, name: products.name })
    .from(products)
    .where(and(eq(products.maintainedBy, 'vendor'), sql`NOT ${PRODUCT_HAS_OWNER_SQL}`))
    .orderBy(textAsc(products.name), asc(products.slug));

  const [frozenVendors] = await db
    .select({ n: sql<number>`count(*)` })
    .from(vendors)
    .where(
      and(
        eq(vendors.maintainedBy, 'vendor'),
        isNotNull(vendors.ownedAt),
        isNotNull(vendors.claimEndedAt),
      ),
    );
  const [frozenProducts] = await db
    .select({ n: sql<number>`count(*)` })
    .from(products)
    .where(
      and(
        eq(products.maintainedBy, 'vendor'),
        PRODUCT_HAS_OWNER_SQL,
        sql`NOT EXISTS (SELECT 1 FROM product_vendors cpv JOIN vendors cv ON cv.id = cpv.vendor_id WHERE cpv.product_id = ${products.id} AND ${CLAIMED_CV_SQL})`,
      ),
    );

  return {
    lines: [
      ...unownedVendors.map(
        (r) => `vendor ${r.name} (${r.slug}) is vendor-maintained but not owned`,
      ),
      ...unownedProducts.map(
        (r) => `product ${r.name} (${r.slug}) is vendor-maintained but no vendor owns it`,
      ),
    ],
    links: [
      ...unownedVendors.map((r) => adminVendorPath(r.id)),
      ...unownedProducts.map(() => null),
    ],
    note: `${frozenVendors?.n ?? 0} vendor(s) and ${frozenProducts?.n ?? 0} product(s) frozen by a claim end (by design, ADR 0051)`,
  };
}

/**
 * The license half of the mirror: `vendors.verified = 1` XOR a LIVE license
 * (`ended_at IS NULL`) on any of the vendor's billing accounts (AECI-1354,
 * `docs/VENDOR_SIGNUP_PROCESS.md` §5 E1, `docs/STAGE_2_PAID_TIERS_SPEC.md` §2.1).
 *
 * Guard 2 of the mirror. Guard 1 is the sole-writer ESLint rule. This check catches
 * what lint cannot: hand-written D1 SQL against a tier, or the `apps/datatool` worker.
 * It replaced `entitlement_mirror_drift`, retired 2026-10-17 (AECI-1375): license
 * grants and revokes move `verified`, and nothing writes the old entitlement table
 * any more. The one-off license back-fill it once proved was deleted by AECI-1358.
 *
 * The predicate is the one `reconcileVerifiedMirror` in `lib/license.ts` writes, so
 * a vendor the reconcile would move is exactly a finding.
 *
 * Live is stored state only, never `ends_at` at read time (`DATABASE_SCHEMA.md`
 * §8.6c). Severity is set in `CHECKS` (`error` since AECI-1355). The seeds
 * carry matching licenses (`d1.spec.ts` proves a fresh local D1 reads 0).
 */
export async function checkLicenseMirrorDrift(db: Db): Promise<CheckFinding> {
  const liveCount = liveLicenseCountSql();
  const rows = await db
    .select({
      id: vendors.id,
      slug: vendors.slug,
      name: vendors.companyName,
      verified: vendors.verified,
      live: liveCount.mapWith(Number),
    })
    .from(vendors)
    .where(sql`${vendors.verified} <> (${liveCount} > 0)`)
    .orderBy(textAsc(vendors.companyName), asc(vendors.id));

  return {
    lines: rows.map((r) =>
      r.verified
        ? `${r.name} (${r.slug}) — verified=1, no live license`
        : `${r.name} (${r.slug}) — verified=0, ${r.live} live license(s)`,
    ),
    links: rows.map((r) => adminVendorPath(r.id, 'billing')),
  };
}

/**
 * The stored taxonomy term counts disagree with a live recompute (AECI-2257). The list,
 * detail and `/api/taxonomy` endpoints read the stored `product_count` and
 * `integration_count`, and every catalog writer recomputes them in its own batch
 * (`lib/taxonomy-counts.ts`). A finding is a write that skipped the recompute: raw D1
 * SQL, the datatool, an ops script, or a new writer the lockstep scan missed. The fix
 * is `recomputeTaxonomyCounts`, or the four statements in
 * `@aeci/shared/taxonomy-counts` run by hand. Severity `warn` in `CHECKS`: a stale
 * count is wrong but harmless, and the next catalog write heals it.
 */
export async function checkTaxonomyCountDrift(db: Db): Promise<CheckFinding> {
  const drift = await findTaxonomyCountDrift(db);
  return {
    lines: drift.map(
      (d) =>
        `${d.facet} ${d.slug} — products ${d.storedProductCount} stored, ${d.liveProductCount} live; integrations ${d.storedIntegrationCount} stored, ${d.liveIntegrationCount} live`,
    ),
  };
}

/**
 * The plan-end mirrors disagree with `licenses` (AECI-1614). A public "until {date}"
 * reads `vendors.plan_ended_at` and `products.managed_ended_at`, so drift here prints a
 * false date. Liveness only, stored state only (`DATABASE_SCHEMA.md` §8.6c):
 *
 *  - a vendor: a date set while a live license stands, or no date once one has ended and
 *    none is live;
 *  - a product: a date set while a live license holds it, or no date while it holds none
 *    and an ended license still names it. A product with a date and no license row is
 *    fine: an early unassign leaves no pointer behind.
 *
 * Severity `warn` in `CHECKS`. It deploys before the ops backfill
 * (`scripts/ops/2026-11-field-caption-backfill`), as `license_mirror_drift` did.
 */
export async function checkPlanEndMirrorDrift(db: Db): Promise<CheckFinding> {
  const liveCount = liveLicenseCountSql();
  const endedCount = sql`(select count(*) from "licenses" l inner join "billing_accounts" b on b."id" = l."billing_account_id" where b."vendor_id" = "vendors"."id" and l."ended_at" is not null)`;
  const liveOnProduct = sql`exists (select 1 from "licenses" l where l."assigned_product_id" = "products"."id" and l."ended_at" is null)`;
  const endedOnProduct = sql`exists (select 1 from "licenses" l where l."assigned_product_id" = "products"."id" and l."ended_at" is not null)`;
  const [vendorRows, productRows] = await Promise.all([
    db
      .select({
        id: vendors.id,
        slug: vendors.slug,
        name: vendors.companyName,
        planEndedAt: vendors.planEndedAt,
      })
      .from(vendors)
      .where(
        sql`(${vendors.planEndedAt} is not null and ${liveCount} > 0) or (${vendors.planEndedAt} is null and ${liveCount} = 0 and ${endedCount} > 0)`,
      )
      .orderBy(textAsc(vendors.companyName), asc(vendors.id)),
    db
      .select({
        slug: products.slug,
        name: products.name,
        managedEndedAt: products.managedEndedAt,
      })
      .from(products)
      .where(
        sql`(${products.managedEndedAt} is not null and ${liveOnProduct}) or (${products.managedEndedAt} is null and not ${liveOnProduct} and ${endedOnProduct})`,
      )
      .orderBy(textAsc(products.name), asc(products.id)),
  ]);
  return {
    lines: [
      ...vendorRows.map((r) =>
        r.planEndedAt
          ? `vendor ${r.name} (${r.slug}) — plan_ended_at set, live license exists`
          : `vendor ${r.name} (${r.slug}) — plan_ended_at empty, no live license`,
      ),
      ...productRows.map((r) =>
        r.managedEndedAt
          ? `product ${r.name} (${r.slug}) — managed_ended_at set, live license holds it`
          : `product ${r.name} (${r.slug}) — managed_ended_at empty, no live license holds it`,
      ),
    ],
    links: [
      ...vendorRows.map((r) => adminVendorPath(r.id, 'billing')),
      ...productRows.map(() => null),
    ],
  };
}

/**
 * An open suspension whose applicable window has passed (AECI-1623). Nothing terminates
 * by itself, because an operator must decide, so a forgotten suspension would keep billing
 * a locked-out vendor for as long as nobody looked. The operator lifts or proceeds. A
 * suspension with no confirmed notice is listed too: it has no clock until someone re-sends.
 */
export async function checkVendorSuspensionPastWindow(db: Db, now: Date): Promise<CheckFinding> {
  const rows = await db
    .select({
      id: vendors.id,
      slug: vendors.slug,
      name: vendors.companyName,
      kind: vendorSuspensions.kind,
      suspendedAt: vendorSuspensions.suspendedAt,
      noticeSentAt: vendorSuspensions.noticeSentAt,
      stage2Finding: vendorSuspensions.stage2Finding,
      stage2NoticeSentAt: vendorSuspensions.stage2NoticeSentAt,
    })
    .from(vendorSuspensions)
    .innerJoin(vendors, eq(vendors.id, vendorSuspensions.vendorId))
    .where(isNull(vendorSuspensions.resolvedAt))
    .orderBy(textAsc(vendors.companyName), asc(vendors.id));
  const nowMs = now.getTime();
  const windowPassed = (startedAt: string) =>
    nowMs >= Date.parse(businessWindowEnd(startedAt, VENDOR_SUSPENSION_WINDOW_BUSINESS_DAYS));
  const found = rows.flatMap((r) => {
    const label = `${r.name} (${r.slug})`;
    const at = (line: string) => [{ line, link: adminVendorPath(r.id) }];
    if (r.stage2Finding !== null) {
      if (!r.stage2NoticeSentAt) return at(`${label} — stage 2 notice not confirmed sent`);
      return windowPassed(r.stage2NoticeSentAt) ? at(`${label} — stage 2 window has passed`) : [];
    }
    if (!r.noticeSentAt) return at(`${label} — notice not confirmed sent`);
    return windowPassed(r.noticeSentAt) ? at(`${label} — stage 1 window has passed`) : [];
  });
  // The vendor's page, where Suspension ends or advances the case.
  return { lines: found.map((f) => f.line), links: found.map((f) => f.link) };
}

/**
 * An open counter-notice that needs the operator (AECI-1944): its restore is overdue, its
 * restore window is open, or it was never forwarded to the complainant. The Terms promise
 * to forward a counter-notice promptly and to restore 10 to 14 business days after it
 * arrives (17 U.S.C. 512(g)). `/admin/dmca` was the only place that said so, and only to
 * an operator who opened it. `readRestoresDue` is the predicate the Overview strip reads
 * too. Lines carry ids and dates only, never the sender's name or contact details,
 * because the digest is an email. `error`: a statutory deadline is running. No seed
 * writes `dmca_notices`, so a seeded database is clean.
 */
export async function checkDmcaRestoreDue(db: Db, now: Date): Promise<CheckFinding> {
  const due = await readRestoresDue(db, now);
  return {
    lines: due.map((d) => {
      const closed = d.closedAt ? ', closed with no outcome recorded' : '';
      const label = `Counter-notice ${d.id} (notice ${d.noticeId ?? 'none'}${closed})`;
      switch (d.clock.state) {
        case 'overdue':
          return `${label} — overdue, restore was due by ${d.clock.due_on}`;
        case 'restore_window_open':
          return `${label} — restore window open, restore by ${d.clock.due_on}`;
        case 'awaiting_forward':
          return d.pastDeadline
            ? `${label} — never forwarded to the complainant, and the restore was due by ${d.clock.due_on}`
            : `${label} — not yet forwarded to the complainant, restore due by ${d.clock.due_on}`;
      }
    }),
    // The copyright log, where the restore and the forward are recorded.
    links: due.map(() => '/admin/dmca'),
  };
}

/**
 * A plan-change ranking snapshot still unwritten 24 hours after it was due (AECI-1621,
 * ADR 0056). The 15-minute sweep retries a failed row on every run, so a row this late
 * means the sweep keeps failing it or has stopped. The evidence the Terms rely on is
 * then missing for that product, so it is `error`. No seed writes the table.
 */
export async function checkPlanSnapshotOverdue(db: Db, now: Date): Promise<CheckFinding> {
  const cutoff = new Date(now.getTime() - DAY_MS).toISOString();
  const rows = await db
    .select({
      productId: planChangeSnapshots.productId,
      kind: planChangeSnapshots.kind,
      phase: planChangeSnapshots.phase,
      dueAt: planChangeSnapshots.dueAt,
      attempts: planChangeSnapshots.attempts,
      lastError: planChangeSnapshots.lastError,
    })
    .from(planChangeSnapshots)
    .where(and(isNull(planChangeSnapshots.r2Key), lt(planChangeSnapshots.dueAt, cutoff)))
    .orderBy(asc(planChangeSnapshots.dueAt), asc(planChangeSnapshots.id));
  return {
    lines: rows.map(
      (r) =>
        `${r.productId} ${r.kind}/${r.phase} due ${r.dueAt}, ${r.attempts} attempts` +
        (r.lastError ? ` (${r.lastError.slice(0, 120)})` : ''),
    ),
  };
}

/** A termination refund not settled a day after it was written (AECI-1623). A `failed` or
 *  stranded `pending` row is money the vendor is owed. `manual` is the operator's to pay. */
export async function checkTerminationRefundUnsettled(db: Db, now: Date): Promise<CheckFinding> {
  const cutoff = new Date(now.getTime() - 86_400_000).toISOString();
  const rows = await db
    .select({
      id: vendors.id,
      slug: vendors.slug,
      name: vendors.companyName,
      status: vendorTerminationRefunds.status,
      refundCents: vendorTerminationRefunds.refundCents,
    })
    .from(vendorTerminationRefunds)
    .innerJoin(vendorSuspensions, eq(vendorSuspensions.id, vendorTerminationRefunds.suspensionId))
    .innerJoin(vendors, eq(vendors.id, vendorSuspensions.vendorId))
    .where(
      and(
        inArray(vendorTerminationRefunds.status, ['pending', 'failed']),
        lt(vendorTerminationRefunds.createdAt, cutoff),
      ),
    )
    .orderBy(textAsc(vendors.companyName), asc(vendorTerminationRefunds.id));
  return {
    lines: rows.map((r) => `${r.name} (${r.slug}) — ${r.status} refund of ${r.refundCents} cents`),
    links: rows.map((r) => adminVendorPath(r.id, 'billing')),
  };
}

/**
 * #14 — a retired integration that is not vendor-held (AECI-1010, widened by
 * AECI-1046).
 *
 * The owner retires only a claimed row, and an AECi admin retires only a vendor-held
 * row (claimed, or `origin = 'vendor'`), so `retired_at IS NOT NULL` implies
 * vendor-held. That cannot be a CHECK constraint: adding one to `integrations` makes
 * drizzle-kit recreate the table, and a recreate cascades away its claims and
 * attestations (`docs/migrations.md` §3.3a). So it is checked here. Until AECI-1046
 * the rule was "retired implies claimed"; the admin retire can reach a vendor-created
 * row whose claim an `owner` contest accept cleared, which is still behind the promote
 * fence.
 *
 * A finding means some writer other than the two retire routes set `retired_at`, or a
 * retired promote-seeded row lost its claim to an `owner` reassignment. Promote never
 * writes the column. The row is hidden from every public read, and no owner can
 * restore it, because nobody holds the claim. `error` severity: it is a row that has
 * fallen out of the catalogue with nobody able to bring it back. No seed writes
 * `retired_at`, so a clean environment reports zero. The id stays
 * `retired_integration_unclaimed` so the metric series continues.
 */
export async function checkRetiredIntegrationsUnclaimed(db: Db): Promise<CheckFinding> {
  const rows = await db
    .select({ id: integrations.id, name: integrations.name, retiredAt: integrations.retiredAt })
    .from(integrations)
    .where(
      and(
        isNotNull(integrations.retiredAt),
        isNull(integrations.claimedAt),
        ne(integrations.origin, 'vendor'),
      ),
    )
    .orderBy(asc(integrations.id));
  // AECI-1091: the same invariant on `connector_evidenced_pairs`, which the owner and
  // AECi retire since then. Both columns exist there from migration 0049 on.
  const pairs = await db
    .select({
      id: connectorEvidencedPairs.id,
      name: connectorEvidencedPairs.name,
      retiredAt: connectorEvidencedPairs.retiredAt,
    })
    .from(connectorEvidencedPairs)
    .where(
      and(
        isNotNull(connectorEvidencedPairs.retiredAt),
        isNull(connectorEvidencedPairs.claimedAt),
        ne(connectorEvidencedPairs.origin, 'vendor'),
      ),
    )
    .orderBy(asc(connectorEvidencedPairs.id));
  return {
    lines: [
      ...rows.map(
        (r) => `${r.name ?? '(unnamed)'} (${r.id}) retired ${r.retiredAt}, not vendor-held`,
      ),
      ...pairs.map(
        (r) =>
          `${r.name ?? '(unnamed)'} (${r.id}, connector_evidenced_pairs) retired ${r.retiredAt}, not vendor-held`,
      ),
    ],
  };
}

/**
 * An edge row whose `vetoed_at` disagrees with `sync_service_pair_vetoes` (AECI-2042).
 * The rule is key-wide: EVERY row on a veto's pair key (connector, A, B), in either
 * table, carries the earliest open veto on that key's `filed_at`, or NULL when none is
 * open. A pair row is on the key by its (connector, A, B); an `integrations` row by its
 * `powered_by_product_id` and its two endpoints in either order. The veto, withdraw and
 * lift batches keep every row on the key in step in the same batch, so any row here is
 * a write that bypassed them: a row with `vetoed_at` set and no veto in force on its key
 * is hidden for no reason, and a row with a veto in force on its key and `vetoed_at`
 * NULL is on the public site against an endpoint vendor's veto. That includes a second
 * row on a vetoed key beside the row the veto was filed on, and a row left on the key
 * after the vetoed row was deleted. A veto does not need a vendor-held row (an endpoint
 * vendor may veto an AECi-seeded pair), so this check, not
 * `retired_integration_unclaimed`, is its invariant.
 */
export async function checkVetoedAtMismatch(db: Db): Promise<CheckFinding> {
  const v = syncServicePairVetoes;
  // The earliest open veto on the row's own key, correlated on the outer row. An
  // `integrations` row with no connector matches no veto, so its expected value is NULL.
  const intExpected = sql<
    string | null
  >`(SELECT min(${v.filedAt}) FROM ${v} WHERE ${v.endedAt} IS NULL AND ${v.connectorProductId} = ${integrations.poweredByProductId} AND ${v.productAId} = min(${integrations.sourceProductId}, ${integrations.targetProductId}) AND ${v.productBId} = max(${integrations.sourceProductId}, ${integrations.targetProductId}))`;
  const pairExpected = sql<
    string | null
  >`(SELECT min(${v.filedAt}) FROM ${v} WHERE ${v.endedAt} IS NULL AND ${v.connectorProductId} = ${connectorEvidencedPairs.connectorProductId} AND ${v.productAId} = ${connectorEvidencedPairs.productAId} AND ${v.productBId} = ${connectorEvidencedPairs.productBId})`;
  const rows = await db
    .select({
      id: integrations.id,
      name: integrations.name,
      vetoedAt: integrations.vetoedAt,
      expected: intExpected,
    })
    .from(integrations)
    .where(sql`ifnull(${integrations.vetoedAt}, '') <> ifnull(${intExpected}, '')`)
    .orderBy(asc(integrations.id));
  const pairs = await db
    .select({
      id: connectorEvidencedPairs.id,
      name: connectorEvidencedPairs.name,
      vetoedAt: connectorEvidencedPairs.vetoedAt,
      expected: pairExpected,
    })
    .from(connectorEvidencedPairs)
    .where(sql`ifnull(${connectorEvidencedPairs.vetoedAt}, '') <> ifnull(${pairExpected}, '')`)
    .orderBy(asc(connectorEvidencedPairs.id));
  const line = (
    table: string,
    r: { id: string; name: string | null; vetoedAt: string | null; expected: string | null },
  ) => {
    const label = `${r.name ?? '(unnamed)'} (${r.id}${table})`;
    if (r.expected === null) {
      return `${label} is hidden as vetoed, but no veto is in force on its pair`;
    }
    if (r.vetoedAt === null) {
      return `${label} has a veto in force on its pair, but is on the public site`;
    }
    return `${label} carries vetoed_at ${r.vetoedAt}, but the earliest veto in force on its pair was filed ${r.expected}`;
  };
  return {
    lines: [
      ...rows.map((r) => line('', r)),
      ...pairs.map((r) => line(', connector_evidenced_pairs', r)),
    ],
  };
}

/**
 * #15 — a vendor-created integration nobody holds a claim on (AECI-1011).
 *
 * A vendor create is born claimed. Two paths clear `claimed_at`: an AECi admin accept
 * of an `owner` contest that reassigns the row to another vendor or to "neither"
 * (`planAcceptWrites` in `routes/admin-contests.ts`), and, since AECI-989, the admin
 * revoke of the owner's last seat (`planVendorHandback` in `lib/vendor-handback.ts`). For a promote-seeded
 * row that is fine: promote writes it again. A vendor-created row stays behind the
 * promote fence with or without a claim (the fence keys on `origin = 'vendor'` too,
 * AECI-1011), and it has no upstream record anyway, so promote never writes it. Until
 * the new owner claims it, nobody can edit it, and only an AECi admin can retire it (AECI-1046). `warn`, not `error`: the row is still public and correct as it stands,
 * and the fix is a claim by the new owner, or a `REVIEW - ` issue when the accept said
 * "neither". No seed writes `origin = 'vendor'`, so a clean environment reports zero.
 */
export async function checkVendorIntegrationsUnclaimed(db: Db): Promise<CheckFinding> {
  const rows = await db
    .select({
      id: integrations.id,
      name: integrations.name,
      builtByVendorId: integrations.builtByVendorId,
    })
    .from(integrations)
    .where(and(eq(integrations.origin, 'vendor'), isNull(integrations.claimedAt)))
    .orderBy(asc(integrations.id));
  return {
    lines: rows.map(
      (r) =>
        `${r.name ?? '(unnamed)'} (${r.id}) vendor-created, unclaimed, owner ${r.builtByVendorId ?? 'none'}`,
    ),
  };
}

/**
 * #12 — arrival network-metadata coverage over the last 24 h (AECI-868).
 *
 * The one check in this suite that watches the telemetry pipeline rather than the
 * catalog. Fails when full-document arrivals exist and fewer than
 * {@link ARRIVAL_CF_COVERAGE_MIN} of them carry a `cf_asn`; passes when there were
 * no arrivals at all, because an empty night is not a defect.
 *
 * ⚠️ Its `count` is **1 when tripped, not a row count** — unlike every other check
 * here, whose `count` is "how many offending rows". One summary line is the point:
 * the finding is a *ratio*, and emitting a line per NULL row would put thousands of
 * identical lines in the digest and set the `aeci.data_quality.check` gauge to a
 * number that tracks traffic volume rather than severity. The numbers live in the
 * line and the note, where they are read, not in the gauge, where they would be
 * misinterpreted.
 *
 * Severity is `error` in {@link CHECKS}: a warn would land in the digest's clean-ish
 * tail, and the defect it guards ran four days on production while every figure
 * built on it kept rendering.
 */
export async function checkArrivalCfCoverage(db: Db, now: Date): Promise<CheckFinding> {
  const endIso = now.toISOString();
  const startIso = new Date(now.getTime() - DAY_MS).toISOString();
  const { arrivals, arrivalsWithAsn, coverage } = await readArrivalCfCoverage(db, startIso, endIso);

  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
  if (arrivals === 0) {
    return { lines: [], note: 'no full-document arrivals in the last 24h — nothing to measure' };
  }
  const observed = `${arrivalsWithAsn}/${arrivals} arrivals carry cf_asn (${pct(coverage)}, floor ${pct(ARRIVAL_CF_COVERAGE_MIN)})`;
  if (coverage >= ARRIVAL_CF_COVERAGE_MIN) return { lines: [], note: observed };
  return {
    lines: [
      `${arrivals - arrivalsWithAsn} of ${arrivals} full-document arrivals have a NULL cf_asn — ` +
        `coverage ${pct(coverage)} is below the ${pct(ARRIVAL_CF_COVERAGE_MIN)} floor. ` +
        `The SSR arrival write lost request.cf; check the cache gateway's cf merge (AECI-868).`,
    ],
    note: observed,
  };
}

/**
 * Lead-capture network-metadata coverage over the last 30 days (AECI-876), last
 * in digest order.
 *
 * Deliberately not given a `#N` label: the numbering in the comments above is
 * addition order, not registry order, and `#13` is already taken by
 * `checkTaxonomyMissingDescription` even though that one runs second.
 *
 * The second check here that watches the telemetry pipeline rather than the
 * catalog, and the sibling of {@link checkArrivalCfCoverage} on the *other* path
 * Cloudflare context travels.
 *
 * ─── What it measures ──────────────────────────────────────────────────────
 *
 * `POST /api/subscribe` stores seven CF fields on `mailing_list`. They do not
 * come from the request body — the browser cannot read `request.cf` — but from
 * the trusted `LANDING_CF_HEADERS` the SSR Worker sets in
 * `withForwardedLandingCf` (`apps/web/src/server-runtime.ts`) and the API parses
 * back in `readLandingCfFromHeaders` (`routes/landing-forms.ts`). If that hop
 * stops carrying them, every field on every new row goes NULL, nothing errors,
 * and the signup count stays normal. Exactly the AECI-868 defect class, on a
 * path nothing was watching.
 *
 * ─── Scope decisions ───────────────────────────────────────────────────────
 *
 * - **`mailing_list.asn` is the only probe, and that is sufficient for both
 *   tables.** `feedback` stores no `asn` / `as_organization` / `metro_code`
 *   column at all, so it cannot exhibit the failure — but both tables are filled
 *   from the *same* `readLandingCfFromHeaders` call on the same hop, so a break
 *   NULLs them together. A second probe over `feedback.country` would add a
 *   second tiny denominator and no detection power. `asn` is an integer, so
 *   "present" is unambiguous — the same reason `cf_asn` is the arrival probe.
 * - **No population filter.** A signup is a signup. This asks about the
 *   pipeline, not the audience.
 * - **Read-only, and unaudited.** `mailing_list` is log-class under ADR 0022
 *   (exemption EX-002 lists `routes/landing-forms.ts`), and this is a `SELECT`.
 *
 * ─── Two ways it differs from the arrival check, both deliberate ────────────
 *
 * - **Severity `warn`, not `error`.** The arrival check is `error` because a
 *   failing day invalidates every traffic figure on the dashboard — the ASN is
 *   an input to `DATACENTER_ASNS`, both swarm groupings and the visitor
 *   definition. `mailing_list.asn` has one reader — the `/admin/audience` ASN
 *   breakdown (`audienceAsnBreakdown`, `lib/admin-audience.ts`), a descriptive
 *   split that no other figure is built on. A failure here is a lost attribute,
 *   not an invalidated number, and `warn` routes it to the
 *   dashboard and the digest rather than to an alert
 *   (`POST_LAUNCH_MONITORING.md` §1 row 1). It still shows as *failing* on
 *   `GET /api/admin/system`, which is what AECI-876 asked for: `admin-status.ts`
 *   keys "failing" on `count > 0`, not on severity.
 * - **Thirty days and a minimum denominator**, per
 *   {@link LANDING_CF_COVERAGE_MIN} and {@link LANDING_CF_COVERAGE_MIN_ROWS}.
 *   **The consequence is honest latency: this cannot detect a break "within a
 *   day".** At a few signups a day a total loss takes roughly three to five days
 *   to pull the window under the floor. A ratio needs a denominator, and there is
 *   no threshold that gives both low-volume stability and same-day detection.
 *
 * ⚠️ Like the arrival check, its `count` is **1 when tripped, not a row count**.
 * The finding is a ratio; a per-row line would set the `aeci.data_quality.check`
 * gauge to a number that tracks signup volume instead of severity.
 */
export async function checkLandingCfCoverage(db: Db, now: Date): Promise<CheckFinding> {
  const startIso = new Date(now.getTime() - LANDING_CF_WINDOW_DAYS * DAY_MS).toISOString();
  const endIso = now.toISOString();

  // One SELECT with a conditional SUM rather than two queries, matching
  // `readArrivalCfCoverage`: a single scan guarantees the numerator can never be
  // measured against a denominator read at a different instant.
  const [row] = await db
    .select({
      signups: count(),
      // SUM over zero rows is NULL in SQLite, so this is coerced below rather
      // than trusted.
      signupsWithAsn: sql<
        number | null
      >`sum(case when ${mailingList.asn} is not null then 1 else 0 end)`,
    })
    .from(mailingList)
    .where(and(gte(mailingList.createdAt, startIso), lt(mailingList.createdAt, endIso)));

  const signups = Number(row?.signups ?? 0);
  const signupsWithAsn = Number(row?.signupsWithAsn ?? 0);

  if (signups < LANDING_CF_COVERAGE_MIN_ROWS) {
    return {
      lines: [],
      note:
        `${signups} signups in the last ${LANDING_CF_WINDOW_DAYS}d, below the ` +
        `${LANDING_CF_COVERAGE_MIN_ROWS}-row minimum — nothing to measure`,
    };
  }

  const coverage = signupsWithAsn / signups;
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
  const observed =
    `${signupsWithAsn}/${signups} signups carry an asn ` +
    `(${pct(coverage)}, floor ${pct(LANDING_CF_COVERAGE_MIN)}, ${LANDING_CF_WINDOW_DAYS}d)`;
  if (coverage >= LANDING_CF_COVERAGE_MIN) return { lines: [], note: observed };

  return {
    lines: [
      `${signups - signupsWithAsn} of ${signups} mailing_list signups in the last ` +
        `${LANDING_CF_WINDOW_DAYS}d have a NULL asn — coverage ${pct(coverage)} is below the ` +
        `${pct(LANDING_CF_COVERAGE_MIN)} floor. The landing write lost request.cf; check ` +
        `withForwardedLandingCf on the SSR /api/* passthrough (AECI-876). This path is a POST, ` +
        `so the AECI-868 cache-gateway cf override is NOT the cause.`,
    ],
    note: observed,
  };
}

/**
 * `browser_evidence_coverage` (AECI-1715, epic AECI-1711): the share of yesterday's
 * Turnstile-pass arrivals that carry a browser report.
 *
 * The third check here that watches the telemetry pipeline rather than the catalog.
 *
 * ─── What it measures ──────────────────────────────────────────────────────
 *
 * An `ssr-arrival` row starts with `browser_evidence` NULL. The browser upgrades it to
 * `ran` or `interacted` with `POST /api/page-views/browser-evidence`, matched on the
 * page load's `cf_ray` (AECI-1713). If that report path breaks, every arrival stays
 * NULL, nothing errors, and the human floor reads zero.
 *
 * **The denominator is Turnstile-pass arrivals**, because a `pass` verdict proves our
 * page script ran in that page load. Every row in it should have reported, so a gap is
 * the report path, not the visitors. Crawlers that never run the script never reach
 * the denominator, which is why the raw arrival count would be the wrong base.
 *
 * Rows that could not report by design are out of both numbers: a privacy-signal row
 * (DNT or GPC, the column is never collected) and a held-region row
 * (`isHeldRegionCountry`, which also holds an unknown country). Those are "not
 * collected", never "no report arrived" (AECI-1711).
 *
 * ─── Scope decisions ───────────────────────────────────────────────────────
 *
 * - **The previous UTC day**, `[00:00, 24:00)`, not the last 24 h, so the reading names
 *   one calendar day and matches the day the human floor will be reported for.
 * - **Grouped by country, filtered in code.** One SELECT groups the population by
 *   `cf_country`, and `isHeldRegionCountry` drops held groups. That keeps the hold rule
 *   in one place (`@aeci/shared`) and binds no country list, so D1's bound-parameter
 *   limit never applies. A day has at most a few hundred country groups.
 * - **Not applicable when capture is off** (`browserEvidenceEnabled` false): the check
 *   reports `skipped`, not a pass. The tier says so explicitly with
 *   `BROWSER_EVIDENCE_ENABLED` rather than the check inferring it from recent rows,
 *   because an inference goes silent exactly when capture breaks entirely.
 * - **Read-only, and unaudited.** `page_views` is log-class under ADR 0022, and this is
 *   a `SELECT`.
 *
 * Severity is `warn`: a failing day loses evidence the floor is built on, but no
 * catalog row is wrong and no visitor sees anything. Its `count` is 1 when tripped, not
 * a row count, for the reason {@link checkArrivalCfCoverage} gives.
 */
export async function checkBrowserEvidenceCoverage(
  db: Db,
  now: Date,
  captureEnabled: boolean,
): Promise<CheckFinding> {
  if (!captureEnabled) {
    return {
      lines: [],
      skipped: true,
      note: 'skipped — BROWSER_EVIDENCE_ENABLED is not "true" on this tier, so no browser report is captured',
    };
  }

  const dayEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dayStart = new Date(dayEnd.getTime() - DAY_MS);
  const day = dayStart.toISOString().slice(0, 10);

  // One grouped scan, so the numerator and the denominator come from the same read.
  const groups = await db
    .select({
      country: pageViews.cfCountry,
      arrivals: count(),
      // SUM over zero rows is NULL in SQLite; a group always has a row, but coerce anyway.
      withEvidence: sql<number | null>`sum(case when ${inArray(
        pageViews.browserEvidence,
        BROWSER_EVIDENCE_VALUES,
      )} then 1 else 0 end)`,
    })
    .from(pageViews)
    .where(
      and(
        eq(pageViews.writerProvenance, PAGE_VIEW_WRITERS.ssrArrival),
        eq(pageViews.turnstileVerdict, 'pass'),
        eq(pageViews.privacySignal, false),
        gte(pageViews.createdAt, dayStart.toISOString()),
        lt(pageViews.createdAt, dayEnd.toISOString()),
      ),
    )
    .groupBy(pageViews.cfCountry);

  let arrivals = 0;
  let withEvidence = 0;
  for (const g of groups) {
    if (isHeldRegionCountry(g.country)) continue;
    arrivals += Number(g.arrivals ?? 0);
    withEvidence += Number(g.withEvidence ?? 0);
  }

  if (arrivals < BROWSER_EVIDENCE_COVERAGE_MIN_ROWS) {
    return {
      lines: [],
      note:
        `${arrivals} Turnstile-pass arrivals on ${day}, below the ` +
        `${BROWSER_EVIDENCE_COVERAGE_MIN_ROWS}-row minimum — nothing to measure`,
    };
  }

  const coverage = withEvidence / arrivals;
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
  const observed =
    `${withEvidence}/${arrivals} Turnstile-pass arrivals on ${day} carry a browser report ` +
    `(${pct(coverage)}, floor ${pct(BROWSER_EVIDENCE_COVERAGE_MIN)})`;
  if (coverage >= BROWSER_EVIDENCE_COVERAGE_MIN) return { lines: [], note: observed };

  return {
    lines: [
      `Only ${pct(coverage)} of Turnstile-pass arrivals on ${day} carried a browser report ` +
        `(${withEvidence} of ${arrivals}), below the ${pct(BROWSER_EVIDENCE_COVERAGE_MIN)} floor. ` +
        `See "Browser evidence coverage" in docs/runbooks/alerts.md.`,
    ],
    note: observed,
  };
}

/** Closed UTC days with no AI crawler row before `ai_crawler_rows_absent` fails (AECI-762). */
export const AI_CRAWLER_QUIET_DAYS = 3;

/**
 * `ai_crawler_rows_absent` (AECI-762, `VENDOR_PERFORMANCE_SPEC.md` §2.3 rule 4): no
 * `page_views` row from an AI crawler in the last {@link AI_CRAWLER_QUIET_DAYS} closed
 * UTC days, on a tier that has recorded one before.
 *
 * The fourth check here that watches the telemetry pipeline rather than the catalog.
 *
 * ─── Why it exists ─────────────────────────────────────────────────────────
 *
 * AI crawlers reach us only while the zone's bot settings allow them
 * (`waf-rate-limits.md` §3b). Until AECI-800 (2026-09-09) they were blocked, and every
 * one of them wrote no row. If the settings flip again, the crawl counts on the vendor
 * Performance page and the admin crawler table go to zero with no error. Production
 * sees AI crawler rows every day, so three silent days is not a quiet spell.
 *
 * ─── Scope decisions ───────────────────────────────────────────────────────
 *
 * - **Labels, not `bot_purpose`.** It counts `is_bot = 1` rows whose `bot_name` is in
 *   `AI_CRAWLER_LABELS`, retired labels included. That reads the same before and
 *   after the AECI-762 split, and needs no backfill.
 * - **Only a tier that has seen one.** With no AI crawler row before the window, the
 *   check reports "nothing to measure" and passes. Staging and demo sit behind
 *   Cloudflare Access, so crawlers never reach them, and a fresh database is clean.
 *   A tier that once had rows and lost them keeps failing until they come back.
 * - **Two existence reads, each stopping at its first row.** The window read binds
 *   `is_bot`, so it runs on `page_views_bot_idx` `(is_bot, created_at)` and reads at
 *   most three days of bot rows. The history read spells `is_bot = 1` and
 *   `concrete_path IS NOT NULL` as literals, like `readLastFetchByPath` in
 *   `seo-queue.ts`, so it can use the partial `page_views_crawl_path_idx`. Every AI
 *   crawler row is newer than AECI-585, so the `concrete_path` condition drops none.
 *   Neither read counts rows: a count over the crawl index would walk every AI
 *   crawler row in the 400-day table each night.
 * - **Read-only, and unaudited.** `page_views` is log-class under ADR 0022.
 *
 * Severity is `warn`: the crawl panel goes quiet, but no catalog row is wrong and no
 * visitor sees anything. Its `count` is 1 when tripped, for the reason
 * {@link checkArrivalCfCoverage} gives.
 */
export async function checkAiCrawlerRowsAbsent(db: Db, now: Date): Promise<CheckFinding> {
  const windowEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const windowStart = new Date(windowEnd.getTime() - AI_CRAWLER_QUIET_DAYS * DAY_MS);
  const first = windowStart.toISOString().slice(0, 10);
  const last = new Date(windowEnd.getTime() - DAY_MS).toISOString().slice(0, 10);
  const isAiCrawler = inArray(pageViews.botName, AI_CRAWLER_LABELS);

  // `(is_bot, created_at)`: reads the window's bot rows in time order, stops at the first.
  const [inWindow] = await db
    .select({ seen: sql<number>`1` })
    .from(pageViews)
    .where(
      and(
        eq(pageViews.isBot, true),
        isAiCrawler,
        gte(pageViews.createdAt, windowStart.toISOString()),
        lt(pageViews.createdAt, windowEnd.toISOString()),
      ),
    )
    .limit(1);
  if (inWindow) {
    return { lines: [], note: `AI crawler rows present from ${first} to ${last}` };
  }

  // The crawl-path index, which holds only bot rows with a path. Within a label and
  // path it is in time order, so the first entry it reaches is the oldest.
  const [before] = await db
    .select({ seen: sql<number>`1` })
    .from(pageViews)
    .where(
      and(
        sql`${pageViews.isBot} = 1`,
        sql`${pageViews.concretePath} IS NOT NULL`,
        isAiCrawler,
        lt(pageViews.createdAt, windowStart.toISOString()),
      ),
    )
    .limit(1);
  if (!before) {
    return {
      lines: [],
      note: 'no AI crawler row has ever been recorded on this tier — nothing to measure',
    };
  }

  return {
    lines: [
      `No AI crawler wrote a page_views row from ${first} to ${last} ` +
        `(${AI_CRAWLER_QUIET_DAYS} days), though this tier has recorded them before. ` +
        `The edge has most likely started blocking AI crawlers. ` +
        `See "AI crawler rows absent" in docs/runbooks/alerts.md.`,
    ],
    note: `0 AI crawler rows from ${first} to ${last}`,
  };
}

/**
 * Vendors the review app does not know (AECI-1418, ruled 2026-10-20). Counts vendors
 * whose LATEST ownership delivery (`ownership_sync_deliveries`, highest id) ended
 * `permanent` with HTTP 404: the receiver answered "unknown vendor"
 * (`REVIEW_APP_PROMOTE_API.md` §4d), so the review app is not treating that vendor's
 * records as owned. A later `delivered` or `stale` row clears it. `warn`: it is a
 * mapping gap between the two systems, not a broken page. Its fix is in the review app
 * (its stored `supabase_vendor_id`) or a re-send once that is fixed
 * (`ops:backfill-ownership-sync --vendor`).
 */
export async function checkOwnershipSyncUnknownVendor(db: Db): Promise<CheckFinding> {
  const latest = db
    .select({ id: sql<number>`max(${ownershipSyncDeliveries.id})`.as('latest_id') })
    .from(ownershipSyncDeliveries)
    .groupBy(ownershipSyncDeliveries.vendorId)
    .as('latest');
  const rows = await db
    .select({
      vendorId: ownershipSyncDeliveries.vendorId,
      createdAt: ownershipSyncDeliveries.createdAt,
    })
    .from(ownershipSyncDeliveries)
    .innerJoin(latest, eq(latest.id, ownershipSyncDeliveries.id))
    .where(
      and(
        eq(ownershipSyncDeliveries.outcome, 'permanent'),
        eq(ownershipSyncDeliveries.httpStatus, 404),
      ),
    )
    .orderBy(asc(ownershipSyncDeliveries.vendorId));
  return {
    lines: rows.map(
      (r) => `vendor ${r.vendorId}: the review app answered 404 (unknown vendor) at ${r.createdAt}`,
    ),
    links: rows.map((r) => adminVendorPath(r.vendorId)),
  };
}

/**
 * The review app's mirror of each owned vendor, against what we would send it now
 * (AECI-1455, epic AECI-1413). For every vendor with `owned_at` set it builds the v2
 * ownership record, then asks the review app for the hash of the last v2 record it
 * accepted (`GET {REVIEW_APP_OWNERSHIP_URL}/vendors?ids=…`, at most
 * {@link OWNERSHIP_VERSIONS_MAX_IDS} ids a call, the same bearer token as the PUT). One
 * line per vendor that is missing on the review side, holds only a v1 record, holds
 * a different hash, or holds the same hash with `skipped > 0` (`partial`, AECI-1488:
 * the receiver accepted the record but did not apply every part of it; an absent
 * `skipped` reads as 0). A vendor whose own build throws is a `build_failed` line: the
 * builder throws when a stored value fails the v2 content schema, and the queue
 * consumer is retrying and then dropping that vendor too.
 *
 * It compares hashes, not `updated_at` against the version: `updated_at` moves on
 * writes that are not mirrored (a `verified` flip, a count recompute), so a timestamp
 * comparison would page as false drift every day.
 *
 * When `deps.resend` is wired (the cron only), it then re-sends the stale vendors
 * (`resendDrifted`, AECI-1651) and says so in the note.
 *
 * Skipped when the receiver URL or token is unset, or the tier still sends v1
 * (`REVIEW_APP_MIRROR_SCHEMA` is not `"2"`): a v1 tier has no hash to compare. Only a
 * review-side failure (network, timeout, non-2xx, a body that fails the schema) throws,
 * so the orchestrator reports the check errored rather than clean.
 */
export async function checkReviewMirrorDrift(
  db: Db,
  deps?: ReviewMirrorDriftDeps,
): Promise<CheckFinding> {
  if (!deps) {
    return { lines: [], skipped: true, note: 'skipped — mirror drift check not wired' };
  }
  const url = deps.env.REVIEW_APP_OWNERSHIP_URL?.trim();
  const token = deps.env.REVIEW_APP_OWNERSHIP_TOKEN?.trim();
  if (!url) {
    return { lines: [], skipped: true, note: 'skipped — REVIEW_APP_OWNERSHIP_URL unset' };
  }
  if (!token) {
    return { lines: [], skipped: true, note: 'skipped — REVIEW_APP_OWNERSHIP_TOKEN unset' };
  }
  if (mirrorSchemaVersion(deps.env) !== 2) {
    return { lines: [], skipped: true, note: 'skipped — REVIEW_APP_MIRROR_SCHEMA is not "2"' };
  }

  const owned = await db
    .select({ id: vendors.id })
    .from(vendors)
    .where(isNotNull(vendors.ownedAt))
    .orderBy(asc(vendors.id));

  // Build every record first. A vendor whose build throws (a stored value that fails
  // the v2 content schema, or a failed read) is a `build_failed` line, not an errored
  // check: one bad vendor must not blind the check for every other vendor.
  const built = await mapWithConcurrency(owned, WORKER_CONNECTION_LIMIT, (v) =>
    deps.buildRecord(db, v.id),
  );
  const expected = new Map<string, string>();
  const buildFailed: string[] = [];
  built.forEach((result, i) => {
    const vendorId = owned[i]!.id;
    if (result.status === 'rejected') {
      const reason: unknown = result.reason;
      const message = reason instanceof Error ? reason.message : String(reason);
      buildFailed.push(`vendor ${vendorId}: build_failed (${truncate(message)})`);
      return;
    }
    // `null`: the vendor row vanished between the two reads, so there is nothing to compare.
    if (result.value) expected.set(vendorId, result.value.recordHash);
  });
  const ids = [...expected.keys()];
  if (ids.length === 0) {
    return {
      lines: buildFailed,
      note: owned.length === 0 ? 'no owned vendors' : 'no record built',
    };
  }

  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += OWNERSHIP_VERSIONS_MAX_IDS) {
    chunks.push(ids.slice(i, i + OWNERSHIP_VERSIONS_MAX_IDS));
  }
  const doFetch = deps.fetchImpl ?? fetch;
  const reads = await mapWithConcurrency(chunks, WORKER_CONNECTION_LIMIT, async (chunk) => {
    const res = await doFetch(ownershipVersionsUrl(url, chunk), {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(OWNERSHIP_SYNC_TIMEOUT_MS),
    });
    if (!res.ok) {
      discardResponseBody(res);
      throw new Error(`HTTP ${res.status}`);
    }
    return OwnershipVersionsResponseSchema.parse(await res.json()).vendors;
  });

  const held = new Map<string, OwnershipVersionEntry>();
  for (const read of reads) {
    if (read.status === 'rejected') {
      const reason: unknown = read.reason;
      const name = reason instanceof Error ? reason.name : '';
      throw new Error(
        name === 'TimeoutError' || name === 'AbortError'
          ? `review app versions read timed out after ${OWNERSHIP_SYNC_TIMEOUT_MS} ms`
          : `review app versions read failed: ${reason instanceof Error ? reason.message : String(reason)}`,
        { cause: reason },
      );
    }
    for (const entry of read.value) held.set(entry.vendorId, entry);
  }

  const lines: string[] = [...buildFailed];
  // The two outcomes a re-send can repair: the review side holds an older record.
  const repairable = new Map<string, string>();
  for (const [vendorId, hash] of expected) {
    const entry = held.get(vendorId);
    if (!entry) {
      lines.push(`vendor ${vendorId}: missing on the review side`);
    } else if (!entry.recordHash) {
      repairable.set(vendorId, hash);
      lines.push(
        `vendor ${vendorId}: the review side holds no v2 record (version ${entry.version})`,
      );
    } else if (entry.recordHash !== hash) {
      repairable.set(vendorId, hash);
      lines.push(
        `vendor ${vendorId}: hash differs (review version ${entry.version} holds ` +
          `${entry.recordHash.slice(0, 12)}, live builds ${hash.slice(0, 12)})`,
      );
    } else if ((entry.skipped ?? 0) > 0) {
      // AECI-1488: the receiver accepted this exact record but did not apply every part
      // of it. Absent `skipped` is a receiver that predates the field and reads as 0.
      lines.push(
        `vendor ${vendorId}: partial (hash matches, the review side skipped ` +
          `${entry.skipped} part(s) of version ${entry.version})`,
      );
    }
  }
  const note = `compared ${ids.length} owned vendor(s) in ${chunks.length} read(s)`;
  const repair = deps.resend ? await resendDrifted(db, repairable, deps.resend) : '';
  return { lines, note: repair ? `${note}; ${repair}` : note };
}

/**
 * The drift repair (AECI-1651). A change to the record's shape moves every owned
 * vendor's hash, and the review side keeps the old one until a re-send. So the cron
 * re-sends each vendor whose review copy is stale (`hash differs`, or no v2 record).
 * The check still reports today's drift; the next day's run reads 0.
 *
 * The loop guard: a vendor is not re-sent when the ledger shows this exact hash was
 * already `delivered`. The receiver then took the record and still holds another hash,
 * so sending it again changes nothing, and the line stays until someone looks. A
 * delivery that failed is retried on the next day's run, so a vendor is re-sent at most
 * once a day. `missing`, `partial` and `build_failed` are never re-sent: a send cannot
 * fix them (the receiver answers 404, already holds this hash, or there is no record).
 *
 * Returns the clause for the check's note, or `''` when nothing was repairable.
 */
async function resendDrifted(
  db: Db,
  repairable: ReadonlyMap<string, string>,
  resend: (vendorIds: readonly string[]) => Promise<void>,
): Promise<string> {
  if (repairable.size === 0) return '';
  const vendorIds = [...repairable.keys()];
  const alreadyDelivered = new Set<string>();
  for (let i = 0; i < vendorIds.length; i += RESEND_LEDGER_CHUNK) {
    const rows = await db
      .selectDistinct({
        vendorId: ownershipSyncDeliveries.vendorId,
        recordHash: ownershipSyncDeliveries.recordHash,
      })
      .from(ownershipSyncDeliveries)
      .where(
        and(
          inArray(ownershipSyncDeliveries.vendorId, vendorIds.slice(i, i + RESEND_LEDGER_CHUNK)),
          eq(ownershipSyncDeliveries.outcome, 'delivered'),
          isNotNull(ownershipSyncDeliveries.recordHash),
        ),
      );
    for (const row of rows) {
      if (row.recordHash === repairable.get(row.vendorId)) alreadyDelivered.add(row.vendorId);
    }
  }
  const toSend = vendorIds.filter((id) => !alreadyDelivered.has(id));
  if (toSend.length > 0) {
    try {
      await resend(toSend);
    } catch {
      // `enqueueOwnershipSync` never throws; a test double might. The lines still report.
    }
  }
  const held = alreadyDelivered.size;
  return (
    `re-sent ${toSend.length} vendor(s) to repair` +
    (held > 0 ? `, ${held} not re-sent (this hash was already delivered)` : '')
  );
}

/** Longest build error kept on a `build_failed` line; a Zod message can run long. */
const BUILD_ERROR_MAX = 200;

function truncate(message: string): string {
  return message.length > BUILD_ERROR_MAX ? `${message.slice(0, BUILD_ERROR_MAX)}…` : message;
}

/** How far ahead `legal_agreement_unpublished` looks (AECI-1689). */
export const LEGAL_UNPUBLISHED_WARN_DAYS = 30;

/**
 * `legal_agreement_unpublished` (AECI-1689): an upcoming Vendor Terms, Managed plan
 * agreement or (AECI-1637) Terms of Service or Privacy Policy version whose effective moment is 30 days away or less, or already past, and
 * that has no `legal_versions` row. Unpublished, it never becomes the version in force
 * (`legalAgreementVersionInForce`), so the page keeps "takes effect on <date>" past the
 * date, and for a later version the 30-day notice can no longer be given in time. Publish
 * it, or move the date. A document's first version (AECI-2478) may still be published up
 * to its moment: it needs only a future date. `warn`: nothing false is stamped, and a seeded database has no upcoming entry, so
 * it is clean. Reads nothing while no entry is in the window.
 */
export async function checkLegalAgreementUnpublished(
  db: Db,
  now: Date,
  maps: LegalInForceMaps = LEGAL_IN_FORCE_MAPS,
): Promise<CheckFinding> {
  const horizon = now.getTime() + LEGAL_UNPUBLISHED_WARN_DAYS * DAY_MS;
  const due = legalPublishableUpcoming(maps).flatMap(({ document, upcoming }) => {
    const at = legalEffectiveAtMs(upcoming.effectiveOn);
    return Number.isFinite(at) && at <= horizon ? [{ document, upcoming, at }] : [];
  });
  if (due.length === 0) return { lines: [] };
  const rows = await db
    .select({ document: legalVersions.document, version: legalVersions.version })
    .from(legalVersions)
    .where(
      inArray(
        legalVersions.document,
        due.map((d) => d.document),
      ),
    );
  const lines = due
    .filter(
      ({ document, upcoming }) =>
        !rows.some((r) => r.document === document && r.version === upcoming.version),
    )
    .map(({ document, upcoming, at }) => {
      const days = Math.ceil((at - now.getTime()) / DAY_MS);
      const when =
        days > 0 ? `takes effect in ${days} day${days === 1 ? '' : 's'}` : 'its moment has passed';
      return `${document} ${upcoming.version} (${upcoming.effectiveOn}) ${when} and is not published: it will not switch. Publish it on /admin/legal or move the date.`;
    });
  return { lines, links: lines.map(() => '/admin/legal') };
}

/**
 * `legal_agreement_date_moved` (AECI-1689 review): a published Vendor Terms, Managed plan
 * agreement, Terms of Service or Privacy Policy row (the last two since AECI-1637) for the
 * upcoming version whose effective moment is not the upcoming
 * entry's, because the date was moved after the publish. The row is in force nowhere
 * (`legalPublishedRowMismatched`): the page never switches, no stamp moves, the acceptance
 * screen asks nothing. Move the entry back to the published date, or make the new date a
 * new version. `warn`, and a seeded database has no upcoming entry, so it is clean.
 */
export async function checkLegalAgreementDateMoved(
  db: Db,
  maps: LegalInForceMaps = LEGAL_IN_FORCE_MAPS,
): Promise<CheckFinding> {
  const entries = legalPublishableUpcoming(maps);
  if (entries.length === 0) return { lines: [] };
  const rows = await db
    .select({
      document: legalVersions.document,
      version: legalVersions.version,
      effectiveAt: legalVersions.effectiveAt,
    })
    .from(legalVersions)
    .where(
      inArray(
        legalVersions.document,
        entries.map((e) => e.document),
      ),
    );
  const lines = rows
    .filter((r) => legalPublishedRowMismatched(r, maps))
    .map((r) => {
      const entry = entries.find((e) => e.document === r.document)!;
      const published = new Date(r.effectiveAt).toISOString().slice(0, 10);
      return `${r.document} ${r.version} was published for ${published} but the upcoming entry says ${entry.upcoming.effectiveOn}: it will not take effect. Move the entry back, or make the new date a new version.`;
    });
  return { lines, links: lines.map(() => '/admin/legal') };
}

/**
 * `acceptance_without_retention_date` (AECI-1914, rulings 48 and 50): agreement
 * acceptances and license grants the legal retention prune can never date, so would keep
 * forever. Ruling 50 makes it a count at warning severity: the number of acceptance rows
 * plus the number of grant rows whose vendor has no `vendors` row and no `vendor.deleted`
 * audit row (`VENDOR_DELETED_ACTION`), the record arm D of `lib/legal-retention-prune.ts`
 * dates the six years from. It names no vendor id: one summary line, and the gauge reads
 * the row count. Only `lib/retract-vendor.ts` deletes a vendor, and it writes that
 * row in the same batch, so a finding is a hand delete or an audit row lost another way.
 * The fix is an ops script that writes the missing `vendor.deleted` row with the best
 * known deletion date, never a migration.
 *
 * AECI-1718 adds Terms of Service acceptances (`terms_acceptances`) whose profile row is gone
 * with no `account.deleted` audit row (`ACCOUNT_DELETED_ACTION`), the record the Terms part
 * of the prune dates the six years from (Chris's ruling 2 of 2026-11-19). Only
 * `DELETE /api/account` deletes a profile, and it writes that row in the same batch, so a
 * finding is again a hand delete. The fix is an ops script that writes the missing
 * `account.deleted` row with the best known deletion date.
 *
 * The note counts NULL-vendor claim acceptances whose claim was approved (`resolved`). The
 * approval batch links the vendor (`linkClaimAcceptanceStatements`), so such a row is a
 * linking defect. Arm B keeps it, because only a rejected claim dates it. `warn`, and a
 * seeded database is clean: the seed deletes no vendor and links every approved claim.
 */
export async function checkAcceptanceWithoutRetentionDate(db: Db): Promise<CheckFinding> {
  const undated = (
    vendorId: SQL,
  ) => sql`NOT EXISTS (SELECT 1 FROM "vendors" "rd_v" WHERE "rd_v"."id" = ${vendorId})
    AND NOT EXISTS (
      SELECT 1 FROM "audit_log" "rd_a"
      WHERE "rd_a"."entity_type" = 'vendor'
        AND "rd_a"."entity_id" = ${vendorId}
        AND "rd_a"."action" = ${VENDOR_DELETED_ACTION}
    )`;
  const [row] = await db.all<{ acceptances: number; grants: number; terms: number }>(sql`
    SELECT
      (SELECT count(*) FROM "agreement_acceptances" "rd_x"
       WHERE "rd_x"."vendor_id" IS NOT NULL AND ${undated(sql`"rd_x"."vendor_id"`)}) AS "acceptances",
      (SELECT count(*) FROM "license_grants" "rd_g"
       WHERE ${undated(sql`"rd_g"."vendor_id"`)}) AS "grants",
      (SELECT count(*) FROM "terms_acceptances" "rd_t"
       WHERE NOT EXISTS (SELECT 1 FROM "profiles" "rd_p" WHERE "rd_p"."id" = "rd_t"."profile_id")
         AND NOT EXISTS (
           SELECT 1 FROM "audit_log" "rd_ta"
           WHERE "rd_ta"."entity_type" = 'profile'
             AND "rd_ta"."entity_id" = "rd_t"."profile_id"
             AND "rd_ta"."action" = ${ACCOUNT_DELETED_ACTION}
         )) AS "terms"
  `);
  const acceptances = Number(row?.acceptances ?? 0);
  const grants = Number(row?.grants ?? 0);
  const terms = Number(row?.terms ?? 0);
  const count = acceptances + grants + terms;
  const [unlinked] = await db.all<{ n: number }>(sql`
    SELECT count(*) AS "n" FROM "agreement_acceptances" "ul_a"
    JOIN "vendor_requests" "ul_r" ON "ul_r"."id" = "ul_a"."vendor_request_id"
    WHERE "ul_a"."vendor_id" IS NULL
      AND "ul_a"."billing_account_id" IS NULL
      AND "ul_r"."kind" = 'claim'
      AND "ul_r"."status" = 'resolved'
  `);
  return {
    lines: [
      ...(acceptances + grants > 0
        ? [
            `${acceptances} acceptance(s) and ${grants} grant(s) name a vendor with no vendor row and no vendor.deleted record, so they can never be pruned`,
          ]
        : []),
      ...(terms > 0
        ? [
            `${terms} Terms acceptance(s) name a profile with no profile row and no account.deleted record, so they can never be pruned`,
          ]
        : []),
    ],
    count,
    note: `${Number(unlinked?.n ?? 0)} acceptance(s) of an approved claim with no vendor linked (kept until linked)`,
  };
}

// ───────────────────────────── registry + orchestrator ───────────────────────

interface CheckSpec {
  id: string;
  label: string;
  severity: DataQualitySeverity;
  run: (deps: DataQualityDeps) => Promise<CheckFinding>;
}

/** The checks in digest order (§23.1, less the two AECI-592 retired, plus the
 *  AECI-609 and AECI-1354 mirror guards, the AECI-868 telemetry tripwire and the
 *  AECI-1455 review-app mirror drift, the AECI-1715 browser report tripwire and the
 *  AECI-1908 maintenance-marker guard, the AECI-1914 retention-date guard and the AECI-1944
 *  copyright restore clock). Severity
 *  drives the digest grouping and is informational on the gauge. */
export const CHECKS: CheckSpec[] = [
  {
    id: 'products_without_vendor',
    label: 'Products with no associated vendor',
    severity: 'warn',
    run: ({ db }) => checkProductsWithoutVendor(db),
  },
  {
    id: 'taxonomy_missing_description',
    label: 'Live taxonomy terms with no description',
    severity: 'error',
    run: ({ db }) => checkTaxonomyMissingDescription(db),
  },
  {
    id: 'promotion_status_invariant',
    label: `Catalog rows not at promotion_status='${PROMOTED}'`,
    severity: 'error',
    run: ({ db }) => checkPromotionStatusInvariant(db),
  },
  {
    id: 'vendors_without_products',
    label: 'Vendors with no products',
    severity: 'warn',
    run: ({ db }) => checkVendorsWithoutProducts(db),
  },
  {
    id: 'reviews_missing_anonymized_at',
    label: 'Anonymized reviews missing `anonymized_at`',
    severity: 'error',
    run: ({ db }) => checkReviewsMissingAnonymizedAt(db),
  },
  {
    id: 'stale_stats_cache',
    label: `Stale stats_cache rows (>${STATS_STALE_HOURS}h)`,
    severity: 'warn',
    run: ({ db, now }) => checkStaleStatsCache(db, now),
  },
  {
    id: 'duplicate_vendors',
    label: 'Duplicate vendor candidates (case/space-insensitive name)',
    severity: 'warn',
    run: ({ db }) => checkDuplicateVendors(db),
  },
  {
    id: 'duplicate_products',
    label: 'Duplicate product candidates (same name per vendor)',
    severity: 'warn',
    run: ({ db }) => checkDuplicateProducts(db),
  },
  {
    id: 'duplicate_page_titles',
    label: 'Indexable pages sharing a <title> (product or vendor name, case-insensitive)',
    severity: 'warn',
    run: ({ db }) => checkDuplicatePageTitles(db),
  },
  {
    id: 'default_meta_description',
    label: 'Indexable product or vendor pages on the site-wide default meta description',
    severity: 'warn',
    run: ({ db }) => checkDefaultMetaDescription(db),
  },
  {
    id: 'logo_404',
    label: 'Brandfetch logo URLs returning 404 (sample)',
    severity: 'warn',
    run: ({ db, fetchImpl, logoSampleSize }) =>
      checkLogo404Sample(db, fetchImpl ?? fetch, logoSampleSize ?? DEFAULT_LOGO_SAMPLE),
  },
  {
    id: 'algolia_index_drift',
    label: 'Algolia index drift (Supabase ≠ Algolia)',
    severity: 'warn',
    run: ({ runDrift }) => checkAlgoliaDrift(runDrift),
  },
  {
    id: 'algolia_unclaimed_logo',
    label: 'Unclaimed listings whose search record still carries a logo',
    // `error`: search shows a logo counsel's ruling 9 keeps to the listing's own page
    // (AECI-1867). Skipped without Algolia creds, so a seeded database is clean.
    severity: 'error',
    run: ({ db, unclaimedLogoReader }) => checkAlgoliaUnclaimedLogo(db, unclaimedLogoReader),
  },
  {
    id: 'maintained_by_without_owner',
    label: 'Vendor-maintained products and vendors that no vendor owns',
    // `warn`: the public record line already reads the AECi form on an unclaimed
    // listing (AECI-1666), so a finding is stored drift, not a wrong page (AECI-1908).
    severity: 'warn',
    run: ({ db }) => checkMaintainedByWithoutOwner(db),
  },
  {
    id: 'license_mirror_drift',
    label: 'Vendors whose `verified` flag disagrees with their live licenses',
    // `error` since AECI-1355: plan resolution reads licenses, so drift here
    // means a vendor's public badge disagrees with what it can edit. It
    // shipped at `warn` (AECI-1354) because it deployed before the back-fill.
    severity: 'error',
    run: ({ db }) => checkLicenseMirrorDrift(db),
  },
  {
    id: 'api_cache_drift',
    label: 'Cached product or pair API reads that differ from a fresh build',
    // `warn`: a stale cached read is wrong but self-healing (the check purges it, and
    // the 24 h TTL caps it). A finding names a writer whose purge missed a tag.
    severity: 'warn',
    run: async ({ db, apiCacheDrift }) =>
      apiCacheDrift
        ? checkApiCacheDrift(db, apiCacheDrift)
        : { lines: [], skipped: true, note: 'no CachedReads loopback in this run' },
  },
  {
    id: 'taxonomy_count_drift',
    label: 'Taxonomy terms whose stored product or integration count is stale',
    severity: 'warn',
    run: ({ db }) => checkTaxonomyCountDrift(db),
  },
  {
    id: 'plan_end_mirror_drift',
    label: 'Vendors or products whose public plan-end date disagrees with their licenses',
    severity: 'warn',
    run: ({ db }) => checkPlanEndMirrorDrift(db),
  },
  {
    id: 'vendor_suspension_past_window',
    label: 'Suspended vendors waiting on an operator (window passed, or no confirmed notice)',
    severity: 'warn',
    run: ({ db, now }) => checkVendorSuspensionPastWindow(db, now),
  },
  {
    id: 'termination_refund_unsettled',
    label: 'Termination refunds not paid after a day',
    severity: 'warn',
    run: ({ db, now }) => checkTerminationRefundUnsettled(db, now),
  },
  {
    id: 'arrival_cf_coverage',
    label: 'Full-document arrivals missing their network metadata (`cf_asn`)',
    severity: 'error',
    run: ({ db, now }) => checkArrivalCfCoverage(db, now),
  },
  {
    id: 'retired_integration_unclaimed',
    label: 'Retired integrations that are not vendor-held',
    severity: 'error',
    run: ({ db }) => checkRetiredIntegrationsUnclaimed(db),
  },
  {
    id: 'vetoed_at_mismatch',
    label: 'Integrations whose veto marker disagrees with the vetoes in force',
    // `error`: either a row on a pair key an endpoint vendor vetoed is public, or a row
    // is hidden with no veto on its key behind it (AECI-2042; key-wide since the review
    // fix). No seed vetoes a pair, so a seed is clean.
    severity: 'error',
    run: ({ db }) => checkVetoedAtMismatch(db),
  },
  {
    id: 'vendor_integration_unclaimed',
    label: 'Vendor-created integrations with no owner claim',
    severity: 'warn',
    run: ({ db }) => checkVendorIntegrationsUnclaimed(db),
  },
  {
    id: 'landing_cf_coverage',
    label: 'Mailing-list signups missing their network metadata (`asn`)',
    severity: 'warn',
    run: ({ db, now }) => checkLandingCfCoverage(db, now),
  },
  {
    id: 'ownership_sync_unknown_vendor',
    label:
      'Vendors the review app answered 404 (unknown vendor) for, on their latest ownership delivery',
    severity: 'warn',
    run: ({ db }) => checkOwnershipSyncUnknownVendor(db),
  },
  {
    id: 'product_live_under_hidden_vendor',
    label: 'Products on the public site under a hidden vendor, or hidden by a restored hide',
    // `error`: a listing AECi took down is showing (AECI-1238). No seed hides a
    // vendor, so a seeded database is clean.
    severity: 'error',
    run: ({ db }) => checkProductLiveUnderHiddenVendor(db),
  },
  {
    id: 'field_hide_decision_overdue',
    label: 'Values under review past the five-business-day decision, with no status reply',
    // `warn`: the value stays hidden, so nothing false shows, but a promise is late.
    severity: 'warn',
    run: ({ db, now }) => checkFieldHideDecisionOverdue(db, now),
  },
  {
    id: 'pair_contest_retraction_overdue',
    label: 'Reported-not-offered listings AECi holds still live past their Retract-by date',
    // `error`: a listing reported as not offered is still public, past the Listing
    // Accuracy Policy's five business days (AECI-2270). No seed writes pair contests, so
    // a seeded database is clean.
    severity: 'error',
    run: ({ db, now }) => checkPairContestRetractionOverdue(db, now),
  },
  {
    id: 'legal_agreement_unpublished',
    label: 'Upcoming agreement versions due within 30 days with no publish',
    // `warn`: nothing false is stamped (an unpublished version never switches), and a
    // seeded database has no upcoming entry. A warning, not a seed obligation.
    severity: 'warn',
    run: ({ db, now }) => checkLegalAgreementUnpublished(db, now),
  },
  {
    id: 'legal_agreement_date_moved',
    label: 'Published agreement versions whose upcoming entry now names another date',
    // `warn`: the row is ignored everywhere, so nothing false is stamped. Not a seed
    // obligation: a seeded database has no upcoming entry.
    severity: 'warn',
    run: ({ db }) => checkLegalAgreementDateMoved(db),
  },
  {
    id: 'acceptance_without_retention_date',
    label: 'Acceptances and grants of a deleted vendor or account with no record of the deletion',
    // `warn`: nothing is deleted early, a row is only kept too long. Not a seed
    // obligation: the seed deletes no vendor (AECI-1914).
    severity: 'warn',
    run: ({ db }) => checkAcceptanceWithoutRetentionDate(db),
  },
  {
    id: 'plan_snapshot_overdue',
    label: 'Plan-change ranking snapshots still unwritten 24 hours after they were due',
    // `error`: evidence the Terms' ranking promise relies on is missing. Not a seed
    // obligation: no seed writes the table.
    severity: 'error',
    run: ({ db, now }) => checkPlanSnapshotOverdue(db, now),
  },
  {
    id: 'dmca_restore_due',
    label: 'Counter-notices overdue for a restore, in their restore window, or not yet forwarded',
    // `error`: a statutory deadline the Terms state is running (AECI-1944). A seed
    // obligation that costs nothing: no seed writes `dmca_notices`.
    severity: 'error',
    run: ({ db, now }) => checkDmcaRestoreDue(db, now),
  },
  {
    id: 'review_mirror_drift',
    label: 'Owned vendors whose review-app mirror differs from the live record',
    // `error`: the review app is curating from a stale copy of a vendor's own records.
    severity: 'error',
    run: ({ db, reviewMirror }) => checkReviewMirrorDrift(db, reviewMirror),
  },
  {
    id: 'browser_evidence_coverage',
    label: 'Turnstile-pass arrivals with no browser report (previous UTC day)',
    // `warn`: lost evidence for the human floor, not a wrong catalog row. Not a seed
    // obligation: a seeded database has no Turnstile-pass arrivals, so it is clean.
    severity: 'warn',
    run: ({ db, now, browserEvidenceEnabled }) =>
      checkBrowserEvidenceCoverage(db, now, browserEvidenceEnabled === true),
  },
  {
    id: 'ai_crawler_rows_absent',
    label: `No AI crawler rows for ${AI_CRAWLER_QUIET_DAYS} closed UTC days`,
    // `warn` (AECI-762): the crawl counts go quiet, but no catalog row is wrong. Not a
    // seed obligation: a seeded database has no AI crawler row, so it is clean.
    severity: 'warn',
    run: ({ db, now }) => checkAiCrawlerRowsAbsent(db, now),
  },
  {
    id: 'search_console_pull_missed',
    label: 'Google per-page search pull did not run on its Sunday',
    // `error` (AECI-936, ruled 2026-12-16): a silent pull failure is a major problem.
    // Skipped on a tier that cannot pull, so a seeded database is clean.
    severity: 'error',
    run: ({ db, now, searchConsolePullEnabled }) =>
      checkSearchConsolePullMissed(db, now, searchConsolePullEnabled === true),
  },
  {
    id: 'search_console_stale',
    label: `Google per-page search data older than ${SEARCH_CONSOLE_STALE_DAYS} days`,
    // `error` (AECI-936). Skipped on a tier that cannot pull, so the seed's old
    // ledger rows and demo's copy of production never raise it.
    severity: 'error',
    run: ({ db, now, searchConsolePullEnabled }) =>
      checkSearchConsoleStale(db, now, searchConsolePullEnabled === true),
  },
  {
    id: 'search_console_gaps',
    label: 'Days or query windows with no completed Google per-page pull',
    // `error` (AECI-936). A crash between a re-pull's delete and its write leaves one.
    // Skipped on a tier that cannot pull, as its two siblings.
    severity: 'error',
    run: ({ db, now, searchConsolePullEnabled }) =>
      checkSearchConsoleGaps(db, now, searchConsolePullEnabled === true),
  },
  {
    id: 'search_console_urls_missed',
    label: 'Google index sweep did not run on its Sunday',
    // `error` (AECI-937), as its AECI-936 siblings, and skipped where they are.
    severity: 'error',
    run: ({ db, now, searchConsolePullEnabled }) =>
      checkSearchConsoleUrlsMissed(db, now, searchConsolePullEnabled === true),
  },
  {
    id: 'search_console_urls_stalled',
    label: `Google index sweep stored no answer for ${SEARCH_CONSOLE_STALE_DAYS} days`,
    // `error` (AECI-937). The job can run every Sunday and still get nowhere.
    severity: 'error',
    run: ({ db, now, searchConsolePullEnabled }) =>
      checkSearchConsoleUrlsStalled(db, now, searchConsolePullEnabled === true),
  },
  {
    id: 'outbound_clicks_stale',
    label: `Outbound click totals older than ${OUTBOUND_CLICKS_STALE_DAYS} days`,
    // `error` (AECI-940): the daily PostHog export stopped, and the Performance report's
    // click figures go unavailable day by day. Skipped on a tier without the ingest
    // token, so a seeded database is clean.
    severity: 'error',
    run: ({ db, now, outboundClicksEnabled }) =>
      checkOutboundClicksStale(db, now, outboundClicksEnabled === true),
  },
  {
    id: 'outbound_clicks_gaps',
    label: 'Days with no stored outbound click totals',
    // `error` (AECI-940). A write that stopped between batches leaves one. Skipped as
    // its sibling.
    severity: 'error',
    run: ({ db, now, outboundClicksEnabled }) =>
      checkOutboundClicksGaps(db, now, outboundClicksEnabled === true),
  },
  {
    id: 'outbound_links_dead',
    label: 'Outbound links dead on two consecutive weekly checks',
    // `warn`, never `error` (AECI-1060): a dead vendor link is a reader-trust problem,
    // not a wrong catalog row. Not a seed obligation: the weekly check writes
    // `outbound_link_checks` and no seed does, so a seeded database is clean.
    severity: 'warn',
    run: async ({ db }) => withFullListNote(await checkOutboundLinksDead(db)),
  },
  {
    id: 'outbound_links_unverifiable',
    label: 'Outbound links failing on two consecutive weekly checks (5xx, timeout)',
    // `info` (AECI-1060): listed apart from the dead links, and never sends the digest on
    // its own. A bot block (401, 403, 405, 429) is not failing and is never listed
    // (AECI-2515). The id keeps its AECI-1060 name. Empty on seed.
    severity: 'info',
    run: async ({ db }) => withFullListNote(await checkOutboundLinksUnverifiable(db)),
  },
];

/**
 * Run every §23.1 check, best-effort. A check that throws is captured as an
 * `error` result (severity `error`, `count: 0`) so one failure never aborts the
 * rest — the digest + the job's `outcome:failed` metric surface it.
 */
export async function runDataQualityChecks(
  deps: DataQualityDeps,
): Promise<DataQualityCheckResult[]> {
  const results: DataQualityCheckResult[] = [];
  for (const spec of CHECKS) {
    try {
      const { lines, links, note, skipped, count } = await spec.run(deps);
      results.push({
        id: spec.id,
        label: spec.label,
        severity: spec.severity,
        count: skipped ? 0 : (count ?? lines.length),
        sample: lines.slice(0, SAMPLE_LIMIT),
        ...(links ? { sample_links: links.slice(0, SAMPLE_LIMIT) } : {}),
        ...(note ? { note } : {}),
        ...(skipped ? { skipped } : {}),
      });
    } catch (error) {
      results.push({
        id: spec.id,
        label: spec.label,
        severity: 'error',
        count: 0,
        sample: [],
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return results;
}

/** True when the run found any defect or a check errored — drives `outcome` + the
 *  digest subject. Skipped checks (no creds) don't count as issues. */
export function hasFindings(results: DataQualityCheckResult[]): boolean {
  return results.some((r) => r.error !== undefined || r.count > 0);
}

/** True when any check threw — the run's `outcome:failed` signal. */
export function hasErrors(results: DataQualityCheckResult[]): boolean {
  return results.some((r) => r.error !== undefined);
}
