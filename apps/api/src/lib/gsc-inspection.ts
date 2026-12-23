/**
 * Search Console URL Inspection transport and the close/tag decision (AECI-1236,
 * §20.2, ADR 0031's 2026-10-05 amendment).
 *
 * The URL Inspection API is **read-only**. It answers "what does Google's index
 * hold for this URL", with `verdict`, `coverageState`, `pageFetchState` and
 * `lastCrawlTime`. It cannot request indexing: that is still a person in Search
 * Console (AECI-747). The daily job (`gsc-inspect-job.ts`) uses the answer to
 * close worklist rows Google has already re-crawled and to tag the rest.
 *
 * Pure apart from the injected `fetchImpl` and `sleep`, and never throws: every
 * failure is a structured result, so one bad URL cannot end a run.
 *
 * Quota (Google's published limits, per property): 2,000 calls a day and 600 a
 * minute (https://developers.google.com/webmaster-tools/limits, read 2026-12-23). A
 * 429 is NOT retried here. Inside one run a 429 almost always means
 * the daily quota is spent, and retrying would only burn the run's wall time,
 * so the caller halts on it instead.
 */

import { discardResponseBody } from '@aeci/shared/response-drain';

import { SEARCH_CONSOLE_READONLY_SCOPE, SEARCH_CONSOLE_SITE } from './google-service-account';
import { settleWithin } from './settle-within';

// The service account and token exchange moved to `./google-service-account` when
// the weekly search ingest became a second reader (AECI-820). Re-exported so the
// inspection run and its specs keep one import site.
export {
  GOOGLE_TOKEN_ENDPOINT,
  getGoogleAccessToken,
  parseServiceAccount,
  SEARCH_CONSOLE_SITE,
  type GoogleServiceAccount,
  type TokenFailureKind,
  type TokenResult,
} from './google-service-account';

export const URL_INSPECTION_ENDPOINT =
  'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect';
/** Read-only. The service account can inspect, never change the property. The
 *  scope is shared with the search ingest; this name is kept for its readers. */
export const URL_INSPECTION_SCOPE = SEARCH_CONSOLE_READONLY_SCOPE;

/** Waits before the 2nd and 3rd attempt on a 5xx or a dropped connection. */
export const INSPECT_RETRY_DELAYS_MS = [2_000, 5_000] as const;

/** The fields of `inspectionResult.indexStatusResult` this module reads. */
export interface IndexStatus {
  verdict?: string;
  coverageState?: string;
  pageFetchState?: string;
  indexingState?: string;
  lastCrawlTime?: string;
  /** The canonical Google chose. Absent when the page is not indexed. */
  googleCanonical?: string;
}

export type InspectErrorKind =
  /** 429, or a 403 whose reason is a quota one: the run halts. Usually the daily quota
   *  is spent. Google also answers this way for a blocked project, so the caller alerts
   *  when it is not ordinary (`lib/inspection-quota-halt.ts`). */
  | 'quota'
  /** 401 / 403. The key is wrong or lost access to the property: the run halts. */
  | 'auth'
  /** 5xx or a dropped connection, still failing after the retries. */
  | 'transient'
  /** Any other 4xx, e.g. a URL outside the property. */
  | 'rejected'
  /** `takeAttempt` refused the first attempt: no request was made. */
  | 'budget';

export type InspectResult =
  | { ok: true; status: IndexStatus }
  | { ok: false; kind: InspectErrorKind; message: string };

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The `message` of an attempt that outlasted `timeoutMs`. */
export const INSPECT_TIMEOUT_MESSAGE = 'timeout';

/** 403 reasons that mean a limit, not a refused key. The first seven are the older
 *  `error.errors[].reason` (https://developers.google.com/webmaster-tools/v1/errors).
 *  The last two are the newer `google.rpc.ErrorInfo` in `error.details[]`
 *  (https://github.com/googleapis/googleapis/blob/master/google/api/error_reason.proto).
 *  Both read 2026-12-23. */
