/**
 * Google's stored index answer for named pages (AECI-937, `VENDOR_PERFORMANCE_SPEC.md`
 * §6.2). The read hook for the Performance report. The caller passes the paths of the
 * pages it lists, so a renamed page's old URL can never answer for the new one.
 *
 * A page Google has not been asked about is `unavailable`, never "not indexed". On an
 * inspected page, a null field means Google left it out: no `last_crawled_at` means
 * Google reports no crawl, no `google_canonical` means it chose none.
 *
 * Do not add the verdicts up into an indexed-page count for the site
 * (`ADMIN_PANEL_SPEC.md` §5.24.10 rule 5): the answers have different dates.
 */

import { and, eq, sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import { searchConsoleUrlStatus } from '../db/schema';
import { SEARCH_INGEST_WWW_ORIGIN } from './search-ingest';

export type GoogleIndexStatus =
  | {
      /** Google's word: `PASS` (indexed), `NEUTRAL` (left out), `FAIL` (error), `PARTIAL`. */
      verdict: string;
      /** Google's sentence, e.g. "Submitted and indexed". */
      coverage_state: string | null;
      last_crawled_at: string | null;
      google_canonical: string | null;
      /** When we asked. Every figure here is as of this moment. */
      checked_at: string;
    }
  | { unavailable: 'not_inspected' };

/** The stored form: the sitemap's URLs have no trailing slash, except the root. */
const urlOf = (path: string) =>
  `${SEARCH_INGEST_WWW_ORIGIN}${path.length > 1 ? path.replace(/\/+$/, '') || '/' : path}`;

/** One entry per path given, keyed by the path as given (`/products/revit`). */
export async function readGoogleIndexStatus(
  db: Db,
  paths: readonly string[],
): Promise<Map<string, GoogleIndexStatus>> {
  const out = new Map<string, GoogleIndexStatus>(
    paths.map((path) => [path, { unavailable: 'not_inspected' }]),
  );
  if (out.size === 0) return out;
  const urls = [...new Set([...out.keys()].map(urlOf))];
  const rows = await db
    .select({
      url: searchConsoleUrlStatus.url,
      verdict: searchConsoleUrlStatus.verdict,
      coverageState: searchConsoleUrlStatus.coverageState,
      lastCrawledAt: searchConsoleUrlStatus.lastCrawledAt,
      canonicalUrl: searchConsoleUrlStatus.canonicalUrl,
      checkedAt: searchConsoleUrlStatus.checkedAt,
    })
    .from(searchConsoleUrlStatus)
    .where(
      and(
        eq(searchConsoleUrlStatus.engine, 'google'),
        // One bound parameter however long the list: D1 caps a statement at 100.
        sql`${searchConsoleUrlStatus.url} in (select value from json_each(${JSON.stringify(urls)}))`,
      ),
    );
  const byUrl = new Map(rows.map((r) => [r.url, r]));
  for (const path of out.keys()) {
    const r = byUrl.get(urlOf(path));
    if (!r || r.verdict === null) continue;
    out.set(path, {
      verdict: r.verdict,
      coverage_state: r.coverageState,
      last_crawled_at: r.lastCrawledAt,
      google_canonical: r.canonicalUrl,
      checked_at: r.checkedAt,
    });
  }
  return out;
}
