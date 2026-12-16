import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PRODUCT_FIELD_CAPABILITIES } from '../entitlements';
import { DATA_OBJECT_VOCABULARY_SIZE } from './product-relations';
import { UpdateVendorProductSchema } from './vendor';

const VOCABULARY = join(process.cwd(), '..', '..', 'docs', 'data-object-vocabulary.json');

describe('the vendor data list (AECI-2345, STAGE_1_5_SPEC.md §14.7)', () => {
  it('caps the list at the size of the closed vocabulary', () => {
    // The cap is "the term count of the closed vocabulary". A term added without
    // moving this number would make a platform unable to hold every term.
    const terms = (JSON.parse(readFileSync(VOCABULARY, 'utf8')) as { terms: unknown[] }).terms;
    expect(DATA_OBJECT_VOCABULARY_SIZE).toBe(terms.length);
  });

  it('accepts a list at the cap and refuses one past it', () => {
    const slugs = (n: number) => Array.from({ length: n }, (_, i) => `term-${i}`);
    expect(
      UpdateVendorProductSchema.safeParse({ data_object_slugs: slugs(DATA_OBJECT_VOCABULARY_SIZE) })
        .success,
    ).toBe(true);
    expect(
      UpdateVendorProductSchema.safeParse({
        data_object_slugs: slugs(DATA_OBJECT_VOCABULARY_SIZE + 1),
      }).success,
    ).toBe(false);
  });

  it('gates the list on the Free listing capability, never a paid one', () => {
    expect(PRODUCT_FIELD_CAPABILITIES.data_object_slugs).toBe('product.listing.edit');
  });
});
