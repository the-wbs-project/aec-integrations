import { describe, expect, it } from 'vitest';

import {
  CategoriesListResponseSchema,
  CategoryDetailSchema,
  AudienceDetailSchema,
  PhaseDetailSchema,
  TaxonomyResponseSchema,
  TaxonomyTermWithCountSchema,
  TradeDetailSchema,
} from './taxonomy';

const uuid = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

const validTerm = {
  id: uuid(1),
  name: 'Project management',
  slug: 'project-management',
  description: 'Tools for planning, scheduling, and tracking work.',
  display_order: 10,
  product_count: 42,
};

describe('TaxonomyTermWithCountSchema', () => {
  it('parses a valid term', () => {
    const parsed = TaxonomyTermWithCountSchema.parse(validTerm);
    expect(parsed.product_count).toBe(42);
  });

  it('accepts a null description', () => {
    const parsed = TaxonomyTermWithCountSchema.parse({ ...validTerm, description: null });
    expect(parsed.description).toBeNull();
  });

  it('rejects a negative product_count', () => {
    const result = TaxonomyTermWithCountSchema.safeParse({
      ...validTerm,
      product_count: -1,
    });
    expect(result.success).toBe(false);
  });

  it('rejects a non-integer display_order', () => {
    const result = TaxonomyTermWithCountSchema.safeParse({
      ...validTerm,
      display_order: 1.5,
    });
    expect(result.success).toBe(false);
  });
});

describe('CategoryDetailSchema / AudienceDetailSchema / PhaseDetailSchema / TradeDetailSchema', () => {
  it('parse a bare term: the detail carries no product list (AECI-2334)', () => {
    for (const schema of [
      CategoryDetailSchema,
      AudienceDetailSchema,
      PhaseDetailSchema,
      TradeDetailSchema,
    ]) {
      expect(schema.parse(validTerm)).toEqual(validTerm);
    }
  });

  it('drop a stray products key rather than carry it', () => {
    expect(CategoryDetailSchema.parse({ ...validTerm, products: [] })).not.toHaveProperty(
      'products',
    );
  });

  it('TradeDetailSchema accepts a sub-publication-floor term (the API is ungated)', () => {
    const parsed = TradeDetailSchema.parse({ ...validTerm, product_count: 0 });
    expect(parsed.product_count).toBe(0);
  });
});

describe('TaxonomyResponseSchema', () => {
  it('parses all four facets together', () => {
    const parsed = TaxonomyResponseSchema.parse({
      categories: [validTerm],
      audiences: [validTerm],
      phases: [validTerm],
      trades: [validTerm],
      total_products: 7,
    });
    expect(parsed.total_products).toBe(7);
    expect(parsed.categories).toHaveLength(1);
    expect(parsed.audiences).toHaveLength(1);
    expect(parsed.phases).toHaveLength(1);
    expect(parsed.trades).toHaveLength(1);
  });

  it('rejects when a list is missing', () => {
    const result = TaxonomyResponseSchema.safeParse({
      categories: [],
      audiences: [],
    });
    expect(result.success).toBe(false);
  });

  it('rejects when total_products is missing or negative (AECI-1773)', () => {
    const base = { categories: [], audiences: [], phases: [], trades: [] };
    expect(TaxonomyResponseSchema.safeParse(base).success).toBe(false);
    expect(TaxonomyResponseSchema.safeParse({ ...base, total_products: -1 }).success).toBe(false);
  });

  it('rejects when only trades is missing (the fourth facet is required)', () => {
    const result = TaxonomyResponseSchema.safeParse({
      categories: [],
      audiences: [],
      phases: [],
    });
    expect(result.success).toBe(false);
  });

  it('accepts trade terms below the publication floor with their real count', () => {
    const parsed = TaxonomyResponseSchema.parse({
      categories: [],
      audiences: [],
      phases: [],
      trades: [
        { ...validTerm, slug: 'paving-asphalt', name: 'Paving & Asphalt', product_count: 0 },
        { ...validTerm, slug: 'glazing', name: 'Glazing', product_count: 2 },
      ],
      total_products: 2,
    });
    expect(parsed.trades.map((t) => t.product_count)).toEqual([0, 2]);
  });
});

describe('CategoriesListResponseSchema', () => {
  it('parses a flat list', () => {
    const parsed = CategoriesListResponseSchema.parse({ data: [validTerm] });
    expect(parsed.data).toHaveLength(1);
  });
});
