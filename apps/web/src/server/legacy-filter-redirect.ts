/**
 * AECI-2572 — the 301 for an old directory filter link.
 *
 * Until AECI-2572 the filter sidebar on `/products` and the four term browse pages
 * wrote term UUIDs to the URL (`?category_id=<uuid>,<uuid>`). It now writes term
 * slugs (`?category=bim,mep`). Old links live on in bookmarks, emails and shared
 * messages, so a listing URL that still carries a `{kind}_id` param is answered
 * with a permanent redirect to the slug form.
 *
 * The `Location` keeps only the listing cache-key params (`LISTING_CACHE_KEY_PARAMS`),
 * like the retired-slug 301 in `taxonomy-browse.resolver.ts`. The redirect is
 * edge-cached under that key, so a `Location` built from the raw query would serve
 * one visitor's `utm_*` to every later visitor of the same key.
 *
 * An id that names no term is dropped. A slug list already in the URL is kept and
 * merged with the translated ids. The merged list is sorted, as the sidebar writes it.
 */
import type { TaxonomyResponse } from '@aeci/shared';

import { LISTING_CACHE_KEY_PARAMS } from '../app/core/listing-cache-key-params';

/** Each retired id param, the slug param that replaced it, and its key in `/api/taxonomy`. */
export const LEGACY_FILTER_PARAMS = [
  { legacy: 'category_id', param: 'category', key: 'categories' },
  { legacy: 'audience_id', param: 'audience', key: 'audiences' },
  { legacy: 'phase_id', param: 'phase', key: 'phases' },
  { legacy: 'trade_id', param: 'trade', key: 'trades' },
] as const;

const LEGACY_NAMES: ReadonlySet<string> = new Set(LEGACY_FILTER_PARAMS.map((p) => p.legacy));

/** True when the URL carries any retired `{kind}_id` filter param. */
export function hasLegacyFilterParams(search: URLSearchParams): boolean {
  return LEGACY_FILTER_PARAMS.some((p) => search.has(p.legacy));
}

/** The term lists the translation reads. `/api/taxonomy` returns all four in one call. */
export type LegacyFilterTerms = Pick<
  TaxonomyResponse,
  'categories' | 'audiences' | 'phases' | 'trades'
>;

/** No terms: every id is dropped. The fallback target when the taxonomy read fails. */
export const NO_TERMS: LegacyFilterTerms = {
  categories: [],
  audiences: [],
  phases: [],
  trades: [],
};

function csv(values: Iterable<string>): string[] {
  const out: string[] = [];
  for (const value of values) {
    for (const part of value.split(',')) {
      const trimmed = part.trim();
      if (trimmed.length > 0) out.push(trimmed);
    }
  }
  return out;
}

/**
 * The redirect target's path and query for a listing URL with retired id params.
 * Pure: the caller fetches the terms. Returns a path starting with `/`.
 */
export function legacyFilterLocation(url: URL, terms: LegacyFilterTerms): string {
  const values = new Map<string, string>();
  for (const name of LISTING_CACHE_KEY_PARAMS) {
    if (LEGACY_NAMES.has(name)) continue;
    const all = url.searchParams.getAll(name);
    if (all.length > 0) values.set(name, all[all.length - 1] ?? '');
  }

  for (const { legacy, param, key } of LEGACY_FILTER_PARAMS) {
    const ids = csv(url.searchParams.getAll(legacy));
    if (ids.length === 0) continue;
    const slugById = new Map(terms[key].map((t) => [t.id, t.slug]));
    const slugs = new Set(csv(url.searchParams.getAll(param)));
    for (const id of ids) {
      const slug = slugById.get(id);
      if (slug) slugs.add(slug);
    }
    if (slugs.size > 0) values.set(param, [...slugs].sort().join(','));
    else values.delete(param);
  }

  // Allowlist order, so one cache key always produces one `Location`. Commas stay
  // literal, as the Angular router writes them.
  const query = LISTING_CACHE_KEY_PARAMS.filter((name) => values.has(name))
    .map(
      (name) =>
        `${encodeURIComponent(name)}=${encodeURIComponent(values.get(name) ?? '').replace(/%2C/gi, ',')}`,
    )
    .join('&');
  return query.length > 0 ? `${url.pathname}?${query}` : url.pathname;
}
