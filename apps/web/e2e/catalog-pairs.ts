/**
 * AECI-2394: find real product pairs in the local catalog, so a spec doesn't pin
 * fixture slugs.
 *
 * The specs read the unfiltered `GET /api/integrations` for this until AECI-2394
 * retired it. This walks the public reads that remain instead. It takes one page of
 * `/api/products`, puts the products with an integration on record
 * (`integration_count`) first, and reads each one's detail for its endpoint rows.
 * The walk is bounded by `maxProducts` detail reads.
 */
import type { APIRequestContext } from '@playwright/test';

export interface CatalogPair {
  context: string;
  other: string;
}

interface EndpointRow {
  source?: { slug?: string };
  target?: { slug?: string };
}

/**
 * Up to `limit` distinct pairs, in catalog order. Empty when the catalog has no
 * integration, or when a read fails.
 */
export async function findCatalogPairs(
  request: APIRequestContext,
  { limit = 25, maxProducts = 8 }: { limit?: number; maxProducts?: number } = {},
): Promise<CatalogPair[]> {
  const res = await request.get('/api/products?perPage=100&sort=name');
  if (!res.ok()) return [];
  const products = ((await res.json()) as { data?: { slug: string; integration_count?: number }[] })
    .data;
  // Products with an integration on record go first. The rest follow, so a stale
  // `integration_count` costs reads, not a silently skipped spec.
  const all = products ?? [];
  const hasEdges = (p: { integration_count?: number }) => (p.integration_count ?? 0) > 0;
  const ordered = [...all.filter(hasEdges), ...all.filter((p) => !hasEdges(p))];

  const pairs: CatalogPair[] = [];
  const seen = new Set<string>();
  for (const product of ordered.slice(0, maxProducts)) {
    const detail = await request.get(`/api/products/${product.slug}`);
    if (!detail.ok()) continue;
    const body = (await detail.json()) as {
      integrations_as_source?: EndpointRow[];
      integrations_as_target?: EndpointRow[];
    };
    for (const row of [
      ...(body.integrations_as_source ?? []),
      ...(body.integrations_as_target ?? []),
    ]) {
      const context = row.source?.slug;
      const other = row.target?.slug;
      if (!context || !other || context === other) continue;
      const key = `${context}/${other}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push({ context, other });
      if (pairs.length >= limit) return pairs;
    }
  }
  return pairs;
}

/** The first real pair, or `null` when the catalog has none. */
export async function findCatalogPair(request: APIRequestContext): Promise<CatalogPair | null> {
  return (await findCatalogPairs(request, { limit: 1 }))[0] ?? null;
}