const QUOTA_REASONS = new Set([
  'dailyLimitExceeded',
  'quotaExceeded',
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'concurrentLimitExceeded',
  'servingLimitExceeded',
  'limitExceeded',
  'RATE_LIMIT_EXCEEDED',
  'RESOURCE_QUOTA_EXCEEDED',
]);
const ERROR_INFO_TYPE = 'type.googleapis.com/google.rpc.ErrorInfo';

/** Reads a 403 body to tell a spent quota from a refused key. Consumes the body. Google
 *  uses `dailyLimitExceeded` for a project "blocked due to abuse" too, and only the
 *  message says so. That one is a refusal. */
async function isQuotaRefusal(res: Response): Promise<boolean> {
  try {
    const { error } = (await res.json()) as {
      error?: {
        message?: unknown;
        errors?: { reason?: unknown; message?: unknown }[];
        details?: { '@type'?: unknown; reason?: unknown }[];
      };
    };
    const older = Array.isArray(error?.errors) ? error.errors : [];
    const newer = (Array.isArray(error?.details) ? error.details : []).filter(
      (d) => d?.['@type'] === ERROR_INFO_TYPE,
    );
    const messages = [error?.message, ...older.map((e) => e?.message)];
    if (messages.some((m) => typeof m === 'string' && /\babuse\b/i.test(m))) return false;
    return [...older, ...newer].some((e) => QUOTA_REASONS.has(String(e?.reason)));
  } catch {
    return false;
  }
}

/** One attempt: the request and its body read. Never throws. `retry` marks a failure
 *  worth another attempt. Every body is read or discarded here, so an attempt the
 *  timeout abandoned still frees its connection. */
async function attemptInspect(
  fetchImpl: typeof fetch,
  endpoint: string,
  init: RequestInit,
): Promise<{ retry: boolean; result: InspectResult }> {
  const failed = (retry: boolean, kind: InspectErrorKind, message: string) => ({
    retry,
    result: { ok: false as const, kind, message },
  });
  let res: Response;
  try {
    res = await fetchImpl(endpoint, init);
  } catch (error) {
    return failed(true, 'transient', error instanceof Error ? error.message : 'network_error');
  }
  if (res.ok) {
    try {
      const body = (await res.json()) as {
        inspectionResult?: { indexStatusResult?: IndexStatus };
      };
      const status = body.inspectionResult?.indexStatusResult ?? {};
      return { retry: false, result: { ok: true, status } };
    } catch {
      return failed(true, 'transient', 'unparseable_body');
    }
  }
  const message = `http_${res.status}`;
  if (res.status === 403) {
    return failed(false, (await isQuotaRefusal(res)) ? 'quota' : 'auth', message);
  }
  discardResponseBody(res);
  if (res.status === 429) return failed(false, 'quota', message);
  if (res.status === 401) return failed(false, 'auth', message);
  if (res.status < 500) return failed(false, 'rejected', message);
  return failed(true, 'transient', message);
}

/**
 * Inspect one URL. `takeAttempt` is asked before every request, the retries
 * included, because Google counts requests and not URLs: false means "no budget
 * left". It is the only thing here that may throw. `timeoutMs` ends an attempt that
 * never settles, as `transient`, with no retry (AECI-2076). Without either option every
 * attempt runs, unbounded.
 */
export async function inspectUrl(
  fetchImpl: typeof fetch,
  token: string,
  url: string,
  opts: {
    site?: string;
    endpoint?: string;
    sleep?: (ms: number) => Promise<void>;
    takeAttempt?: () => boolean | Promise<boolean>;
    timeoutMs?: number;
  } = {},
): Promise<InspectResult> {
  const {
    site = SEARCH_CONSOLE_SITE,
    endpoint = URL_INSPECTION_ENDPOINT,
    sleep = realSleep,
    takeAttempt = () => true,
    timeoutMs,
  } = opts;
  const init: RequestInit = {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ inspectionUrl: url, siteUrl: site }),
  };
  let last: InspectResult = { ok: false, kind: 'budget', message: 'not_attempted' };
  for (let attempt = 0; attempt <= INSPECT_RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await sleep(INSPECT_RETRY_DELAYS_MS[attempt - 1]!);
    if (!(await takeAttempt())) return last;
    let outcome: { retry: boolean; result: InspectResult };
    if (timeoutMs === undefined) {
      outcome = await attemptInspect(fetchImpl, endpoint, init);
    } else {
      const watched = await settleWithin(
        (signal) => attemptInspect(fetchImpl, endpoint, { ...init, signal }),
        timeoutMs,
      );
      if (watched.timedOut) {
        return { ok: false, kind: 'transient', message: INSPECT_TIMEOUT_MESSAGE };
      }
      outcome = watched.value;
    }
    if (!outcome.retry) return outcome.result;
    last = outcome.result;
  }
  return last;
}

