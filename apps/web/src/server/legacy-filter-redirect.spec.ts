import { describe, expect, it } from 'vitest';

import {
  hasLegacyFilterParams,
  legacyFilterLocation,
  type LegacyFilterTerms,
} from './legacy-filter-redirect';

const term = (id: string, slug: string) => ({
  id,
  slug,
  name: slug,
  description: null,
  display_order: 0,
  product_count: 1,
  integration_count: 0,
});

const TERMS: LegacyFilterTerms = {
  categories: [term('c-1', 'bim'), term('c-2', 'estimating')],
  audiences: [term('a-1', 'contractors')],
  phases: [term('p-1', 'design')],
  trades: [term('t-1', 'electrical')],
};

const at = (path: string) => new URL(`https://www.example.com${path}`);

describe('hasLegacyFilterParams (AECI-2572)', () => {
  it('is true for any retired id param and false for slug params', () => {
    expect(hasLegacyFilterParams(at('/products?trade_id=x').searchParams)).toBe(true);
    expect(hasLegacyFilterParams(at('/products?category=bim').searchParams)).toBe(false);
    expect(hasLegacyFilterParams(at('/products').searchParams)).toBe(false);
  });
});

describe('legacyFilterLocation (AECI-2572)', () => {
  it('translates ids to a sorted slug list with literal commas', () => {
    expect(legacyFilterLocation(at('/products?category_id=c-2,c-1'), TERMS)).toBe(
      '/products?category=bim,estimating',
    );
  });

  it('translates every dimension and keeps the other cache-key params', () => {
    expect(
      legacyFilterLocation(
        at('/products?sort=name&audience_id=a-1&phase_id=p-1&trade_id=t-1&view=table&page=2'),
        TERMS,
      ),
    ).toBe(
      '/products?page=2&sort=name&view=table&audience=contractors&phase=design&trade=electrical',
    );
  });

  it('merges with a slug list already in the URL', () => {
    expect(legacyFilterLocation(at('/products?category=estimating&category_id=c-1'), TERMS)).toBe(
      '/products?category=bim,estimating',
    );
  });

  it('drops unknown ids, and the param when none is left', () => {
    expect(legacyFilterLocation(at('/products?category_id=nope,c-1'), TERMS)).toBe(
      '/products?category=bim',
    );
    expect(legacyFilterLocation(at('/products?category_id=nope'), TERMS)).toBe('/products');
  });

  it('drops params outside the cache key, such as utm_*', () => {
    expect(legacyFilterLocation(at('/categories/bim?utm_source=mail&trade_id=t-1'), TERMS)).toBe(
      '/categories/bim?trade=electrical',
    );
  });
});
