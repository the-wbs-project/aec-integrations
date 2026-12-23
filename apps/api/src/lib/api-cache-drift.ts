/**
 * The daily API-cache drift check (AECI-2259, ADR 0060 decision 5).
 *
 * The API cache keeps a product or pair read for 24 hours and relies on the purge at
 * the purge send for freshness (`lib/api-cache.ts`). A writer whose purge misses a tag
 * leaves a stale entry for up to a day. This check finds that: it samples
 * {@link API_CACHE_DRIFT_SAMPLE} URLs (half products, half live pairs), reads each one
 * through the cache and once more fresh, and compares the bytes.
 *
 * The fresh read goes to the same `CachedReads` entrypoint with an `Authorization`
 * header. Workers Cache bypasses any request that carries one, and both cached
 * handlers ignore it (`api-cache.spec.ts` proves the bytes are the same with and
 * without it). So the comparison is cache against a live build of the same code.
 *
 * A differing URL is a finding, and its page tags are purged at once so the stale
 * entry goes. The finding names the URL. The fix is the missing tag in whichever writer
 * changed that page. Report-only beyond that one purge: it never edits data.
 */
import { WORKER_CONNECTION_LIMIT, mapWithConcurrency } from '@aeci/shared/concurrency';
import { liveIntegrationSql } from '@aeci/shared/live-integration';
import { visibleProductSql } from '@aeci/shared/listing-visibility';
import { sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import { API_CACHE_ROUTE_TAG, apiCacheTags } from './api-cache';
import { dbAll } from '../db/raw';

/** URLs sampled per run: Chris's ruling of 2026-11-29. */
export const API_CACHE_DRIFT_SAMPLE = 50;

/** The `Authorization` value that makes Workers Cache bypass. Never checked by anything. */
const BYPASS_AUTHORIZATION = 'Bearer api-cache-drift-check';

export interface ApiCacheDriftDeps {
  /** A read through the cache (`CachedReads.fetch`). */
  fetchCached(path: string): Promise<Response>;
  /** The same read with the cache bypassed. */
  fetchLive(path: string): Promise<Response>;
  /** Purge the cache by tags (`CachedReads.purgeCache`). */
  purge(tags: string[]): Promise<unknown>;
}

/** Deps over a `CachedReads` loopback, as the nightly job builds them. */
export function apiCacheDriftDepsFrom(cachedReads: {
  fetch(request: Request): Promise<Response>;
  purgeCache(options: { tags?: string[] }): Promise<unknown>;
}): ApiCacheDriftDeps {
  return {
    fetchCached: (path) => cachedReads.fetch(new Request(`https://api${path}`)),
    fetchLive: (path) =>
      cachedReads.fetch(
        new Request(`https://api${path}`, { headers: { authorization: BYPASS_AUTHORIZATION } }),
      ),
    purge: (tags) => cachedReads.purgeCache({ tags }),
  };
}

/** A random sample of cached URLs: visible products and live pairs, half each. */
async function samplePaths(db: Db, size: number): Promise<string[]> {
  const half = Math.ceil(size / 2);
  const productRows = await dbAll<{ slug: string }>(
    db,
    sql.raw(
      `SELECT p.slug FROM products p WHERE ${visibleProductSql('p')} ORDER BY random() LIMIT ${half}`,
    ),
  );
  const pairRows = await dbAll<{ a: string; b: string }>(
    db,
    sql.raw(
      `SELECT s.slug AS a, t.slug AS b FROM integrations i JOIN products s ON s.id = i.source_product_id JOIN products t ON t.id = i.target_product_id WHERE ${liveIntegrationSql('i')} ORDER BY random() LIMIT ${size - half}`,
    ),
  );
  return [
    ...productRows.map((r) => `/api/products/${encodeURIComponent(r.slug)}`),
    ...pairRows.map(
      (r) => `/api/products/${encodeURIComponent(r.a)}/integrations/${encodeURIComponent(r.b)}`,
    ),
  ];
}

export interface ApiCacheDriftFinding {
  lines: string[];
  note: string;
}

/** Compare cached and fresh reads for a sample; purge and report every stale URL. */
export async function checkApiCacheDrift(
  db: Db,
  deps: ApiCacheDriftDeps,
  size = API_CACHE_DRIFT_SAMPLE,
): Promise<ApiCacheDriftFinding> {
  const paths = await samplePaths(db, size);
  const settled = await mapWithConcurrency(paths, WORKER_CONNECTION_LIMIT, async (path) => {
    const cached = await deps.fetchCached(path);
    const cachedText = await cached.text();
    if (cached.status !== 200) return null;
    const live = await deps.fetchLive(path);
    const liveText = await live.text();
    if (live.status !== 200 || liveText === cachedText) return null;
    // Stale: drop this page's entries now. Never the bulk route tag.
    const tags = (apiCacheTags(new URL(`https://api${path}`), JSON.parse(liveText)) ?? []).filter(
      (t) => t !== API_CACHE_ROUTE_TAG,
    );
    if (tags.length > 0) await deps.purge(tags);
    return `${path} — the cached copy differs from a fresh build; purged ${tags.length} tag(s)`;
  });
  const lines: string[] = [];
  let errors = 0;
  for (const r of settled) {
    if (r.status === 'rejected') errors += 1;
    else if (r.value) lines.push(r.value);
  }
  return {
    lines,
    note: `sampled ${paths.length} cached reads${errors ? `, ${errors} could not be read` : ''}`,
  };
}
