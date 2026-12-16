import { describe, expect, it } from 'vitest';

import {
  integrationsBetweenCategories,
  type IntegrationsBetweenCategoriesResult,
} from './integrations-between-categories';
import {
  addCategory,
  addEvidencedPair,
  addIntegration,
  IDS,
  seedCatalog,
} from '../test/catalog-fixture';
import type { ShimHandle } from '../test/d1';

/**
 * Category `erp`: Access Coins Evo, Zoho, ADP Workforce Now, openBIM (hybrid)
 * and Agave ERP Sync (connector). Category `ai`: eSUB, iSqFt, adp workforce now
 * and the unpromoted Hidden Product.
 *
 * Edges:
 *  - Access → eSUB, direct.
 *  - iSqFt → Zoho, direct. Zoho is the TARGET, so the edge is read from its far end.
 *  - Zoho → eSUB direct, and Zoho / eSUB through a connector: delivered both ways.
 *  - openBIM / adp workforce now through a connector. openBIM is a hybrid.
 *  - Agave ERP Sync → eSUB, direct. Agave is a connector.
 *  - ADP Workforce Now → Hidden Product. The partner is not promoted.
 *  - ADP Workforce Now → iSqFt, retired.
 */
async function seed(): Promise<ShimHandle> {
  const t = await seedCatalog();
  addCategory(t, 'c-erp', 'erp', 'Accounting & ERP', [
    IDS.access,
    IDS.zoho,
    IDS.adpUpper,
    IDS.openbim,
    IDS.connector,
  ]);
  addCategory(t, 'c-ai', 'ai', 'AI', [IDS.esub, IDS.isqft, IDS.adpLower, IDS.unpromoted]);
  addIntegration(t, 'i-access-esub', IDS.access, IDS.esub, 'api');
  addIntegration(t, 'i-isqft-zoho', IDS.isqft, IDS.zoho, 'native');
  addIntegration(t, 'i-zoho-esub', IDS.zoho, IDS.esub, 'api');
  addEvidencedPair(t, 'e-zoho-esub', IDS.zoho, IDS.esub);
  addEvidencedPair(t, 'e-openbim-adp', IDS.openbim, IDS.adpLower);
  addIntegration(t, 'i-agave-esub', IDS.connector, IDS.esub, 'api');
  addIntegration(t, 'i-adp-hidden', IDS.adpUpper, IDS.unpromoted, 'api');
  addIntegration(t, 'i-adp-isqft', IDS.adpUpper, IDS.isqft, 'api');
  t.raw
    .prepare(`UPDATE integrations SET retired_at = '2026-01-02T00:00:00.000Z' WHERE id = ?`)
    .run('i-adp-isqft');
  return t;
}

type Found = Extract<IntegrationsBetweenCategoriesResult, { found: true }>;

function found(result: IntegrationsBetweenCategoriesResult): Found {
  if (!('found' in result)) throw new Error(`not found: ${JSON.stringify(result)}`);
  return result;
}

