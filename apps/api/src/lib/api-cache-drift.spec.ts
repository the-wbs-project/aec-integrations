/**
 * The daily API-cache drift check (AECI-2259): a cached read that differs from a fresh
 * build is reported and purged; a matching one is not.
 */
import { describe, expect, it, vi } from 'vitest';

import { integrations, products } from '../db/schema';
import { makeTestDb } from '../test/d1';
import { checkApiCacheDrift, type ApiCacheDriftDeps } from './api-cache-drift';
import { runDataQualityChecks } from './data-quality';

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

async function seeded() {
  const t = await makeTestDb();
  await t.db.insert(products).values([
    { id: u(1), slug: 'revit', name: 'Revit', promotionStatus: 'promoted' },
    { id: u(2), slug: 'navisworks', name: 'Navisworks', promotionStatus: 'promoted' },
  ]);
  await t.db
    .insert(integrations)
    .values({ id: u(3), sourceProductId: u(1), targetProductId: u(2) });
  return t;
}

function deps(staleFor: (path: string) => boolean): ApiCacheDriftDeps & { purged: string[][] } {
  const purged: string[][] = [];
  const body = (path: string, stale: boolean) =>
    JSON.stringify({ slug: path.split('/')[3], vendor: { slug: 'autodesk' }, v: stale ? 1 : 2 });
  return {
    purged,
    fetchCached: async (path) => new Response(body(path, staleFor(path))),
    fetchLive: async (path) => new Response(body(path, false)),
    purge: async (tags) => void purged.push(tags),
  };
}

describe('checkApiCacheDrift', () => {
  it('samples products and live pairs, and reports nothing when cache and fresh agree', async () => {
    const t = await seeded();
    try {
      const d = deps(() => false);
      const seen: string[] = [];
      const fetchCached = d.fetchCached;
      d.fetchCached = async (p) => (seen.push(p), fetchCached(p));
      const finding = await checkApiCacheDrift(t.db, d);
      expect(finding.lines).toEqual([]);
      expect(seen.sort()).toEqual([
        '/api/products/navisworks',
        '/api/products/revit',
        '/api/products/revit/integrations/navisworks',
      ]);
      expect(d.purged).toEqual([]);
    } finally {
      t.dispose();
    }
  });

  it('reports a stale cached read and purges its page tags, never the bulk tag', async () => {
    const t = await seeded();
    try {
      const d = deps((p) => p === '/api/products/revit');
      const finding = await checkApiCacheDrift(t.db, d);
      expect(finding.lines).toHaveLength(1);
      expect(finding.lines[0]).toContain('/api/products/revit');
      expect(d.purged).toHaveLength(1);
      expect(d.purged[0]).toEqual(expect.arrayContaining(['product:revit', 'vendor:autodesk']));
      expect(d.purged[0]).not.toContain('route:api-cache');
    } finally {
      t.dispose();
    }
  });

  it('is skipped in the suite when no CachedReads loopback is wired', async () => {
    const t = await seeded();
    try {
      const results = await runDataQualityChecks({
        db: t.db,
        now: new Date('2026-12-01T00:00:00Z'),
        fetchImpl: vi.fn(async () => new Response(null)) as unknown as typeof fetch,
      });
      expect(results.find((r) => r.id === 'api_cache_drift')).toMatchObject({ skipped: true });
    } finally {
      t.dispose();
    }
  });
});
