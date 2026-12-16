import { describe, expect, it } from 'vitest';

import { runFindProducts } from './find-products';
import { getPair } from './get-pair';
import { getProduct } from './get-product';
import { getVendor } from './get-vendor';
import { listIntegrations } from './list-integrations';
import { makeApiStub } from '../test/api-stub';
import { seedCatalog } from '../test/catalog-fixture';
import {
  typicalPairPayload,
  typicalProductPayload,
  typicalVendorPayload,
} from '../test/payload-fixtures';
import { MEASURE, seedMeasureCatalog } from '../test/size-fixture';

/**
 * AECI-2561: the lookup results stay small. Each budget is the measured size of
 * a typical result after the trim, in JSON characters, with some headroom. A
 * result that grows past it has gained fields; check each new one is named in
 * the instruction or read by the record list before raising the budget.
 *
 * Measured 2026-12-16 (before → after): get_product 31,461 → 2,579; get_vendor
 * 2,653 → 471; get_pair 4,334 → 1,049; list_integrations 9,563 → 7,435.
 */
const BUDGET = {
  get_product: 3_500,
  get_vendor: 700,
  get_pair: 1_500,
  list_integrations: 8_500,
  /** Per find_products row: slug, name, role, vendor name and slug, two facts. */
  find_products_row: 220,
};

const size = (value: unknown) => JSON.stringify(value).length;

describe('lookup result size (AECI-2561)', () => {
  it('keeps each typical entity result inside its budget', async () => {
    const t = await seedCatalog();
    const api = makeApiStub((path) => {
      if (path.includes('/integrations/')) return { status: 200, body: typicalPairPayload() };
      if (path.startsWith('/api/vendors/')) return { status: 200, body: typicalVendorPayload() };
      return { status: 200, body: typicalProductPayload() };
    });
    const deps = { DB: t.db, API: api.fetcher as unknown as Fetcher };
    expect(size(await getProduct(deps, { slug: 'acme-erp' }))).toBeLessThan(BUDGET.get_product);
    expect(size(await getVendor(deps, { slug: 'acme' }))).toBeLessThan(BUDGET.get_vendor);
    expect(size(await getPair(deps, { slug: 'acme-erp', otherSlug: 'partner-1' }))).toBeLessThan(
      BUDGET.get_pair,
    );
    expect(size(await listIntegrations(deps, { productSlug: 'acme-erp' }))).toBeLessThan(
      BUDGET.list_integrations,
    );
    t.dispose();
  });

  it('keeps a find_products row short', async () => {
    const t = await seedCatalog();
    seedMeasureCatalog(t);
    const out = await runFindProducts({ DB: t.db }, { category: MEASURE.category });
    expect(out.count).toBe(25);
    for (const row of out.products) expect(size(row)).toBeLessThan(BUDGET.find_products_row);
    t.dispose();
  });
});
