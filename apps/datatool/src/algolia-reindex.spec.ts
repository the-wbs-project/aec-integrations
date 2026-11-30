import { AlgoliaProductRecordSchema } from '@aeci/shared/algolia-records';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  buildIntegrationRecords,
  buildProductRecords,
  buildVendorRecords,
  reindexEnv,
} from './algolia-reindex';
import { makeShimDb, type ShimHandle } from './test/d1';
import { seedCatalog } from './test/seed-fixture';

const TS = '2026-01-01T00:00:00.000Z';

/** Records every Algolia HTTP call so we can assert clear + batch behavior. */
function fakeFetch() {
  const calls: { url: string; body: unknown }[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ url: String(url), body });
    return new Response(JSON.stringify({ taskID: 1 }), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const CREDS = { appId: 'APP123', apiKey: 'admin-key' };

describe('algolia reindex — record builders', () => {
  let h: ShimHandle;
  beforeEach(async () => {
    h = await makeShimDb();
    seedCatalog(h.raw);
  });
  afterEach(() => h.dispose());

  it('builds product records (denormalized vendor + taxonomy names)', async () => {
    const records = await buildProductRecords(h.db);
    expect(records).toHaveLength(2); // both promoted
    const revit = records.find((r) => r.slug === 'revit')!;
    expect(revit.objectID).toBe('prod-1');
    expect(revit.vendor_name).toBe('Autodesk');
    expect(revit.categories).toEqual(['BIM Authoring']);
    expect(revit.integration_count).toBe(1);
    // AECI-825 — the folded key the `name_asc` replica ranks on. Must match
    // `toAlgoliaProduct`'s `name_sort` byte for byte, or a full reindex silently
    // reorders A–Z relative to what the nightly sync produces.
    expect(revit.name_sort).toBe('revit');
  });

  /**
   * Structural guard on the whole record (AECI-545). This raw-SQL builder has NO
   * compile-time link to `AlgoliaProductRecord` — it returns
   * `Record<string, unknown>[]` — so a field added to the shared schema and the
   * API transform but forgotten here would ship silently, quietly reverting that
   * field on any environment that runs a full reindex. Parsing through the Zod
   * schema is the only thing that catches it.
   */
  it('produces records that satisfy the shared §7.1 product schema', async () => {
    const records = await buildProductRecords(h.db);
    expect(records.length).toBeGreaterThan(0);
    for (const record of records) {
      // The seed fixture uses readable synthetic ids ('prod-1'), so substitute a
      // valid UUID — this guard is about the FIELD SET, not id formatting (real
      // ids come straight out of D1). Every other field is checked as-is.
      const withUuid = { ...record, objectID: '00000000-0000-4000-8000-000000000001' };
      expect(() => AlgoliaProductRecordSchema.parse(withUuid)).not.toThrow();
    }
  });

  // AECI-1086 — the search card's RoleBadge reads this. Display only.
  it('emits product_role, defaulting to application', async () => {
    h.raw.prepare("UPDATE products SET product_role = 'connector' WHERE slug = 'revit'").run();
    const records = await buildProductRecords(h.db);
    expect(records.find((r) => r.slug === 'revit')!.product_role).toBe('connector');
    expect(records.find((r) => r.slug === 'autocad')!.product_role).toBe('application');
  });

  // AECI-1662 — the "Connector type" facet. A past defect: a field this builder
  // forgot was silently reset by every full reindex. So the key is always present,
  // and it reads through `connectorKindFor`, as `toAlgoliaProduct` does.
  it('emits connector_kind, NULL on an application holding a stale kind', async () => {
    h.raw
      .prepare(
        "UPDATE products SET product_role = 'connector', connector_kind = 'sync_service' WHERE slug = 'revit'",
      )
      .run();
    h.raw
      .prepare("UPDATE products SET connector_kind = 'sync_service' WHERE slug = 'autocad'")
      .run();
    const records = await buildProductRecords(h.db);
    expect(records.find((r) => r.slug === 'revit')!.connector_kind).toBe('sync_service');
    const autocad = records.find((r) => r.slug === 'autocad')!;
    expect(autocad).toHaveProperty('connector_kind', null);
  });

  it('builds trades + flattened, deduped trade_aliases (AECI-545)', async () => {
    const records = await buildProductRecords(h.db);
    const revit = records.find((r) => r.slug === 'revit')!;
    expect([...(revit.trades as string[])].sort()).toEqual(['Framing', 'Glazing & Curtain Wall']);
    // 'Curtain Wall' is an alias of BOTH seeded trades — it must appear once.
    const aliases = revit.trade_aliases as string[];
    expect(aliases.filter((a) => a === 'Curtain Wall')).toHaveLength(1);
    expect([...aliases].sort()).toEqual(['Carpentry', 'Curtain Wall', 'Glazier']);
  });

  it('emits empty trades / trade_aliases for an untagged product (sparse by design)', async () => {
    const records = await buildProductRecords(h.db);
    const autocad = records.find((r) => r.slug === 'autocad')!;
    expect(autocad.trades).toEqual([]);
    expect(autocad.trade_aliases).toEqual([]);
  });

  it('skips a malformed aliases cell instead of failing the whole reindex', async () => {
    h.raw.prepare("UPDATE taxonomy_trades SET aliases = 'not json' WHERE id = 'trade-1'").run();
    const records = await buildProductRecords(h.db);
    const revit = records.find((r) => r.slug === 'revit')!;
    // trade-1's aliases are dropped; trade-2's still come through.
    expect([...(revit.trade_aliases as string[])].sort()).toEqual(['Carpentry', 'Curtain Wall']);
    expect([...(revit.trades as string[])].sort()).toEqual(['Framing', 'Glazing & Curtain Wall']);
  });

  it('builds vendor records with product/integration counts', async () => {
    const records = await buildVendorRecords(h.db);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      objectID: 'ven-1',
      slug: 'autodesk',
      product_count: 1,
      // AECI-825 — byte-identical to `toAlgoliaVendor`'s `company_name_sort`.
      company_name_sort: 'autodesk',
    });
  });

  // AECI-1266 — the plan mirror is never public. `toMatchObject` above cannot
  // notice an extra key, so assert the absence directly, with the mirror set.
  it('never emits vendors.verified', async () => {
    h.raw.prepare("UPDATE vendors SET verified = 1 WHERE id = 'ven-1'").run();
    const [record] = await buildVendorRecords(h.db);
    expect(record).not.toHaveProperty('verified');
  });

  /**
   * AECI-636 — `listing_tier` must come out of this raw-SQL builder exactly as it
   * comes out of `toAlgoliaProduct` / `toAlgoliaVendor`. Both call the shared
   * `productListingTier` / `vendorListingTier`, so what this proves is that the
   * SQL feeds the function the right columns: the product's OWN `website`, the
   * `logo_url`, the category names.
   */
  describe('listing_tier (AECI-636)', () => {
    it('emits tier 2 for a fully described product and omits the key for a thin one', async () => {
      h.raw
        .prepare(
          "UPDATE products SET description = 'BIM authoring.', website = 'https://revit.example', logo_url = 'https://cdn.example/revit.png' WHERE id = 'prod-1'",
        )
        .run();
      const records = await buildProductRecords(h.db);
      const revit = records.find((r) => r.slug === 'revit')!;
      const autocad = records.find((r) => r.slug === 'autocad')!;
      expect(revit.listing_tier).toBe(2);
      // No description: no tier. The key is ABSENT, not null — Algolia sorts a
      // record missing a customRanking attribute last, and null would not.
      expect('listing_tier' in autocad).toBe(false);
    });

    it('reads the product website, not the vendor website', async () => {
      h.raw
        .prepare(
          "UPDATE products SET description = 'BIM authoring.', logo_url = 'https://cdn.example/revit.png' WHERE id = 'prod-1'",
        )
        .run();
      h.raw
        .prepare("UPDATE vendors SET website = 'https://autodesk.example' WHERE id = 'ven-1'")
        .run();
      const revit = (await buildProductRecords(h.db)).find((r) => r.slug === 'revit')!;
      // Description + name + category + logo present, website missing: tier 1.
      expect(revit.listing_tier).toBe(1);
    });

    it('emits a vendor tier from description, headquarters, website and logo', async () => {
      h.raw
        .prepare(
          "UPDATE vendors SET description = 'Design software.', headquarters = 'San Francisco, CA', website = 'https://autodesk.example', logo_url = 'https://cdn.example/adsk.png' WHERE id = 'ven-1'",
        )
        .run();
      const [vendor] = await buildVendorRecords(h.db);
      expect(vendor!.listing_tier).toBe(2);
    });

    it('omits the vendor key when the vendor has no description', async () => {
      const [vendor] = await buildVendorRecords(h.db);
      expect('listing_tier' in vendor!).toBe(false);
    });
  });

  it('builds integration records with a numeric mechanism_rank', async () => {
    const records = await buildIntegrationRecords(h.db);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      objectID: 'int-1',
      source_product_slug: 'revit',
      target_product_slug: 'autocad',
      mechanism_kind: 'native',
      mechanism_rank: 6, // native ranks highest
    });
  });

  // AECI-1939: source is the sender on every one-way record. The seed stores
  // int-1 as Revit (source) to AutoCAD (target); only `b_to_a` flips them.
  it.each([
    ['a_to_b', 'one-way', 'revit', 'autocad'],
    ['b_to_a', 'one-way', 'autocad', 'revit'],
    ['both', 'bidirectional', 'revit', 'autocad'],
    [null, null, 'revit', 'autocad'],
  ] as const)(
    'orients a stored %s integrations row so source is the sender',
    async (stored, presented, sourceSlug, targetSlug) => {
      h.raw.prepare("UPDATE integrations SET direction = ? WHERE id = 'int-1'").run(stored);
      const [record] = await buildIntegrationRecords(h.db);
      const nameOf = { revit: 'Revit', autocad: 'AutoCAD' };
      expect(record).toMatchObject({
        objectID: 'int-1',
        direction: presented,
        source_product_slug: sourceSlug,
        source_product_name: nameOf[sourceSlug],
        target_product_slug: targetSlug,
        target_product_name: nameOf[targetSlug],
      });
    },
  );

  it('excludes non-promoted entities (membership rule)', async () => {
    h.raw
      .prepare(
        "INSERT INTO products (id, slug, name, promotion_status, created_at, updated_at) VALUES ('prod-pending', 'pending', 'Pending', 'pending', ?, ?)",
      )
      .run(TS, TS);
    const records = await buildProductRecords(h.db);
    expect(records.map((r) => r.slug)).not.toContain('pending');
    expect(records).toHaveLength(2);
  });

  // AECI-1238 (§11d.7): a value AECi hid while it checks it never reaches the index,
  // on any record type, and a cleared hide masks nothing.
  it('nulls each actively hidden value on every record type', async () => {
    h.raw
      .prepare(
        "UPDATE vendors SET description = 'Design software.', headquarters = 'San Rafael', founded_year = 1982 WHERE id = 'ven-1'",
      )
      .run();
    h.raw
      .prepare("UPDATE products SET description = 'BIM tool.' WHERE id IN ('prod-1', 'prod-2')")
      .run();
    h.raw
      .prepare(
        "UPDATE integrations SET mechanism_name = 'Link', description = 'Syncs.' WHERE id = 'int-1'",
      )
      .run();
    const insert = h.raw.prepare(
      `INSERT INTO field_hides (id, entity_type, entity_id, field, reason, source_url,
         received_at, set_at, cleared_at) VALUES (?, ?, ?, ?, 'R', 'https://s.example', '2026-11-02', ?, ?)`,
    );
    insert.run('h1', 'vendor', 'ven-1', 'headquarters', TS, null);
    insert.run('h2', 'vendor', 'ven-1', 'founded_year', TS, null);
    insert.run('h3', 'product', 'prod-1', 'description', TS, null);
    insert.run('h4', 'product', 'prod-2', 'description', TS, TS); // cleared
    insert.run('h5', 'integration', 'int-1', 'mechanism_name', TS, null);

    const [vendor] = await buildVendorRecords(h.db);
    expect(vendor).toMatchObject({
      description: 'Design software.',
      headquarters: null,
      founded_year: null,
    });
    const products = await buildProductRecords(h.db);
    expect(products.find((r) => r.objectID === 'prod-1')!.description).toBeNull();
    expect(products.find((r) => r.objectID === 'prod-2')!.description).toBe('BIM tool.');
    const [integration] = await buildIntegrationRecords(h.db);
    expect(integration).toMatchObject({ mechanism_name: null, description: 'Syncs.' });
  });

  it('drops an integration when one endpoint is unpromoted', async () => {
    h.raw.prepare("UPDATE products SET promotion_status = 'pending' WHERE id = 'prod-2'").run();
    expect(await buildIntegrationRecords(h.db)).toHaveLength(0);
  });
});

