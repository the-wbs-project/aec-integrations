/**
 * A catalog sized like a real category page, for the lookup-size measurement
 * (AECI-2561, `src/tools/result-size.spec.ts`).
 *
 * Thirty application products in one category, each with its own promoted vendor
 * whose ownership is sourced, so the company facts pass the display rule. The first
 * twelve integrate with one of three products in a second category.
 */
import type { ShimHandle } from './d1';
import { FIXTURE_TIMESTAMP as NOW } from './catalog-fixture';

export const MEASURE = {
  category: 'measure-erp',
  partnerCategory: 'measure-ai',
  products: 30,
  partners: ['assistant-one', 'assistant-two', 'assistant-three'],
} as const;

/** The slug of measured product `i`, 1-based. */
export const measureSlug = (i: number) => `erp-product-${String(i).padStart(2, '0')}`;

export function seedMeasureCatalog(handle: ShimHandle): void {
  const { raw } = handle;
  raw
    .prepare(
      `INSERT INTO taxonomy_categories (id, slug, name, created_at, updated_at) VALUES (?, ?, ?, '${NOW}', '${NOW}')`,
    )
    .run('c-measure-erp', MEASURE.category, 'Accounting & ERP');
  raw
    .prepare(
      `INSERT INTO taxonomy_categories (id, slug, name, created_at, updated_at) VALUES (?, ?, ?, '${NOW}', '${NOW}')`,
    )
    .run('c-measure-ai', MEASURE.partnerCategory, 'AI');

  const product = raw.prepare(
    `INSERT INTO products (id, slug, name, product_role, promotion_status, created_at, updated_at)
     VALUES (?, ?, ?, 'application', 'promoted', '${NOW}', '${NOW}')`,
  );
  const vendor = raw.prepare(
    `INSERT INTO vendors (id, slug, company_name, promotion_status, ownership_type, public_private,
       public_private_source_url, public_private_checked_at, company_size, company_size_source_url,
       created_at, updated_at)
     VALUES (?, ?, ?, 'promoted', ?, ?, 'https://example.com/about', '${NOW}', '201-1000',
       'https://example.com/about', '${NOW}', '${NOW}')`,
  );
  const link = raw.prepare(
    `INSERT INTO product_vendors (product_id, vendor_id, is_primary, created_at) VALUES (?, ?, 1, '${NOW}')`,
  );
  const inCategory = raw.prepare(
    `INSERT INTO product_categories (product_id, category_id, created_at) VALUES (?, ?, '${NOW}')`,
  );
  const edge = raw.prepare(
    `INSERT INTO integrations (id, source_product_id, target_product_id, mechanism_kind, created_at, updated_at)
     VALUES (?, ?, ?, 'native', '${NOW}', '${NOW}')`,
  );

  MEASURE.partners.forEach((slug, i) => {
    product.run(`p-${slug}`, slug, `Assistant ${i + 1}`);
    inCategory.run(`p-${slug}`, 'c-measure-ai');
  });
  for (let i = 1; i <= MEASURE.products; i += 1) {
    const slug = measureSlug(i);
    const ownership = i % 3 === 0 ? 'public' : 'private';
    product.run(`p-${slug}`, slug, `ERP Product ${String(i).padStart(2, '0')}`);
    vendor.run(`v-${slug}`, `${slug}-co`, `ERP Company ${i}`, ownership, ownership);
    link.run(`p-${slug}`, `v-${slug}`);
    inCategory.run(`p-${slug}`, 'c-measure-erp');
    if (i <= 12) {
      edge.run(`i-${slug}`, `p-${slug}`, `p-${MEASURE.partners[i % 3]}`);
    }
  }
}