describe('integrations_between_categories (AECI-2554)', () => {
  it('lists the products in A with a partner in B, A to Z, with the true total', async () => {
    const t = await seed();
    const out = found(
      await integrationsBetweenCategories(t.db, { category: 'erp', partnerCategory: 'ai' }),
    );
    expect(out.total).toBe(3);
    expect(out.returned).toBe(3);
    expect(out.truncated).toBe(false);
    expect(out.products).toEqual([
      {
        slug: 'access-coins-evo',
        name: 'Access Coins Evo',
        partner_count: 1,
        partners: [{ slug: 'esub', name: 'eSUB', delivery: 'direct' }],
      },
      {
        slug: 'openbim',
        name: 'openBIM',
        partner_count: 1,
        partners: [
          { slug: 'adp-workforce-now-eu', name: 'adp workforce now', delivery: 'connector' },
        ],
      },
      {
        slug: 'zoho',
        name: 'Zoho',
        partner_count: 2,
        partners: [
          { slug: 'esub', name: 'eSUB', delivery: 'both' },
          { slug: 'isqft', name: 'iSqFt', delivery: 'direct' },
        ],
      },
    ]);
    t.dispose();
  });

  it('counts the total before the page is cut', async () => {
    // Guards: the true total, not the page size. COUNT(*) OVER () runs before LIMIT.
    const t = await seed();
    const out = found(
      await integrationsBetweenCategories(t.db, {
        category: 'erp',
        partnerCategory: 'ai',
        limit: 1,
      }),
    );
    expect(out.total).toBe(3);
    expect(out.returned).toBe(1);
    expect(out.truncated).toBe(true);
    expect(out.note).toContain('first 1 of 3');
    expect(out.products.map((p) => p.slug)).toEqual(['access-coins-evo']);
    t.dispose();
  });

  it('leaves out connectors by default and says which roles it counted', async () => {
    const t = await seed();
    const out = found(
      await integrationsBetweenCategories(t.db, { category: 'erp', partnerCategory: 'ai' }),
    );
    expect(out.roles_counted).toEqual(['application', 'hybrid']);
    expect(out.partner_roles_counted).toEqual(['application', 'hybrid']);
    expect(out.products.map((p) => p.slug)).not.toContain('agave-erp-sync');

    const all = found(
      await integrationsBetweenCategories(t.db, {
        category: 'erp',
        partnerCategory: 'ai',
        productRole: 'all',
      }),
    );
    expect(all.roles_counted).toEqual(['application', 'connector', 'hybrid']);
    expect(all.total).toBe(4);
    expect(all.products.map((p) => p.slug)).toEqual([
      'access-coins-evo',
      'agave-erp-sync',
      'openbim',
      'zoho',
    ]);
    t.dispose();
  });

  it('skips an unpromoted partner and a retired edge', async () => {
    // Guards: the same membership as count_integrations. ADP Workforce Now's two
    // edges are to an unpromoted product and a retired row, so it is not listed.
    const t = await seed();
    const out = found(
      await integrationsBetweenCategories(t.db, { category: 'erp', partnerCategory: 'ai' }),
    );
    expect(out.products.map((p) => p.slug)).not.toContain('adp-workforce-now');
    t.dispose();
  });

  it('skips a vetoed edge and every edge touching a hidden product', async () => {
    // Guards: liveIntegrationSql and liveEvidencedPairSql, AECI-1238 and AECI-2042.
    const t = await seed();
    t.raw
      .prepare(`UPDATE integrations SET vetoed_at = '2026-01-02T00:00:00.000Z' WHERE id = ?`)
      .run('i-isqft-zoho');
    t.raw
      .prepare(`UPDATE products SET hidden_at = '2026-01-02T00:00:00.000Z' WHERE id = ?`)
      .run(IDS.esub);
    const out = found(
      await integrationsBetweenCategories(t.db, { category: 'erp', partnerCategory: 'ai' }),
    );
    expect(out.products.map((p) => p.slug)).toEqual(['openbim']);
    expect(out.total).toBe(1);
    t.dispose();
  });

  it('says an unknown category is unknown, and runs no query', async () => {
    const t = await seed();
    const out = await integrationsBetweenCategories(t.db, {
      category: 'erp',
      partnerCategory: 'ai-providers',
    });
    expect(out).toEqual({
      category: 'erp',
      partner_category: 'ai-providers',
      unknown_filters: [{ facet: 'category', slug: 'ai-providers' }],
      message: expect.stringContaining('resolve_terms'),
    });
    t.dispose();
  });

  it('returns a total of 0 and no rows when nothing integrates', async () => {
    const t = await seed();
    const out = found(
      await integrationsBetweenCategories(t.db, { category: 'estimating', partnerCategory: 'erp' }),
    );
    // iSqFt (estimating) integrates with Zoho (erp).
    expect(out.total).toBe(1);
    const none = found(
      await integrationsBetweenCategories(t.db, {
        category: 'estimating',
        partnerCategory: 'estimating',
      }),
    );
    expect(none).toMatchObject({ total: 0, returned: 0, truncated: false, products: [] });
    t.dispose();
  });

  it('returns slugs and names only', async () => {
    // Guards: src/lib/vendor-text.ts. No description, integration name or note.
    const t = await seed();
    const out = found(
      await integrationsBetweenCategories(t.db, { category: 'erp', partnerCategory: 'ai' }),
    );
    for (const product of out.products) {
      expect(Object.keys(product).sort()).toEqual(['name', 'partner_count', 'partners', 'slug']);
      for (const partner of product.partners)
        expect(Object.keys(partner).sort()).toEqual(['delivery', 'name', 'slug']);
    }
    t.dispose();
  });

  it('never emits SELECT * and orders names with NOCASE and an id tiebreaker', async () => {
    const { readSourceWithoutComments } = await import('../test/source-scan');
    const src = readSourceWithoutComments(
      new URL('./integrations-between-categories.ts', import.meta.url),
    );
    expect(src).not.toMatch(/SELECT\s+\*/i);
    expect(src).toContain("orderByTextThenId('a.name', 'a.id')");
    expect(src).toContain("orderByTextThenId('b.name', 'b.id')");
    // Both delivered-tier tables, through the shared live predicates.
    expect(src).toContain("liveIntegrationSql('i')");
    expect(src).toContain("liveEvidencedPairSql('cep')");
  });
});
