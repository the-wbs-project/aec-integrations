/**
 * The Google URL Inspection sweep (AECI-937, `VENDOR_PERFORMANCE_SPEC.md` §6.2,
 * `DATABASE_SCHEMA.md` §9.21). For each catalog page it stores Google's index verdict,
 * coverage text, last crawl time and chosen canonical in `search_console_url_status`.
 *
 * Not `gsc-inspect` (`./gsc-inspect-job`). That daily run asks about the re-crawl
 * worklist, to close rows. This one asks about every page `listCatalogUrls` names, to
 * keep an answer per page. They share the transport and Google's quota.
 *
 * ─── The budget ──────────────────────────────────────────────────────────────
 *
 * `./google-inspection-budget` holds it, for this job and `gsc-inspect` together. A
 * request is reserved there before it is sent, retries included, so no mix of runs,
 * re-runs and crashes can pass it. A sweep may use 270 of this job's 300: the last 30
 * are for `--urls` and `--vendor`, so a failed page can be asked again the same day.
 *
 * ─── One run ─────────────────────────────────────────────────────────────────
 *
 * The first message plans the run: an ordered URL list, at most as long as the budget
 * left. Chained messages carry what is left of that list and the run's totals so far,
 * so each URL is tried once a run, and the last message reports for the whole run. The
 * order is
 *
 *   1. pages of vendors with a live license (their profile, products and pair pages);
 *   2. pages never inspected, in catalog order;
 *   3. the oldest inspection first;
 *   4. pages whose last check failed, the longest wait first. At most
 *      {@link USI_FAILING_PER_RUN} of them, more only when nothing else is due. So
 *      pages that always fail are still asked and reported, and never hold up the rest.
 *
 * Group 1 is itself never-inspected first, then oldest. A third of the run is kept for
 * the other pages while any are due, because one vendor can have more pages than a run
 * can ask about, and every page must come round. A page inspected in the last
 * {@link USI_RECHECK_DAYS} days is not due. So the stored `checked_at` is the resume
 * point: the next run starts where this one stopped, with no cursor.
 *
 * ─── What is written, and what never is ──────────────────────────────────────
 *
 *   - Only Google's answer. A failed call, or an answer with no verdict, sets
 *     `last_failed_at` and nothing else: the old values and `checked_at` stand, and the
 *     failure is counted and named. A page never answered gets a row with no verdict,
 *     which every reader treats as "not inspected".
 *   - A field Google leaves out is NULL. Google omits `lastCrawlTime` for a page it
 *     never crawled, and `googleCanonical` for one it did not index.
 *   - `discovered_at` and `http_status` stay NULL. Google reports neither, and
 *     `pageFetchState` is not a status code.
 *   - No history, and no `audit_log` row (ADR 0022, 2026-12-15 amendment).
 *   - Never a count of indexed pages for the site (`ADMIN_PANEL_SPEC.md` §5.24.10
 *     rule 5).
 *
 * ─── Concurrency ─────────────────────────────────────────────────────────────
 *
 * Rides the reconcile queue, which runs one message at a time (`max_concurrency: 1`).
 * So it never runs at the same moment as the Search Analytics pull or another sweep
 * message, though their messages can interleave. That is safe: the two jobs write
 * different tables, a URL is one upsert, and a URL already answered since this run
 * started is dropped, so a queue retry does not ask twice.
 *
 * A D1 error throws, so the queue retries the message. Answers commit every
 * {@link USI_SLICE} URLs, so a crash loses at most one slice.
 */

