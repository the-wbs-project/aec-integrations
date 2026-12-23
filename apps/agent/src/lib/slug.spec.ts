import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { CountIntegrationsInput } from '../tools/count-integrations';
import { FindProductsInput } from '../tools/find-products';
import { GetPairInput } from '../tools/get-pair';
import { GetProductInput } from '../tools/get-product';
import { GetVendorInput } from '../tools/get-vendor';
import { IntegrationsBetweenCategoriesInput } from '../tools/integrations-between-categories';
import { IntegrationsWithPartnersInput } from '../tools/integrations-with-partners';
import { ListIntegrationsInput } from '../tools/list-integrations';
import { SimilarProductsInput } from '../tools/similar-products';
import { StackProductSchema } from './stack';
import { isSlug, SLUG_PATTERN } from './slug';

/**
 * Every slug argument a tool takes from the model matches the slug pattern
 * (AECI-2667). Flue validates tool arguments against these schemas before a
 * tool runs, so a refused value never reaches D1 or the API Worker.
 */

const NOT_SLUGS = ['..', '.', '../vendors/acme', 'a/b', 'Procore', 'pro core', 'a%2Fb', ''];

/** Each tool schema, a valid argument object, and the slug fields in it. */
const CASES: {
  tool: string;
  schema: v.GenericSchema;
  valid: Record<string, unknown>;
  slugFields: string[];
  listFields?: string[];
}[] = [
  { tool: 'get_product', schema: GetProductInput, valid: { slug: 'zoho' }, slugFields: ['slug'] },
  { tool: 'get_vendor', schema: GetVendorInput, valid: { slug: 'acme' }, slugFields: ['slug'] },
  {
    tool: 'similar_products',
    schema: SimilarProductsInput,
    valid: { slug: 'zoho' },
    slugFields: ['slug'],
  },
  {
    tool: 'get_pair',
    schema: GetPairInput,
    valid: { slug: 'zoho', otherSlug: 'esub' },
    slugFields: ['slug', 'otherSlug'],
  },
  {
    tool: 'count_integrations',
    schema: CountIntegrationsInput,
    valid: { productSlug: 'zoho' },
    slugFields: ['productSlug'],
  },
  {
    tool: 'list_integrations',
    schema: ListIntegrationsInput,
    valid: { productSlug: 'zoho', category: 'estimating', trade: 'roofing', dataObject: 'rfis' },
    slugFields: ['productSlug', 'category', 'trade', 'dataObject'],
  },
  {
    tool: 'find_products',
    schema: FindProductsInput,
    valid: { category: 'estimating', trade: 'roofing' },
    slugFields: ['category', 'trade'],
  },
  {
    tool: 'integrations_between_categories',
    schema: IntegrationsBetweenCategoriesInput,
    valid: { category: 'accounting-erp', partnerCategory: 'ai' },
    slugFields: ['category', 'partnerCategory'],
  },
  {
    tool: 'integrations_with_partners',
    schema: IntegrationsWithPartnersInput,
    valid: {
      productSlugs: ['zoho'],
      partnerSlugs: ['esub'],
      partnerCategory: 'ai',
      dataObject: 'employees',
    },
    slugFields: ['partnerCategory', 'dataObject'],
    listFields: ['productSlugs', 'partnerSlugs'],
  },
];

describe('the slug pattern', () => {
  it('is the one stack.ts uses for the software list', () => {
    expect(v.is(StackProductSchema, { slug: '..', name: 'X' })).toBe(false);
    expect(v.is(StackProductSchema, { slug: 'sage-intacct', name: 'Sage Intacct' })).toBe(true);
    expect(SLUG_PATTERN.test('sage-intacct')).toBe(true);
  });

  it.each(NOT_SLUGS)('refuses %j', (value) => {
    expect(isSlug(value)).toBe(false);
  });
});

describe.each(CASES)('$tool slug arguments', ({ schema, valid, slugFields, listFields = [] }) => {
  it('accepts catalog slugs', () => {
    expect(v.safeParse(schema, valid).success).toBe(true);
  });

  it.each(slugFields.flatMap((field) => NOT_SLUGS.map((value) => ({ field, value }))))(
    'refuses $field = $value',
    ({ field, value }) => {
      expect(v.safeParse(schema, { ...valid, [field]: value }).success).toBe(false);
    },
  );

  it.each(listFields.flatMap((field) => NOT_SLUGS.map((value) => ({ field, value }))))(
    'refuses $value inside the $field list',
    ({ field, value }) => {
      expect(v.safeParse(schema, { ...valid, [field]: ['zoho', value] }).success).toBe(false);
    },
  );
});
