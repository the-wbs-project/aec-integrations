/**
 * The shared catalog fixture for the agent's tool specs.
 *
 * The product NAMES are chosen, not arbitrary. `ADP Workforce Now` /
 * `Access Coins Evo` / `eSUB` / `iSqFt` / `openBIM` / `Zoho` are the exact set
 * that exposes AECI-825: in byte order `ADP` beats `Access` on `D` vs `c`, and
 * the three lowercase-initial names sort after `Zoho`. A fixture of evenly-cased
 * names would let a regression pass.
 *
 * `ADP Workforce Now` and `adp workforce now` are both present, and they are
 * EQUAL once case is folded — that pair is what makes the `id` tiebreaker
 * testable.
 */
import { makePgDb, type PgHandle } from './pg';

/** Fixed timestamp: the schema's `created_at`/`updated_at` are NOT NULL with no
 *  SQL-side default (Drizzle supplies them), and this fixture writes raw SQL. */
const NOW = '2026-01-01T00:00:00.000Z';

export const IDS = {
  // Ordered so the id tiebreaker has a deterministic answer for the folded tie.
  adpUpper: 'p-adp-1',
  adpLower: 'p-adp-2',
  access: 'p-access',
  esub: 'p-esub',
  isqft: 'p-isqft',
  openbim: 'p-openbim',
  zoho: 'p-zoho',
  connector: 'p-agave',
  unpromoted: 'p-hidden',
  vendorAcme: 'v-acme',
  vendorHidden: 'v-hidden',
  categoryEstimating: 'c-estimating',
  tradeRoofing: 't-roofing',
} as const;

/** A migrated database seeded with the catalog above. Caller must `dispose()`. */
export async function seedCatalog(): Promise<PgHandle> {
  const handle = await makePgDb();

  const insertVendor = (...values: unknown[]) =>
    handle.run(
      `INSERT INTO vendors (id, slug, company_name, promotion_status, contact_email, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '${NOW}', '${NOW}')`,
      ...values,
    );
  await insertVendor(IDS.vendorAcme, 'acme', 'Acme Software', 'promoted', 'ops@acme.test');
  await insertVendor(IDS.vendorHidden, 'hidden-co', 'Hidden Co', 'pending', null);

  const insertProduct = (...values: unknown[]) =>
    handle.run(
      `INSERT INTO products (id, slug, name, product_role, promotion_status, priority_tier, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '${NOW}', '${NOW}')`,
      ...values,
    );
  await insertProduct(
    IDS.adpUpper,
    'adp-workforce-now',
    'ADP Workforce Now',
    'application',
    'promoted',
    'tier_2',
  );
  await insertProduct(
    IDS.adpLower,
    'adp-workforce-now-eu',
    'adp workforce now',
    'application',
    'promoted',
    null,
  );
  await insertProduct(
    IDS.access,
    'access-coins-evo',
    'Access Coins Evo',
    'application',
    'promoted',
    null,
  );
  await insertProduct(IDS.esub, 'esub', 'eSUB', 'application', 'promoted', null);
  await insertProduct(IDS.isqft, 'isqft', 'iSqFt', 'application', 'promoted', null);
  await insertProduct(IDS.openbim, 'openbim', 'openBIM', 'hybrid', 'promoted', null);
  await insertProduct(IDS.zoho, 'zoho', 'Zoho', 'application', 'promoted', null);
  await insertProduct(
    IDS.connector,
    'agave-erp-sync',
    'Agave ERP Sync',
    'connector',
    'promoted',
    null,
  );
  await insertProduct(
    IDS.unpromoted,
    'hidden-product',
    'Hidden Product',
    'application',
    'pending',
    null,
  );

  await handle.run(
    `INSERT INTO product_vendors (product_id, vendor_id, is_primary, created_at) VALUES (?, ?, true, '${NOW}')`,
    IDS.zoho,
    IDS.vendorAcme,
  );
  await handle.run(
    `INSERT INTO product_vendors (product_id, vendor_id, is_primary, created_at) VALUES (?, ?, true, '${NOW}')`,
    IDS.esub,
    IDS.vendorHidden,
  );

  await handle.run(
    `INSERT INTO taxonomy_categories (id, slug, name, created_at, updated_at)
       VALUES (?, 'estimating', 'Estimating', '${NOW}', '${NOW}')`,
    IDS.categoryEstimating,
  );
  await handle.run(
    `INSERT INTO product_categories (product_id, category_id, created_at) VALUES (?, ?, '${NOW}')`,
    IDS.isqft,
    IDS.categoryEstimating,
  );

  await handle.run(
    `INSERT INTO taxonomy_trades (id, slug, name, description, created_at, updated_at)
       VALUES (?, 'roofing', 'Roofing', 'Roofing work.', '${NOW}', '${NOW}')`,
    IDS.tradeRoofing,
  );
  await handle.run(
    `INSERT INTO product_trades (product_id, trade_id, created_at) VALUES (?, ?, '${NOW}')`,
    IDS.esub,
    IDS.tradeRoofing,
  );

  return handle;
}

/** Add a direct `integrations` edge between two promoted products. */
export async function addIntegration(
  handle: PgHandle,
  id: string,
  sourceId: string,
  targetId: string,
  mechanismKind: string | null,
): Promise<void> {
  await handle.run(
    `INSERT INTO integrations (id, source_product_id, target_product_id, mechanism_kind, notes, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'curation internal', '${NOW}', '${NOW}')`,
    id,
    sourceId,
    targetId,
    mechanismKind,
  );
}

/** Add a `connector_evidenced_pairs` row. Endpoints are sorted to satisfy the
 *  canonical-order CHECK; the connector must differ from both. */
export async function addEvidencedPair(
  handle: PgHandle,
  id: string,
  endpointOne: string,
  endpointTwo: string,
  connectorId: string = IDS.connector,
): Promise<void> {
  const [a, b] = [endpointOne, endpointTwo].sort();
  await handle.run(
    `INSERT INTO connector_evidenced_pairs (id, connector_product_id, product_a_id, product_b_id, notes, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'curation internal', '${NOW}', '${NOW}')`,
    id,
    connectorId,
    a,
    b,
  );
}

/**
 * Fill in the narrative columns `seedCatalog()` leaves NULL, for the corpus
 * specs. Kept out of the base seed deliberately: the tool specs assert over a
 * catalog with empty optional fields, and changing that would rewrite their
 * expectations for no reason.
 *
 * `usefulness` is the STORED shape of the vendor-authored "How teams use it"
 * narrative (AECI-963) — `{ audiences: [...], phases: [...] }`, each group
 * carrying `slug`, the server-resolved `name`, and >= 1 `points` entry.
 */
export async function enrichProduct(
  handle: PgHandle,
  id: string,
  fields: {
    description?: string | null;
    website?: string | null;
    apiDocsUrl?: string | null;
    usefulness?: unknown;
  },
): Promise<void> {
  await handle.run(
    `UPDATE products
        SET description = COALESCE(?, description),
            website = COALESCE(?, website),
            api_docs_url = COALESCE(?, api_docs_url),
            usefulness = COALESCE(?::jsonb, usefulness)
      WHERE id = ?`,
    fields.description ?? null,
    fields.website ?? null,
    fields.apiDocsUrl ?? null,
    fields.usefulness === undefined ? null : JSON.stringify(fields.usefulness),
    id,
  );
}

/** The fixed `updated_at` every fixture row carries. */
export const FIXTURE_TIMESTAMP = NOW;
