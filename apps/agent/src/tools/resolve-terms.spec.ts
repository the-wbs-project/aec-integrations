import { describe, expect, it } from 'vitest';

import { MAX_TERMS, resolveTerms } from './resolve-terms';
import { seedCatalog } from '../test/catalog-fixture';
import type { ShimHandle } from '../test/d1';

const NOW = '2026-01-01T00:00:00.000Z';

/** Adds the vocabulary terms these cases read, with real-looking aliases. */
function addTerms(t: ShimHandle): void {
  const category = t.raw.prepare(
    `INSERT INTO taxonomy_categories (id, slug, name, created_at, updated_at) VALUES (?, ?, ?, '${NOW}', '${NOW}')`,
  );
  category.run('c-takeoff', 'estimating-takeoff', 'Estimating & Takeoff');
  category.run('c-accounting', 'accounting', 'Accounting');

  t.raw
    .prepare(
      `INSERT INTO taxonomy_trades (id, slug, name, description, aliases, created_at, updated_at)
       VALUES (?, ?, ?, 'x', ?, '${NOW}', '${NOW}')`,
    )
    .run('t-mep', 'mechanical', 'Mechanical (HVAC)', JSON.stringify(['MEP', 'HVAC']));

  const dataObject = t.raw.prepare(
    `INSERT INTO taxonomy_data_objects (id, slug, name, aliases, created_at, updated_at)
     VALUES (?, ?, ?, ?, '${NOW}', '${NOW}')`,
  );
  dataObject.run('d-rfis', 'rfis', 'RFIs', JSON.stringify(['RFI', 'Requests for Information']));
  dataObject.run('d-budgets', 'budgets', 'Budgets', JSON.stringify(['Budget']));
}

describe('resolve_terms', () => {
  it('matches a plural word to a data object through its slug', async () => {
    const t = await seedCatalog();
    addTerms(t);
    const out = await resolveTerms(t.db, { term: 'RFIs' });
    expect(out.candidates[0]).toEqual({
      facet: 'data_object',
      slug: 'rfis',
      name: 'RFIs',
      match: 'exact',
      matched_on: 'rfis',
    });
    t.dispose();
  });

  it('matches an alias, and a word inside a category name', async () => {
    const t = await seedCatalog();
    addTerms(t);
    expect((await resolveTerms(t.db, { term: 'MEP' })).candidates).toEqual([
      {
        facet: 'trade',
        slug: 'mechanical',
        name: 'Mechanical (HVAC)',
        match: 'exact',
        matched_on: 'MEP',
      },
    ]);
    expect((await resolveTerms(t.db, { term: 'takeoff' })).candidates).toEqual([
      {
        facet: 'category',
        slug: 'estimating-takeoff',
        name: 'Estimating & Takeoff',
        match: 'partial',
        matched_on: 'estimating-takeoff',
      },
    ]);
    t.dispose();
  });

  it('never invents a slug: an unknown word returns nothing', async () => {
    // Guards: AECI-2489 "It never invents a slug".
    const t = await seedCatalog();
    addTerms(t);
    const out = await resolveTerms(t.db, { term: 'quantum blockchain' });
    expect(out).toEqual({ term: 'quantum blockchain', count: 0, truncated: false, candidates: [] });
    t.dispose();
  });

  it('every slug it returns is a row in the vocabulary', async () => {
    const t = await seedCatalog();
    addTerms(t);
    const slugs = new Set(
      (
        t.raw
          .prepare(
            `SELECT slug FROM taxonomy_categories UNION ALL SELECT slug FROM taxonomy_trades
             UNION ALL SELECT slug FROM taxonomy_data_objects`,
          )
          .all() as { slug: string }[]
      ).map((r) => r.slug),
    );
    for (const word of ['RFI', 'budget', 'estimating', 'roofing', 'hvac', 'accounting']) {
      for (const c of (await resolveTerms(t.db, { term: word })).candidates) {
        expect(slugs.has(c.slug), `${word} → ${c.slug}`).toBe(true);
      }
    }
    t.dispose();
  });

  it('keeps short words from matching everything, and honours the facet filter', async () => {
    const t = await seedCatalog();
    addTerms(t);
    expect((await resolveTerms(t.db, { term: 'a' })).candidates).toEqual([]);
    const onlyTrades = await resolveTerms(t.db, { term: 'roofing', facets: ['data_object'] });
    expect(onlyTrades.candidates).toEqual([]);
    t.dispose();
  });

  it('caps the candidates', async () => {
    const t = await seedCatalog();
    const insert = t.raw.prepare(
      `INSERT INTO taxonomy_categories (id, slug, name, created_at, updated_at) VALUES (?, ?, ?, '${NOW}', '${NOW}')`,
    );
    for (let i = 0; i < MAX_TERMS + 3; i++) insert.run(`c-${i}`, `site-${i}`, `Site Tool ${i}`);
    const out = await resolveTerms(t.db, { term: 'site' });
    expect(out.count).toBe(MAX_TERMS);
    expect(out.truncated).toBe(true);
    t.dispose();
  });
});