/** Why a row still needs a person, from one inspection. Stored in `inspect_reason`. */
export const GSC_INSPECT_REASONS = [
  /** Indexed, but Google's last crawl came before the page's last change. */
  'crawl_predates_change',
  'unknown_to_google',
  'discovered_not_indexed',
  'crawled_not_indexed',
  /** Google saw a `noindex`. A request helps once the page is indexable. */
  'excluded_noindex',
  /** Google saw a redirect at this URL. */
  'page_with_redirect',
  /** Google's fetch failed: 404, soft 404, server error, blocked. Never closed (ADR 0030). */
  'page_fetch_failed',
  'not_indexed_other',
] as const;
export type GscInspectReason = (typeof GSC_INSPECT_REASONS)[number];

export type InspectDecision = { action: 'close' } | { action: 'tag'; reason: GscInspectReason };

/** `pageFetchState` values that mean Google's fetch did not succeed. */
const FETCH_FAILED = new Set([
  'SOFT_404',
  'BLOCKED_ROBOTS_TXT',
  'NOT_FOUND',
  'ACCESS_DENIED',
  'SERVER_ERROR',
  'REDIRECT_ERROR',
  'ACCESS_FORBIDDEN',
  'BLOCKED_4XX',
  'INTERNAL_CRAWL_ERROR',
  'INVALID_URL',
]);

/**
 * Close or tag one row.
 *
 * **Close only when Google reports the page indexed (`PASS`) AND its last crawl is
 * strictly after `changedAt`.** `changedAt` is `last_changed_at`, falling back to
 * `queued_at` for a row written before migration 0064. It must not be `queued_at`
 * alone: a re-enqueue leaves `queued_at` untouched (ADR 0031 §4), so a page edited
 * again after Google's crawl would look done.
 *
 * A failed fetch is tagged, never closed. A 404 says the page is gone *to Google*;
 * it is not our evidence that nobody needs the row (ADR 0030: never infer a delete
 * from absence).
 */
export function decideInspection(status: IndexStatus, changedAt: string): InspectDecision {
  const crawl = status.lastCrawlTime ? Date.parse(status.lastCrawlTime) : NaN;
  const changed = Date.parse(changedAt);
  if (status.verdict === 'PASS' && Number.isFinite(crawl) && crawl > changed) {
    return { action: 'close' };
  }
  if (status.pageFetchState && FETCH_FAILED.has(status.pageFetchState)) {
    return { action: 'tag', reason: 'page_fetch_failed' };
  }
  if (status.verdict === 'PASS') return { action: 'tag', reason: 'crawl_predates_change' };
  if (
    status.indexingState === 'BLOCKED_BY_META_TAG' ||
    status.indexingState === 'BLOCKED_BY_HTTP_HEADER'
  ) {
    return { action: 'tag', reason: 'excluded_noindex' };
  }
  const coverage = (status.coverageState ?? '').toLowerCase();
  if (coverage.includes('redirect')) return { action: 'tag', reason: 'page_with_redirect' };
  if (coverage.includes('unknown to google')) return { action: 'tag', reason: 'unknown_to_google' };
  if (coverage.startsWith('discovered')) return { action: 'tag', reason: 'discovered_not_indexed' };
  if (coverage.startsWith('crawled')) return { action: 'tag', reason: 'crawled_not_indexed' };
  if (coverage.includes('noindex')) return { action: 'tag', reason: 'excluded_noindex' };
  return { action: 'tag', reason: 'not_indexed_other' };
}
