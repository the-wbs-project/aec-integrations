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
 * Google allows 2,000 inspections a day and 600 a minute per property
 * (https://developers.google.com/webmaster-tools/limits, read 2026-12-23).
 * `gsc-inspect` may use 1,500 of them on any day. {@link USI_RUN_BUDGET} is what is
 * left after a reserve for the operator's own Search Console use, so the two jobs at
 * their limits still fit in one day. The quota was seen to count over a rolling 24
 * hours, not a calendar day (`docs/runbooks/gsc-reindex.md`, 2026-11-10), so the
 * budget does too.
 *
 * The budget counts REQUESTS, retries included, and `job_runs` is its ledger
 * ({@link readInspectionUsage}): every message of the last 24 hours, scheduled or
 * operator-run, counts. So no mix of re-runs can pass it. A message that crashed left
 * no count, and is charged a full chunk.
 *
 * ─── One run ─────────────────────────────────────────────────────────────────
 *
 * The first message plans the run: an ordered URL list, at most as long as the budget
 * left. Chained messages carry what is left of that list, so each URL is tried once a
 * run and a failing URL cannot fill the next chunk. The order is
 *
 *   1. pages of vendors with a live license (their profile, products and pair pages);
 *   2. pages never inspected, in catalog order;
 *   3. the oldest inspection first.
 *
 * Group 1 is itself never-inspected first, then oldest. A third of the run is kept for
 * the other pages while any are due, because one vendor can have more pages than a run
 * can ask about, and every page must come round. A page inspected in the last
 * {@link USI_RECHECK_DAYS} days is not due. So the stored `checked_at` is the resume
 * point: the next run starts where this one stopped, with no cursor.
 *
 * ─── What is written, and what never is ──────────────────────────────────────
 *
 *   - Only Google's answer. A failed call, or an answer with no verdict, writes
 *     nothing: the old row keeps its old values and its old `checked_at`, and the
 *     failure is counted and named.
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
import { and, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import {
  billingAccounts,
  jobRuns,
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
  getGoogleAccessToken,
  parseServiceAccount,
  type TokenResult,
} from './google-service-account';
import { inspectUrl, type IndexStatus, type InspectErrorKind } from './gsc-inspection';
import {
  SEARCH_CONSOLE_CALL_TIMEOUT_MS,
  SEARCH_CONSOLE_RETRY_DELAYS_MS,
} from './search-console-api';
import {
  resolveSearchConsoleUrlEntities,
  SEARCH_CONSOLE_CANONICAL_HOST,
} from './search-console-url-entity';
import { SEARCH_INGEST_WWW_ORIGIN } from './search-ingest';

/** Google's published limit per property and day. */
export const USI_GOOGLE_DAILY_QUOTA = 2_000;
/** Kept free for a person using URL Inspection in the Search Console UI. Google does
 *  not say whether the UI draws on the same quota, so we assume it does. */
export const USI_MANUAL_RESERVE = 200;
/** Requests this job may make in any 24 hours: 2,000 less `gsc-inspect`'s 1,500
 *  (`GSC_INSPECT_RUN_BUDGET`) less the reserve. The spec asserts that sum. */
export const USI_RUN_BUDGET = 300;
/** Requests per message, about four minutes at the 25 a minute measured for
 *  `gsc-inspect`. Also what a message that crashed is charged. */
export const USI_CHUNK_REQUESTS = 100;
/** URLs asked, then committed, together. */
export const USI_SLICE = 12;
/** Calls in flight, the `gsc-inspect` value. */
export const USI_CONCURRENCY = 4;
/** The pace: a fifth of Google's 600 a minute. */
export const USI_MAX_PER_MINUTE = 120;
/** A page inspected more recently than this is not due. Under the weekly cadence, so
 *  every page is due again a week later, and an extra run mid-week moves on instead of
 *  repeating Sunday's pages. */
export const USI_RECHECK_DAYS = 5;
/** A message stops starting slices after this. One slice can add about 5 minutes when
 *  every call is slow, so it ends inside the 15-minute consumer cap. */
export const USI_TIME_BUDGET_MS = 5 * 60_000;
/** URLs an operator may name in one command: the most one run could ask about. */
export const USI_MAX_NAMED_URLS = USI_RUN_BUDGET;
/** A slice this long in which every call failed the same transient way means Google is
 *  down: the run stops instead of spending the budget on it. */
const USI_OUTAGE_SLICE = 5;
/** Failures kept in the `job_runs` detail. */
const FAILURES_KEPT = 20;
const ERROR_MESSAGE_MAX = 200;
const DAY_MS = 86_400_000;

export const SEARCH_CONSOLE_URLS_JOB = 'search-console-urls';
export const SEARCH_CONSOLE_URLS_RUN_METRIC = 'aeci.search_console_urls.run';
export const SEARCH_CONSOLE_URLS_ROWS_METRIC = 'aeci.search_console_urls.rows';

const ENGINE: SearchConsoleEngine = 'google';

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What a run covers. `sweep` is the scheduled run. The others are operator re-runs:
 *  `urls` a named list, `vendor` one vendor's pages, `all` the whole catalog oldest
 *  first with no age floor, so running it again carries on. */
export type UrlStatusTarget =
  | { kind: 'sweep' }
  | { kind: 'urls' }
  | { kind: 'vendor'; slug: string }
  | { kind: 'all' };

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
}

export interface UrlStatusFailure {
  url: string;
  /** `no_verdict`: Google answered 200 without a usable verdict. */
  outcome: InspectErrorKind | 'no_verdict';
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

export interface UrlStatusChunkResult {
  outcome: 'ok' | 'partial' | 'skipped' | 'failed';
  reason?: string;
  /** Present on the message that planned the run. */
  plan?: UrlStatusPlan;
  /** Requests in the last 24 hours, before and after this message. */
  budget: { limit: number; usedBefore: number; usedAfter: number };
  /** Requests this message made, retries included. The budget ledger reads it. */
  requests: number;
  /** URLs answered and stored. */
  written: number;
  /** URLs whose call failed. Their old rows stand. */
  failed: number;
  failures: UrlStatusFailure[];
  /** Pages this run will not ask about. While it goes on (`next` is set) that is only
   *  what an operator asked for beyond the budget. Once it stops, the rest too. */
  left: number;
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

// ─── The budget ledger ────────────────────────────────────────────────────────

/**
 * Requests this job made in the 24 hours before `now`, from `job_runs`. A finished
 * message carries its count. A message with none (it crashed, or never finished) is
 * charged {@link USI_CHUNK_REQUESTS}. The newest row, when unfinished, is the message
 * now running, and `inFlight: 'ignore'` leaves it out.
 */
export async function readInspectionUsage(
  db: Db,
  now: Date,
  inFlight: 'ignore' | 'charge' = 'ignore',
): Promise<number> {
  const rows = await db
    .select({ finishedAt: jobRuns.finishedAt, outcome: jobRuns.outcome, detail: jobRuns.detail })
    .from(jobRuns)
    .where(
      and(
        eq(jobRuns.job, SEARCH_CONSOLE_URLS_JOB),
        gte(jobRuns.startedAt, new Date(now.getTime() - DAY_MS).toISOString()),
      ),
    )
    .orderBy(desc(jobRuns.startedAt), desc(jobRuns.id));
  let used = 0;
  for (const [i, row] of rows.entries()) {
    if (i === 0 && row.finishedAt === null && inFlight === 'ignore') continue;
    if (row.outcome === 'skipped') continue;
    const requests = (row.detail as { requests?: unknown } | null)?.requests;
    used += typeof requests === 'number' ? requests : USI_CHUNK_REQUESTS;
  }
  return used;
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
  checkedAt: string | null;
}

export async function readCatalogPageStatus(db: Db): Promise<CatalogPageStatus[]> {
  const [catalog, licensed, statusRows] = await Promise.all([
    listCatalogUrls(db),
    readVendorPages(db, { kind: 'licensed' }),
    db
      .select({ url: searchConsoleUrlStatus.url, checkedAt: searchConsoleUrlStatus.checkedAt })
      .from(searchConsoleUrlStatus)
      .where(eq(searchConsoleUrlStatus.engine, ENGINE)),
  ]);
  const checked = new Map(statusRows.map((r) => [r.url, r.checkedAt]));
  return catalog.map((page) => {
    const url = `${SEARCH_INGEST_WWW_ORIGIN}${page.path}`;
    return {
      url,
      page,
      licensed: isVendorPage(page, licensed),
      checkedAt: checked.get(url) ?? null,
    };
  });
}

/** Never inspected first, then the oldest inspection. A stable sort, so ties keep
 *  catalog order: products, vendors, pairs, then taxonomy pages. */
function oldestFirst(pages: readonly CatalogPageStatus[]): CatalogPageStatus[] {
  const at = (p: CatalogPageStatus) => (p.checkedAt === null ? 0 : Date.parse(p.checkedAt));
  return [...pages].sort((a, b) => at(a) - at(b));
}

/** The scheduled run's URLs, in the order this file's header gives. */
export function planSweep(
  pages: readonly CatalogPageStatus[],
  allowance: number,
  startedAt: Date,
): { urls: string[]; plan: UrlStatusPlan } {
  const dueBefore = startedAt.getTime() - USI_RECHECK_DAYS * DAY_MS;
  const due = oldestFirst(
    pages.filter((p) => p.checkedAt === null || Date.parse(p.checkedAt) < dueBefore),
  );
  const licensed = due.filter((p) => p.licensed);
  const others = due.filter((p) => !p.licensed);
  const kept = Math.min(others.length, Math.floor(allowance / 3));
  const first = licensed.slice(0, allowance - kept);
  const chosen = [...first, ...others.slice(0, allowance - first.length)];
  return {
    urls: chosen.map((p) => p.url),
    plan: {
      pages: pages.length,
      due: due.length,
      licensedDue: licensed.length,
      neverInspected: due.filter((p) => p.checkedAt === null).length,
      chosen: chosen.length,
    },
  };
}

/** An operator run's URLs: everything in scope, oldest first, up to the budget. */
function planTargeted(
  pages: readonly CatalogPageStatus[],
  allowance: number,
): { urls: string[]; plan: UrlStatusPlan } {
  const urls = oldestFirst(pages)
    .slice(0, allowance)
    .map((p) => p.url);
  return {
    urls,
    plan: {
      pages: pages.length,
      due: pages.length,
      licensedDue: pages.filter((p) => p.licensed).length,
      neverInspected: pages.filter((p) => p.checkedAt === null).length,
      chosen: urls.length,
    },
  };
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

async function writeAnswers(
  db: Db,
  answers: readonly { url: string; status: IndexStatus; checkedAt: string }[],
): Promise<void> {
  if (answers.length === 0) return;
  const entities = await resolveSearchConsoleUrlEntities(
    db,
    answers.map((a) => a.url),
  );
  const stmts: BatchStmt[] = answers.map(({ url, status, checkedAt }) => {
    const values = {
      host: SEARCH_CONSOLE_CANONICAL_HOST,
      verdict: status.verdict ?? null,
      coverageState: status.coverageState ?? null,
      lastCrawledAt: status.lastCrawlTime ?? null,
      canonicalUrl: status.googleCanonical ?? null,
      ...entities.get(url)!,
      checkedAt,
    };
    return db
      .insert(searchConsoleUrlStatus)
      .values({ engine: ENGINE, url, ...values })
      .onConflictDoUpdate({
        target: [searchConsoleUrlStatus.engine, searchConsoleUrlStatus.url],
        set: values,
      });
  });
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

/**
 * Run one message of the job. Never throws on a Google failure. A D1 failure throws,
 * so the consumer retries the message.
 */
export async function runSearchConsoleUrlsChunk(
  deps: UrlStatusDeps,
  state: UrlStatusRunState,
): Promise<UrlStatusChunkResult> {
  const { db, fetchImpl = fetch, now = () => new Date(), sleep = realSleep } = deps;
  const result: UrlStatusChunkResult = {
    outcome: 'ok',
    budget: { limit: USI_RUN_BUDGET, usedBefore: 0, usedAfter: 0 },
    requests: 0,
    written: 0,
    failed: 0,
    failures: [],
    left: 0,
    next: null,
  };
  const account = parseServiceAccount(deps.serviceAccountJson);
  if (!account) return { ...result, outcome: 'skipped', reason: 'no_creds' };
  if (!deps.indexNowKey || !deps.publicSiteUrl) {
    return { ...result, outcome: 'skipped', reason: 'not_public' };
  }

  const began = now();
  const deadline = began.getTime() + USI_TIME_BUDGET_MS;
  const usedBefore = await readInspectionUsage(db, began);
  const allowance = Math.max(0, USI_RUN_BUDGET - usedBefore);
  result.budget = { limit: USI_RUN_BUDGET, usedBefore, usedAfter: usedBefore };

  // ── What to ask ───────────────────────────────────────────────────────────
  const { target } = state;
  let urls: string[];
  /** Pages the run was asked for and will not reach. Only an operator run owes them:
   *  the sweep's rest is next week's work. */
  let owed = 0;
  if (state.chunk > 0) {
    urls = state.urls ?? [];
  } else if (target.kind === 'urls') {
    urls = (state.urls ?? []).slice(0, allowance);
    owed = (state.urls?.length ?? 0) - urls.length;
  } else {
    const pages = await readCatalogPageStatus(db);
    let planned: ReturnType<typeof planSweep>;
    if (target.kind === 'sweep') {
      planned = planSweep(pages, allowance, new Date(state.startedAt));
      // No budget at all, with pages due: the run did nothing, so it must say so.
      if (allowance === 0) owed = planned.plan.due;
    } else {
      let scope = pages;
      if (target.kind === 'vendor') {
        const own = await readVendorPages(db, target);
        scope = pages.filter((p) => isVendorPage(p.page, own));
        if (scope.length === 0) {
          return { ...result, outcome: 'failed', reason: 'vendor_has_no_public_page' };
        }
      }
      // A queue retry of this message plans again: what it already answered is done.
      const todo = scope.filter((p) => p.checkedAt === null || p.checkedAt < state.startedAt);
      planned = planTargeted(todo, allowance);
      owed = todo.length - planned.urls.length;
    }
    urls = planned.urls;
    result.plan = planned.plan;
  }
  const done = await answeredSince(db, urls, state.startedAt);
  let queue = urls.filter((u) => !done.has(u));

  /** Ends the run here: nothing is chained, and what was not asked is counted. */
  const stop = (outcome: 'partial' | 'failed', reason: string): UrlStatusChunkResult => ({
    ...result,
    outcome,
    reason,
    left: queue.length + owed,
    next: null,
  });
  if (queue.length === 0) return owed > 0 ? stop('partial', 'budget_spent') : result;
  if (allowance === 0) return stop('partial', 'budget_spent');

  const token = await exchangeToken(deps, account);
  if (!token.ok) {
    return token.kind === 'refused'
      ? stop('failed', truncate(token.message))
      : stop('partial', 'token_transient');
  }

  // ── Ask, a slice at a time ────────────────────────────────────────────────
  const chunkLimit = Math.min(USI_CHUNK_REQUESTS, allowance);
  const takeAttempt = () => {
    if (result.requests >= chunkLimit) return false;
    result.requests++;
    return true;
  };
  let halt: { outcome: 'partial' | 'failed'; reason: string } | null = null;
  while (
    queue.length > 0 &&
    halt === null &&
    result.requests < chunkLimit &&
    now().getTime() < deadline
  ) {
    const slice = queue.slice(0, Math.min(USI_SLICE, chunkLimit - result.requests));
    const sliceBegan = now().getTime();
    const requestsBefore = result.requests;
    const settled = await mapWithConcurrency(slice, USI_CONCURRENCY, async (url) => {
      const answer = await inspectUrl(fetchImpl, token.token, url, {
        sleep,
        takeAttempt,
        timeoutMs: deps.callTimeoutMs ?? SEARCH_CONSOLE_CALL_TIMEOUT_MS,
      });
      return { url, answer, checkedAt: now().toISOString() };
    });

    const answers: { url: string; status: IndexStatus; checkedAt: string }[] = [];
    const kinds: UrlStatusFailure['outcome'][] = [];
    const unasked: string[] = [];
    for (const [i, s] of settled.entries()) {
      if (s.status === 'rejected') throw s.reason;
      const { answer, checkedAt } = s.value;
      const url = slice[i]!;
      if (answer.ok && hasVerdict(answer.status)) {
        answers.push({ url, status: answer.status, checkedAt });
        continue;
      }
      const failure: UrlStatusFailure = answer.ok
        ? { url, outcome: 'no_verdict', message: 'answer_without_verdict' }
        : { url, outcome: answer.kind, message: truncate(answer.message) };
      if (failure.outcome === 'budget') {
        unasked.push(url);
        continue;
      }
      kinds.push(failure.outcome);
      result.failed++;
      if (result.failures.length < FAILURES_KEPT) result.failures.push(failure);
    }
    await writeAnswers(db, answers);
    result.written += answers.length;
    queue = [...unasked, ...queue.slice(slice.length)];

    if (kinds.includes('quota')) halt = { outcome: 'partial', reason: 'quota' };
    else if (kinds.includes('auth'))
      halt = { outcome: 'failed', reason: 'google_refused_credential' };
    else if (
      slice.length >= USI_OUTAGE_SLICE &&
      kinds.filter((k) => k === 'transient').length === slice.length
    ) {
      halt = { outcome: 'partial', reason: 'google_unavailable' };
    }

    // The pace. Only a fast Google ever waits here.
    const minMs = ((result.requests - requestsBefore) * 60_000) / USI_MAX_PER_MINUTE;
    const wait = minMs - (now().getTime() - sliceBegan);
    if (halt === null && queue.length > 0 && wait > 0) await sleep(wait);
  }
  result.budget.usedAfter = usedBefore + result.requests;

  // ── Outcome and chain ─────────────────────────────────────────────────────
  if (halt !== null) return stop(halt.outcome, halt.reason);
  if (queue.length > 0 && result.budget.usedAfter < USI_RUN_BUDGET) {
    // What an operator run will not reach is reported now: later messages cannot see it.
    result.left = owed;
    result.next = queue;
  } else {
    result.left = queue.length + owed;
  }
  // Retries can use up the sweep's budget before its list ends. Those pages are first
  // in line next week, so that alone is not a fault. An operator run is short of what
  // it was asked for, so there it is.
  const short = result.left > 0 && (target.kind !== 'sweep' || owed > 0);
  if (result.failed > 0 || short) {
    result.outcome = 'partial';
    result.reason = result.failed > 0 ? 'inspections_failed' : 'budget_spent';
  }
  return result;
}