import { mapWithConcurrency } from '@aeci/shared/concurrency';
import { and, eq, gte, inArray, isNotNull, isNull, sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import {
  billingAccounts,
  licenses,
  products,
  productVendors,
  searchConsoleUrlStatus,
  vendors,
  type SearchConsoleEngine,
} from '../db/schema';
import type { BatchStmt, BatchTuple } from './audit';
import { listCatalogUrls, type CatalogUrl } from './catalog-urls';
import {
  INSPECTION_PAGES_LIMIT,
  INSPECTION_REPAIR_RESERVE,
  INSPECTION_SWEEP_LIMIT,
  inspectionFreesAt,
  inspectionRoom,
  openInspectionBudget,
  pagesUsed,
  readInspectionUsage,
} from './google-inspection-budget';
import {
  getGoogleAccessToken,
  parseServiceAccount,
  type TokenResult,
} from './google-service-account';
import { inspectUrl, type IndexStatus, type InspectErrorKind } from './gsc-inspection';
import { quotaHaltAlert } from './inspection-quota-halt';
import {
  SEARCH_CONSOLE_CALL_TIMEOUT_MS,
  SEARCH_CONSOLE_RETRY_DELAYS_MS,
} from './search-console-api';
import {
  resolveSearchConsoleUrlEntities,
  SEARCH_CONSOLE_CANONICAL_HOST,
} from './search-console-url-entity';
import { SEARCH_INGEST_WWW_ORIGIN } from './search-ingest';

/** Days between scheduled sweeps. The cron itself is `SEARCH_INGEST_CRON`. */
export const USI_CADENCE_DAYS = 7;
/** Requests per message, about four minutes at the 25 a minute measured for
 *  `gsc-inspect`. */
export const USI_CHUNK_REQUESTS = 100;
/** URLs asked, then committed, together. */
export const USI_SLICE = 12;
/** Calls in flight, the `gsc-inspect` value. */
export const USI_CONCURRENCY = 4;
/** The pace: a fifth of Google's 600 a minute. */
export const USI_MAX_PER_MINUTE = 120;
/** A page inspected more recently than this is not due. Under the weekly cadence, so a
 *  licensed page is due again a week later, and an extra run mid-week moves on instead
 *  of repeating Sunday's pages. */
export const USI_RECHECK_DAYS = 5;
/** Pages whose last check failed that a sweep asks again while other pages are due. */
export const USI_FAILING_PER_RUN = 10;
/** A message stops starting slices after this. One slice can add about 5 minutes when
 *  every call is slow, so it ends inside the 15-minute consumer cap. */
export const USI_TIME_BUDGET_MS = 5 * 60_000;
/** URLs an operator may name in one command: the most one run could ask about. */
export const USI_MAX_NAMED_URLS = INSPECTION_PAGES_LIMIT;
/** When every call of a slice this long failed the same transient way, the run asks
 *  about {@link USI_CANARY_URL}. If that fails too, Google is down and the run stops
 *  instead of spending the budget. If it answers, the pages are at fault. */
const USI_OUTAGE_SLICE = 5;
/** The home page: Google always has an answer for it. The answer is not stored. */
const USI_CANARY_URL = `${SEARCH_INGEST_WWW_ORIGIN}/`;
/** Failures a run keeps by name: as many as the repair reserve can ask again. */
const FAILURES_KEPT = INSPECTION_REPAIR_RESERVE;
const ERROR_MESSAGE_MAX = 200;
const DAY_MS = 86_400_000;

export const SEARCH_CONSOLE_URLS_JOB = 'search-console-urls';
export const SEARCH_CONSOLE_URLS_RUN_METRIC = 'aeci.search_console_urls.run';
export const SEARCH_CONSOLE_URLS_ROWS_METRIC = 'aeci.search_console_urls.rows';

const ENGINE: SearchConsoleEngine = 'google';

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What a run covers. `sweep` is the scheduled run. The others are operator re-runs:
 *  `urls` a named list, `vendor` one vendor's pages, `all` the whole catalog. The last
 *  two ask about pages with no answer since `olderThan` (the run's start when absent).
 *  Repeating a run with the same `olderThan` carries on, and ends clean once every page
 *  has an answer. */
export type UrlStatusTarget =
  | { kind: 'sweep' }
  | { kind: 'urls' }
  | { kind: 'vendor'; slug: string; olderThan?: string }
  | { kind: 'all'; olderThan?: string };

/** The budget lane a target spends from. */
export const urlStatusLane = (target: UrlStatusTarget): 'sweep' | 'repair' =>
  target.kind === 'urls' || target.kind === 'vendor' ? 'repair' : 'sweep';

/** A run's totals over all its messages. */
export interface UrlStatusRunTotals {
  requests: number;
  written: number;
  failed: number;
  /** Pages an operator run was asked for that its plan had no budget for. */
  owed: number;
  /** The first {@link FAILURES_KEPT} pages that failed. */
  failures: UrlStatusFailure[];
}

/** What a queue message carries (`ScheduledJobMessage.searchConsoleUrls`). */
export interface UrlStatusRunState {
  runId: string;
  /** 0 plans the run. A chained message is 1 or more and carries `urls`. */
  chunk: number;
  /** When the run began. A URL answered since then is not asked again. */
  startedAt: string;
  target: UrlStatusTarget;
  /** The URLs left. On chunk 0, only for `target.kind: 'urls'`. */
  urls?: string[];
  /** The run's totals before this message. Absent on chunk 0. */
  soFar?: UrlStatusRunTotals;
}

export interface UrlStatusFailure {
  url: string;
  /** `no_verdict`: Google answered 200 without a usable verdict. */
  outcome: Extract<InspectErrorKind, 'transient' | 'rejected'> | 'no_verdict';
  message: string;
}

export interface UrlStatusPlan {
  /** Pages in the target's scope, and how many of those were due. */
  pages: number;
  due: number;
  /** Due pages of licensed vendors, and due pages never inspected. */
  licensedDue: number;
  neverInspected: number;
  /** URLs this run will ask about. */
  chosen: number;
}

/** The budget after a message. `room` is the requests each lane may still send, and
 *  `freesAt` when a lane with none has some again. */
export interface UrlStatusBudget {
  limit: number;
  used: number;
  room: { sweep: number; repair: number };
  freesAt: { sweep: string | null; repair: string | null };
}

export interface UrlStatusChunkResult {
  /** `partial`: something was not answered. See {@link alert} for whether it matters. */
  outcome: 'ok' | 'partial' | 'skipped' | 'failed';
  reason?: string;
  /** The run ended here, and a person must know: `job_runs` records `failed` and the
   *  operator gets one email for the whole run. */
  alert: boolean;
  /** Google's quota stopped the run. The next run's quota check reads it. */
  halted?: 'quota';
  /** Present on the message that planned the run. */
  plan?: UrlStatusPlan;
  /** Null when the message ended before it read the ledger. */
  budget: UrlStatusBudget | null;
  /** Requests this message made, retries included, and URLs it stored and failed. */
  requests: number;
  written: number;
  failed: number;
  /** The run so far, this message included. */
  run: UrlStatusRunTotals;
  /** Pages this run will not ask about. 0 while it goes on. */
  left: number;
  /** Those pages by URL, for a `urls` run only. */
  leftUrls?: string[];
  /** The URLs the next message asks about, or null when the run ends here. */
  next: string[] | null;
}

export interface UrlStatusDeps {
  db: Db;
  /** `GSC_SA_KEY_JSON`. */
  serviceAccountJson: string | undefined;
  /** `INDEXNOW_KEY` + `PUBLIC_SITE_URL`: the "public and indexable" signal the sibling
   *  jobs use. Production only. */
  indexNowKey: string | undefined;
  publicSiteUrl: string | undefined;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  callTimeoutMs?: number;
}

// ─── The plan ─────────────────────────────────────────────────────────────────

/** The products of each given vendor, and the vendors' own ids, as page selectors. */
interface VendorPages {
  vendorIds: ReadonlySet<string>;
  productIds: ReadonlySet<string>;
  productSlugs: ReadonlySet<string>;
}

function isVendorPage(page: CatalogUrl, of: VendorPages): boolean {
  if (page.pageType === 'vendor') return of.vendorIds.has(page.entityId ?? '');
  if (page.pageType === 'product') return of.productIds.has(page.entityId ?? '');
  return page.pairSlugs?.some((slug) => of.productSlugs.has(slug)) ?? false;
}

/** Every vendor with a live license: any license of its billing account with no
 *  `ended_at`, the `lib/license.ts` rule. Complimentary licenses count. */
const liveLicenseVendorIds = (db: Db) =>
  db
    .selectDistinct({ id: billingAccounts.vendorId })
    .from(billingAccounts)
    .innerJoin(licenses, eq(licenses.billingAccountId, billingAccounts.id))
    .where(isNull(licenses.endedAt));

async function readVendorPages(
  db: Db,
  scope: { kind: 'licensed' } | { kind: 'vendor'; slug: string },
): Promise<VendorPages> {
  // One subquery, so the read binds one parameter however many vendors match.
  const ids =
    scope.kind === 'licensed'
      ? liveLicenseVendorIds(db)
      : db.select({ id: vendors.id }).from(vendors).where(eq(vendors.slug, scope.slug));
  const [vendorRows, productRows] = await db.batch([
    db.select({ id: vendors.id }).from(vendors).where(inArray(vendors.id, ids)),
    db
      .selectDistinct({ id: products.id, slug: products.slug })
      .from(productVendors)
      .innerJoin(products, eq(products.id, productVendors.productId))
      .where(inArray(productVendors.vendorId, ids)),
  ]);
  return {
    vendorIds: new Set(vendorRows.map((r) => r.id)),
    productIds: new Set(productRows.map((r) => r.id)),
    productSlugs: new Set(productRows.map((r) => r.slug)),
  };
}

/** Every catalog page as an absolute URL, with its last inspection and whether a
 *  licensed vendor owns it. In catalog order. */
export interface CatalogPageStatus {
  url: string;
  page: CatalogUrl;
  licensed: boolean;
  /** Google's last answer. */
  checkedAt: string | null;
  /** When the last check failed, or null when it did not. */
  lastFailedAt: string | null;
}

export async function readCatalogPageStatus(db: Db): Promise<CatalogPageStatus[]> {
  const [catalog, licensed, statusRows] = await Promise.all([
    listCatalogUrls(db),
    readVendorPages(db, { kind: 'licensed' }),
    db
      .select({
        url: searchConsoleUrlStatus.url,
        verdict: searchConsoleUrlStatus.verdict,
        checkedAt: searchConsoleUrlStatus.checkedAt,
        lastFailedAt: searchConsoleUrlStatus.lastFailedAt,
      })
      .from(searchConsoleUrlStatus)
      .where(eq(searchConsoleUrlStatus.engine, ENGINE)),
  ]);
  const status = new Map(statusRows.map((r) => [r.url, r]));
  return catalog.map((page) => {
    const url = `${SEARCH_INGEST_WWW_ORIGIN}${page.path}`;
    const row = status.get(url);
    return {
      url,
      page,
      licensed: isVendorPage(page, licensed),
      checkedAt: row && row.verdict !== null ? row.checkedAt : null,
      lastFailedAt: row?.lastFailedAt ?? null,
    };
  });
}

const byDate =
  (of: (p: CatalogPageStatus) => string | null) => (a: CatalogPageStatus, b: CatalogPageStatus) =>
    Date.parse(of(a) ?? '1970-01-01') - Date.parse(of(b) ?? '1970-01-01');

/** The pages whose last check did not fail: never inspected first, then the oldest
 *  inspection. Then the failing ones, the longest wait first. Stable sorts, so ties keep
 *  catalog order: products, vendors, pairs, then taxonomy pages. */
function inOrder(pages: readonly CatalogPageStatus[]) {
  return {
    healthy: pages.filter((p) => p.lastFailedAt === null).sort(byDate((p) => p.checkedAt)),
    failing: pages.filter((p) => p.lastFailedAt !== null).sort(byDate((p) => p.lastFailedAt)),
  };
}

function planOf(
  pages: readonly CatalogPageStatus[],
  due: readonly CatalogPageStatus[],
  chosen: readonly CatalogPageStatus[],
): { urls: string[]; plan: UrlStatusPlan } {
  return {
    urls: chosen.map((p) => p.url),
    plan: {
      pages: pages.length,
      due: due.length,
      licensedDue: due.filter((p) => p.licensed).length,
      neverInspected: due.filter((p) => p.checkedAt === null).length,
      chosen: chosen.length,
    },
  };
}

/** Of `allowance`, the part kept for pages of vendors with no license. */
const keptForOthers = (allowance: number) => Math.floor(allowance / 3);

/** The scheduled run's URLs, in the order this file's header gives. */
export function planSweep(
  pages: readonly CatalogPageStatus[],
  allowance: number,
  startedAt: Date,
): { urls: string[]; plan: UrlStatusPlan } {
  const dueBefore = startedAt.getTime() - USI_RECHECK_DAYS * DAY_MS;
  const due = pages.filter((p) => p.checkedAt === null || Date.parse(p.checkedAt) < dueBefore);
  const { healthy, failing } = inOrder(due);
  const failingSlots = Math.min(
    failing.length,
    allowance,
    Math.max(USI_FAILING_PER_RUN, allowance - healthy.length),
  );
  const slots = allowance - failingSlots;
  const licensed = healthy.filter((p) => p.licensed);
  const others = healthy.filter((p) => !p.licensed);
  const first = licensed.slice(0, slots - Math.min(others.length, keptForOthers(slots)));
  return planOf(pages, due, [
    ...first,
    ...others.slice(0, slots - first.length),
    ...failing.slice(0, failingSlots),
  ]);
}

/**
 * Scheduled runs until every page has had one answer, from a standing start with no
 * failure. Licensed pages come due again every `USI_RECHECK_DAYS`, and take their slots
 * each time, so the other pages share only what is left.
 */
export function fullSweepRuns(
  pages: { all: number; licensed: number },
  cadenceDays: number = USI_CADENCE_DAYS,
): number {
  const most = INSPECTION_SWEEP_LIMIT - keptForOthers(INSPECTION_SWEEP_LIMIT);
  const runsPerRecheck = Math.floor(USI_RECHECK_DAYS / cadenceDays) + 1;
  const licensedPerRun = Math.min(Math.ceil(pages.licensed / runsPerRecheck), most);
  return Math.max(
    Math.ceil(pages.licensed / most),
    Math.ceil((pages.all - pages.licensed) / (INSPECTION_SWEEP_LIMIT - licensedPerRun)),
  );
}

// ─── The run ──────────────────────────────────────────────────────────────────

function truncate(message: string): string {
  return message.slice(0, ERROR_MESSAGE_MAX);
}

/** The URLs of `urls` already answered since the run began. One bound list. */
async function answeredSince(db: Db, urls: readonly string[], since: string): Promise<Set<string>> {
  if (urls.length === 0) return new Set();
  const rows = await db
    .select({ url: searchConsoleUrlStatus.url })
    .from(searchConsoleUrlStatus)
    .where(
      and(
        eq(searchConsoleUrlStatus.engine, ENGINE),
        isNotNull(searchConsoleUrlStatus.verdict),
        gte(searchConsoleUrlStatus.checkedAt, since),
        sql`${searchConsoleUrlStatus.url} in (select value from json_each(${JSON.stringify(urls)}))`,
      ),
    );
  return new Set(rows.map((r) => r.url));
}

/** Google's own "we do not know" is not a verdict to store. */
function hasVerdict(status: IndexStatus): status is IndexStatus & { verdict: string } {
  return (
    typeof status.verdict === 'string' &&
    status.verdict !== '' &&
    status.verdict !== 'VERDICT_UNSPECIFIED'
  );
}

/** Stores the answers, and marks the failed pages. A failed page keeps its old values. */
async function writeSlice(
  db: Db,
  answers: readonly { url: string; status: IndexStatus; checkedAt: string }[],
  failedUrls: readonly string[],
  failedAt: string,
): Promise<void> {
  if (answers.length + failedUrls.length === 0) return;
  const entities = await resolveSearchConsoleUrlEntities(db, [
    ...answers.map((a) => a.url),
    ...failedUrls,
  ]);
  const target = [searchConsoleUrlStatus.engine, searchConsoleUrlStatus.url];
  const base = { engine: ENGINE, host: SEARCH_CONSOLE_CANONICAL_HOST };
  const stmts: BatchStmt[] = answers.map(({ url, status, checkedAt }) => {
    const values = {
      verdict: status.verdict ?? null,
      coverageState: status.coverageState ?? null,
      lastCrawledAt: status.lastCrawlTime ?? null,
      canonicalUrl: status.googleCanonical ?? null,
      ...entities.get(url)!,
      checkedAt,
      lastFailedAt: null,
    };
    return db
      .insert(searchConsoleUrlStatus)
      .values({ ...base, url, ...values })
      .onConflictDoUpdate({ target, set: values });
  });
  for (const url of failedUrls) {
    stmts.push(
      db
        .insert(searchConsoleUrlStatus)
        .values({
          ...base,
          url,
          ...entities.get(url)!,
          checkedAt: failedAt,
          lastFailedAt: failedAt,
        })
        .onConflictDoUpdate({ target, set: { lastFailedAt: failedAt } }),
    );
  }
  await db.batch(stmts as BatchTuple);
}

async function exchangeToken(
  deps: UrlStatusDeps,
  account: NonNullable<ReturnType<typeof parseServiceAccount>>,
): Promise<TokenResult> {
  const { fetchImpl = fetch, sleep = realSleep, callTimeoutMs } = deps;
  let token: TokenResult = { ok: false, kind: 'transient', message: 'not_attempted' };
  for (let attempt = 0; attempt <= SEARCH_CONSOLE_RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await sleep(SEARCH_CONSOLE_RETRY_DELAYS_MS[attempt - 1]!);
    token = await getGoogleAccessToken(fetchImpl, account, undefined, callTimeoutMs);
    if (token.ok || token.kind === 'refused') break;
  }
  return token;
}

async function readBudget(db: Db, now: Date): Promise<UrlStatusBudget> {
  const rows = await readInspectionUsage(db, now);
  return {
    limit: INSPECTION_PAGES_LIMIT,
    used: pagesUsed(rows),
    room: { sweep: inspectionRoom(rows, 'sweep'), repair: inspectionRoom(rows, 'repair') },
    freesAt: {
      sweep: inspectionFreesAt(rows, 'sweep'),
      repair: inspectionFreesAt(rows, 'repair'),
    },
  };
}

type Halt = { outcome: 'partial' | 'failed'; reason: string; quota?: true };

/**
 * Run one message of the job. Never throws on a Google failure. A D1 failure throws,
 * so the consumer retries the message.
 */
export async function runSearchConsoleUrlsChunk(
  deps: UrlStatusDeps,
  state: UrlStatusRunState,
): Promise<UrlStatusChunkResult> {
  const { db, fetchImpl = fetch, now = () => new Date(), sleep = realSleep } = deps;
  const run: UrlStatusRunTotals = state.soFar
    ? { ...state.soFar, failures: [...state.soFar.failures] }
    : { requests: 0, written: 0, failed: 0, owed: 0, failures: [] };
  const result: UrlStatusChunkResult = {
    outcome: 'ok',
    alert: false,
    budget: null,
    requests: 0,
    written: 0,
    failed: 0,
    run,
    left: 0,
    next: null,
  };
  const account = parseServiceAccount(deps.serviceAccountJson);
  if (!account) return { ...result, outcome: 'skipped', reason: 'no_creds' };
  if (!deps.indexNowKey || !deps.publicSiteUrl) {
    return { ...result, outcome: 'skipped', reason: 'not_public' };
  }

  const deadline = now().getTime() + USI_TIME_BUDGET_MS;
  const { target } = state;
  const lane = urlStatusLane(target);

  // ── What to ask ───────────────────────────────────────────────────────────
  let urls = state.urls ?? [];
  if (state.chunk === 0 && target.kind !== 'urls') {
    const allowance = (await readBudget(db, now())).room[lane];
    const pages = await readCatalogPageStatus(db);
    let planned: ReturnType<typeof planSweep>;
    if (target.kind === 'sweep') {
      planned = planSweep(pages, allowance, new Date(state.startedAt));
    } else {
      let scope = pages;
      if (target.kind === 'vendor') {
        const own = await readVendorPages(db, target);
        scope = pages.filter((p) => isVendorPage(p.page, own));
        if (scope.length === 0) {
          return { ...result, outcome: 'failed', reason: 'vendor_has_no_public_page', alert: true };
        }
      }
      const olderThan = Date.parse(target.olderThan ?? state.startedAt);
      const todo = scope.filter((p) => p.checkedAt === null || Date.parse(p.checkedAt) < olderThan);
      const { healthy, failing } = inOrder(todo);
      planned = planOf(scope, todo, [...healthy, ...failing].slice(0, allowance));
      run.owed = todo.length - planned.urls.length;
    }
    urls = planned.urls;
    result.plan = planned.plan;
  }
  const done = await answeredSince(db, urls, state.startedAt);
  let queue = urls.filter((u) => !done.has(u));

  /** Ends the run here: nothing is chained, and what was not asked is counted. */
  const end = async (halt: Halt | null): Promise<UrlStatusChunkResult> => {
    result.left = queue.length + run.owed;
    if (target.kind === 'urls') result.leftUrls = queue;
    result.budget = await readBudget(db, now());
    if (halt !== null) {
      result.outcome = halt.outcome;
      result.reason = halt.reason;
      result.alert = true;
      if (halt.quota) {
        result.halted = 'quota';
        // A spent day is routine for the sweep, unless it may be a blocked project
        // (`./inspection-quota-halt`) or pages also failed. An operator who named pages
        // is always told.
        const why = await quotaHaltAlert(db, {
          job: SEARCH_CONSOLE_URLS_JOB,
          runId: state.runId,
          answered: run.written,
        });
        result.reason = why ?? halt.reason;
        result.alert = why !== null || run.failed > 0 || lane === 'repair';
      }
    } else if (run.failed > 0) {
      result.outcome = 'partial';
      result.reason = 'inspections_failed';
      result.alert = true;
    } else if (result.left > 0) {
      // Our own budget ended the run. The sweep's pages are first in line next time, so
      // that is no fault. A named page or vendor was asked for now, so there it is.
      result.reason = 'budget_spent';
      if (lane === 'repair') {
        result.outcome = 'partial';
        result.alert = true;
      }
    }
    return result;
  };
  if (queue.length === 0) return end(null);

  const token = await exchangeToken(deps, account);
  if (!token.ok) {
    return token.kind === 'refused'
      ? end({ outcome: 'failed', reason: truncate(token.message) })
      : end({ outcome: 'partial', reason: 'token_transient' });
  }

  // ── Ask, a slice at a time ────────────────────────────────────────────────
  const budget = openInspectionBudget(db, lane, { now, max: USI_CHUNK_REQUESTS });
  const ask = (url: string) =>
    inspectUrl(fetchImpl, token.token, url, {
      sleep,
      takeAttempt: budget.take,
      timeoutMs: deps.callTimeoutMs ?? SEARCH_CONSOLE_CALL_TIMEOUT_MS,
    });
  let halt: Halt | null = null;
  try {
    while (
      queue.length > 0 &&
      halt === null &&
      !budget.spent() &&
      budget.made() < USI_CHUNK_REQUESTS &&
      now().getTime() < deadline
    ) {
      const slice = queue.slice(0, Math.min(USI_SLICE, USI_CHUNK_REQUESTS - budget.made()));
      const sliceBegan = now().getTime();
      const requestsBefore = budget.made();
      const settled = await mapWithConcurrency(slice, USI_CONCURRENCY, async (url) => ({
        answer: await ask(url),
        checkedAt: now().toISOString(),
      }));

      const answers: { url: string; status: IndexStatus; checkedAt: string }[] = [];
      const failures: UrlStatusFailure[] = [];
      /** Not asked, or refused for a reason that is not the page's: still to do. */
      const unasked: string[] = [];
      for (const [i, s] of settled.entries()) {
        if (s.status === 'rejected') throw s.reason;
        const { answer, checkedAt } = s.value;
        const url = slice[i]!;
        if (answer.ok) {
          if (hasVerdict(answer.status)) answers.push({ url, status: answer.status, checkedAt });
          else failures.push({ url, outcome: 'no_verdict', message: 'answer_without_verdict' });
        } else if (answer.kind === 'transient' || answer.kind === 'rejected') {
          failures.push({ url, outcome: answer.kind, message: truncate(answer.message) });
        } else {
          unasked.push(url);
          if (answer.kind === 'auth') {
            halt = { outcome: 'failed', reason: 'google_refused_credential' };
          } else if (answer.kind === 'quota' && halt === null) {
            halt = { outcome: 'partial', reason: 'quota', quota: true };
          }
        }
      }
      if (
        slice.length >= USI_OUTAGE_SLICE &&
        failures.filter((f) => f.outcome === 'transient').length === slice.length
      ) {
        const canary = await ask(USI_CANARY_URL);
        if (!canary.ok && canary.kind !== 'budget') {
          halt = { outcome: 'partial', reason: 'google_unavailable' };
        }
      }
      // In an outage the pages are not at fault, so they keep their place in line.
      const atFault = halt?.reason === 'google_unavailable' ? [] : failures.map((f) => f.url);
      await writeSlice(db, answers, atFault, now().toISOString());
      result.written += answers.length;
      run.written += answers.length;
      result.failed += failures.length;
      run.failed += failures.length;
      run.failures.push(...failures.slice(0, Math.max(0, FAILURES_KEPT - run.failures.length)));
      queue = [...unasked, ...queue.slice(slice.length)];

      // The pace. Only a fast Google ever waits here.
      const minMs = ((budget.made() - requestsBefore) * 60_000) / USI_MAX_PER_MINUTE;
      const wait = minMs - (now().getTime() - sliceBegan);
      if (halt === null && queue.length > 0 && wait > 0) await sleep(wait);
    }
  } finally {
    await budget.release();
  }
  result.requests = budget.made();
  run.requests += budget.made();

  // ── Outcome and chain ─────────────────────────────────────────────────────
  if (halt === null && queue.length > 0 && !budget.spent()) {
    result.budget = await readBudget(db, now());
    if (result.budget.room[lane] > 0) {
      result.next = queue;
      if (result.failed > 0) {
        result.outcome = 'partial';
        result.reason = 'inspections_failed';
      }
      return result;
    }
  }
  return end(halt);
}