describe('reindexEnv', () => {
  let h: ShimHandle;
  beforeEach(async () => {
    h = await makeShimDb();
    seedCatalog(h.raw);
  });
  afterEach(() => h.dispose());

  it('clears then repopulates each index for the target env', async () => {
    const { calls, fetchImpl } = fakeFetch();
    const result = await reindexEnv(h.db, fetchImpl, CREDS, 'staging');
    expect(result.skipped).toBe(false);
    if (result.skipped) return;

    // one clear + one batch per entity (small data ⇒ single batch)
    const clears = calls.filter((c) => c.url.endsWith('/clear'));
    const batches = calls.filter((c) => c.url.endsWith('/batch'));
    expect(clears.map((c) => c.url)).toEqual([
      'https://APP123.algolia.net/1/indexes/staging_products/clear',
      'https://APP123.algolia.net/1/indexes/staging_vendors/clear',
      'https://APP123.algolia.net/1/indexes/staging_integrations/clear',
    ]);
    expect(batches).toHaveLength(3);
    // products batch carries 2 updateObject ops
    const productsBatch = batches.find((b) => b.url.includes('staging_products'))!;
    expect((productsBatch.body as { requests: unknown[] }).requests).toHaveLength(2);

    const products = result.entities.find((e) => e.entity === 'products')!;
    expect(products).toMatchObject({ cleared: true, added: true, records: 2 });
  });

  it('reindexes only the requested entities (seed → products)', async () => {
    const { calls, fetchImpl } = fakeFetch();
    const result = await reindexEnv(h.db, fetchImpl, CREDS, 'staging', ['products']);
    if (result.skipped) throw new Error('unexpected skip');
    expect(result.entities.map((e) => e.entity)).toEqual(['products']);
    expect(calls.every((c) => c.url.includes('staging_products'))).toBe(true);
  });

  it('skips gracefully when the env Algolia key is absent', async () => {
    const { calls, fetchImpl } = fakeFetch();
    const result = await reindexEnv(
      h.db,
      fetchImpl,
      { appId: 'APP123', apiKey: undefined },
      'staging',
    );
    expect(result.skipped).toBe(true);
    if (!result.skipped) return;
    expect(result.reason).toBe('algolia_credentials_missing');
    expect(calls).toHaveLength(0); // no HTTP at all
  });
});
