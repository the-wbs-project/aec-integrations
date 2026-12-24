/**
 * Product-name matching through the site's Algolia index (AECI-2489).
 *
 * `find_products` matched names by exact substring only, so "Procor" or "BB
 * Revu" found nothing. The site's search box already handles typos through
 * Algolia. This asks the same index which product slugs a typed name could
 * mean. `find_products` then reads those slugs from D1 under its own filters
 * and its own A to Z order, so Algolia's ranking never orders an answer.
 *
 * ── WHAT IT USES ─────────────────────────────────────────────────────────────
 * - The SEARCH-ONLY key (`ALGOLIA_SEARCH_KEY`). It can only query, and the site
 *   already ships it in every page (`apps/web/src/algolia-bootstrap-inject.ts`).
 *   The management key is never set on this Worker.
 * - The production products index (`ALGOLIA_PRODUCTS_INDEX`), because both
 *   tiers of this Worker read the production database (AECI-2486).
 * - `restrictSearchableAttributes: ['name']`, so a match in a description,
 *   which a vendor writes, cannot pull a product in.
 * - Only `slug` is retrieved. Nothing else from the record reaches the agent.
 *
 * ── FAILURE IS NORMAL ────────────────────────────────────────────────────────
 * Missing credentials, a timeout, a non-2xx or a malformed body all return
 * `{ ok: false }`, and the caller keeps its D1 substring match. Nothing throws.
 * Every unread body is released (`discardResponseBody`, AECI-666): a Worker
 * holds about six pending connections, and a cancelled `fetch` never settles.
 */
import { discardResponseBody } from '@aeci/shared/response-drain';

import type { Env } from '../env';

/** Hits asked for. A typed name means a handful of products, not a page. */
export const ALGOLIA_MAX_HITS = 20;

/** Give up after this long and fall back to D1. */
export const ALGOLIA_TIMEOUT_MS = 2000;

/** Algolia app ids are alphanumeric. Checked before the id becomes a hostname. */
const APP_ID_RE = /^[A-Za-z0-9]+$/;

export type AlgoliaCaller = Pick<
  Env,
  'ALGOLIA_APP_ID' | 'ALGOLIA_SEARCH_KEY' | 'ALGOLIA_PRODUCTS_INDEX'
> & {
  /** Injected by specs. Defaults to the global `fetch`. */
  algoliaFetch?: typeof fetch;
};

export type AlgoliaSlugs =
  | { ok: true; slugs: string[] }
  | {
      ok: false;
      reason: 'not_configured' | 'timeout_or_network' | 'upstream_error' | 'malformed';
    };

/** The product slugs Algolia matches to a typed name, best match first. */
export async function algoliaProductSlugs(
  env: AlgoliaCaller,
  query: string,
): Promise<AlgoliaSlugs> {
  const appId = env.ALGOLIA_APP_ID;
  const key = env.ALGOLIA_SEARCH_KEY;
  const index = env.ALGOLIA_PRODUCTS_INDEX;
  if (!appId || !key || !index || !APP_ID_RE.test(appId)) {
    return { ok: false, reason: 'not_configured' };
  }

  const url = `https://${appId}-dsn.algolia.net/1/indexes/${encodeURIComponent(index)}/query`;
  const doFetch = env.algoliaFetch ?? fetch;

  let res: Response;
  try {
    res = await doFetch(url, {
      method: 'POST',
      headers: {
        'x-algolia-application-id': appId,
        'x-algolia-api-key': key,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        query,
        hitsPerPage: ALGOLIA_MAX_HITS,
        restrictSearchableAttributes: ['name'],
        attributesToRetrieve: ['slug'],
        attributesToHighlight: [],
        attributesToSnippet: [],
        // Agent lookups are not site searches; keep them out of search analytics.
        analytics: false,
        clickAnalytics: false,
      }),
      signal: AbortSignal.timeout(ALGOLIA_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: 'timeout_or_network' };
  }

  if (!res.ok) {
    discardResponseBody(res);
    return { ok: false, reason: 'upstream_error' };
  }

  try {
    const body = (await res.json()) as { hits?: unknown };
    if (!Array.isArray(body.hits)) return { ok: false, reason: 'malformed' };
    const slugs = body.hits
      .map((hit: unknown) =>
        hit !== null && typeof hit === 'object' ? (hit as { slug?: unknown }).slug : undefined,
      )
      .filter((slug): slug is string => typeof slug === 'string' && slug !== '');
    return { ok: true, slugs };
  } catch {
    // `res.json()` locked the body; this no-ops then, and keeps the rule unconditional.
    discardResponseBody(res);
    return { ok: false, reason: 'malformed' };
  }
}
